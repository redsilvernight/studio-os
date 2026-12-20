"""Roadmaps T5: attribution narrows the context to the caller's user's plans.
Real MCP tools, real services, real Postgres."""

from __future__ import annotations

import uuid

from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.services import project_context_roadmap as roadmap_section
from studio_api.services import provisioning as provisioning_service
from studio_api.services import roadmaps
from studio_contracts.roadmaps import Roadmap, RoadmapAssign

from tests.mcp.conftest import FakeContext
from tests.mcp.test_multiple_active_roadmaps import _plan
from tests.mcp.test_prepare_context import Machine, _principal, _project, _task
from tests.mcp.test_prepare_context_roadmap import _prepare


async def _assign(db_session: AsyncSession, principal, roadmap: Roadmap, user_id) -> None:
    current = await roadmaps.get_roadmap(db_session, principal, roadmap.id)
    await roadmaps.assign_roadmap(
        db_session,
        principal,
        roadmap.id,
        RoadmapAssign(assignee_user_id=user_id, expected_version=current.version),
    )


async def _colleague(db_session: AsyncSession) -> uuid.UUID:
    user = await provisioning_service.create_user(
        db_session, "Colleague", f"{uuid.uuid4()}@example.test", "developer"
    )
    return user.id


def _detailed(payload) -> set[str]:
    items = [payload.get("roadmap"), *payload.get("other_active_roadmaps", [])]
    return {item["roadmap_id"] for item in items if item}


async def test_only_my_plans_are_detailed_once_one_is_attributed_to_me(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    tasks = [await _task(db_session, principal, project, f"T{n}") for n in range(3)]
    mine = await _plan(db_session, principal, project, "Mine plan", [tasks[0].id])
    theirs = await _plan(db_session, principal, project, "Theirs plan", [tasks[1].id])
    free = await _plan(db_session, principal, project, "Free plan", [tasks[2].id])
    await _assign(db_session, principal, mine, principal.user.id)
    await _assign(db_session, principal, theirs, await _colleague(db_session))

    payload = await _prepare(auth_ctx, project, "work on the plan")

    assert _detailed(payload) == {str(mine.id)}
    referenced = {r["id"] for r in payload["roadmap_overview"]["others"]}
    assert referenced == {str(theirs.id), str(free.id)}
    current = await roadmap_section.current_step_linked_task_ids(db_session, principal, project.id)
    assert current == [tasks[0].id]

    held = await _prepare(auth_ctx, project, "the plan", task_id=str(tasks[1].id))
    assert held["roadmap"]["roadmap_id"] == str(theirs.id)
    assert _detailed(held) == {str(theirs.id), str(mine.id)}


async def test_unattributed_plans_when_none_is_mine(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    theirs = await _plan(db_session, principal, project, "Theirs plan")
    free = await _plan(db_session, principal, project, "Free plan")
    colleague = await _colleague(db_session)
    await _assign(db_session, principal, theirs, colleague)

    payload = await _prepare(auth_ctx, project, "work on the plan")
    assert _detailed(payload) == {str(free.id)}

    await _assign(db_session, principal, free, colleague)
    payload = await _prepare(auth_ctx, project, "work on the plan")
    assert _detailed(payload) == set()
    assert {r["id"] for r in payload["roadmap_overview"]["others"]} == {
        str(theirs.id),
        str(free.id),
    }


async def test_a_matching_plan_attributed_to_someone_else_is_never_detailed(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    """P05: matching the objective does not leak a colleague's roadmap."""
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    theirs = await _plan(db_session, principal, project, "Refonte Atelier")
    free = await _plan(db_session, principal, project, "Library isolée")
    await _assign(db_session, principal, theirs, await _colleague(db_session))

    payload = await _prepare(auth_ctx, project, "refonte de l'atelier")

    assert _detailed(payload) == set()
    assert {r["id"] for r in payload["roadmap_overview"]["others"]} == {
        str(theirs.id),
        str(free.id),
    }
