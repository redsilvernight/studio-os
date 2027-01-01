"""Comptage, déduplication et couverture de la référence P00, sur transcripts
synthétiques, sans réseau ni transcript réel."""

from __future__ import annotations

import json
from datetime import date
from typing import Any

import pytest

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


def _entry(
    native: str, tokens: int, task_id: str | None, model: str = "claude-sonnet-5-6"
) -> dict[str, Any]:
    return {
        "source_event_id": f"session.{ib.COLLECTOR}.{native}.abc.20261210",
        "tokens_in": {"value": tokens},
        "tokens_out": {"value": 0},
        "tokens_cached": {"value": None},
        "task_id": task_id,
        "cost": {"value": 1.5, "currency": "USD"},
        "provenance": {"model": model},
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
    assert ib.cost_of(item.calls.values(), ib.BUNDLED_PRICE_TABLE) == (0, 1)


def test_coverage_separates_present_absent_and_unattributed() -> None:
    sessions = [_read([_reply("m" + n, "2026-12-10T10:00:00Z")], n) for n in ("s1", "s2", "s3")]
    ledger = [_entry("s1", 115, "task"), _entry("s2", 50, None)]
    result = ib.coverage(sessions, ledger, ib.BUNDLED_PRICE_TABLE)
    assert (result["present"], result["absent"], result["present_without_task"]) == (2, 1, 1)
    assert result["sessions_within_5pct"] == 1
    assert result["absent_cost"] == 0.0
    assert result["recorded_to_local_ratio_min_max"] == [0.43, 1.0]
    assert result["recorded_cost"] == 3.0
    assert result["repriced_cost"] == 0.0


def test_task_cost_uses_public_rates_and_counts_unknown_models_apart() -> None:
    # Sonnet 5.6 : 1 M de tokens écrits pour une heure = 2 x 2 USD.
    rows = [_entry("s", n, t) for t, n in (("a", 10**6), ("b", 10**6), ("c", 5 * 10**6))]
    result = ib.task_costs([*rows, _entry("s", 1, "d", "inconnu")], ib.BUNDLED_PRICE_TABLE)
    assert (result["tasks"], result["median"], result["over_2x_median"]) == (3, 4.0, 1)
    assert result["excess_over_2x_median"] == 12.0
    assert result["entries_without_cost"] == 1


def test_opus_5_6_has_its_own_rate_and_hour_writes_cost_twice_the_input() -> None:
    docs = [_reply("m", "2026-12-10T10:00:00Z", output=0)]
    docs[0]["message"]["model"] = "claude-opus-5-6"
    docs[0]["message"]["usage"] = {
        "cache_creation_input_tokens": 10**6,
        "cache_read_input_tokens": 10**6,
        "cache_creation": {"ephemeral_1h_input_tokens": 10**6},
    }
    cost, unknown = ib.cost_of(_read(docs).calls.values(), ib.BUNDLED_PRICE_TABLE)
    assert (float(cost), unknown) == (8.2, 0)


def test_report_never_carries_conversation_text() -> None:
    docs = [
        _reply("m", "2026-12-10T10:00:00Z", content=[{"type": "text", "text": SECRET}], cwd=SECRET),
        _error("t", SECRET),
    ]
    report = ib.build_report([_read(docs, SECRET)], ib.BUNDLED_PRICE_TABLE, [])
    assert SECRET not in json.dumps(report, ensure_ascii=False)


@pytest.mark.parametrize("raw", ["", "  ", "abc\ndef", "abc\x00", "é"])
def test_malformed_token_is_refused_without_being_shown(raw: str) -> None:
    with pytest.raises(SystemExit) as caught:
        ib.clean_token(raw)
    assert "abc" not in str(caught.value)


def test_trailing_newline_of_a_stored_token_is_removed() -> None:
    assert ib.clean_token("abc\n") == "abc"
