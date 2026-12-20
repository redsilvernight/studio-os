"""A suspended studio is read-only: writes answer `409 studio_suspended`,
reads, downloads and export keep working."""

from __future__ import annotations

import uuid

import pytest
from httpx import AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.studio import SUSPENDED_STATUS, StudioModel
from studio_api.db.models.studio_export import StudioExportModel
from studio_api.db.models.user import UserModel
from studio_api.services import provisioning as provisioning_service
from studio_api.services import studios as studios_service
from studio_api.services.authz import load_principal
from studio_api.storage.provider import get_storage

from tests.api.test_studio_lifecycle import (
    _grant,
    _headers,
    _new_studio,
    _seed_project_data,
    _seed_transfer,
    _user_of,
)

pytestmark = pytest.mark.infra("minio")


async def _suspend(session: AsyncSession, studio: StudioModel) -> None:
    studio.status = SUSPENDED_STATUS
    studio.suspension_reason = "abuse report"
    await session.commit()
    await session.refresh(studio)


def _assert_suspended(response: Response) -> None:
    assert response.status_code == 409, f"{response.request.url}: {response.text}"
    assert response.json()["detail"]["error_code"] == "studio_suspended"


async def _owned_studio(
    session: AsyncSession, machine: MachineModel, prefix: str
) -> tuple[StudioModel, UserModel]:
    owner = await _user_of(session, machine.owner_user_id)
    studio = await _new_studio(session, prefix)
    await _grant(session, studio, owner, "owner")
    return studio, owner


async def test_suspended_studio_refuses_writes_and_keeps_reads_and_export(
    client: AsyncClient,
    db_session: AsyncSession,
    machine: tuple[MachineModel, str],
    other_machine: tuple[MachineModel, str],
) -> None:
    machine_model, token = machine
    studio, owner = await _owned_studio(db_session, machine_model, "frozen")
    member = await _user_of(db_session, other_machine[0].owner_user_id)
    await _grant(db_session, studio, member, "member")
    project, task, _, _ = await _seed_project_data(db_session, studio, owner)
    transfer, object_key = await _seed_transfer(db_session, studio, owner)
    await _suspend(db_session, studio)
    headers = _headers(token, studio.id)
    revoke_path = f"/api/v1/studios/{studio.id}/members/{member.id}"
    exports_path = f"/api/v1/studios/{studio.id}/exports"
    export_object: str | None = None
    try:
        writes = [
            ("POST", "/api/v1/projects", {"slug": f"no-{uuid.uuid4().hex[:8]}", "name": "No"}),
            ("POST", "/api/v1/tasks", {"project_id": str(project.id), "title": "No"}),
            (
                "POST",
                "/api/v1/transfers",
                {
                    "category": "temporary",
                    "filename": "no.txt",
                    "content_type": "text/plain",
                    "size_bytes": 1,
                },
            ),
            ("POST", f"/api/v1/transfers/{transfer.id}/upload/initiate", None),
            ("DELETE", f"/api/v1/transfers/{transfer.id}", None),
            (
                "POST",
                f"/api/v1/studios/{studio.id}/invitations",
                {"email": "new@example.test", "role": "member"},
            ),
            ("PATCH", f"/api/v1/studios/{studio.id}/members/{member.id}", {"role": "admin"}),
            ("PUT", f"/api/v1/projects/{project.id}/members/{member.id}", None),
            (
                "POST",
                f"/api/v1/projects/{project.id}/repositories",
                {"url": "https://github.com/org/frozen"},
            ),
        ]
        for method, path, body in writes:
            _assert_suspended(await client.request(method, path, headers=headers, json=body))

        for path in (
            "/api/v1/projects",
            f"/api/v1/projects/{project.id}",
            f"/api/v1/tasks/{task.id}",
            f"/api/v1/studios/{studio.id}",
            f"/api/v1/transfers/{transfer.id}",
        ):
            read = await client.get(path, headers=headers)
            assert read.status_code == 200, f"{path}: {read.text}"

        download = await client.post(
            f"/api/v1/transfers/{transfer.id}/download-url", headers=headers
        )
        assert download.status_code == 200, download.text

        export = await client.post(exports_path, headers=headers)
        assert export.status_code == 201, export.text
        row = await db_session.get(StudioExportModel, uuid.UUID(export.json()["id"]))
        assert row is not None
        export_object = row.object_key

        revoked = await client.delete(revoke_path, headers=headers)
        assert revoked.status_code == 204, revoked.text
    finally:
        if export_object is not None:
            await get_storage().delete_object(export_object)
        await get_storage().delete_object(object_key)


async def test_path_studio_is_checked_not_the_active_one(
    client: AsyncClient, db_session: AsyncSession, machine: tuple[MachineModel, str]
) -> None:
    machine_model, token = machine
    frozen, _ = await _owned_studio(db_session, machine_model, "frozen")
    active, _ = await _owned_studio(db_session, machine_model, "lively")
    await _suspend(db_session, frozen)

    _assert_suspended(
        await client.post(
            f"/api/v1/studios/{frozen.id}/invitations",
            headers=_headers(token, active.id),
            json={"email": "new@example.test", "role": "member"},
        )
    )


async def test_suspended_studio_cannot_be_joined(
    client: AsyncClient, db_session: AsyncSession, machine: tuple[MachineModel, str]
) -> None:
    studio, owner = await _owned_studio(db_session, machine[0], "frozen")
    invitee_email = f"{uuid.uuid4()}@example.test"
    invitee = await provisioning_service.create_user(
        db_session, "Invitee", invitee_email, "developer"
    )
    _, invitee_token = await provisioning_service.create_machine(db_session, invitee.id, "invitee")
    principal = await load_principal(db_session, machine[0], studio.id)
    assert principal.user.id == owner.id
    issued = await studios_service.invite(db_session, principal, invitee_email, "member")
    await db_session.commit()
    await _suspend(db_session, studio)

    _assert_suspended(
        await client.post(
            "/api/v1/invitations/accept",
            headers={"Authorization": f"Bearer {invitee_token}"},
            json={"token": issued.secret},
        )
    )
    await db_session.refresh(issued.invitation)
    assert issued.invitation.consumed_at is None


async def test_cancelling_a_deletion_does_not_lift_the_suspension(
    client: AsyncClient, db_session: AsyncSession, machine: tuple[MachineModel, str]
) -> None:
    studio, _ = await _owned_studio(db_session, machine[0], "frozen")
    await _suspend(db_session, studio)
    headers = _headers(machine[1], studio.id)

    requested = await client.post(
        f"/api/v1/studios/{studio.id}/deletion",
        headers=headers,
        json={"confirmation": studio.slug},
    )
    assert requested.status_code == 200, requested.text
    cancelled = await client.delete(f"/api/v1/studios/{studio.id}/deletion", headers=headers)
    assert cancelled.status_code == 204, cancelled.text
    await db_session.refresh(studio)
    assert studio.status == SUSPENDED_STATUS
