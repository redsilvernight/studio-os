"""N-1 client non-regression for the multi-studio contract (API_CONTRACT_VERSION 7).

A client built for contract 6 knows nothing of studios: no `X-Studio-Id`, no JWT
`studio_id` claim. Whatever the account looks like server-side (even a member of
several studios), it must keep working exactly as before and land in the
default (internal) studio.
"""

from __future__ import annotations

import uuid

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.project import ProjectModel
from studio_api.db.models.studio import (
    INTERNAL_STUDIO_ID,
    StudioMembershipModel,
    StudioModel,
)
from studio_api.jwt_auth import create_access_token
from studio_api.services import provisioning as provisioning_service
from studio_api.settings import get_settings


async def _multi_studio_account(
    db_session: AsyncSession,
) -> tuple[dict[str, str], dict[str, str], uuid.UUID]:
    """A developer who belongs to the internal studio AND to another one,
    with an opaque machine token and a JWT that carries no studio claim."""
    user = await provisioning_service.create_user(
        db_session, "N-1 Client", f"{uuid.uuid4()}@example.test", "admin"
    )
    other = StudioModel(slug=f"other-{uuid.uuid4().hex[:8]}", name="Other studio")
    db_session.add(other)
    await db_session.flush()
    db_session.add(StudioMembershipModel(studio_id=other.id, user_id=user.id, role="owner"))
    machine, token = await provisioning_service.create_machine(db_session, user.id, "n1-machine")
    jwt = create_access_token(user, machine, get_settings())  # no studio_id claim
    await db_session.flush()
    return {"Authorization": f"Bearer {token}"}, {"Authorization": f"Bearer {jwt}"}, other.id


async def test_a_studio_unaware_client_keeps_its_workflow(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    opaque, _, other_studio = await _multi_studio_account(db_session)

    created = await client.post(
        "/api/v1/projects",
        json={"slug": f"n1-{uuid.uuid4().hex[:8]}", "name": "N-1 project"},
        headers=opaque,
    )
    assert created.status_code == 201, created.text
    project_id = created.json()["id"]
    # Without any studio hint the project lands in the default (internal) studio.
    stored = await db_session.get(ProjectModel, uuid.UUID(project_id))
    assert stored is not None
    assert stored.studio_id == INTERNAL_STUDIO_ID
    assert stored.studio_id != other_studio

    listing = await client.get("/api/v1/projects", headers=opaque)
    assert listing.status_code == 200
    assert project_id in {p["id"] for p in listing.json()}

    task = await client.post(
        "/api/v1/tasks",
        json={"project_id": project_id, "title": "N-1 task"},
        headers={**opaque, "Idempotency-Key": str(uuid.uuid4())},
    )
    assert task.status_code == 201, task.text
    fetched = await client.get(f"/api/v1/tasks/{task.json()['id']}", headers=opaque)
    assert fetched.status_code == 200


async def test_a_jwt_without_studio_claim_is_still_accepted(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Tokens issued before the claim existed carry no `studio_id`: they stay
    valid and resolve the default studio like any other studio-unaware caller."""
    _, jwt, _ = await _multi_studio_account(db_session)

    response = await client.get("/api/v1/projects", headers=jwt)
    assert response.status_code == 200, response.text


async def test_an_admin_created_after_bootstrap_loses_the_instance_routes(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """The one observable difference of contract 7: instance routes are reserved
    to `is_operator`. An admin created without the flag (migration 0048 flags the
    existing ones) now gets a 403 there, and keeps every studio route."""
    user = await provisioning_service.create_user(
        db_session, "Plain Admin", f"{uuid.uuid4()}@example.test", "admin"
    )
    _, token = await provisioning_service.create_machine(db_session, user.id, "plain-admin")
    headers = {"Authorization": f"Bearer {token}"}

    assert (await client.get("/api/v1/users", headers=headers)).status_code == 403
    assert (await client.get("/api/v1/projects", headers=headers)).status_code == 200
