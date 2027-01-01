"""A deposit and a change of members exclude each other (section 1)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import delete, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.studio import StudioMembershipModel, StudioModel
from studio_api.db.models.user import UserModel
from studio_api.services import improvements as service
from studio_api.services.studio_deletion import _delete_studio_rows

from tests.api.test_decisions_concurrency import (  # noqa: F401 - fixtures
    real_client,
    real_engine,
)
from tests.api.test_improvements import URL, _body, _member
from tests.api.test_studio_isolation_projects import Actor, _actor

pytestmark = pytest.mark.isolation


@pytest_asyncio.fixture
async def pair(
    real_engine: AsyncEngine,  # noqa: F811
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], Actor, Actor]]:
    factory = async_sessionmaker(real_engine, expire_on_commit=False)
    async with factory() as session:
        owner = await _actor(session, "owner")
        member = await _member(session, owner.studio, "member")
        await session.commit()
    yield factory, owner, member
    people = (owner.user_id, member.user_id)
    async with factory() as session:
        await _delete_studio_rows(session, owner.studio.id)
        await session.execute(delete(StudioModel).where(StudioModel.id == owner.studio.id))
        await session.execute(delete(MachineModel).where(MachineModel.owner_user_id.in_(people)))
        await session.execute(delete(UserModel).where(UserModel.id.in_(people)))
        await session.commit()


async def test_a_deposit_waits_for_a_promotion_in_progress(
    pair: tuple[async_sessionmaker[AsyncSession], Actor, Actor],
    real_client: AsyncClient,  # noqa: F811
) -> None:
    factory, owner, member = pair
    async with factory() as session:
        await session.execute(
            update(StudioMembershipModel)
            .where(
                StudioMembershipModel.studio_id == owner.studio.id,
                StudioMembershipModel.user_id == member.user_id,
            )
            .values(role="admin")
        )
        await service.managers_changed(session, owner.studio.id)
        deposit = asyncio.create_task(
            real_client.post(URL, json=_body("studio"), headers=owner.headers)
        )
        done, _ = await asyncio.wait({deposit}, timeout=1)
        assert not done
        await session.commit()
    response = await deposit
    assert (response.status_code, response.json()["approvals_required"]) == (201, 2)


async def test_a_deposit_does_not_outlive_the_departure_of_its_author(
    pair: tuple[async_sessionmaker[AsyncSession], Actor, Actor],
    real_client: AsyncClient,  # noqa: F811
) -> None:
    factory, owner, member = pair
    async with factory() as session:
        await session.execute(
            delete(StudioMembershipModel).where(
                StudioMembershipModel.studio_id == owner.studio.id,
                StudioMembershipModel.user_id == member.user_id,
            )
        )
        await service.member_left(session, owner.studio.id, member.user_id)
        deposit = asyncio.create_task(real_client.post(URL, json=_body(), headers=member.headers))
        done, _ = await asyncio.wait({deposit}, timeout=1)
        assert not done
        await session.commit()
    assert (await deposit).status_code == 403


async def test_two_simultaneous_deposits_make_one_suggestion(
    pair: tuple[async_sessionmaker[AsyncSession], Actor, Actor],
    real_client: AsyncClient,  # noqa: F811
) -> None:
    _, owner, _ = pair
    responses = await asyncio.gather(
        *(real_client.post(URL, json=_body(), headers=owner.headers) for _ in range(5))
    )
    assert sorted(r.status_code for r in responses) == [200, 200, 200, 200, 201]
    assert len({r.json()["id"] for r in responses}) == 1
