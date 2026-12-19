"""Structure check for the versioned context scenario set (P02-scenarios)."""

import json
import re
from pathlib import Path

DATASET = Path(__file__).resolve().parents[1] / "eval" / "context_scenarios.json"
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
DEC = re.compile(r"^DEC-\d{4}$")
EXPECTED_KEYS = {"rules", "skills", "decisions", "notes", "roadmap"}
ALWAYS_INJECTED = {"core", "studio-protocol"}


def _load() -> dict:
    return json.loads(DATASET.read_text(encoding="utf-8"))


def test_context_scenarios_structure() -> None:
    data = _load()
    assert data["format"] == "studio.eval.context-scenarios/v1"
    scenarios = data["scenarios"]
    assert len(scenarios) >= 15
    ids = {s["id"] for s in scenarios}
    assert len(ids) == len(scenarios)

    for s in scenarios:
        assert s["mode"] in data["modes"], s["id"]
        assert s["objective"].strip(), s["id"]
        assert isinstance(s["files"], list), s["id"]
        assert UUID.match(s["source_task_id"]), s["id"]
        if s["mode"] == "start_work_with_task":
            assert UUID.match(s["task_id"] or ""), s["id"]
        else:
            assert s["task_id"] is None, s["id"]
        expected = s["expected"]
        assert EXPECTED_KEYS <= expected.keys(), s["id"]
        assert all(DEC.match(d) for d in expected["decisions"]), s["id"]
        for key in ("rules", "skills", "notes"):
            values = expected[key]
            assert isinstance(values, list), s["id"]
            assert all(isinstance(v, str) and v for v in values), s["id"]
        assert not ALWAYS_INJECTED & set(expected["rules"]), s["id"]
        roadmap = expected["roadmap"]
        assert roadmap is None or UUID.match(roadmap), s["id"]

        candidates = expected.get("candidate_task_ids")
        if s["mode"] == "start_work_without_task":
            assert candidates and all(UUID.match(c) for c in candidates), s["id"]
        else:
            assert candidates is None, s["id"]

        excluded = expected.get("excluded_roadmap_refs")
        if "roadmap_setup" in s:
            refs = {r["ref"] for r in s["roadmap_setup"]["active_roadmaps"]}
            assert excluded and set(excluded) <= refs, s["id"]
            assert s.get("variant_of") in ids, s["id"]
        else:
            assert excluded is None, s["id"]


def test_context_scenarios_cover_required_cases() -> None:
    scenarios = _load()["scenarios"]
    modes = {s["mode"] for s in scenarios}
    assert {"start_work_with_task", "start_work_without_task"} <= modes

    two_roadmaps = [s for s in scenarios if "roadmap_setup" in s]
    assert two_roadmaps
    for s in two_roadmaps:
        assignees = {r["assignee"] for r in s["roadmap_setup"]["active_roadmaps"]}
        assert assignees == {"caller", "other_user"}, s["id"]
