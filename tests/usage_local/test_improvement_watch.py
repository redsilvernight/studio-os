"""Before and after an applied suggestion, on made-up sessions."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import UUID

from studio_client.errors import StudioApiError
from studio_client.outbox import OutboxStore, connect
from studio_client.usage.local import improvement_watch as watch
from studio_client.usage.local import signals
from studio_client.usage.local.improvement_account import open_account
from studio_client.usage.local.pricing import BUNDLED_PRICE_TABLE
from studio_contracts.improvements import (
    Improvement,
    ImprovementMeasure,
    ImprovementState,
)

from tests.usage_local.test_improvement_detector import HOOK, PROJECT, _session

NOW = datetime(2027, 1, 31, 12, tzinfo=UTC)
APPLIED = NOW - timedelta(days=30)
STUDIO = str(UUID(int=9))


def _row(cause: str, **fields: Any) -> Improvement:
    return Improvement.model_validate(
        {
            "id": UUID(int=7),
            "version": 3,
            "created_at": APPLIED,
            "updated_at": APPLIED,
            "state_changed_at": APPLIED,
            "scope": "user",
            "state": "applied",
            "applied_at": APPLIED,
            "measure_due": True,
            "action": "create_definition",
            "cause": cause,
            "title": "t",
            "summary": "s",
            "risk": "low",
            **fields,
        }
    )


def _days(start: datetime, count: int) -> list[str]:
    return [(start + timedelta(days=1 + n % 28)).date().isoformat() for n in range(count)]


def _measure(row: Improvement, sessions: list[dict[str, Any]]) -> ImprovementMeasure:
    tasks = {item["task_id"] for session in sessions for item in session["usage"]}
    profiles = {task: ("code", "medium") for task in tasks if task}
    told = watch.measure(row, sessions, profiles, BUNDLED_PRICE_TABLE, NOW)
    assert told is not None
    return told


def _bursts(after: list[int], before: tuple[int, ...] = (3, 4, 5)) -> list[dict[str, Any]]:
    start = APPLIED - timedelta(days=30)
    return [
        *(
            _session(None, errors={HOOK: before[n % len(before)]}, day=day)
            for n, day in enumerate(_days(start, 20))
        ),
        *(
            _session(None, errors={HOOK: after[n % len(after)]}, day=day)
            for n, day in enumerate(_days(APPLIED, 20))
        ),
    ]


def test_fewer_errors_are_a_gain_and_more_a_degradation() -> None:
    row = _row(f"error:{HOOK}")
    better = _measure(row, _bursts([0, 0, 1]))
    assert better.cause is not None and better.cause.high < 0
    assert (better.cause.before, better.cause.after) == (20, 20)
    assert better.gain_usd_30d is not None and better.gain_usd_30d > 0
    assert better.same_model
    # No more than the least favourable end of the interval allows.
    unsure = _measure(row, _bursts([2, 2, 3], before=(3, 4, 6)))
    assert unsure.cause is not None and -0.3 < unsure.cause.high < 0
    assert (unsure.gain_usd_30d or 0) < (better.gain_usd_30d or 0) / 2

    worse = _measure(row, _bursts([8, 9, 10]))
    assert worse.cause is not None and worse.cause.low > 0.1 and worse.gain_usd_30d is None


def test_noise_proves_nothing() -> None:
    told = _measure(_row(f"error:{HOOK}"), _bursts([2, 4, 6]))
    assert told.cause is not None and told.cause.low < 0 < told.cause.high
    # One session that repeats an error forty times is not forty errors.
    burst = _measure(_row(f"error:{HOOK}"), _bursts([0] * 19 + [60], before=(0, 0, 1)))
    assert burst.cause is not None and burst.cause.low < 0.1


def _tasks_of(before: int, after: int) -> list[dict[str, Any]]:
    start = APPLIED - timedelta(days=30)
    return [
        _session(f"{side}{n}", output=output + 2_000 * (n % 5), day=day)
        for side, output, origin in (("b", before, start), ("a", after, APPLIED))
        for n, day in enumerate(_days(origin, 12))
    ]


def test_costs_compare_finished_tasks_of_the_same_kind() -> None:
    row = _row("cost:many_calls")
    better = _measure(row, _tasks_of(80_000, 40_000))
    assert better.cause is None and better.cost is not None
    assert (better.cost.before, better.cost.after) == (12, 12)
    assert better.cost.high < 0 and better.gain_usd_30d is not None
    worse = _measure(row, _tasks_of(40_000, 80_000))
    assert worse.cost is not None and worse.cost.low > 0.1 and worse.gain_usd_30d is None
    same = _measure(row, _tasks_of(40_000, 40_500))
    assert same.cost is not None and same.cost.low < 0 < same.cost.high
    assert same.gain_usd_30d is None


def test_tasks_without_a_match_add_no_gain() -> None:
    row = _row("cost:many_calls")
    sessions = _tasks_of(80_000, 40_000)
    alone = [_session(f"big{n}", output=4_000_000, day=_days(APPLIED, 5)[n]) for n in range(5)]
    every = [*sessions, *alone]
    profiles = {
        item["task_id"]: ("code", "large" if item["task_id"].startswith("big") else "medium")
        for session in every
        for item in session["usage"]
    }
    told = watch.measure(row, every, profiles, BUNDLED_PRICE_TABLE, NOW)
    assert told is not None and told.gain_usd_30d == _measure(row, sessions).gain_usd_30d


def test_what_crosses_the_application_is_on_neither_side() -> None:
    sessions = _tasks_of(80_000, 40_000)
    sessions.append(_session("b0", day=_days(APPLIED, 1)[0]))  # taken up again since
    sessions.append(_session("late", day=APPLIED.date().isoformat()))
    other = _session("elsewhere", day=_days(APPLIED, 1)[0], project=str(UUID(int=2)))
    told = _measure(_row("cost:many_calls"), sessions)
    assert told.cost is not None and (told.cost.before, told.cost.after) == (11, 12)
    row = _row("cost:many_calls", scope="project", project_id=PROJECT)
    told = _measure(row, [*_tasks_of(80_000, 40_000), other])
    assert told.cost is not None and told.cost.after == 12


def test_another_main_model_is_told() -> None:
    sessions = _bursts([0])
    for session in sessions[20:]:
        session["buckets"][0]["models"] = {"claude-sonnet-5-6": 20}
    assert not _measure(_row(f"error:{HOOK}"), sessions).same_model


class _Server:
    def __init__(self, row: Improvement, error: StudioApiError | None = None) -> None:
        self.row, self.error = row, error
        self.calls: list[str] = []

    def for_studio(self, studio_id: UUID) -> _Server:
        return self

    async def list_improvements(self, state: ImprovementState) -> list[Improvement]:
        self.calls.append("list")
        return [self.row] if self.row.state is state else []

    async def get_improvement(self, row_id: UUID) -> Improvement:
        self.calls.append("get")
        return self.row

    async def measure_improvement(self, row_id: UUID, told: ImprovementMeasure) -> Improvement:
        self.calls.append("measure")
        self.row = self.row.model_copy(
            update={
                "state": ImprovementState.CONFIRMED,
                "measured_gain_usd_30d": Decimal("3.10"),
            }
        )
        if self.error is not None:
            raise self.error
        return self.row


def _watch(
    folder: Path, server: _Server, causes: Mapping[str, Any], now: datetime = NOW
) -> Decimal:
    store = OutboxStore(connect(folder / "outbox.db"))
    store.set_sync_state(signals._STUDIOS_KEY, {"projects": {PROJECT: STUDIO}})
    store.connection.commit()
    asyncio.run(
        watch.watch_applied(
            store,
            server,  # type: ignore[arg-type]
            BUNDLED_PRICE_TABLE,
            folder,
            lambda _: causes,
            clock=lambda: now,
        )
    )
    store.connection.close()
    with open_account(folder) as account:
        found = [str(item) for item in account.sync_states("")]
    return Decimal(sum("3.10" in item for item in found))


def test_only_who_found_the_cause_measures_it_once_a_day(tmp_path: Path) -> None:
    server = _Server(_row("cost:many_calls"))
    _watch(tmp_path, server, {})
    assert server.calls == []
    _watch(tmp_path, server, {"another": {}})
    assert server.calls == ["list"]
    _watch(tmp_path, server, {"cost:many_calls": {}}, NOW + timedelta(hours=23))
    assert server.calls == ["list"]
    assert _watch(tmp_path, server, {"cost:many_calls": {}}, NOW + timedelta(hours=25)) == 1
    assert server.calls == ["list", "list", "measure"]


def test_a_lost_answer_still_counts_the_gain(tmp_path: Path) -> None:
    lost = StudioApiError(status_code=503, error_code="unavailable", message="")
    server = _Server(_row("cost:many_calls"), lost)
    causes: dict[str, Any] = {"cost:many_calls": {}}
    assert _watch(tmp_path, server, causes) == 0
    assert _watch(tmp_path, server, causes, NOW + timedelta(days=1)) == 1
    _watch(tmp_path, server, causes, NOW + timedelta(days=2))
    assert server.calls == ["list", "measure", "list", "get", "list"]


def test_a_suggestion_out_of_reach_never_stops_the_others(tmp_path: Path) -> None:
    lost = StudioApiError(status_code=503, error_code="unavailable", message="")
    server = _Server(_row("cost:many_calls"), lost)
    causes: dict[str, Any] = {"cost:many_calls": {}}
    _watch(tmp_path, server, causes)
    server.row = _row("cost:many_calls", id=UUID(int=8))

    async def gone(row_id: UUID) -> Improvement:
        raise StudioApiError(status_code=404, error_code="not_found", message="")

    server.error, server.calls = None, []
    server.get_improvement = gone  # type: ignore[method-assign]
    assert _watch(tmp_path, server, causes, NOW + timedelta(days=1)) == 1
    assert server.calls == ["list", "measure"]


def test_the_gain_another_workstation_measured_is_not_counted_here(tmp_path: Path) -> None:
    server = _Server(_row("cost:many_calls"))
    causes: dict[str, Any] = {"cost:many_calls": {}}

    async def no_verdict(row_id: UUID, told: ImprovementMeasure) -> Improvement:
        server.row = server.row.model_copy(update={"measure_due": False})
        return server.row

    server.measure_improvement = no_verdict  # type: ignore[method-assign]
    _watch(tmp_path, server, causes)
    server.row = server.row.model_copy(
        update={"state": ImprovementState.CONFIRMED, "measured_gain_usd_30d": Decimal("3.10")}
    )
    assert _watch(tmp_path, server, causes, NOW + timedelta(days=1)) == 0
    assert server.calls == ["list", "list"]
