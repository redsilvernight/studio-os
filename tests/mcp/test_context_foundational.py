"""Foundational decisions in a session's context: all of them, first, whatever
the objective, and an explicit behaviour when they exceed the budget."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.decision import DecisionModel
from studio_api.db.models.project import ProjectModel
from studio_contracts.decisions import FOUNDATIONAL_MAX_PER_SCOPE, FOUNDATIONAL_SUMMARY_MAX_CHARS
from studio_mcp.response_budget import fit_start_work, rendered_chars
from studio_mcp.tools.decisions import studio_get_decisions, studio_supersede_decision
from studio_mcp.tools.start_work import studio_start_work

from tests.mcp.conftest import FakeContext
from tests.mcp.test_prepare_context import (
    RULE,
    Machine,
    _decision,
    _library,
    _prepare,
    _principal,
    _project,
    _task,
)

OBJECTIVE = "zephyr pipeline migration"
FULL = "p" * FOUNDATIONAL_SUMMARY_MAX_CHARS


async def _foundational(
    session: AsyncSession,
    machine: Machine,
    project: ProjectModel | None,
    title: str,
    summary: str = "Keep contracts stable.",
    *,
    status: str = "accepted",
    level: str = "validated",
) -> DecisionModel:
    principal = await _principal(session, machine)
    decision = await _decision(session, principal, project, title, "FULL BODY", status=status)
    decision.foundational_status = level
    decision.foundational_summary = summary
    decision.foundational_validated_at = datetime.now(UTC)
    await session.commit()
    return decision


async def _both_scopes_full(
    session: AsyncSession, machine: Machine, project: ProjectModel
) -> list[str]:
    ids = []
    for scope in (None, project):
        for index in range(FOUNDATIONAL_MAX_PER_SCOPE):
            row = await _foundational(session, machine, scope, f"Principle {index}", FULL)
            ids.append(str(row.id))
    return ids


def _ids(answer: dict[str, Any]) -> list[str]:
    return [item["id"] for item in answer.get("foundational", [])]


@pytest.mark.parametrize(
    "objective", [OBJECTIVE, "refonte du menu principal", "the and for", "x", "0" * 1000]
)
async def test_every_foundational_decision_is_there_whatever_the_objective(
    auth_ctx: FakeContext,
    db_session: AsyncSession,
    machine: Machine,
    agent: AgentModel,
    objective: str,
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, "Unrelated chore")
    expected = await _both_scopes_full(db_session, machine, project)

    alone = await _prepare(auth_ctx, project, objective, limit=1)
    with_task = await _prepare(auth_ctx, project, objective, limit=1, task_id=str(task.id))
    for answer in (alone, with_task):
        assert _ids(answer) == expected
        assert next(iter(answer)) == "foundational"
        assert answer["returned"]["foundational"] == 20
        # The default budget holds two full scopes.
        assert "foundational" not in answer["omitted_for_budget"]
        assert {item["summary"] for item in answer["foundational"]} == {FULL}

    started = await studio_start_work(
        str(project.id), str(agent.id), auth_ctx, objective=objective, max_chars=50_000
    )
    assert _ids(started["prepared_context"]) == expected
    claimed = await studio_start_work(
        str(project.id), str(agent.id), auth_ctx, task_id=str(task.id), max_chars=50_000
    )
    assert _ids(claimed["prepared_context"]) == expected


async def test_an_entry_names_its_scope_and_is_not_repeated_as_a_decision(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    project = await _project(db_session)
    other = await _project(db_session)
    own = await _foundational(db_session, machine, project, OBJECTIVE)
    studio = await _foundational(db_session, machine, None, OBJECTIVE)
    await _foundational(db_session, machine, other, "OTHER PROJECT")

    answer = await _prepare(auth_ctx, project, OBJECTIVE)

    assert answer["foundational"] == [
        {
            "id": str(row.id),
            "readable_id": row.readable_id,
            "scope": scope,
            "title": OBJECTIVE,
            "summary": "Keep contracts stable.",
            "trust": "instruction",
        }
        for row, scope in ((studio, "studio"), (own, "project"))
    ]
    assert answer["decisions"] == []
    # The studio's one follows its projects, the project's one stays home.
    assert str(studio.id) in _ids(await _prepare(auth_ctx, other, OBJECTIVE))
    assert str(own.id) not in _ids(await _prepare(auth_ctx, other, OBJECTIVE))


@pytest.mark.parametrize(
    ("status", "level"),
    [
        ("accepted", "proposed"),
        ("proposed", "proposed"),
        # Impossible through the service: the read filters hold on their own.
        ("proposed", "validated"),
        ("superseded", "validated"),
        ("refused", "validated"),
    ],
)
async def test_only_an_active_validated_decision_is_foundational(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine, status: str, level: str
) -> None:
    project = await _project(db_session)
    for scope in (project, None):
        await _foundational(db_session, machine, scope, "Unrelated", status=status, level=level)

    answer = await _prepare(auth_ctx, project, OBJECTIVE)

    assert "foundational" not in answer
    assert "foundational" not in answer["returned"]
    assert "Keep contracts stable." not in json.dumps(answer)


async def test_mcp_cannot_take_a_validated_foundational_out(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine
) -> None:
    decision = await _foundational(db_session, machine, None, "Principle")
    refused = await studio_supersede_decision(str(decision.id), auth_ctx)
    assert "error_code" in refused, refused
    await db_session.refresh(decision)
    assert (decision.status, decision.foundational_status) == ("accepted", "validated")
    listed = (await studio_get_decisions(auth_ctx))["decisions"]
    shown = next(item for item in listed if item["id"] == str(decision.id))
    assert shown["foundational_status"] == "validated"


@pytest.mark.parametrize("max_chars", [1_000, 3_000, 12_000])
async def test_foundational_beyond_the_budget_is_flagged_and_leaves_room(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine, max_chars: int
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, OBJECTIVE, "d" * 3_000)
    await _library(db_session, principal, RULE, "zephyr", f"{OBJECTIVE} rule")
    expected = await _both_scopes_full(db_session, machine, project)

    answer = await _prepare(auth_ctx, project, OBJECTIVE, task_id=str(task.id), max_chars=max_chars)

    items = answer["foundational"]
    assert _ids(answer) == expected
    whole = [item for item in items if item.get("summary")]
    cut = [item for item in items if item.get("truncated")]
    assert len(whole) == {1_000: 0, 3_000: 3, 12_000: 20}[max_chars]
    assert len(whole) + len(cut) == 20
    assert all(item["summary"] == FULL for item in whole)
    assert answer["omitted_for_budget"].get("foundational", 0) == len(cut)
    assert answer["limits"]["chars_used"] <= max_chars
    # The rest of the context still exists.
    assert len(answer["task"]["description"]) >= 200
    assert [rule["stable_key"] for rule in answer["rules"]] == ["zephyr"]


@pytest.mark.parametrize("max_chars", [1_000, 3_000, 12_000])
async def test_start_work_never_hides_a_foundational_decision(
    auth_ctx: FakeContext,
    db_session: AsyncSession,
    machine: Machine,
    agent: AgentModel,
    max_chars: int,
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, OBJECTIVE, "d" * 3_000)
    await _library(db_session, principal, RULE, "zephyr", f"{OBJECTIVE} rule")
    await _both_scopes_full(db_session, machine, project)
    names = {d["readable_id"] for d in (await studio_get_decisions(auth_ctx))["decisions"]}

    answer = await studio_start_work(
        str(project.id), str(agent.id), auth_ctx, task_id=str(task.id), max_chars=max_chars
    )

    assert rendered_chars(answer) <= max_chars
    if answer["prepared_context"] is None:
        assert max_chars < 12_000
        assert set(answer["foundational"].split(", ")) == names
    else:
        items = answer["prepared_context"]["foundational"]
        assert {item["readable_id"] for item in items} == names
        assert all(("summary" in item) != item.get("truncated", False) for item in items)
        counted = answer["prepared_context"]["omitted_for_budget"].get("foundational", 0)
        assert counted == sum(1 for item in items if item.get("truncated"))
        # Two full scopes still leave the task's text and one rule.
        assert sum(1 for item in items if "summary" in item) == 6
        assert len(answer["prepared_context"]["task"]["description"]) >= 300
        assert answer["prepared_context"]["rules"]


@pytest.mark.parametrize(
    ("length", "max_chars", "kept", "rules_left"),
    [
        # Within their quarter of the answer they outlast every rule and decision.
        (80, 1_200, 3, False),
        # Beyond it they give way first, whole, from the last one.
        (400, 2_400, 1, True),
    ],
)
def test_foundational_summaries_share_of_a_start_work_answer(
    length: int, max_chars: int, kept: int, rules_left: bool
) -> None:
    payload = {
        "task": {"id": "t", "status": "claimed", "version": 1},
        "session": {"id": "s"},
        "prepared_context": {
            "foundational": [
                {"readable_id": f"DEC-{i}", "summary": "s" * length, "trust": "instruction"}
                for i in range(4)
            ],
            "rules": [{"stable_key": f"r{i}", "text": "r" * 900} for i in range(4)],
            "decisions": [{"readable_id": f"DEC-9{i}", "body": "b" * 900} for i in range(4)],
        },
        "candidates": [],
        "sync": None,
    }
    fitted = fit_start_work(payload, max_chars)
    context = fitted["prepared_context"]
    assert rendered_chars(fitted) <= max_chars
    assert bool(context["rules"]) is rules_left
    lengths = [len(item.get("summary", "")) for item in context["foundational"]]
    assert lengths == [length] * kept + [0] * (4 - kept)
    assert context.get("omitted_for_budget", {}).get("foundational", 0) == 4 - kept
