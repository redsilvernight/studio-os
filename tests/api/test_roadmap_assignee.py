"""Roadmaps T5: the optional assignee of a roadmap. Real Postgres through the
shared savepoint fixtures."""

from __future__ import annotations

import uuid

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.event import EventModel
from studio_api.db.models.project import ProjectModel
from studio_api.services import provisioning as provisioning_service

from tests.api.test_roadmaps_api import (
    Headers,
    active_roadmap,
    error,
    get,
    import_roadmap,
    transition,
)
from tests.conftest import OUTSIDER_PREFIX


async def _user(db_session: AsyncSession, name: str = "Assignee") -> str:
    user = await provisioning_service.create_user(
        db_session, name, f"{uuid.uuid4()}@example.test", "developer"
    )
    return str(user.id)


async def _assign(
    client: AsyncClient, headers: Headers, roadmap_id: str, user_id: str | None, version: int
):
    return await client.put(
        f"/api/v1/roadmaps/{roadmap_id}/assignee",
        headers=headers,
        json={"assignee_user_id": user_id, "expected_version": version},
    )


async def test_assign_and_unassign_are_versioned_idempotent_and_evented(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, db_session: AsyncSession
) -> None:
    roadmap = await active_roadmap(client, auth_headers, project)
    assert roadmap["assignee_user_id"] is None
    user = await _user(db_session)

    stale = await _assign(client, auth_headers, roadmap["id"], user, 999)
    assert stale.status_code == 409
    assert error(stale)["error_code"] == "version_conflict"

    assigned = await _assign(client, auth_headers, roadmap["id"], user, roadmap["version"])
    assert assigned.status_code == 200, assigned.text
    assert assigned.json()["assignee_user_id"] == user
    assert assigned.json()["version"] == roadmap["version"] + 1
    assert assigned.json()["revision_no"] == roadmap["revision_no"]

    replay = await _assign(client, auth_headers, roadmap["id"], user, roadmap["version"])
    assert replay.status_code == 200
    assert replay.json()["version"] == assigned.json()["version"]
    listing = await client.get(f"/api/v1/projects/{project.id}/roadmaps", headers=auth_headers)
    assert [item["assignee_user_id"] for item in listing.json()] == [user]

    version = assigned.json()["version"]
    cleared = await _assign(client, auth_headers, roadmap["id"], None, version)
    assert cleared.status_code == 200
    assert cleared.json()["assignee_user_id"] is None
    again = await _assign(client, auth_headers, roadmap["id"], None, version)
    assert again.json()["version"] == cleared.json()["version"]

    events = (
        (
            await db_session.execute(
                select(EventModel)
                .where(
                    EventModel.project_id == project.id,
                    EventModel.event_type == "roadmap.assigned",
                )
                .order_by(EventModel.seq)
            )
        )
        .scalars()
        .all()
    )
    assert [e.payload["assignee_user_id"] for e in events] == [user, None]
    assert events[0].payload["roadmap_id"] == roadmap["id"]


async def test_assign_needs_a_validating_role(
    client: AsyncClient,
    auth_headers: Headers,
    agent_auth_headers: Headers,
    readonly_auth_headers: Headers,
    project: ProjectModel,
    db_session: AsyncSession,
) -> None:
    roadmap = await import_roadmap(client, auth_headers, project)
    user = await _user(db_session)
    for headers in (agent_auth_headers, readonly_auth_headers):
        denied = await _assign(client, headers, roadmap["id"], user, roadmap["version"])
        assert denied.status_code == 403, denied.text
    assert (await get(client, auth_headers, roadmap["id"]))["assignee_user_id"] is None


async def test_assignee_must_reach_the_project_and_finished_plans_are_read_only(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, db_session: AsyncSession
) -> None:
    roadmap = await active_roadmap(client, auth_headers, project)
    outsider = await _user(db_session, f"{OUTSIDER_PREFIX} nobody")
    for unknown in (outsider, str(uuid.uuid4())):
        refused = await _assign(client, auth_headers, roadmap["id"], unknown, roadmap["version"])
        assert refused.status_code == 404, refused.text

    completed = await transition(client, auth_headers, roadmap, "complete")
    assert completed.status_code == 200, completed.text
    user = await _user(db_session)
    frozen = await _assign(client, auth_headers, roadmap["id"], user, completed.json()["version"])
    assert frozen.status_code == 409
    assert error(frozen)["error_code"] == "invalid_state"
