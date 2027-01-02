"""Daily detection of costly causes: one studio, one cause, one anomaly."""

from __future__ import annotations

import asyncio
from collections.abc import Collection
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from studio_client.daemon import runtime
from studio_client.errors import StudioApiError
from studio_client.outbox import OutboxStore, connect
from studio_client.usage.local import improvement_detector as detector
from studio_client.usage.local.pricing import BUNDLED_PRICE_TABLE
from studio_contracts.improvements import TaskProfile, TaskQuality

TODAY = date(2027, 1, 1)
NOW = datetime(2027, 1, 1, 3, tzinfo=UTC)
MODEL = "claude-opus-5-6"
HOOK = "Bash|auto_mode_hook_changed_call"
PROJECT, OTHER = str(UUID(int=1)), str(UUID(int=2))


def _session(
    task: str | None,
    *,
    output: int = 40_000,
    calls: int = 20,
    subagents: int = 0,
    context: int = 100_000,
    errors: dict[str, int] | None = None,
    day: str = "2026-12-20",
    project: str = PROJECT,
    model: str = MODEL,
) -> dict[str, Any]:
    return {
        "harness": "claude-code",
        "native_id": uuid4().hex,
        "usage": [
            {
                "project_id": project,
                "task_id": task,
                "model": model,
                "out": output,
                "last": f"{day}T10:00:00+00:00",
            }
        ],
        "buckets": [
            {
                "project_id": project,
                "task_id": task,
                "day": day,
                "calls": calls,
                "context_sum": calls * context,
                "models": {model: calls + subagents},
                "subagent_calls": subagents,
                "errors": errors or {},
            }
        ],
    }


def _peers(count: int, **options: Any) -> list[dict[str, Any]]:
    return [_session(f"peer{number}", **options) for number in range(count)]


def _detect(sessions: list[dict[str, Any]], kind: str = "code", size: str = "medium") -> Any:
    tasks = {bucket["task_id"] for session in sessions for bucket in session["usage"]}
    profiles = {task: (kind, size) for task in tasks if task}
    return detector.detect(sessions, profiles, BUNDLED_PRICE_TABLE, TODAY)


@pytest.mark.parametrize(
    ("options", "cause"),
    [
        ({"calls": 90}, "cost:many_calls"),
        ({"subagents": 200}, "cost:subagents"),
        ({"context": 400_000}, "cost:long_context"),
        ({}, "cost:unexplained"),
    ],
)
def test_a_costly_task_is_attributed_to_what_sets_it_apart(
    options: dict[str, int], cause: str
) -> None:
    (found,) = _detect([*_peers(10), _session("big", output=400_000, **options)])
    assert (found["cause"], found["tasks"]) == (cause, ["big"])
    assert float(found["avoidable_usd_30d"]) >= 2


@pytest.mark.parametrize(
    ("peers", "options", "profile"),
    [
        (9, {}, {}),  # too few comparable tasks
        (10, {"output": 79_000}, {}),  # under twice the median
        (10, {"output": 90_000}, {}),  # above it, for too little money
        (10, {"day": "2026-11-20"}, {}),  # before the window
        (10, {"model": "nobody-knows"}, {}),  # a cost without price is unknown
        (10, {}, {"size": "unknown"}),
        (10, {}, {"kind": "unknown"}),
        (10, {}, {"kind": "documentation"}),
    ],
)
def test_no_cost_alert(peers: int, options: dict[str, Any], profile: dict[str, str]) -> None:
    big = _session("big", **{"output": 400_000, **options})
    assert _detect([*_peers(peers), big], **profile) == []


def test_a_task_spread_over_sessions_is_one_task() -> None:
    parts = [_session("big", output=100_000, calls=30) for _ in range(4)]
    (found,) = _detect([*_peers(10), *parts])
    assert (found["occurrences"], len(found["sessions"])) == (1, 4)


def test_a_task_without_measured_usage_is_not_a_free_one() -> None:
    silent = _peers(6)
    for session in silent:
        session["usage"] = []
    costly = _session("big", output=130_000)
    profiles = {name: ("code", "medium") for name in [*(f"peer{n}" for n in range(10)), "big"]}
    sessions = [*silent, *_peers(10)[6:], costly]
    assert detector.detect(sessions, profiles, BUNDLED_PRICE_TABLE, TODAY) == []


def test_only_what_was_spent_in_the_window_is_avoidable() -> None:
    old = _session("big", output=400_000, day="2026-11-12")
    assert _detect([*_peers(10), old, _session("big", output=10)]) == []


def test_errors_without_a_price_are_shown_apart() -> None:
    priced = [_session(None, errors={HOOK: 20}) for _ in range(3)]
    unpriced = [_session(None, errors={HOOK: 5}, model="nobody-knows") for _ in range(2)]
    (found,) = _detect([*priced, *unpriced])
    assert (found["occurrences"], found["unpriced_occurrences"]) == (70, 10)


