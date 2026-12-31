"""Structured brief of a task for an agent: written through MCP, delivered by
start_work and prepare_context inside the budget, as data."""

from __future__ import annotations

from typing import Any

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.project import ProjectModel
from studio_mcp.response_budget import fit_roadmap, fit_start_work, rendered_chars
from studio_mcp.tools.roadmaps import studio_get_roadmap
from studio_mcp.tools.start_work import studio_start_work
from studio_mcp.tools.tasks import (
    studio_create_task,
    studio_get_active_tasks,
    studio_get_task,
    studio_update_task,
)

from tests.contracts.test_task_brief import BRIEF
from tests.mcp.conftest import FakeContext
from tests.mcp.test_context_foundational import _foundational
from tests.mcp.test_prepare_context import Machine, _prepare, _principal, _project, _task
from tests.mcp.test_prepare_context_roadmap import _doc, _done, _import, _step

FULL_BRIEF: dict[str, Any] = {
    "objective": "o" * 2_000,
    "acceptance_criteria": [f"{index:02d} {'c' * 497}" for index in range(20)],
    "files": [f"src/{index:02d}/{'f' * 490}" for index in range(20)],
    "source_references": [f"docs/{index:02d}/{'s' * 490}" for index in range(10)],
    "out_of_scope": "x" * 2_000,
}


async def _created(ctx: FakeContext, project: ProjectModel, **brief: Any) -> dict[str, Any]:
    return await studio_create_task(str(project.id), "Briefed", ctx, **brief)


