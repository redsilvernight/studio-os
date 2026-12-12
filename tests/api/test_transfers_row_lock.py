"""A writer that read a transfer before a concurrent deletion committed must
wait on the row and then see it deleted, never write over it."""

from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import UTC, datetime
from typing import cast

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import delete, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.plan import StudioPlanCounterModel
from studio_api.db.models.project import ProjectModel
from studio_api.db.models.project_membership import ProjectMembershipModel
from studio_api.db.models.transfer import TransferModel
from studio_api.db.models.user import UserModel
from studio_api.services import projects, provisioning
from studio_api.services import transfers as transfers_service
from studio_api.services.authz import Principal, load_principal
from studio_api.settings import get_settings
from studio_api.storage.provider import StorageProvider

pytestmark = pytest.mark.infra("postgres")

Contender = Callable[[AsyncSession, Principal, TransferModel, StorageProvider], Awaitable[object]]


@pytest_asyncio.fixture(autouse=True)
async def _cleanup_transfer_storage() -> AsyncIterator[None]:
    yield


class _HeldStorage:
    def __init__(self) -> None:
        self.purging = asyncio.Event()
        self.release = asyncio.Event()

    async def list_multipart_uploads(self, prefix: str = "") -> list[dict[str, object]]:
        return []

    async def delete_object(self, object_key: str) -> None:
        self.purging.set()
        await self.release.wait()

    def presign_put(self, object_key: str, content_type: str, content_md5: str) -> str:
        return "http://storage.test/put"


@pytest_asyncio.fixture
async def committed_transfer() -> AsyncIterator[tuple[AsyncEngine, Principal, uuid.UUID]]:
    configured = os.environ["STUDIO_TEST_DATABASE_URL"]
    url = make_url(configured)
    if url.host not in {"127.0.0.1", "localhost", "::1"} or "test" not in (url.database or ""):
        pytest.fail("concurrency tests require an explicitly configured local test database")
    engine = create_async_engine(configured)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as setup:
        user = await provisioning.create_user(
            setup, "Transfer Racer", f"{uuid.uuid4()}@example.test", "developer"
        )
        machine, _ = await provisioning.create_machine(setup, user.id, "transfer-racer")
        project = await projects.create_project(
            setup, f"xfer-race-{uuid.uuid4().hex}", "Transfer race", None, creator=user
        )
        principal = await load_principal(setup, machine)
        transfer = TransferModel(
            studio_id=principal.studio_id,
            transfer_code=f"TRF-{uuid.uuid4().hex[:8].upper()}",
            sender_user_id=user.id,
            category="temporary",
            filename="report.bin",
            object_key=f"studio/race/{uuid.uuid4()}/report.bin",
            content_type="application/octet-stream",
            size_bytes=13,
            status="created",
            created_at=datetime.now(UTC),
        )
        setup.add(transfer)
        await setup.commit()
    try:
        yield engine, principal, transfer.id
    finally:
        async with factory() as cleanup:
            await cleanup.execute(delete(TransferModel).where(TransferModel.id == transfer.id))
            await cleanup.execute(
                delete(ProjectMembershipModel).where(
                    ProjectMembershipModel.project_id == project.id
                )
            )
            await cleanup.execute(delete(ProjectModel).where(ProjectModel.id == project.id))
            await cleanup.execute(delete(MachineModel).where(MachineModel.id == machine.id))
            await cleanup.execute(delete(UserModel).where(UserModel.id == user.id))
            await cleanup.execute(
                delete(StudioPlanCounterModel).where(
                    StudioPlanCounterModel.studio_id == principal.studio_id
                )
            )
            await cleanup.commit()
        await engine.dispose()


async def _acknowledge(
    session: AsyncSession,
    principal: Principal,
    transfer: TransferModel,
    storage: StorageProvider,
) -> object:
    return await transfers_service.acknowledge_download(session, principal, transfer)


async def _initiate(
    session: AsyncSession,
    principal: Principal,
    transfer: TransferModel,
    storage: StorageProvider,
) -> object:
    return await transfers_service.initiate_upload(
        session, principal, storage, get_settings(), transfer, "bWQ1"
    )


async def _wait_until_blocked(engine: AsyncEngine, contender: asyncio.Task[object]) -> None:
    query = text(
        "SELECT count(*) FROM pg_stat_activity "
        "WHERE datname = current_database() AND wait_event_type = 'Lock'"
    )
    while not contender.done():
        async with engine.connect() as connection:
            if await connection.scalar(query):
                return
        await asyncio.sleep(0.05)


@pytest.mark.parametrize("action", [_acknowledge, _initiate], ids=["acknowledge", "initiate"])
async def test_writer_waits_for_a_concurrent_deletion_and_is_refused(
    committed_transfer: tuple[AsyncEngine, Principal, uuid.UUID], action: Contender
) -> None:
    engine, principal, transfer_id = committed_transfer
    factory = async_sessionmaker(engine, expire_on_commit=False)
    held = _HeldStorage()
    storage = cast(StorageProvider, held)

    async with factory() as deleting, factory() as writing:
        # Both read the live row before the deletion starts.
        to_delete = await deleting.get(TransferModel, transfer_id)
        stale = await writing.get(TransferModel, transfer_id)
        assert to_delete is not None and stale is not None
        deletion = asyncio.create_task(
            transfers_service.delete_transfer(deleting, principal, storage, to_delete)
        )
        await asyncio.wait_for(held.purging.wait(), timeout=10)
        contender = asyncio.create_task(action(writing, principal, stale, storage))
        await asyncio.wait_for(_wait_until_blocked(engine, contender), timeout=10)
        held.release.set()
        await asyncio.wait_for(deletion, timeout=10)
        with pytest.raises(HTTPException) as refused:
            await asyncio.wait_for(contender, timeout=10)

    assert refused.value.detail == {"error_code": "transfer_deleted"}
    async with factory() as check:
        row = await check.get(TransferModel, transfer_id)
        assert row is not None and row.status == "deleted"