def test_twenty_sessions_of_one_cause_are_one_anomaly() -> None:
    sessions = [
        _session(None, errors={HOOK: 4}, project=PROJECT if number % 2 else OTHER)
        for number in range(20)
    ]
    (found,) = _detect(sessions)
    assert found["cause"] == f"error:{HOOK}"
    assert (len(found["sessions"]), found["occurrences"]) == (20, 80)
    assert found["projects"] == [PROJECT, OTHER]


def test_errors_that_are_rare_cheap_or_without_cause_are_ignored() -> None:
    assert _detect([_session(None, errors={HOOK: 50}) for _ in range(2)]) == []
    assert _detect([_session(None, errors={HOOK: 1}, output=100) for _ in range(20)]) == []
    vague = {"Bash|command_failed": 9, "Bash|other": 9}
    assert _detect([_session(None, errors=vague) for _ in range(20)]) == []


class _Client:
    def __init__(self, fails: Collection[str] = (), **kinds: dict[str, Any]) -> None:
        self.kinds = kinds
        self.calls: list[tuple[UUID, UUID]] = []
        self.fails = fails

    async def list_task_profiles(self, project_id: UUID, *, studio_id: UUID) -> list[TaskProfile]:
        self.calls.append((project_id, studio_id))
        if str(project_id) in self.fails:
            raise StudioApiError(503, "down", "down")
        names = [*(f"peer{n}" for n in range(10)), "big"]
        return [
            TaskProfile(
                task_id=_task_id(project_id, name),
                size="medium",
                quality=TaskQuality(linked_fixes=0),
                **self.kinds.get(name, {"kind": "code"}),
            )
            for name in names
        ]


def _task_id(project: UUID | str, name: str) -> UUID:
    return UUID(int=int(UUID(str(project))) * 1000 + sum(map(ord, name)) + len(name))


def _fill(store: OutboxStore, studios: dict[str, str]) -> None:
    store.set_sync_state("usage.project_studios", {"projects": studios})
    for project in studios:
        for name, output in [*((f"peer{n}", 40_000) for n in range(10)), ("big", 400_000)]:
            session = _session(
                str(_task_id(project, name)), output=output, errors={HOOK: 5}, project=project
            )
            store.set_sync_state(
                f"usage.session.claude-code.{session['native_id']}",
                {
                    "buckets": {"a": session["usage"][0]},
                    "signals": {
                        "harness": "claude-code",
                        "native_id": session["native_id"],
                        "projects": [project],
                        "buckets": {"a": session["buckets"][0]},
                    },
                },
            )


@pytest.fixture
def store(tmp_path: Path) -> OutboxStore:
    return OutboxStore(connect(tmp_path / "outbox.sqlite3"))


async def _run(store: OutboxStore, client: Any, *, busy: bool = False, after: int = 0) -> None:
    await detector.run_daily_detection(
        store,
        client,
        BUNDLED_PRICE_TABLE,
        lambda: busy,
        clock=lambda: NOW + timedelta(hours=after),
    )


def _anomalies(store: OutboxStore, studio: UUID) -> list[dict[str, Any]]:
    state = store.get_sync_state(f"improvement.anomalies.{studio}")
    return [] if state is None else list(state["anomalies"])  # type: ignore[call-overload]


async def test_the_same_cause_in_two_studios_is_two_anomalies(store: OutboxStore) -> None:
    first, second = UUID(int=11), UUID(int=12)
    _fill(store, {PROJECT: str(first), OTHER: str(second)})
    client = _Client()
    await _run(store, client)
    assert client.calls == [(UUID(PROJECT), first), (UUID(OTHER), second)]
    for studio, project in ((first, PROJECT), (second, OTHER)):
        found = _anomalies(store, studio)
        assert {item["cause"] for item in found} == {"cost:unexplained", f"error:{HOOK}"}
        assert all(item["projects"] == [project] for item in found)


async def test_comparable_tasks_of_another_studio_never_count(store: OutboxStore) -> None:
    """Each studio alone has too few comparable tasks; together they would do."""
    first, second = UUID(int=11), UUID(int=12)
    _fill(store, {PROJECT: str(first), OTHER: str(second)})
    for state in store.sync_states("usage.session."):
        signals: Any = state["signals"]
        task = signals["buckets"]["a"]["task_id"]
        if task in {str(_task_id(PROJECT, "peer0")), str(_task_id(OTHER, "peer0"))}:
            store.set_sync_state(f"usage.session.claude-code.{signals['native_id']}", {})
    await _run(store, _Client())
    for studio in (first, second):
        assert [item["cause"] for item in _anomalies(store, studio)] == [f"error:{HOOK}"]


@pytest.mark.parametrize(("area", "alerts"), [("code", True), ("screen", False)])
async def test_a_fix_of_another_area_is_not_a_peer(
    store: OutboxStore, area: str, alerts: bool
) -> None:
    studio = UUID(int=11)
    _fill(store, {PROJECT: str(studio)})
    kinds = {f"peer{n}": {"kind": "fix", "fixed_area": "code"} for n in range(10)}
    await _run(store, _Client(**kinds, big={"kind": "fix", "fixed_area": area}))
    causes = {item["cause"] for item in _anomalies(store, studio)}
    assert ("cost:unexplained" in causes) is alerts


