from __future__ import annotations

import uuid

from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.studio import SUSPENDED_STATUS, StudioMembershipModel, StudioModel
from studio_api.services import projects as projects_service
from studio_api.services import provisioning as provisioning_service
from studio_mcp.tools.tasks import studio_create_task

from tests.mcp.conftest import FakeContext


async def test_suspended_studio_refuses_mcp_writes(
    db_session: AsyncSession, machine: tuple[MachineModel, str]
) -> None:
    machine_model, token = machine
    owner = await provisioning_service.users_by_id(db_session, {machine_model.owner_user_id})
    studio = StudioModel(slug=f"frozen-{uuid.uuid4().hex[:8]}", name="Frozen")
    db_session.add(studio)
    await db_session.flush()
    db_session.add(
        StudioMembershipModel(
            studio_id=studio.id, user_id=machine_model.owner_user_id, role="owner"
        )
    )
    project = await projects_service.create_project(
        db_session,
        f"proj-{uuid.uuid4().hex[:8]}",
        "Frozen Project",
        None,
        creator=owner[machine_model.owner_user_id],
        studio_id=studio.id,
    )
    machine_model.studio_id = studio.id
    studio.status = SUSPENDED_STATUS
    await db_session.commit()

    result = await studio_create_task(
        str(project.id), "No", FakeContext(headers={"authorization": f"Bearer {token}"})
    )
    assert result["error_code"] == "studio_suspended", result
