"""Foundational level of a Decision: who proposes, who validates, the ceiling."""

from __future__ import annotations

import asyncio
import os
import uuid
from dataclasses import replace
from datetime import UTC, datetime

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from studio_api.db.models.decision import DecisionModel
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.studio import StudioMembershipModel, StudioModel
from studio_api.db.models.user import UserModel
from studio_api.jwt_auth import create_access_token
from studio_api.services import decisions as decisions_service
from studio_api.services.authz import load_principal
from studio_api.settings import get_settings
from studio_contracts.decisions import FOUNDATIONAL_MAX_PER_SCOPE, FOUNDATIONAL_SUMMARY_MAX_CHARS

from tests.api.test_studio_isolation_projects import Actor, _actor, _create_project

TEXT = {"summary": "Every service validates its inputs."}


async def _human(session: AsyncSession, actor: Actor) -> dict[str, str]:
    user = await session.get(UserModel, actor.user_id)
    assert user is not None
    token = create_access_token(user, actor.machine, get_settings())
    return {**actor.headers, "Authorization": f"Bearer {token}"}


async def _decision(
    session: AsyncSession, actor: Actor, project_id: str | None, status: str = "accepted"
) -> DecisionModel:
    row = DecisionModel(
        studio_id=actor.studio.id,
        readable_id=f"DEC-T{uuid.uuid4().hex[:8]}",
        project_id=uuid.UUID(project_id) if project_id else None,
        title="Inputs",
        body="long body",
        status=status,
        proposed_by_type="agent",
        proposed_by_id=actor.user_id,
    )
    session.add(row)
    await session.commit()
    return row


async def _call(
    client: AsyncClient, headers: dict[str, str], decision: DecisionModel, action: str, body=TEXT
) -> Response:
    return await client.post(
        f"/api/v1/decisions/{decision.id}/foundational/{action}",
        headers=headers,
        json=None if action == "withdraw" else body,
    )


def _error(response: Response) -> tuple[int, str]:
    return response.status_code, response.json()["detail"]["error_code"]


