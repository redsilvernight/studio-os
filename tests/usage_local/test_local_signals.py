"""Subagents, forked sessions and local cost signals, on synthetic transcripts."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID

import pytest
from studio_client.errors import TransportError
from studio_client.outbox import OutboxStore, connect
from studio_client.usage.local import ClaudeCodeLocalReader, LocalUsageScanner, WorkspaceRoot
from studio_client.usage.local.base import BilledTokens, UsageEvent, long_path
from studio_client.usage.local.pricing import BUNDLED_PRICE_TABLE
from studio_client.usage.local.signals import (
    exclude_session,
    record_signal,
    refresh_project_studios,
    studio_signals,
)

PROJECT, OTHER = UUID(int=1), UUID(int=2)
TASK, TASK_2 = UUID(int=3), UUID(int=4)
STUDIO, STUDIO_2 = UUID(int=5), UUID(int=6)
SECRET = "phrase privée"
NOW = datetime(2026, 12, 11, tzinfo=UTC)


def _at(minute: int) -> str:
    return f"2026-12-10T10:{minute:02d}:00.000Z"


def _reply(
    name: str, minute: int, cwd: Path, *blocks: dict[str, Any], model: str = "claude-opus-5-6"
) -> dict[str, Any]:
    usage = {
        "input_tokens": 0,
        "output_tokens": 100,
        "cache_read_input_tokens": 1000,
        "cache_creation_input_tokens": 10,
        "cache_creation": {"ephemeral_1h_input_tokens": 10, "ephemeral_5m_input_tokens": 0},
    }
    return {
        "type": "assistant",
        "uuid": f"u-{name}",
        "timestamp": _at(minute),
        "cwd": str(cwd),
        "message": {"id": name, "model": model, "content": list(blocks), "usage": usage},
    }


def _tool(tool_id: str, name: str, **arguments: Any) -> dict[str, Any]:
    return {"type": "tool_use", "id": tool_id, "name": name, "input": arguments}


def _claim(tool_id: str, task: UUID, project: UUID = PROJECT) -> dict[str, Any]:
    return _tool(
        tool_id, "mcp__studio-os__studio_start_work", project_id=str(project), task_id=str(task)
    )


def _user(name: str, minute: int, cwd: Path, content: object, **extra: Any) -> dict[str, Any]:
    message = {"content": content}
    ts = _at(minute)
    return {
        "type": "user", "uuid": name, "timestamp": ts, "cwd": str(cwd), "message": message, **extra
    }  # fmt: skip


def _failed(tool_id: str, text: str) -> list[dict[str, Any]]:
    return [{"type": "tool_result", "tool_use_id": tool_id, "is_error": True, "content": text}]


def _write(path: Path, *docs: dict[str, Any]) -> None:
    target = long_path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("a", encoding="utf-8") as handle:
        handle.writelines(json.dumps(doc) + "\n" for doc in docs)


class Bench:
    def __init__(self, tmp_path: Path) -> None:
        self.now = NOW
        self.root, self.repo, self.other = (tmp_path / n for n in ("claude", "repo", "other"))
        self.store = OutboxStore(connect(tmp_path / "outbox.sqlite3"))
        self.scanner = LocalUsageScanner(
            store=self.store,
            machine_id=UUID(int=9),
            readers=(ClaudeCodeLocalReader(root=self.root),),
            workspace_roots=lambda: (
                WorkspaceRoot(self.repo, PROJECT),
                WorkspaceRoot(self.other, OTHER),
            ),
            price_table=lambda _project: BUNDLED_PRICE_TABLE,
            lookback=timedelta(days=3650),
            clock=lambda: self.now,
        )

    async def scan(self, minutes: int = 10) -> None:
        self.now += timedelta(minutes=minutes)
        await self.scanner.scan()

    def main(self, name: str = "s1") -> Path:
        return self.root / "proj" / f"{name}.jsonl"

    def sub(self, agent: str = "agent-a", name: str = "s1") -> Path:
        return self.root / "proj" / name / "subagents" / f"{agent}.jsonl"

    def sent(self) -> list[dict[str, Any]]:
        rows = self.store.connection.execute(
            "SELECT payload_json FROM pending_mutations ORDER BY rowid"
        )
        return [json.loads(row["payload_json"]) for row in rows]

    def latest(self) -> dict[str | None, int]:
        """Output tokens per task, each entry in its last sent form."""
        tasks: dict[str, str | None] = {}
        last: dict[str, int] = {}
        for item in self.sent():
            tasks.setdefault(item["source_event_id"], item.get("task_id"))
            last[item["source_event_id"]] = item["tokens_out"]["value"]
        totals: dict[str | None, int] = {}
        for key, value in last.items():
            totals[tasks[key]] = totals.get(tasks[key], 0) + value
        return totals

    async def learn(self, **studios: UUID) -> None:
        async def ids() -> list[UUID]:
            return sorted(set(studios.values()))

        async def projects(*, studio_id: UUID) -> list[SimpleNamespace]:
            known = {"project": PROJECT, "other": OTHER}
            return [SimpleNamespace(id=known[n]) for n, s in studios.items() if s == studio_id]

        client: Any = SimpleNamespace(list_studio_ids=ids, list_projects=projects)
        await refresh_project_studios(self.store, client, clock=lambda: NOW)


@pytest.fixture
def bench(tmp_path: Path) -> Bench:
    return Bench(tmp_path)


def test_opus_5_6_and_one_hour_cache_follow_the_public_price_list() -> None:
    million = 10**6
    tokens = BilledTokens(input=million, output=million, cache_read=million, cache_write=million)
    assert BUNDLED_PRICE_TABLE.estimate("claude-opus-5-6", tokens) == Decimal("29.2")
    hour = BilledTokens(cache_write=million, cache_write_1h=million)
    assert BUNDLED_PRICE_TABLE.estimate("claude-opus-5-6", hour) == 8
    assert BUNDLED_PRICE_TABLE.estimate("claude-sonnet-5-6", hour) == 4
    assert hour.total() == million


async def test_subagents_join_the_entry_and_the_task_held_at_that_time(bench: Bench) -> None:
    repo = bench.repo
    _write(
        bench.main(),
        _reply("m1", 1, repo, _claim("t1", TASK)),
        _reply("m2", 9, repo, _claim("t2", TASK_2)),
    )
    # Its own claim is ignored: the work belongs to the session's task.
    _write(bench.sub(), _reply("s1", 5, repo, _claim("t3", UUID(int=8))))
    await bench.scan()
    assert bench.latest() == {str(TASK): 200, str(TASK_2): 100}
    assert len(bench.sent()) == 2
    assert bench.sent()[0]["cost"]["value"] == "0.004560"  # 2 x (100 out, 1000 read, 10 in 1 h)
    await bench.scan()
    assert len(bench.sent()) == 2


async def test_an_entry_is_corrected_at_most_every_five_minutes(bench: Bench) -> None:
    _write(bench.main(), _reply("m1", 1, bench.repo))
    await bench.scan()
    _write(bench.sub(), _reply("s1", 2, bench.repo))
    await bench.scan(minutes=2)
    assert len(bench.sent()) == 1
    _write(bench.main(), _reply("m2", 3, bench.repo))
    await bench.scan(minutes=2)
    assert len(bench.sent()) == 1
    # Nothing new is read here, and what was held back still leaves.
    await bench.scan(minutes=2)
    assert (len(bench.sent()), bench.latest()) == (2, {None: 300})
    await bench.scan()
    assert len(bench.sent()) == 2


async def test_a_forked_session_does_not_count_its_copied_lines_again(bench: Bench) -> None:
    copied = [
        _reply("m1", 1, bench.repo, _tool("t1", "Bash")),
        _user("e1", 2, bench.repo, _failed("t1", "Exit code 1")),
    ]
    _write(bench.main("s1"), *copied)
    await bench.scan()
    _write(bench.main("s2"), *copied, _reply("m2", 3, bench.repo))
    await bench.scan()
    assert bench.latest() == {None: 200}
    await bench.learn(project=STUDIO)
    buckets = [b for s in studio_signals(bench.store, STUDIO) for b in s["buckets"]]
    assert sum(b["calls"] for b in buckets) == 2
    assert [b["errors"] for b in buckets if b["errors"]] == [{"Bash|command_failed": 1}]


async def test_what_an_older_version_recorded_is_not_rewritten(bench: Bench) -> None:
    _write(bench.main(), _reply("m1", 1, bench.repo))
    await bench.scan()
    _write(bench.sub(), _reply("s1", 2, bench.repo))
    (key,) = bench.store.connection.execute(
        "SELECT key FROM sync_state WHERE key LIKE 'usage.session.%'"
    ).fetchone()
    state = bench.store.get_sync_state(key)
    assert state is not None
    del state["signals"], state["claims"], state["reader"]["subagents"]  # type: ignore[attr-defined]
    bench.store.set_sync_state(key, state)
    _write(bench.main(), _reply("m2", 3, bench.repo))
    await bench.scan()
    assert bench.latest() == {None: 200}
    _write(bench.sub(), _reply("s2", 4, bench.repo))
    _write(bench.main(), _reply("m3", 5, bench.repo))
    await bench.scan()
    assert bench.latest() == {None: 400}
    await bench.learn(project=STUDIO)
    assert studio_signals(bench.store, STUDIO) == []


async def test_signals_are_counters_kept_local_without_any_text(bench: Bench) -> None:
    repo, path = bench.repo, str(bench.repo / "privé.txt")
    human = {"origin": {"kind": "human"}}
    _write(
        bench.main(),
        _user("h1", 1, repo, SECRET, **human),
        _user("h2", 1, repo, f"<command-name>/next</command-name> {SECRET}", **human),
        _user("h3", 1, repo, SECRET, origin={"kind": "peer"}),
        _reply("m1", 2, repo, _tool("r1", "Read", file_path=path), _tool("k1", "Skill", skill="x")),
        _reply("m2", 3, repo, _tool("r2", "Read", file_path=path, limit=5)),
        _reply("m3", 4, repo, _tool("r3", "Read", file_path=path)),
        _reply("m4", 5, repo, _tool("w1", "Edit", file_path=path, new_string=SECRET)),
        _reply("m5", 6, repo, _tool("r4", "Read", file_path=path), _tool("b1", SECRET)),
        _user("e1", 7, repo, _failed("b1", f"{SECRET} timed out")),
        _reply("m6", 8, repo, _tool("a1", "Agent", subagent_type="reader", prompt=SECRET)),
    )
    _write(bench.sub(), _reply("s1", 9, repo, _tool("b2", "Bash", command=SECRET)))
    _write(bench.sub(), _user("e2", 10, repo, _failed("b2", "Exit code 2")))
    await bench.scan()
    await bench.learn(project=STUDIO)
    ((session),) = studio_signals(bench.store, STUDIO)
    (usage,) = session.pop("usage")
    assert {key for key, value in usage.items() if isinstance(value, str)} <= {
        *("project_id", "task_id", "model", "provider", "first", "last", "sent_hash", "sent_at")
    }
    assert session == {
        "native_id": "s1",
        "harness": "claude-code",
        "buckets": [
            {
                "project_id": str(PROJECT),
                "task_id": None,
                "day": "2026-12-10",
                "calls": 6,
                "context_sum": 6060,
                "context_max": 1010,
                "models": {"claude-opus-5-6": 7},
                "subagent_calls": 1,
                "errors": {"other|timeout": 1, "Bash|command_failed": 1},
                "skills": {"next": 1, "x": 1},
                "agents": {"reader": 1},
                "rereads": 1,
                "human_messages": 2,
            }
        ],
    }
    stored = "".join(json.dumps(s, ensure_ascii=False) for s in bench.store.sync_states("usage."))
    assert SECRET not in stored
    assert "privé.txt" not in stored
    sent = json.dumps(bench.sent())
    assert not any(word in sent for word in ("rereads", "errors", "skills", "human_messages"))


async def test_a_session_is_kept_only_when_it_belongs_to_one_known_studio(bench: Bench) -> None:
    _write(bench.main("own"), _reply("m1", 1, bench.repo))
    _write(bench.main("both"), _reply("m2", 1, bench.repo), _reply("m3", 2, bench.other))
    # Task of one studio, workspace of another.
    _write(bench.main("crossed"), _reply("m4", 1, bench.other, _claim("t1", TASK)))
    _write(bench.main("nowhere"), _reply("m5", 1, bench.root))
    await bench.scan()
    assert studio_signals(bench.store, STUDIO) == []  # studios still unknown
    await bench.learn(project=STUDIO, other=STUDIO_2)
    assert len(studio_signals(bench.store, STUDIO)) == 1
    assert studio_signals(bench.store, STUDIO_2) == []


async def test_a_copied_line_still_tells_which_studio_was_touched(bench: Bench) -> None:
    copied = [_reply("m1", 1, bench.other), _reply("m2", 2, bench.repo)]
    _write(bench.main("s1"), *copied)
    _write(bench.main("s2"), *copied, _reply("m3", 3, bench.repo))
    await bench.scan()
    await bench.learn(project=STUDIO, other=STUDIO_2)
    assert studio_signals(bench.store, STUDIO) == []


async def test_a_claim_alone_tells_which_studio_was_touched(bench: Bench) -> None:
    foreign = _claim("t1", TASK, OTHER)
    _write(bench.main("s1"), _reply("m1", 1, bench.repo))
    _write(bench.sub(), _reply("a1", 2, bench.repo, foreign))
    # The claim comes on a second line of a response already counted.
    _write(bench.main("s2"), _reply("m2", 1, bench.repo), _reply("m2", 1, bench.repo, foreign))
    await bench.scan()
    await bench.learn(project=STUDIO, other=STUDIO_2)
    assert studio_signals(bench.store, STUDIO) == []
    assert bench.latest() == {None: 300}


async def test_a_clock_set_back_does_not_hold_a_correction(bench: Bench) -> None:
    _write(bench.main(), _reply("m1", 1, bench.repo))
    await bench.scan()
    _write(bench.main(), _reply("m2", 2, bench.repo))
    await bench.scan(minutes=-60)
    assert bench.latest() == {None: 200}


@pytest.mark.parametrize("harness", ["codex", "opencode"])
def test_a_harness_that_cannot_honour_the_exclusion_refuses_it(bench: Bench, harness: str) -> None:
    with pytest.raises(ValueError, match=harness):
        exclude_session(bench.store, harness, "s1")


async def test_an_excluded_session_reaches_neither_ledger_nor_signals(bench: Bench) -> None:
    exclude_session(bench.store, "claude-code", "s1")
    _write(bench.main(), _reply("m1", 1, bench.repo))
    _write(bench.sub(), _reply("s1", 2, bench.repo))
    await bench.scan()
    await bench.learn(project=STUDIO)
    assert (bench.sent(), studio_signals(bench.store, STUDIO)) == ([], [])


async def test_truncated_line_waits_and_long_paths_are_read(bench: Bench) -> None:
    deep = bench.sub("/".join(["d" * 60] * 4) + "/agent-deep")
    assert len(str(deep)) > 260
    _write(deep, _reply("s1", 2, bench.repo))
    _write(bench.main(), _reply("m1", 1, bench.repo))
    half = json.dumps(_reply("m2", 3, bench.repo))
    with bench.main().open("a", encoding="utf-8") as handle:
        handle.write(half[:50])
    await bench.scan()
    assert bench.latest() == {None: 200}
    with bench.main().open("a", encoding="utf-8") as handle:
        handle.write(half[50:] + "\n")
    await bench.scan()
    assert bench.latest() == {None: 300}


def test_a_harness_without_causes_stays_unknown() -> None:
    buckets: dict[str, Any] = {}
    event = UsageEvent(ts=NOW, model=None, provider=None, tokens=BilledTokens(output=1))
    record_signal(buckets, PROJECT, None, event, friction=False)
    (bucket,) = buckets.values()
    names = ("errors", "skills", "agents", "rereads", "human_messages", "subagent_calls")
    assert [bucket[name] for name in (*names, "context_sum", "context_max")] == [None] * 8


async def test_project_studios_are_asked_once_a_day_even_after_a_failure(bench: Bench) -> None:
    asked = 0

    async def down() -> list[UUID]:
        nonlocal asked
        asked += 1
        raise TransportError("down")

    client: Any = SimpleNamespace(list_studio_ids=down)
    for hours in (0, 1, 23, 25):
        now = NOW + timedelta(hours=hours)
        await refresh_project_studios(bench.store, client, clock=lambda now=now: now)
    assert asked == 2
