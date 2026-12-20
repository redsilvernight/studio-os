"""Per-studio directory `GET /api/v1/studio/members`: studio owner/admin only,
active studio's accounts only; `GET /users` stays operator-only."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.project import ProjectModel
from studio_api.db.models.studio import StudioMembershipModel, StudioModel
from studio_api.db.models.task import TaskModel
from studio_api.db.models.user import UserModel
from studio_api.db.models.work_session import WorkSessionModel
from studio_api.services import provisioning as provisioning_service


async def _studio_with_users(
    db_session: AsyncSession, roles: dict[str, str]
) -> tuple[StudioModel, dict[str, tuple[uuid.UUID, str]]]:
    studio = StudioModel(slug=f"studio-{uuid.uuid4().hex[:8]}", name="Studio")
    db_session.add(studio)
    await db_session.flush()
    out: dict[str, tuple[uuid.UUID, str]] = {}
    for label, studio_role in roles.items():
        user = await provisioning_service.create_user(
            db_session, f"{label} {studio.slug}", f"{label}-{studio.slug}@example.test", "developer"
        )
        db_session.add(
            StudioMembershipModel(studio_id=studio.id, user_id=user.id, role=studio_role)
        )
        _, token = await provisioning_service.create_machine(db_session, user.id, "m")
        out[label] = (user.id, token)
    await db_session.flush()
    return studio, out


def _h(token: str, studio: StudioModel) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "X-Studio-Id": str(studio.id)}


async def test_studio_manager_lists_only_its_studio_members(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    studio, users = await _studio_with_users(db_session, {"boss": "admin", "dev": "member"})
    other, others = await _studio_with_users(db_session, {"stranger": "owner"})

    response = await client.get("/api/v1/studio/members", headers=_h(users["boss"][1], studio))
    assert response.status_code == 200, response.text
    ids = {u["id"] for u in response.json()}
    assert ids == {str(users["boss"][0]), str(users["dev"][0])}
    assert str(others["stranger"][0]) not in ids
    assert all("password_hash" not in u for u in response.json())

    filtered = await client.get(
        "/api/v1/studio/members",
        params={"q": "DEV ", "limit": 1},
        headers=_h(users["boss"][1], studio),
    )
    assert [u["id"] for u in filtered.json()] == [str(users["dev"][0])]

    mirror = await client.get("/api/v1/studio/members", headers=_h(others["stranger"][1], other))
    assert {u["id"] for u in mirror.json()} == {str(others["stranger"][0])}


async def test_plain_studio_member_is_forbidden(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    studio, users = await _studio_with_users(db_session, {"dev": "member", "eye": "viewer"})
    for label in ("dev", "eye"):
        response = await client.get("/api/v1/studio/members", headers=_h(users[label][1], studio))
        assert response.status_code == 403, response.text


async def test_users_directory_stays_operator_only(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    studio, users = await _studio_with_users(db_session, {"boss": "owner"})
    response = await client.get("/api/v1/users", headers=_h(users["boss"][1], studio))
    assert response.status_code == 403, response.text


async def test_unauthenticated_is_401(client: AsyncClient) -> None:
    assert (await client.get("/api/v1/studio/members")).status_code == 401


async def test_global_admin_role_grants_no_studio_content_access(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    studio, users = await _studio_with_users(db_session, {"boss": "member"})
    admin = await provisioning_service.create_user(
        db_session, "Global", f"global-{studio.slug}@example.test", "admin"
    )
    db_session.add(StudioMembershipModel(studio_id=studio.id, user_id=admin.id, role="member"))
    _, token = await provisioning_service.create_machine(db_session, admin.id, "m")
    await db_session.flush()
    denied = await client.get("/api/v1/studio/members", headers=_h(token, studio))
    assert denied.status_code == 403, denied.text


async def test_directory_pages_with_offset_and_total_header(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    studio, users = await _studio_with_users(
        db_session, {"boss": "admin", "ann": "member", "bob": "member", "cid": "member"}
    )
    headers = _h(users["boss"][1], studio)

    first = await client.get("/api/v1/studio/members", params={"limit": 3}, headers=headers)
    second = await client.get(
        "/api/v1/studio/members", params={"limit": 3, "offset": 3}, headers=headers
    )
    assert first.status_code == 200, first.text
    assert first.headers["X-Total-Count"] == "4"
    assert second.headers["X-Total-Count"] == "4"
    paged = [u["id"] for u in first.json()] + [u["id"] for u in second.json()]
    assert len(paged) == 4
    assert set(paged) == {str(user_id) for user_id, _ in users.values()}

    filtered = await client.get("/api/v1/studio/members", params={"q": "bob"}, headers=headers)
    assert filtered.headers["X-Total-Count"] == "1"
    bad = await client.get("/api/v1/studio/members", params={"offset": -1}, headers=headers)
    assert bad.status_code == 422


async def test_studio_members_carry_status_and_manager_only_counters(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    studio, users = await _studio_with_users(
        db_session, {"boss": "owner", "dev": "member", "eye": "viewer", "pend": "member"}
    )
    other, others = await _studio_with_users(db_session, {"stranger": "owner"})
    dev_id = users["dev"][0]
    first_machine = (
        await db_session.execute(
            MachineModel.__table__.select().where(MachineModel.owner_user_id == dev_id)
        )
    ).first()
    assert first_machine is not None
    runtime, _ = await provisioning_service.create_machine(db_session, dev_id, "runtime")
    runtime.workstation_id = first_machine.id
    laptop, _ = await provisioning_service.create_machine(db_session, dev_id, "laptop")
    revoked, _ = await provisioning_service.create_machine(db_session, dev_id, "old")
    revoked.credential_revoked_at = datetime.now(UTC)
    pending = await db_session.get(UserModel, users["pend"][0])
    assert pending is not None
    pending.email_verified_at = None

    now = datetime.now(UTC)
    for owner_studio, open_count, closed_count in ((studio, 2, 1), (other, 1, 0)):
        project = ProjectModel(
            slug=f"proj-{uuid.uuid4().hex[:8]}", name="Project", studio_id=owner_studio.id
        )
        db_session.add(project)
        await db_session.flush()
        task = TaskModel(project_id=project.id, title="Work")
        db_session.add(task)
        await db_session.flush()
        for index in range(open_count + closed_count):
            db_session.add(
                WorkSessionModel(
                    task_id=task.id,
                    machine_id=laptop.id,
                    started_at=now,
                    ended_at=now if index >= open_count else None,
                )
            )
    await db_session.flush()

    response = await client.get(
        f"/api/v1/studios/{studio.id}/members", headers=_h(users["boss"][1], studio)
    )
    assert response.status_code == 200, response.text
    by_id = {m["user_id"]: m for m in response.json()}
    dev = by_id[str(dev_id)]
    assert (dev["active_session_count"], dev["device_count"]) == (2, 2)
    assert by_id[str(users["boss"][0])]["active_session_count"] == 0
    assert by_id[str(users["boss"][0])]["device_count"] == 1
    assert by_id[str(users["pend"][0])]["status"] == "pending"
    assert dev["status"] == "active"
    assert str(others["stranger"][0]) not in by_id

    viewer = await client.get(
        f"/api/v1/studios/{studio.id}/members", headers=_h(users["eye"][1], studio)
    )
    assert viewer.status_code == 200, viewer.text
    assert all(m["active_session_count"] is None for m in viewer.json())
    assert all(m["device_count"] is None for m in viewer.json())
