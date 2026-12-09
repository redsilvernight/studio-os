"""Per-studio on-demand backups, gated from the single entitlements module."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.plan import PlanLimitModel
from studio_api.db.models.studio import StudioMembershipModel, StudioModel
from studio_api.db.models.studio_export import BACKUP_KIND, EXPORT_KIND, StudioExportModel
from studio_api.db.models.user import UserModel
from studio_api.services import entitlements as entitlements_service
from studio_api.settings import get_settings
from studio_api.storage.provider import get_storage

pytestmark = pytest.mark.infra("minio")


async def _owned_studio(
    session: AsyncSession, machine: tuple[MachineModel, str], plan: str
) -> tuple[StudioModel, dict[str, str]]:
    machine_model, token = machine
    owner = await session.get(UserModel, machine_model.owner_user_id)
    assert owner is not None
    studio = StudioModel(slug=f"bk-{uuid.uuid4().hex[:8]}", name="Backup", plan=plan)
    session.add(studio)
    await session.commit()
    session.add(StudioMembershipModel(studio_id=studio.id, user_id=owner.id, role="owner"))
    await session.commit()
    return studio, {"Authorization": f"Bearer {token}", "X-Studio-Id": str(studio.id)}


async def _delete_archives(session: AsyncSession, studio: StudioModel) -> None:
    rows = (
        await session.scalars(
            select(StudioExportModel.object_key).where(StudioExportModel.studio_id == studio.id)
        )
    ).all()
    for key in rows:
        await get_storage().delete_object(key)


async def test_free_plan_refuses_every_backup_but_never_an_export(
    client: AsyncClient, db_session: AsyncSession, machine: tuple[MachineModel, str]
) -> None:
    studio, headers = await _owned_studio(db_session, machine, "free")
    try:
        refused = await client.post(f"/api/v1/studios/{studio.id}/backups", headers=headers)
        assert refused.status_code == 402
        detail = refused.json()["detail"]
        assert detail["error_code"] == "plan_limit_reached"
        assert detail["limit"] == entitlements_service.ON_DEMAND_BACKUPS_PER_DAY
        assert (detail["max_value"], detail["current"]) == (0, 0)

        export = await client.post(f"/api/v1/studios/{studio.id}/exports", headers=headers)
        assert export.status_code == 201
    finally:
        await _delete_archives(db_session, studio)


async def test_pro_plan_allows_one_backup_per_day_kept_for_the_plan_retention(
    client: AsyncClient, db_session: AsyncSession, machine: tuple[MachineModel, str]
) -> None:
    studio, headers = await _owned_studio(db_session, machine, "pro")
    try:
        first = await client.post(f"/api/v1/studios/{studio.id}/backups", headers=headers)
        assert first.status_code == 201, first.text
        row = await db_session.get(StudioExportModel, uuid.UUID(first.json()["id"]))
        assert row is not None
        assert row.kind == BACKUP_KIND
        assert row.expires_at - row.created_at == timedelta(days=30)

        second = await client.post(f"/api/v1/studios/{studio.id}/backups", headers=headers)
        assert second.status_code == 402
        detail = second.json()["detail"]
        assert detail["limit"] == entitlements_service.ON_DEMAND_BACKUPS_PER_DAY
        assert (detail["max_value"], detail["current"]) == (1, 1)

        export = await client.post(f"/api/v1/studios/{studio.id}/exports", headers=headers)
        assert export.status_code == 201
        exported = await db_session.get(StudioExportModel, uuid.UUID(export.json()["id"]))
        assert exported is not None
        assert exported.kind == EXPORT_KIND
    finally:
        await _delete_archives(db_session, studio)


async def test_a_backup_older_than_a_day_no_longer_counts_against_the_quota(
    client: AsyncClient, db_session: AsyncSession, machine: tuple[MachineModel, str]
) -> None:
    studio, headers = await _owned_studio(db_session, machine, "pro")
    try:
        first = await client.post(f"/api/v1/studios/{studio.id}/backups", headers=headers)
        assert first.status_code == 201
        await db_session.execute(
            update(StudioExportModel)
            .where(StudioExportModel.studio_id == studio.id)
            .values(created_at=datetime.now(UTC) - timedelta(days=1, minutes=1))
        )
        await db_session.commit()

        second = await client.post(f"/api/v1/studios/{studio.id}/backups", headers=headers)
        assert second.status_code == 201
    finally:
        await _delete_archives(db_session, studio)


async def test_undeclared_retention_falls_back_to_the_export_retention(
    db_session: AsyncSession,
) -> None:
    studio = StudioModel(slug=f"bk-{uuid.uuid4().hex[:8]}", name="Backup", plan="pro")
    db_session.add(studio)
    await db_session.commit()
    await db_session.execute(
        update(PlanLimitModel)
        .where(
            PlanLimitModel.plan_code == "pro",
            PlanLimitModel.limit_key == entitlements_service.BACKUP_DAILY_RETENTION_DAYS,
        )
        .values(max_value=None)
    )
    await db_session.flush()

    days = await entitlements_service.backup_retention_days(db_session, studio.id)

    assert days == get_settings().export_retention_days
