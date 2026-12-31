"""Layers of the prepared context: foundational, task and step, explicit references, search."""

from __future__ import annotations

import inspect
import uuid
from typing import Any

import pytest
import studio_contracts.project_context as contract
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.services import project_context, sync
from studio_api.services import tasks as tasks_service
from studio_contracts.start_work import StartWorkRequest
from studio_contracts.tasks import TaskCreate
from studio_mcp.server import create_server
from studio_mcp.tools.start_work import studio_start_work

from tests.mcp.conftest import FakeContext
from tests.mcp.test_context_foundational import _foundational
from tests.mcp.test_multiple_active_roadmaps import _plan
from tests.mcp.test_prepare_context import (
    RULE,
    SKILL,
    Machine,
    _decision,
    _library,
    _prepare,
    _principal,
    _project,
    _task,
)
from tests.mcp.test_prepare_context_vault import _note

OBJECTIVE = "zephyr pipeline"
# Shares no word with the cited items: only the reference can bring them.
CITING = "Unrelated chore"


def _by_id(items: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {item["id"]: item for item in items}


@pytest.mark.parametrize(
    "where", ["objective", "description", "acceptance_criteria", "source_references"]
)
async def test_a_cited_decision_and_note_are_there_wherever_they_are_named(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine, where: str
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    decision = await _decision(
        db_session, principal, project, "Quartz ledger", "b", status="accepted"
    )
    note = await _note(db_session, principal, project_id=project.id, title="Quartz", summary="s")
    named: Any = [decision.readable_id, note.slug]
    if where in {"objective", "description"}:
        named = f"See {decision.readable_id} and {note.slug}."
    fields = {} if where == "objective" else {where: named}
    task = await tasks_service.create_task(
        db_session,
        principal,
        TaskCreate.model_validate({"project_id": project.id, "title": CITING, **fields}),
    )

    answer = await _prepare(
        auth_ctx, project, named if where == "objective" else CITING, task_id=str(task.id), limit=1
    )

    for section, row in (("decisions", decision), ("notes", note)):
        assert _by_id(answer[section])[str(row.id)]["why"]["reason"] == "requested"


@pytest.mark.parametrize("max_chars", [1_000, 3_000, 24_000])
async def test_foundational_and_cited_items_survive_any_budget_and_limit(
    auth_ctx: FakeContext,
    db_session: AsyncSession,
    machine: Machine,
    max_chars: int,
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    founding = await _foundational(db_session, machine, project, "Principle")
    cited = [
        await _decision(
            db_session, principal, project, f"Quartz {n}", "b" * 1_400, status="accepted"
        )
        for n in range(4)
    ]
    for n in range(4):
        await _decision(
            db_session, principal, project, f"{OBJECTIVE} {n}", "f" * 900, status="accepted"
        )
    names = " ".join(row.readable_id for row in cited)
    task = await _task(db_session, principal, project, OBJECTIVE, f"{names} {'d' * 1_200}")

    answer = await _prepare(
        auth_ctx, project, OBJECTIVE, task_id=str(task.id), limit=1, max_chars=max_chars
    )

    assert [item["id"] for item in answer["foundational"]] == [str(founding.id)]
    assert answer["task"]["id"] == str(task.id)
    # The explicit references come first, in the order they are named.
    items = answer["decisions"]
    assert [item["id"] for item in items[:4]] == [str(row.id) for row in cited]
    emptied = [item for item in items[:4] if not item["body"]]
    assert all(item["truncated"] for item in emptied)
    assert answer["omitted_for_budget"].get("decisions", 0) >= len(emptied)
    assert bool(emptied) == (max_chars < 24_000)
    assert answer["limits"]["chars_used"] <= max_chars


async def test_start_work_drops_what_the_search_found_before_a_reference(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine, agent: AgentModel
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    await _foundational(db_session, machine, project, "Principle")
    cited = await _decision(
        db_session, principal, project, "Quartz ledger", "b" * 900, status="accepted"
    )
    for n in range(5):
        await _decision(
            db_session, principal, project, f"{OBJECTIVE} {n}", "f" * 900, status="accepted"
        )
    task = await _task(
        db_session, principal, project, OBJECTIVE, f"{cited.readable_id} {'d' * 1_200}"
    )

    answer = await studio_start_work(
        str(project.id), str(agent.id), auth_ctx, task_id=str(task.id), max_chars=3_000
    )

    context = answer["prepared_context"]
    assert context["foundational"]
    assert context["task"]["description"]
    assert context["decisions"][0]["readable_id"] == cited.readable_id
    assert context["omitted_for_budget"]["decisions"] >= 1


async def test_a_citation_gives_no_authority_and_revives_nothing(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    other = await _project(db_session)
    rows = {
        status: await _decision(db_session, principal, project, "Quartz", "b", status=status)
        for status in ("accepted", "proposed", "superseded", "refused")
    }
    foreign = await _decision(db_session, principal, other, "Quartz", "b", status="accepted")
    names = " ".join(row.readable_id for row in [*rows.values(), foreign])

    answer = await _prepare(auth_ctx, project, f"chore {names}")

    assert {item["id"]: item["trust"] for item in answer["decisions"]} == {
        str(rows["accepted"].id): "instruction",
        str(rows["proposed"].id): "data",
    }


async def test_with_a_task_only_its_own_roadmap_is_named(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, OBJECTIVE)
    orphan = await _task(db_session, principal, project, f"{OBJECTIVE} orphan")
    own = await _plan(db_session, principal, project, "Quartz", [task.id])
    # Shares every word of the objective, and still has nothing to do with the task.
    await _plan(db_session, principal, project, OBJECTIVE)

    linked = await _prepare(auth_ctx, project, OBJECTIVE, task_id=str(task.id))
    assert linked["roadmap"]["roadmap_id"] == str(own.id)
    assert not linked.get("other_active_roadmaps")
    assert linked["roadmap_overview"]["others"] == []
    assert linked["additional_available"]["roadmaps"] == 1

    unlinked = await _prepare(auth_ctx, project, OBJECTIVE, task_id=str(orphan.id))
    assert "roadmap" not in unlinked
    assert unlinked["roadmap_overview"]["others"] == []


async def test_the_default_budget_is_the_same_for_every_client() -> None:
    default = contract.DEFAULT_MAX_CHARS
    listed = {tool.name: tool for tool in await create_server().list_tools()}
    for name in ("studio_prepare_context", "studio_start_work", "studio_sync"):
        assert listed[name].input_schema["properties"]["max_chars"]["default"] == default
    assert f"default {default}" in (listed["studio_prepare_context"].description or "")
    request = StartWorkRequest(project_id=uuid.uuid4(), agent_id=uuid.uuid4(), objective="x")
    assert request.max_chars == default
    for function in (project_context.prepare_project_context, sync.sync):
        assert inspect.signature(function).parameters["max_chars"].default == default


async def test_without_files_the_task_brings_its_own(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    await _library(db_session, principal, RULE, "quartz", "Quartz.", applies_to=["quartz/**"])
    task = await tasks_service.create_task(
        db_session,
        principal,
        TaskCreate(project_id=project.id, title=CITING, files=["quartz/a.py"]),
    )

    answer = await _prepare(auth_ctx, project, CITING, task_id=str(task.id))
    assert [rule["stable_key"] for rule in answer["rules"]] == ["quartz"]
    # Files the caller names, even none, are the caller's: nothing is deduced.
    for files in ([], ["b.py"]):
        answer = await _prepare(auth_ctx, project, CITING, task_id=str(task.id), files=files)
        assert answer["rules"] == []


async def test_one_shared_word_brings_a_rule_but_not_a_skill(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    await _library(db_session, principal, RULE, "one-word", "About the zephyr.")
    await _library(db_session, principal, SKILL, "one-word", "About the zephyr.")
    await _library(db_session, principal, SKILL, "two-words", "The zephyr feeds the pipeline.")

    answer = await _prepare(auth_ctx, project, OBJECTIVE)

    assert [rule["stable_key"] for rule in answer["rules"]] == ["one-word"]
    assert [skill["stable_key"] for skill in answer["skills"]] == ["two-words"]