async def test_a_machine_proposes_a_human_manager_validates_then_withdraws(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    decision = await _decision(db_session, owner, project)
    listed = await client.get(f"/api/v1/decisions?project_id={project}", headers=owner.headers)
    assert not [key for key in listed.json()[0] if key.startswith("foundational")]

    proposed = await _call(client, owner.headers, decision, "propose")
    assert proposed.status_code == 200, proposed.text
    assert proposed.json()["foundational_status"] == "proposed"
    assert "foundational_validated_at" not in proposed.json()

    final = {"summary": "  Reworded by the human.  "}
    validated = await _call(client, human, decision, "validate", final)
    assert validated.status_code == 200, validated.text
    body = validated.json()
    assert body["foundational_status"] == "validated"
    assert body["foundational_summary"] == "Reworded by the human."
    assert body["foundational_validated_by"] == str(owner.user_id)
    assert body["foundational_validated_at"]

    # A proposal never rewrites what a human validated.
    again = await _call(client, owner.headers, decision, "propose")
    assert _error(again) == (409, "invalid_foundational_transition")

    withdrawn = await _call(client, human, decision, "withdraw")
    assert withdrawn.status_code == 200
    assert withdrawn.json()["status"] == "accepted"
    assert not [key for key in withdrawn.json() if key.startswith("foundational")]
    twice = await _call(client, human, decision, "withdraw")
    assert _error(twice) == (409, "invalid_foundational_transition")


async def test_the_foundational_filter_adds_the_studio_scope_and_leaks_nothing(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner, stranger = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    sibling = await _create_project(client, owner)
    foreign = await _create_project(client, stranger)

    async def level(actor: Actor, scope: str | None, action: str) -> str:
        decision = await _decision(db_session, actor, scope)
        headers = await _human(db_session, actor)
        assert (await _call(client, headers, decision, action)).status_code == 200
        return str(decision.id)

    async def ids(query: str, headers: dict[str, str] = human) -> set[str]:
        response = await client.get(f"/api/v1/decisions{query}", headers=headers)
        assert response.status_code == 200, response.text
        return {row["id"] for row in response.json()}

    studio = {await level(owner, None, action) for action in ("propose", "validate")}
    own = {await level(owner, project, action) for action in ("propose", "validate")}
    other = await level(owner, sibling, "validate")
    hidden = {await level(stranger, scope, "validate") for scope in (None, foreign)}
    plain = str((await _decision(db_session, owner, project)).id)
    plain_studio = str((await _decision(db_session, owner, None)).id)

    assert await ids(f"?project_id={project}&foundational=true") == studio | own
    assert await ids("?foundational=true") == studio | own | {other}
    # Without `true`, `project_id` keeps its meaning: that project only.
    assert await ids(f"?project_id={project}") == own | {plain}
    assert await ids(f"?project_id={project}&foundational=false") == {plain}
    assert await ids("") == studio | own | {other, plain, plain_studio}

    assert await ids("?foundational=true", stranger.headers) == hidden
    refused = await client.get(
        f"/api/v1/decisions?project_id={project}&foundational=true", headers=stranger.headers
    )
    unfiltered = await client.get(
        f"/api/v1/decisions?project_id={project}", headers=stranger.headers
    )
    assert refused.status_code == unfiltered.status_code in (403, 404)


@pytest.mark.parametrize("scope", ["project", "studio"])
@pytest.mark.parametrize("action", ["validate", "withdraw"])
async def test_a_machine_token_of_the_owner_cannot_decide(
    client: AsyncClient, db_session: AsyncSession, action: str, scope: str
) -> None:
    owner = await _actor(db_session, "owner")
    project = await _create_project(client, owner) if scope == "project" else None
    decision = await _decision(db_session, owner, project)
    assert (await _call(client, owner.headers, decision, "propose")).status_code == 200

    refused = await _call(client, owner.headers, decision, action)

    assert _error(refused) == (403, "foundational_requires_user_session")
    await db_session.refresh(decision)
    assert decision.foundational_status == "proposed"


@pytest.mark.parametrize("role", ["member", "viewer"])
@pytest.mark.parametrize("action", ["validate", "withdraw"])
async def test_a_signed_in_human_without_the_studio_role_cannot_decide(
    client: AsyncClient, db_session: AsyncSession, action: str, role: str
) -> None:
    owner = await _actor(db_session, "owner")
    decision = await _decision(db_session, owner, None)
    assert (await _call(client, owner.headers, decision, "propose")).status_code == 200
    simple = await _actor(db_session, role)
    db_session.add(
        StudioMembershipModel(studio_id=owner.studio.id, user_id=simple.user_id, role=role)
    )
    await db_session.commit()
    headers = {**await _human(db_session, simple), "X-Studio-Id": str(owner.studio.id)}

    refused = await _call(client, headers, decision, action)

    assert _error(refused) == (403, "forbidden")
    await db_session.refresh(decision)
    assert decision.foundational_status == "proposed"


async def test_the_owner_of_another_studio_does_not_even_see_it(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    mine, other = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    decision = await _decision(db_session, mine, None)
    human = await _human(db_session, other)
    for action in ("propose", "validate", "withdraw"):
        assert (await _call(client, human, decision, action)).status_code == 404


async def test_only_an_accepted_decision_is_validated(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    for status in ("proposed", "refused", "superseded"):
        decision = await _decision(db_session, owner, None, status)
        refused = await _call(client, human, decision, "validate")
        assert _error(refused) == (409, "invalid_foundational_transition")
        proposed = await _call(client, owner.headers, decision, "propose")
        assert proposed.status_code == (200 if status == "proposed" else 409)


async def test_the_summary_is_bounded_and_clean(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    decision = await _decision(db_session, owner, None)
    secret = "token: sk-ant-" + "a1B2c3D4" * 6
    for action, headers in (("propose", owner.headers), ("validate", human)):
        for summary in ("x" * (FOUNDATIONAL_SUMMARY_MAX_CHARS + 1), "   ", "a\x00b", secret):
            refused = await _call(client, headers, decision, action, {"summary": summary})
            assert refused.status_code == 422, (action, summary[:20], refused.text)
        missing = await _call(client, headers, decision, action, {})
        assert missing.status_code == 422
    longest = {"summary": "x" * FOUNDATIONAL_SUMMARY_MAX_CHARS}
    assert (await _call(client, human, decision, "validate", longest)).status_code == 200


async def test_the_ceiling_counts_validated_decisions_of_one_scope(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    held = [await _decision(db_session, owner, project) for _ in range(FOUNDATIONAL_MAX_PER_SCOPE)]
    for decision in held:
        assert (await _call(client, human, decision, "validate")).status_code == 200
    extra = await _decision(db_session, owner, project)
    # A request is not a place taken.
    assert (await _call(client, owner.headers, extra, "propose")).status_code == 200

    refused = await _call(client, human, extra, "validate")

    assert _error(refused) == (409, "foundational_limit_reached")
    assert refused.json()["detail"]["limit"] == 10
    assert refused.json()["detail"]["scope"] == "project"
    # Rewording one already there is not an eleventh.
    assert (await _call(client, human, held[0], "validate")).status_code == 200
    # Another scope has its own ceiling.
    for other in (None, await _create_project(client, owner)):
        decision = await _decision(db_session, owner, other)
        assert (await _call(client, human, decision, "validate")).status_code == 200
    # Withdrawing frees the place.
    assert (await _call(client, human, held[1], "withdraw")).status_code == 200
    assert (await _call(client, human, extra, "validate")).status_code == 200


async def test_superseding_a_validated_foundational_needs_the_same_human(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    decision = await _decision(db_session, owner, None)
    assert (await _call(client, human, decision, "validate")).status_code == 200
    path = f"/api/v1/decisions/{decision.id}/supersede"

    refused = await client.post(path, headers=owner.headers)
    assert _error(refused) == (403, "foundational_requires_user_session")

    done = await client.post(path, headers=human)
    assert done.status_code == 200, done.text
    assert done.json()["status"] == "superseded"
    assert not [key for key in done.json() if key.startswith("foundational")]


async def test_refusing_a_decision_drops_its_proposed_level(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    decision = await _decision(db_session, owner, None, "proposed")
    assert (await _call(client, owner.headers, decision, "propose")).status_code == 200
    refused = await client.post(
        f"/api/v1/decisions/{decision.id}/refuse", headers=owner.headers, json={"reason": "no"}
    )
    assert refused.status_code == 200, refused.text
    assert "foundational_status" not in refused.json()


async def test_concurrent_validations_never_exceed_the_ceiling() -> None:
    """Real, independently committing connections: a shared session cannot race."""
    engine = create_async_engine(os.environ["STUDIO_TEST_DATABASE_URL"], pool_size=6)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with factory() as session:
            owner = await _actor(session, "owner")
            rows = [
                await _decision(session, owner, None) for _ in range(FOUNDATIONAL_MAX_PER_SCOPE + 5)
            ]
            for row in rows[: FOUNDATIONAL_MAX_PER_SCOPE - 1]:
                row.foundational_status = "validated"
                row.foundational_validated_at = datetime.now(UTC)
            await session.commit()
            principal = replace(
                await load_principal(session, owner.machine, owner.studio.id),
                human_authenticated=True,
            )

        async def validate(row: DecisionModel) -> bool:
            async with factory() as session:
                try:
                    await decisions_service.validate_foundational(session, principal, row.id, "s")
                except Exception as exc:
                    assert getattr(exc, "status_code", None) == 409, exc
                    return False
                return True

        outcomes = await asyncio.gather(
            *(validate(r) for r in rows[FOUNDATIONAL_MAX_PER_SCOPE - 1 :])
        )
        async with factory() as session:
            held = await session.scalar(
                select(func.count())
                .select_from(DecisionModel)
                .where(
                    DecisionModel.studio_id == owner.studio.id,
                    DecisionModel.foundational_status == "validated",
                )
            )
        assert outcomes.count(True) == 1
        assert held == FOUNDATIONAL_MAX_PER_SCOPE
    finally:
        async with factory() as session:
            await session.execute(
                delete(DecisionModel).where(DecisionModel.studio_id == owner.studio.id)
            )
            await session.execute(
                delete(StudioMembershipModel).where(StudioMembershipModel.user_id == owner.user_id)
            )
            await session.execute(
                delete(MachineModel).where(MachineModel.owner_user_id == owner.user_id)
            )
            await session.execute(delete(UserModel).where(UserModel.id == owner.user_id))
            await session.execute(delete(StudioModel).where(StudioModel.id == owner.studio.id))
            await session.commit()
        await engine.dispose()
