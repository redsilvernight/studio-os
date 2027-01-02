"""Verdict of an applied suggestion and its way back (docs/IMPROVEMENT_CONTRACT.md,
sections 2 and 7)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.event import EventModel
from studio_api.db.models.improvement import ImprovementModel
from studio_api.db.models.library import LibraryResourceModel, LibraryResourceVersionModel
from studio_api.services.improvement_monitor import STAGES
from studio_api.services.improvements import purge_details

from tests.api.test_foundational_decisions import _human
from tests.api.test_improvement_apply import _library, _new_version, _retire
from tests.api.test_improvement_execution import _hook, _setting
from tests.api.test_improvements import RULE, URL, _act, _body, _deposit, _error, _rule
from tests.api.test_studio_isolation_projects import Actor, _actor

pytestmark = pytest.mark.isolation

BETTER = {"before": 20, "after": 20, "low": -0.6, "high": -0.2}
NOISE = {"before": 20, "after": 20, "low": -0.3, "high": 0.4}
WORSE = {"before": 20, "after": 20, "low": 0.2, "high": 0.9}
FEW = {"before": 20, "after": 9, "low": -0.9, "high": -0.5}


class _World:
    def __init__(self, client: AsyncClient, session: AsyncSession, owner: Actor) -> None:
        self.client, self.session, self.owner = client, session, owner
        self.human: dict[str, str] = {}
        self.id = ""

    async def age(self, days: int) -> None:
        """Everything done so far happened `days` ago, the application last."""
        at = datetime.now(UTC) - timedelta(days=days, minutes=5)
        await self.session.execute(
            update(LibraryResourceModel).values(updated_at=at - timedelta(days=120))
        )
        row = await self.row()
        row.applied_at = at
        if row.previous_changed_at is not None:
            row.previous_changed_at = at - timedelta(days=120)
        if row.applied_resource_id:
            await self.session.execute(
                update(LibraryResourceModel)
                .where(LibraryResourceModel.id == row.applied_resource_id)
                .values(updated_at=at)
            )
        await self.session.flush()

    async def row(self) -> ImprovementModel:
        row = await self.session.get(ImprovementModel, uuid.UUID(self.id))
        assert row is not None
        await self.session.refresh(row)
        return row

    async def send(self, days: int, **fields: Any) -> Response:
        return await self.client.post(
            f"{URL}/{self.id}/measure",
            json={
                "expected_version": (await self.row()).version,
                "window_days": days,
                "same_model": True,
                **fields,
            },
            headers=self.owner.headers,
        )

    async def measure(self, days: int, **fields: Any) -> dict[str, Any]:
        response = await self.send(days, **fields)
        assert response.status_code == 200, response.text
        return dict(response.json())

    async def revert(self) -> Response:
        return await self.client.post(
            f"{URL}/{self.id}/revert",
            json={"expected_version": (await self.row()).version},
            headers=self.human,
        )


@pytest.fixture
async def world(client: AsyncClient, db_session: AsyncSession) -> _World:
    """A studio rule, whose second version comes from an approved suggestion."""
    world = _World(client, db_session, await _actor(db_session, "owner"))
    world.human = await _human(db_session, world.owner)
    await _rule(client, world.human, "studio", "slow-rule", "Un.")
    body = _body("studio", change=_new_version("slow-rule"))
    row = await _deposit(client, world.owner.headers, body)
    applied = await _act(client, world.human, row, "approve")
    assert applied.json()["state"] == "applied", applied.text
    world.id = row["id"]
    return world


async def _version(world: _World) -> int | None:
    rule = (await _library(world.client, world.owner))["slow-rule"]
    return rule["active_version"]  # type: ignore[no-any-return]


@pytest.mark.parametrize(
    ("fields", "state"),
    [
        ({"cause": BETTER, "gain_usd_30d": "3.10"}, "confirmed"),
        ({"cause": NOISE, "gain_usd_30d": "3.10"}, "inconclusive"),
        ({"cause": BETTER}, "inconclusive"),  # nothing measured is not a gain
        ({"cause": BETTER, "gain_usd_30d": "3.10", "same_model": False}, "inconclusive"),
    ],
)
async def test_the_verdict_at_thirty_days(
    world: _World, fields: dict[str, Any], state: str
) -> None:
    await world.age(30)
    told = await world.measure(30, **fields)
    assert told["state"] == state
    gain = told["measured_gain_usd_30d"]
    assert (gain is not None and float(gain) == 3.1) is (state == "confirmed")
    assert await _version(world) == 2


async def test_no_gain_is_counted_without_enough_sessions(world: _World) -> None:
    for days in STAGES:
        await world.age(days)
        told = await world.measure(days, cause=FEW, gain_usd_30d="9")
        assert told["measured_gain_usd_30d"] is None
        assert told["state"] == ("applied" if days < STAGES[-1] else "inconclusive")
        assert _error(await world.send(days, cause=BETTER)) == (409, "improvement_measure_not_due")


async def test_a_clear_degradation_goes_back_alone_and_is_told(world: _World) -> None:
    await world.age(14)
    told = await world.measure(14, cause=BETTER, cost=WORSE)
    assert (told["state"], told["state_reason"]) == ("reverted", "degraded")
    assert told["measured_gain_usd_30d"] is None
    assert await _version(world) == 1

    alerts = await world.client.get(f"{URL}?alert=true", headers=world.owner.headers)
    assert [item["id"] for item in alerts.json()["items"]] == [world.id]
    payloads = (await world.session.scalars(select(EventModel.payload))).all()
    assert any(world.id in str(payload) for payload in payloads)
    # Tried here and not kept: the same change does not come back.
    again = await world.client.post(
        URL,
        json=_body("studio", change=_new_version("slow-rule")),
        headers=world.owner.headers,
    )
    assert again.status_code == 409, again.text


async def test_a_mild_degradation_waits_for_the_verdict(world: _World) -> None:
    await world.age(14)
    mild = {**WORSE, "low": 0.02}
    assert (await world.measure(14, cause=mild))["state"] == "applied"
    await world.age(30)
    assert (await world.measure(30, cause=mild))["state"] == "inconclusive"


async def test_something_else_changed_meanwhile(world: _World) -> None:
    await world.age(30)
    await _rule(world.client, world.human, "studio", "unrelated", "Autre.")
    told = await world.measure(30, cause=WORSE)
    assert told["result"]["attributable"] is False
    assert (told["state"], told["state_reason"]) == ("inconclusive", "degraded_not_attributable")
    assert await _version(world) == 2
    assert (await world.revert()).json()["state"] == "reverted"  # a person still may
    assert await _version(world) == 1


async def test_a_definition_changed_just_before_proves_nothing(world: _World) -> None:
    await world.age(30)
    row = await world.row()
    assert row.applied_at is not None and row.previous_changed_at is not None
    row.previous_changed_at = row.applied_at - timedelta(days=5)
    await world.session.flush()
    told = await world.measure(30, cause=WORSE)
    assert (told["state"], told["state_reason"]) == ("inconclusive", "degraded_not_attributable")
    assert await _version(world) == 2


async def test_without_any_measure_it_ends_inconclusive(world: _World) -> None:
    async def listed(state: str) -> list[str | None]:
        page = await world.client.get(f"{URL}?state={state}", headers=world.owner.headers)
        return [item["state_reason"] for item in page.json()["items"]]

    await world.age(119)
    assert await listed("applied") == [None]
    await world.age(120)
    assert await listed("applied") == [] and await listed("inconclusive") == ["not_measured"]
    assert _error(await world.send(120, cause=BETTER)) == (409, "improvement_measure_not_due")
    # Its cause is free again.
    body = _body("studio", change={**_new_version("slow-rule"), "base_version": 2})
    again = await world.client.post(URL, json=body, headers=world.owner.headers)
    assert again.status_code == 201, again.text
    assert (await world.row()).state == "inconclusive"
    assert (await world.revert()).json()["state"] == "reverted"


async def test_a_newer_version_is_never_overwritten(world: _World) -> None:
    resource = (await _library(world.client, world.owner))["slow-rule"]
    content = {"content_schema": "studio.library.rule/v1", "text": "Trois."}
    created = await world.client.post(
        f"/api/v1/library/{resource['id']}/versions",
        json={"title": "slow-rule", "content": content},
        headers=world.human,
    )
    assert created.status_code == 201, created.text
    fresh = (await _library(world.client, world.owner))["slow-rule"]
    activated = await world.client.post(
        f"/api/v1/library/{resource['id']}/activate",
        json={"version": 3, "expected_resource_version": fresh["version"]},
        headers=world.human,
    )
    assert activated.status_code == 200, activated.text
    assert _error(await world.revert()) == (409, "improvement_newer_version")
    await world.age(30)
    told = await world.measure(30, cause=WORSE)
    assert (told["state"], told["state_reason"]) == ("inconclusive", "newer_version")
    assert await _version(world) == 3


async def test_a_measure_comes_at_its_time(world: _World) -> None:
    await world.age(13)
    assert _error(await world.send(14, cause=BETTER)) == (409, "improvement_measure_not_due")
    await world.age(30)
    for days in (14, 60):  # not the time since the application
        assert (await world.send(days, cause=BETTER)).status_code == 422


@pytest.mark.parametrize("action", ["disable_definition", "delete_definition"])
async def test_a_retirement_is_undone(
    client: AsyncClient, db_session: AsyncSession, action: str
) -> None:
    world = _World(client, db_session, await _actor(db_session, "owner"))
    world.human = await _human(db_session, world.owner)
    await _rule(client, world.human, "studio", "slow-rule", "Un.")
    body = _body("studio", change=_retire(action, "slow-rule"))
    row = await _deposit(client, world.owner.headers, body)
    assert (await _act(client, world.human, row, "approve")).json()["state"] == "applied"
    world.id = row["id"]
    told = (await world.revert()).json()
    assert (told["state"], told["state_reason"]) == ("reverted", "asked")
    rule = (await _library(client, world.owner))["slow-rule"]
    assert (rule["status"], rule["active_version"]) == ("active", 1)


async def test_a_creation_is_undone_by_a_deletion(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    world = _World(client, db_session, await _actor(db_session, "owner"))
    world.human = await _human(db_session, world.owner)
    row = await _deposit(client, world.owner.headers, _body("studio"))
    assert (await _act(client, world.human, row, "approve")).json()["state"] == "applied"
    world.id = row["id"]
    assert (await world.revert()).json()["state"] == "reverted"
    assert "read-first" not in await _library(client, world.owner)
    assert "read-first" in await _library(client, world.owner, query="&deleted=true")


async def test_a_local_setting_goes_back_through_its_workstation(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    world = _World(client, db_session, await _actor(db_session, "owner"))
    world.human = await _human(db_session, world.owner)
    await _hook(client, world.owner.headers, "notice")
    row = await _deposit(client, world.owner.headers, _body(change=_setting(world.owner)))
    world.id = row["id"]
    assert (await _act(client, world.human, row, "approve")).json()["state"] == "approved"

    async def tell(status: str, **fields: Any) -> dict[str, Any]:
        response = await client.post(
            f"{URL}/{world.id}/execution",
            json={"expected_version": (await world.row()).version, "status": status, **fields},
            headers=world.owner.headers,
        )
        assert response.status_code == 200, response.text
        return dict(response.json())

    await tell("started")
    assert (await tell("applied"))["state"] == "applied"
    await world.age(14)
    told = await world.measure(14, cause=WORSE)
    assert told["state"] == "applied" and told["revert_requested_at"]
    assert told["measure_due"] is False
    url = f"{URL}?state=approved"
    for query, expected in (("", []), ("&with_reverts=true", [world.id])):
        listed = await client.get(url + query, headers=world.owner.headers)
        assert [item["id"] for item in listed.json()["items"]] == expected

    # A failure leaves the change and lets a person ask again.
    await tell("started")
    failed = await tell("failed", reason="file_modified")
    assert (failed["state"], failed["state_reason"]) == ("applied", "file_modified")
    assert failed["revert_requested_at"] is None
    assert (await world.revert()).json()["revert_requested_at"]
    # Nobody answers for seven days: a person may ask again.
    assert _error(await world.revert())[0] == 409
    stored = await world.row()
    stored.revert_requested_at = datetime.now(UTC) - timedelta(days=7)
    await db_session.flush()
    read = (await client.get(f"{URL}/{world.id}", headers=world.owner.headers)).json()
    assert (read["revert_requested_at"], read["state_reason"]) == (None, "revert_no_answer")
    # A measure that comes first forgets that request.
    await world.age(30)
    told = await world.measure(30, cause=FEW)
    assert (told["state"], told["state_reason"]) == ("applied", None)
    # Measured once, then never again: it is not told as unmeasured.
    await world.age(120)
    read = (await client.get(f"{URL}/{world.id}", headers=world.owner.headers)).json()
    assert (read["state"], read["state_reason"]) == ("inconclusive", None)
    assert (await world.revert()).json()["revert_requested_at"]
    # What a workstation still needs is never purged.
    (await world.row()).state_changed_at = datetime.now(UTC) - timedelta(days=400)
    await db_session.flush()
    assert await purge_details(db_session) == 0
    await tell("started")
    assert (await tell("applied"))["state"] == "reverted"


async def test_undoing_a_studio_creation_gives_the_platform_definition_back(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    world = _World(client, db_session, await _actor(db_session, "owner"))
    world.human = await _human(db_session, world.owner)
    platform = LibraryResourceModel(
        kind="rule",
        stable_key="read-first",
        scope="platform",
        status="active",
        active_version=1,
        owner_user_id=world.owner.user_id,
        created_by_user_id=world.owner.user_id,
    )
    db_session.add(platform)
    await db_session.flush()
    db_session.add(
        LibraryResourceVersionModel(
            resource_id=platform.id,
            version=1,
            title="Plateforme",
            content=RULE,
            created_by_user_id=world.owner.user_id,
        )
    )
    await db_session.flush()
    row = await _deposit(client, world.owner.headers, _body("studio"))
    assert (await _act(client, world.human, row, "approve")).json()["state"] == "applied"
    world.id = row["id"]
    assert (await world.revert()).json()["state"] == "reverted"
    rule = (await _library(client, world.owner, daemon=True))["read-first"]
    assert (rule["scope"], rule["status"]) == ("platform", "active")
