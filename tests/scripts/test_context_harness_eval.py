"""Scoring and call routing of the P02 context harness (no network)."""

import asyncio
import os
from pathlib import Path

import pytest

from scripts.context_harness_eval import (
    BENCH_SECTIONS,
    DATASET_RELATIVE_PATH,
    DEFAULT_BENCH_DATABASE_URL,
    build_bench_metrics,
    build_metrics,
    expected_sets,
    load_dataset,
    local_database_url,
    render,
    render_bench,
    returned_sets,
    run_bench,
    score,
    score_bench,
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


@pytest.mark.parametrize("name", ["context_layers_scenarios", "context_holdout_scenarios"])
def test_other_datasets_name_known_items(name: str) -> None:
    bench = load_dataset(ROOT / f"tests/eval/{name}.json")["bench"]
    ids = [s["id"] for s in bench["scenarios"]]
    assert len(set(ids)) == len(ids)
    for scenario in bench["scenarios"]:
        project = next(p for p in bench["projects"] if p["key"] == scenario["project"])
        tasks = {t["key"] for t in project["tasks"]}
        known = {
            section: {d["key"] for d in [*bench["studio"].get(section, []), *project[section]]}
            for section in ("rules", "skills", "decisions", "notes")
        }
        known["related_tasks"] = tasks
        known["ai_work"] = {w["key"] for w in project["ai_work"]}
        roadmaps = [*filter(None, [project.get("roadmap")]), *project.get("more_roadmaps", [])]
        known["roadmap"] = {r["key"] for r in roadmaps}
        assert scenario["task"] is None or scenario["task"] in tasks
        for wanted in (scenario["expected"], scenario["forbidden"]):
            for section, keys in wanted.items():
                assert set(keys) <= known[section], (scenario["id"], section)


def test_bench_dataset_is_consistent() -> None:
    bench = load_dataset(ROOT / DATASET_RELATIVE_PATH)["bench"]
    scenarios = bench["scenarios"]
    assert len(scenarios) >= 20
    assert len({s["id"] for s in scenarios}) == len(scenarios)
    assert sum(s["project"] == "cantine" for s in scenarios) >= 5  # the game project

    projects = {p["key"]: p for p in bench["projects"]}
    studio = bench["studio"]

    def keys_of(project: dict[str, object], section: str) -> set[str]:
        if section == "roadmap":
            return {project["roadmap"]["key"]} if project.get("roadmap") else set()
        name = "tasks" if section == "related_tasks" else section
        shared = studio.get(name, []) if section in ("rules", "skills", "notes") else []
        return {item["key"] for item in [*project.get(name, []), *shared]}

    for s in scenarios:
        own = projects[s["project"]]
        assert s["task"] in {None, *keys_of(own, "related_tasks")}, s["id"]
        assert s["objective"] or s["task"], s["id"]
        for kind in ("expected", "forbidden"):
            assert any(s[kind].values()), (s["id"], kind)
            assert set(s[kind]) <= set(BENCH_SECTIONS), (s["id"], kind)
        for section in BENCH_SECTIONS:
            expected = set(s["expected"].get(section, []))
            forbidden = set(s["forbidden"].get(section, []))
            assert not expected & forbidden, (s["id"], section)
            assert expected <= keys_of(own, section), (s["id"], section)
            known = set().union(*(keys_of(p, section) for p in projects.values()))
            assert forbidden <= known, (s["id"], section)


def test_bench_score_reports_precision_recall_forbidden_and_size() -> None:
    scenario = {
        "expected": {"decisions": ["a", "b"]},
        "forbidden": {"decisions": ["x"], "notes": ["y"]},
    }
    result = score_bench(scenario, {"decisions": {"a", "x"}}, {"decisions": 120})
    assert result["missing"] == {"decisions": ["b"]}
    assert result["forbidden_hits"] == {"decisions": ["x"]}
    entry = {
        "id": "b",
        "project": "p",
        "tags": [],
        "response_chars": 500,
        "budget_chars": 40,
        **result,
    }
    metrics = build_bench_metrics([entry])
    decisions = metrics["by_section"]["decisions"]
    assert (decisions["precision"], decisions["recall"], decisions["chars"]) == (0.5, 0.5, 120)
    assert metrics["global"]["forbidden_returned"] == 1
    assert metrics["global"]["forbidden"] == 2
    assert "GLOBAL" in render_bench(metrics)


def test_bench_refuses_a_remote_database() -> None:
    with pytest.raises(ValueError, match="non locale"):
        local_database_url("postgresql+asyncpg://u:p@db.example.com:5432/studio")
    assert "127.0.0.1" in local_database_url("postgresql+asyncpg://u:p@localhost/studio")


@pytest.mark.parametrize("query", ["host=db.example.com", "ssl=disable", "port=6543"])
def test_bench_refuses_a_database_url_with_parameters(query: str) -> None:
    with pytest.raises(ValueError, match="paramètres interdits"):
        local_database_url(f"postgresql+asyncpg://u:p@127.0.0.1:5432/studio?{query}")


@pytest.mark.infra("postgres")
def test_bench_replays_every_scenario_identically() -> None:
    data = load_dataset(ROOT / DATASET_RELATIVE_PATH)
    url = os.environ.get("STUDIO_TEST_DATABASE_URL", DEFAULT_BENCH_DATABASE_URL)
    first = asyncio.run(run_bench(data, url))
    assert [r["id"] for r in first] == [s["id"] for s in data["bench"]["scenarios"]]
    # Same state, same answer: the versioned baseline can be compared to a later run.
    assert asyncio.run(run_bench(data, url)) == first
