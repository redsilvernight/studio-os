"""Scoring and call routing of the P02 context harness (no network)."""

from pathlib import Path

from scripts.context_harness_eval import (
    DATASET_RELATIVE_PATH,
    build_metrics,
    expected_sets,
    load_dataset,
    render,
    returned_sets,
    score,
    tool_call,
)

ROOT = Path(__file__).resolve().parents[2]
ROADMAP = "7d61686d-be8d-487a-9c29-bab4bce82959"
TASK = "219cdf51-b73c-4939-ba33-51a9569dbc9f"


def _scenario(**expected: object) -> dict[str, object]:
    base = {"rules": [], "skills": [], "decisions": [], "notes": [], "roadmap": None}
    return {"id": "x", "mode": "prepare_context", "expected": {**base, **expected}}


def test_score_counts_hits_extras_and_ignores_always_injected_rules() -> None:
    scenario = _scenario(
        rules=["testing"],
        decisions=["DEC-0001", "DEC-0002"],
        notes=["pitfalls/port-occupe"],
        roadmap=ROADMAP,
    )
    context = {
        "rules": [{"stable_key": "core"}, {"stable_key": "testing"}],
        "decisions": [{"readable_id": "DEC-0001"}, {"readable_id": "DEC-0009"}],
        "notes": [{"slug": "port-occupe", "readable_id": "N-1"}],
        "roadmap": {"roadmap_id": ROADMAP},
    }
    result = score(expected_sets(scenario), returned_sets(context, []))
    counts = result["counts"]
    assert counts["rules"] == {"tp": 1, "returned": 1, "expected": 1}
    assert counts["decisions"] == {"tp": 1, "returned": 2, "expected": 2}
    assert counts["notes"] == {"tp": 1, "returned": 1, "expected": 1}
    assert counts["roadmap"] == {"tp": 1, "returned": 1, "expected": 1}
    assert result["missing"] == {"decisions": ["DEC-0002"]}
    assert result["extra"] == {"decisions": ["DEC-0009"]}


def test_metrics_are_micro_averaged_and_undefined_ratios_stay_none() -> None:
    hit = score(
        expected_sets(_scenario(decisions=["DEC-0001"])),
        returned_sets(
            {"decisions": [{"readable_id": "DEC-0001"}, {"readable_id": "DEC-0002"}]}, []
        ),
    )
    empty = score(expected_sets(_scenario(rules=["testing"])), returned_sets({}, []))
    metrics = build_metrics(
        [
            {"id": "a", "mode": "prepare_context", **hit},
            {"id": "b", "mode": "prepare_context", **empty},
        ]
    )
    a, b = metrics["scenarios"]
    assert (a["precision"], a["recall"]) == (0.5, 1.0)
    assert (b["precision"], b["recall"]) == (None, 0.0)
    assert metrics["global"] == {
        "tp": 1,
        "returned": 2,
        "expected": 2,
        "precision": 0.5,
        "recall": 0.5,
    }
    assert "GLOBAL" in render(metrics)


def test_candidates_are_scored_by_task_id() -> None:
    scenario = _scenario(candidate_task_ids=[TASK])
    returned = returned_sets({}, [{"task_id": TASK}, {"task_id": "other"}])
    assert score(expected_sets(scenario), returned)["counts"]["candidates"] == {
        "tp": 1,
        "returned": 2,
        "expected": 1,
    }


def test_every_dataset_scenario_is_routed_to_a_read_only_call() -> None:
    data = load_dataset(ROOT / DATASET_RELATIVE_PATH)
    for s in data["scenarios"]:
        name, args = tool_call(s, data["project_id"], "agent", data["selection"])
        if s["mode"] == "start_work_without_task":
            # start_work claims and opens a session only when given a task_id.
            assert name == "studio_start_work" and "task_id" not in args, s["id"]
        else:
            assert name == "studio_prepare_context", s["id"]
            assert args.get("task_id") == s["task_id"], s["id"]
