"""Comptage, déduplication et couverture de la référence P00, sur transcripts
synthétiques, sans réseau ni transcript réel."""

from __future__ import annotations

import json
from datetime import date
from typing import Any

from studio_client.usage.local.pricing import BUNDLED_PRICE_TABLE

from scripts import improvement_baseline as ib

SINCE, UNTIL = date(2026, 12, 2), date(2027, 1, 1)
SECRET = "texte privé de la conversation"


def _reply(message_id: str, ts: str, output: int = 10, **extra: Any) -> dict[str, Any]:
    message = {
        "id": message_id,
        "model": "claude-sonnet-5-5",
        "content": extra.pop("content", []),
        "usage": {"input_tokens": 5, "cache_read_input_tokens": 100, "output_tokens": output},
    }
    return {"type": "assistant", "timestamp": ts, "message": message, **extra}


def _error(tool_id: str, text: str) -> dict[str, Any]:
    block = {"type": "tool_result", "tool_use_id": tool_id, "is_error": True, "content": text}
    return {
        "type": "user",
        "timestamp": "2026-12-10T10:00:00Z",
        "message": {"content": [block]},
    }


def _read(docs: list[dict[str, Any]], name: str = "s1", subagent: bool = False) -> ib.Transcript:
    return ib.read_transcript(docs, name, subagent, SINCE, UNTIL)


def _entry(native: str, tokens: int, task_id: str | None, cost: float | None) -> dict[str, Any]:
    return {
        "source_event_id": f"session.{ib.COLLECTOR}.{native}.abc.20261210",
        "tokens_in": {"value": tokens},
        "tokens_out": {"value": 0},
        "tokens_cached": {"value": None},
        "task_id": task_id,
        "cost": {"value": cost, "currency": "USD" if cost is not None else None},
        "pricing": None,
    }


def test_message_counts_once_in_its_last_form_and_window_is_enforced() -> None:
    item = _read(
        [
            _reply("old", "2026-12-01T23:59:59Z"),
            _reply("m1", "2026-12-10T10:00:00Z", output=1),
            _reply("m1", "2026-12-10T10:00:01Z", output=40),
            _reply("next", "2027-01-01T00:00:00Z"),
        ]
    )
    assert list(item.calls) == ["m1"]
    assert item.calls["m1"].tokens.output == 40
    assert item.first_output == {"m1": 1}
    assert item.calls["m1"].context == 105


def test_replayed_history_belongs_to_the_oldest_transcript() -> None:
    source = _read([_reply("a", "2026-12-10T10:00:00Z"), _reply("b", "2026-12-10T10:01:00Z")], "z")
    fork = _read([_reply("b", "2026-12-10T10:01:00Z"), _reply("c", "2026-12-11T10:00:00Z")], "a")
    assert ib.drop_replayed([fork, source]) == 1
    assert list(source.calls) == ["a", "b"]
    assert list(fork.calls) == ["c"]


def test_errors_are_reduced_to_closed_causes_counted_once() -> None:
    hook = "The classifier gave no verdict for Bash: a hook changed this call's input"
    item = _read(
        [
            _reply("m", "2026-12-10T10:00:00Z"),
            _error("t1", hook),
            _error("t1", hook),
            _error("t2", f"Exit code 3 {SECRET}"),
            _error("t3", SECRET),
        ]
    )
    assert item.errors == {"auto_mode_hook_changed_call": 1, "command_failed": 1, "other": 1}


def test_unknown_model_is_reported_not_priced_at_zero() -> None:
    item = _read([_reply("m", "2026-12-10T10:00:00Z")])
    item.calls["m"].model = "modele-inconnu"
    assert ib.cost_of(item.calls.values(), BUNDLED_PRICE_TABLE) == (0, 1)


def test_coverage_separates_present_absent_and_unattributed() -> None:
    sessions = [_read([_reply("m" + n, "2026-12-10T10:00:00Z")], n) for n in ("s1", "s2", "s3")]
    ledger = [_entry("s1", 115, "task", 1.0), _entry("s2", 50, None, 2.0)]
    result = ib.coverage(sessions, ledger)
    assert (result["present"], result["absent"], result["present_without_task"]) == (2, 1, 1)
    assert result["sessions_within_5pct"] == 1
    assert result["recorded_cost"] == 3.0
    assert result["recorded_cost_without_task"] == 2.0


def test_task_cost_counts_entries_without_price_apart() -> None:
    rows = [_entry("s", 1, t, c) for t, c in (("a", 1.0), ("b", 1.0), ("c", 5.0), ("d", None))]
    result = ib.task_costs(rows)
    assert (result["tasks"], result["median"], result["over_2x_median"]) == (3, 1.0, 1)
    assert result["excess_over_2x_median"] == 3.0
    assert result["entries_without_cost"] == 1


def test_report_never_carries_conversation_text() -> None:
    docs = [
        _reply("m", "2026-12-10T10:00:00Z", content=[{"type": "text", "text": SECRET}], cwd=SECRET),
        _error("t", SECRET),
    ]
    report = ib.build_report([_read(docs, SECRET)], BUNDLED_PRICE_TABLE, [])
    assert SECRET not in json.dumps(report, ensure_ascii=False)