@pytest.mark.parametrize(
    ("profile", "expected"),
    [
        ({"kind": "screen"}, "screen"),
        ({"kind": "fix", "fixed_area": "screen"}, "fix:screen"),
        ({"kind": "fix", "fixed_area": "api"}, "fix:api"),
        ({"kind": "fix", "fixed_area": "unknown"}, "unknown"),
        ({"kind": "fix", "fixed_area": "documentation"}, "unknown"),
    ],
)
def test_a_fix_is_compared_with_fixes_of_the_same_area(
    profile: dict[str, Any], expected: str
) -> None:
    full = TaskProfile(task_id=uuid4(), size="small", quality=TaskQuality(), **profile)
    assert detector._comparable_kind(full) == expected


async def test_once_a_day_and_never_during_a_session(store: OutboxStore) -> None:
    _fill(store, {PROJECT: str(UUID(int=11))})
    client = _Client()
    await _run(store, client, busy=True)
    assert client.calls == []
    for after in (0, 1, 23):
        await _run(store, client, after=after)
    assert len(client.calls) == 1
    await _run(store, client, after=24)
    assert len(client.calls) == 2


async def test_a_server_error_keeps_known_profiles_and_waits(store: OutboxStore) -> None:
    studio = UUID(int=11)
    _fill(store, {PROJECT: str(studio), OTHER: str(studio)})
    await _run(store, _Client())
    failing = _Client(fails={PROJECT, OTHER})
    await _run(store, failing, after=24)
    assert len(failing.calls) == 1
    assert "cost:unexplained" in {item["cause"] for item in _anomalies(store, studio)}


async def test_requests_are_bounded_and_the_oldest_read_goes_first(
    store: OutboxStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(detector, "MAX_PROFILE_REQUESTS", 1)
    studio = str(UUID(int=11))
    _fill(store, {PROJECT: studio, OTHER: studio})
    client = _Client()
    await _run(store, client)
    await _run(store, client, after=24)
    assert {project for project, _ in client.calls} == {UUID(PROJECT), UUID(OTHER)}


async def test_a_project_that_always_fails_never_hides_the_others(store: OutboxStore) -> None:
    _fill(store, {PROJECT: str(UUID(int=11)), OTHER: str(UUID(int=12))})
    client = _Client(fails={PROJECT})
    for day in range(4):
        await _run(store, client, after=24 * day)
    asked = [str(project) for project, _ in client.calls]
    assert asked == [PROJECT, OTHER, PROJECT, OTHER, PROJECT, OTHER, PROJECT]
    assert "cost:unexplained" in {item["cause"] for item in _anomalies(store, UUID(int=12))}


async def test_a_session_kept_by_an_early_version_is_skipped(store: OutboxStore) -> None:
    studio = UUID(int=11)
    _fill(store, {PROJECT: str(studio)})
    signals = {"harness": "claude-code", "projects": [PROJECT], "buckets": {}}
    store.set_sync_state("usage.session.claude-code.early", {"signals": signals})
    await _run(store, _Client())
    assert _anomalies(store, studio)


async def test_the_daemon_detects_after_a_scan_unless_a_session_is_running(
    store: OutboxStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    found: list[bool] = []

    async def detection(_store: Any, _client: Any, _prices: Any, is_busy: Any) -> None:
        found.append(is_busy())

    sessions: list[object] = []
    reader = SimpleNamespace(sessions=lambda since: sessions)
    for name in ("ClaudeCodeLocalReader", "CodexLocalReader", "OpenCodeLocalReader"):
        monkeypatch.setattr(runtime, name, lambda: reader)
    monkeypatch.setattr(runtime, "run_daily_detection", detection)
    analysed: list[object] = []
    applied: list[object] = []

    async def analyse(analyst: object) -> None:
        analysed.append(analyst)

    async def apply(applier: object) -> None:
        applied.append(applier)

    daemon: Any = SimpleNamespace(
        _analyse=analyse,
        _analysis=None,
        _apply_improvements=apply,
        _application=None,
        _launch_executor=None,
        config=SimpleNamespace(
            usage_scan_enabled=True, usage_scan_lookback_days=7, usage_scan_interval_seconds=60
        ),
        _stop_event=asyncio.Event(),
        _stop_requested=False,
        _usage_roots=lambda: (),
        data_root=tmp_path,
        binding=SimpleNamespace(machine_id=uuid4()),
    )
    client: Any = None
    loop = runtime.DaemonRuntime._build_usage_scan(daemon, store, client)
    assert loop is not None and loop._after_scan is not None
    await loop._after_scan()
    sessions.append(object())
    await loop._after_scan()
    await daemon._analysis
    await daemon._application
    assert len(applied) == 1
    assert found == [False, True]
    assert analysed == [daemon._analyst]  # one at a time: the second scan leaves it alone
