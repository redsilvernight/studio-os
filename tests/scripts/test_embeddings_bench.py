"""Computation of the S7 embeddings bench: percentiles, rank fusion, selection."""

import pytest

from scripts.embeddings_bench import percentile, rrf, select, sign_test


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


def test_sign_test() -> None:
    assert sign_test(0, 0) == 1.0
    assert sign_test(3, 3) == 1.0
    assert sign_test(6, 0) == pytest.approx(0.03125)
