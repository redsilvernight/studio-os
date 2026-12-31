"""Computation of the S7 embeddings bench: percentiles, rank fusion, selection."""

import json
from pathlib import Path

import pytest

from scripts.embeddings_bench import CONTROL, TUNING, _tune, percentile, rrf, select, sign_test


def test_percentile_interpolates_between_ranks() -> None:
    assert percentile([10.0, 30.0, 20.0], 50) == 20.0
    assert percentile([float(i) for i in range(1, 101)], 95) == pytest.approx(95.05)
    assert percentile([7.0], 95) == 7.0


def test_rrf_rewards_items_found_by_both_rankings() -> None:
    fused = rrf(["a", "b"], ["b", "c"], k=1)
    assert sorted(fused, key=lambda item: -fused[item]) == ["b", "a", "c"]
    assert fused["b"] == pytest.approx(1 / 3 + 1 / 2)


def test_select_applies_floor_and_margin_and_keeps_lexical_in_hybrid() -> None:
    similarity = {"near": 0.9, "close": 0.85, "far": 0.6, "word": 0.1}
    assert set(select(["word"], similarity, 0.5, 0.1, "dense")) == {"near", "close"}
    assert set(select(["word"], similarity, 0.5, 0.1, "hybrid")) == {"near", "close", "word"}


def test_tune_rejects_forbidden_and_lost_items_before_comparing_the_balance() -> None:
    def scores(tp: int, returned: int, forbidden: int = 0) -> dict[str, dict[str, int]]:
        return {"global": {"tp": tp, "returned": returned, "forbidden_returned": forbidden}}

    runs = {
        name: {
            ("lexical", 0.0, 1.0): scores(10, 12),
            ("hybrid", 0.4, 0.1): scores(20, 20, forbidden=1),
            ("hybrid", 0.5, 0.1): scores(9, 9),
            ("hybrid", 0.6, 0.1): scores(12, 18),
            ("hybrid", 0.7, 0.1): scores(11, 13),
            ("dense", 0.5, 0.1): scores(20, 20),
        }
        for name in TUNING
    }
    assert _tune(runs, "hybrid") == ("hybrid", 0.7, 0.1)


def test_sign_test() -> None:
    assert sign_test(0, 0) == 1.0
    assert sign_test(3, 3) == 1.0
    assert sign_test(6, 0) == pytest.approx(0.03125)


def test_tune_weight_accepts_more_noise_and_a_tie_keeps_the_first_setting() -> None:
    def scores(tp: int, returned: int) -> dict[str, dict[str, int]]:
        return {"global": {"tp": tp, "returned": returned, "forbidden_returned": 0}}

    runs = {
        name: {
            ("lexical", 0.0, 1.0): scores(10, 12),
            ("hybrid", 0.9, 0.01): scores(11, 13),
            ("hybrid", 0.8, 0.01): scores(14, 22),
            ("hybrid", 0.7, 0.01): scores(15, 26),
        }
        for name in TUNING
    }
    assert _tune(runs, "hybrid") == ("hybrid", 0.9, 0.01)
    assert _tune(runs, "hybrid", weight=4) == ("hybrid", 0.8, 0.01)


def test_s8_control_set_keeps_the_size_of_the_holdout_and_known_keys() -> None:
    root = Path(__file__).parents[2] / "tests/eval"
    bench = json.loads((root / f"{CONTROL}.json").read_text(encoding="utf-8"))["bench"]
    project = bench["projects"][0]
    known = {
        item["key"]
        for part in (bench["studio"], project)
        for rows in part.values()
        if isinstance(rows, list)
        for item in rows
    }
    named = [
        key
        for s in bench["scenarios"]
        for field in ("expected", "forbidden")
        for keys in s[field].values()
        for key in keys
    ]
    assert set(named) <= known
    assert sum(len(k) for s in bench["scenarios"] for k in s["expected"].values()) == 30
