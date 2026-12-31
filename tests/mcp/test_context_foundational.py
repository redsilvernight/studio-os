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
    SKILL,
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


@pytest.mark.parametrize("max_chars", [1_000, 3_000, 12_000, 24_000])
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
    assert len(whole) == {1_000: 0, 3_000: 3, 12_000: 12, 24_000: 20}[max_chars]
    assert len(whole) + len(cut) == 20
    assert all(item["summary"] == FULL for item in whole)
    assert answer["omitted_for_budget"].get("foundational", 0) == len(cut)
    assert answer["limits"]["chars_used"] <= max_chars
    # The rest of the context still exists.
    assert len(answer["task"]["description"]) >= 200
    assert [rule["stable_key"] for rule in answer["rules"]] == ["zephyr"]


SECTIONS = ("rules", "skills", "decisions", "notes", "related_tasks")


@pytest.mark.parametrize(
    ("count", "length", "max_chars", "kept"),
    [
        (3, 200, 3_000, 3),
        (5, 200, 3_000, 5),
        (20, 200, 3_000, 3),
        (10, 100, 4_000, 10),
        (20, 200, 6_000, 7),
        (20, 500, 24_000, 12),
    ],
)
async def test_foundational_never_cost_a_start_work_entry(
    auth_ctx: FakeContext,
    db_session: AsyncSession,
    machine: Machine,
    agent: AgentModel,
    count: int,
    length: int,
    max_chars: int,
    kept: int,
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, OBJECTIVE, "d" * 3_000)
    for index in range(3):
        await _library(db_session, principal, RULE, f"zephyr{index}", f"{OBJECTIVE} {'r' * 900}")
        await _decision(
            db_session, principal, project, f"{OBJECTIVE} {index}", "b" * 900, status="accepted"
        )
    await _library(db_session, principal, SKILL, "zephyr-skill", f"{OBJECTIVE} {'s' * 900}")

    async def start() -> dict[str, Any]:
        answer = await studio_start_work(
            str(project.id), str(agent.id), auth_ctx, task_id=str(task.id), max_chars=max_chars
        )
        assert rendered_chars(answer) <= max_chars
        return answer["prepared_context"]  # type: ignore[no-any-return]

    before = await start()
    names = [
        (
            await _foundational(
                db_session, machine, None if index < 10 else project, f"P{index}", "p" * length
            )
        ).readable_id
        for index in range(count)
    ]
    after = await start()

    assert {s: len(after.get(s) or []) for s in SECTIONS} == {
        s: len(before.get(s) or []) for s in SECTIONS
    }
    assert after["rules"]
    assert len(after["task"]["description"]) >= 80
    items = after["foundational"]
    assert next(iter(after)) == "foundational"
    # Said once when the entries are slimmed: without it they would be data.
    assert all(
        (item.get("trust") or after["foundational_trust"]) == "instruction" for item in items
    )
    assert all(item["summary"] == "p" * length for item in items)
    assert len(items) >= kept
    bare = after.get("foundational_without_summary")
    assert [item["readable_id"] for item in items] + (bare.split(", ") if bare else []) == names
    assert after["omitted_for_budget"].get("foundational", 0) == count - len(items)


async def test_the_minimal_start_work_answer_names_every_foundational(
    auth_ctx: FakeContext, db_session: AsyncSession, machine: Machine, agent: AgentModel
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, OBJECTIVE, "d" * 3_000)
    await _both_scopes_full(db_session, machine, project)
    names = {d["readable_id"] for d in (await studio_get_decisions(auth_ctx))["decisions"]}
    answer = await studio_start_work(
        str(project.id), str(agent.id), auth_ctx, task_id=str(task.id), max_chars=1_000
    )
    # 1000 characters do not hold the envelope, foundational decisions or not.
    assert answer["prepared_context"] is None
    assert rendered_chars(answer) <= 1_000
    assert set(answer["foundational"].split(", ")) == names


@pytest.mark.parametrize(
    ("length", "max_chars", "kept"),
    # The last goes first, whole, before an excerpt falls under its floor.
    [(80, 1_200, 1), (400, 2_400, 1), (400, 1_200, 0)],
)
def test_foundational_summaries_share_of_a_start_work_answer(
    length: int, max_chars: int, kept: int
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
    assert context["rules"]
    items = context.get("foundational") or []
    assert [len(item["summary"]) for item in items] == [length] * kept
    bare = [f"DEC-{i}" for i in range(kept, 4)]
    assert context.get("foundational_without_summary", "") == ", ".join(bare)
    assert context.get("omitted_for_budget", {}).get("foundational", 0) == 4 - kept