async def test_an_agent_writes_and_reads_a_brief(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    project = await _project(db_session)
    task = await _created(auth_ctx, project, **BRIEF)
    assert {name: task[name] for name in BRIEF} == BRIEF
    updated = await studio_update_task(
        task["id"], task["version"], auth_ctx, objective="", files=["b"]
    )
    assert "objective" not in updated
    assert updated["missing_launch_fields"] == ["objective"]
    read = await studio_get_task(task["id"], auth_ctx)
    assert (read["files"], read["out_of_scope"]) == (["b"], BRIEF["out_of_scope"])

    refused = await _created(auth_ctx, project, acceptance_criteria=["x"] * 21)
    assert "error_code" in refused

    listed = (await studio_get_active_tasks(str(project.id), auth_ctx))["tasks"][0]
    assert not set(BRIEF) & set(listed)
    chosen = await studio_get_active_tasks(
        str(project.id), auth_ctx, fields=["files", "missing_launch_fields"]
    )
    assert chosen["tasks"] == [
        {"id": task["id"], "files": ["b"], "missing_launch_fields": ["objective"]}
    ]


async def test_the_brief_reaches_the_context_as_data(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine, agent: AgentModel
) -> None:
    project = await _project(db_session)
    task = await _created(auth_ctx, project, description="Source: docs/a.md", **BRIEF)
    prepared = await _prepare(auth_ctx, project, "anything", task_id=task["id"])
    started = await studio_start_work(
        str(project.id), str(agent.id), auth_ctx, task_id=task["id"], max_chars=12_000
    )
    for item in (prepared["task"], started["prepared_context"]["task"]):
        assert {name: item[name] for name in BRIEF if name != "source_references"} == {
            name: value for name, value in BRIEF.items() if name != "source_references"
        }
        assert item["source_references"] == ["docs/plan.md", "docs/a.md"]
        assert item["trust"] == "data"

    known = {task["id"]: prepared["task"]["content_hash"]}
    again = await _prepare(auth_ctx, project, "anything", task_id=task["id"], known_ids=known)
    assert again["task"]["unchanged"]
    assert not set(BRIEF) & set(again["task"])
    await studio_update_task(task["id"], started["task"]["version"], auth_ctx, files=["b"])
    changed = await _prepare(auth_ctx, project, "anything", task_id=task["id"], known_ids=known)
    assert changed["task"]["files"] == ["b"]


async def test_a_task_without_a_brief_keeps_its_context_item(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    project = await _project(db_session)
    task = await _task(db_session, await _principal(db_session, machine), project, "Plain", "text")
    item = (await _prepare(auth_ctx, project, "anything", task_id=str(task.id)))["task"]
    assert not (set(BRIEF) - {"source_references"}) & set(item)


async def test_a_full_brief_leaves_the_description_its_place(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    project = await _project(db_session)
    task = await _created(auth_ctx, project, description="d" * 1_500, **FULL_BRIEF)
    answer = await _prepare(auth_ctx, project, "anything", task_id=task["id"])
    assert answer["task"]["description"] == "d" * 1_500
    assert answer["task"]["acceptance_criteria"]
    assert set(answer["task"]["acceptance_criteria"]) <= set(FULL_BRIEF["acceptance_criteria"])
    assert answer["task"]["truncated"]


@pytest.mark.parametrize("verbose", [False, True])
@pytest.mark.parametrize("max_chars", [3_000, 6_000, 12_000])
async def test_a_full_brief_never_costs_a_foundational_decision(
    auth_ctx: FakeContext,
    db_session: AsyncSession,
    machine: Machine,
    agent: AgentModel,
    max_chars: int,
    verbose: bool,
) -> None:
    project = await _project(db_session)
    task = await _created(auth_ctx, project, description="d" * 1_500, **FULL_BRIEF)
    for index in range(3):
        await _foundational(db_session, machine, project, f"P{index}", "p" * 200)
    answer = await studio_start_work(
        str(project.id),
        str(agent.id),
        auth_ctx,
        task_id=task["id"],
        max_chars=max_chars,
        verbose=verbose,
    )
    assert rendered_chars(answer) <= max_chars
    context = answer["prepared_context"]
    assert [item["summary"] for item in context["foundational"]] == ["p" * 200] * 3
    assert context["task"].get("truncated") or answer["task"]["truncated"]


def test_a_summary_goes_before_an_excerpt_falls_under_its_floor() -> None:
    payload = {
        "task": {"id": "t", "status": "claimed", "version": 1},
        "session": {"id": "s"},
        "prepared_context": {
            "foundational": [
                {"readable_id": f"DEC-{i}", "summary": "s" * 300, "trust": "instruction"}
                for i in range(3)
            ],
            "rules": [{"stable_key": f"r{i}", "text": "r" * 900} for i in range(4)],
        },
        "candidates": [],
        "sync": None,
    }
    context = fit_start_work(payload, 1_500)["prepared_context"]
    assert len(context.get("foundational") or []) < 3
    assert [len(rule["text"]) for rule in context["rules"]] == [80] * len(context["rules"])


def test_a_path_goes_before_a_foundational_summary() -> None:
    files = [f"src/{i}/{'f' * 90}" for i in range(10)]
    payload = {
        "task": {"id": "t", "status": "claimed", "version": 1},
        "session": {"id": "s"},
        "prepared_context": {
            "foundational": [
                {"readable_id": f"DEC-{i}", "summary": "s" * 300, "trust": "instruction"}
                for i in range(3)
            ],
            "task": {"id": "t", "title": "T", "files": files, "trust": "data"},
        },
        "candidates": [],
        "sync": None,
    }
    context = fit_start_work(payload, 2_200)["prepared_context"]
    assert [item["summary"] for item in context["foundational"]] == ["s" * 300] * 3
    assert 0 < len(context["task"]["files"]) < 10
    assert context["task"]["truncated"]


async def test_the_plan_names_the_filled_briefs_inside_the_budget(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    project = await _project(db_session)
    principal = await _principal(db_session, machine)
    steps = [
        _step("a", tasks=[{"hydration_key": "bare", "title": "Bare"}]),
        _step(
            "b",
            depends_on=["a"],
            tasks=[
                {"hydration_key": f"k{index}", "title": "T", "files": ["a"], "out_of_scope": "b"}
                for index in range(20)
            ],
        ),
    ]
    await _import(db_session, principal, project, _doc(("P", steps)))

    full = await studio_get_roadmap(str(project.id), auth_ctx, max_chars=20_000)
    named = full["active"]["planned_briefs"]
    assert len(named) == 20
    assert named[0] == {
        "step_key": "b",
        "hydration_key": "k0",
        "fields": ["files", "out_of_scope"],
    }

    tight = await studio_get_roadmap(str(project.id), auth_ctx, max_chars=1_500)
    kept = tight["active"]["planned_briefs"]
    assert rendered_chars(tight) <= 1_500
    assert tight["trimmed_for_budget"]["planned_briefs"] == 20 - len(kept) > 0


async def test_the_briefs_of_finished_steps_are_dropped_first(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    project = await _project(db_session)
    principal = await _principal(db_session, machine)

    def planned(key: str, count: int) -> dict[str, Any]:
        tasks = [
            {"hydration_key": f"{key}{index}", "title": "T", "files": ["a"]}
            for index in range(count)
        ]
        return _step(key, tasks=tasks)

    roadmap = await _import(
        db_session, principal, project, _doc(("P", [planned("old", 20), planned("next", 3)]))
    )
    await _done(db_session, principal, roadmap.id, "old")

    tight = await studio_get_roadmap(str(project.id), auth_ctx, max_chars=2_000)
    assert tight["trimmed_for_budget"]["planned_briefs"] > 0
    kept = [item["hydration_key"] for item in tight["active"]["planned_briefs"]]
    assert kept[:3] == ["next0", "next1", "next2"]


def test_the_other_active_roadmaps_shrink_before_the_planned_briefs() -> None:
    briefs = [{"step_key": "a", "hydration_key": f"k{i}", "fields": ["files"]} for i in range(20)]
    others = [
        {"roadmap_id": f"r{i}", "title": "T", "current_step_key": "a", "progress": {"x": "p" * 900}}
        for i in range(2)
    ]
    payload = {
        "roadmaps": [],
        "active": {"current_step": None, "planned_briefs": briefs},
        "active_count": 3,
        "other_active": others,
    }
    fitted = fit_roadmap(payload, rendered_chars(payload) - 1_500)
    assert len(fitted["active"]["planned_briefs"]) == 20
    assert all("progress" not in other for other in fitted["other_active"])
