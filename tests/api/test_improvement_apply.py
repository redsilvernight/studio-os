"""Application of an approved library suggestion and its follow-up by workstation
(docs/IMPROVEMENT_CONTRACT.md, sections 2, 3 and 8)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.event import EventModel
from studio_api.db.models.improvement import ImprovementModel
from studio_api.db.models.library import (
    LibraryResourceLinkModel,
    LibraryResourceModel,
    LibraryResourceVersionModel,
)
from studio_api.main import app
from studio_api.services.library import resolve_definition
from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.daemon.skills_bridge import (
    apply_definition_sync,
    fetch_library_projections,
    plan_library_sync,
)
from studio_client.skill_sync import apply_skill_sync
from studio_client.tokens import MemoryTokenStore
from studio_contracts.library import LibraryKind

from tests.api.test_foundational_decisions import _human
from tests.api.test_improvements import RULE, URL, _act, _body, _deposit, _error, _member, _rule
from tests.api.test_library_isolation_reads import _principal
from tests.api.test_studio_isolation_projects import Actor, _actor, _create_project

pytestmark = pytest.mark.isolation

LIBRARY = "/api/v1/library"


async def _library(
    client: AsyncClient, actor: Actor, *, daemon: bool = False, query: str = ""
) -> dict[str, dict[str, Any]]:
    headers = {**actor.headers, **({"X-Studio-Client": "daemon"} if daemon else {})}
    response = await client.get(f"{LIBRARY}?limit=500{query}", headers=headers)
    assert response.status_code == 200, response.text
    return {item["stable_key"]: item for item in response.json()}


async def _report(
    client: AsyncClient, actor: Actor, *, age: float = 0, expected: int = 200, **fields: Any
) -> None:
    now = datetime.now(UTC)
    body = {
        "machine_id": str(actor.machine.id),
        "client_timestamp": now.isoformat(),
        "library_sync": {
            "started_at": (now - timedelta(seconds=age)).isoformat(),
            "state": "done",
            **fields,
        },
    }
    response = await client.post("/api/v1/heartbeats", json=body, headers=actor.headers)
    assert response.status_code == expected, response.text


async def _deployment(client: AsyncClient, headers: dict[str, str], row_id: str) -> dict[str, Any]:
    response = await client.get(f"{URL}/{row_id}", headers=headers)
    assert response.status_code == 200, response.text
    return dict(response.json()["deployment"])


async def _applied_earlier(session: AsyncSession, row_id: str) -> None:
    """A pass must start after the application, transit margin included."""
    row = await session.get(ImprovementModel, uuid.UUID(row_id))
    assert row is not None and row.applied_at is not None
    row.applied_at -= timedelta(minutes=1)
    await session.flush()


def _new_version(key: str, base: int = 1, text: str = "Deux.") -> dict[str, Any]:
    return {
        "action": "new_definition_version",
        "kind": "rule",
        "stable_key": key,
        "base_version": base,
        "title": key,
        "content": {**RULE, "text": text},
    }


def _create(key: str) -> dict[str, Any]:
    change = _new_version(key)
    return {**change, "action": "create_definition", "base_version": None}


def _retire(action: str, key: str, base: int = 1) -> dict[str, Any]:
    return {"action": action, "kind": "rule", "stable_key": key, "base_version": base}


async def test_a_personal_change_reaches_its_owner_only(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    member = await _member(db_session, owner.studio, "member")
    events = await db_session.scalar(select(func.count()).select_from(EventModel))
    row = await _deposit(client, member.headers, _body())
    applied = await _act(client, await _human(db_session, member), row, "approve")
    assert applied.json()["state"] == "applied", applied.text
    created = (await _library(client, member, daemon=True))["read-first"]
    assert (created["scope"], created["status"], created["active_version"]) == ("user", "active", 1)
    assert created["owner_user_id"] == str(member.user_id)
    # What the workstation of the administrator installs never holds it.
    assert "read-first" not in await _library(client, owner, daemon=True)
    assert await db_session.scalar(select(func.count()).select_from(EventModel)) == events


async def test_two_throwaway_profiles_receive_what_concerns_them(
    client: AsyncClient, db_session: AsyncSession, tmp_path: Path
) -> None:
    """The real API and the real projection of two people of one studio."""
    owner = await _actor(db_session, "owner")
    member = await _member(db_session, owner.studio, "member")
    project = await _create_project(client, owner)
    await client.put(f"/api/v1/projects/{project}/members/{member.user_id}", headers=owner.headers)
    human = await _human(db_session, owner)

    async def sync(actor: Actor) -> set[str]:
        home = tmp_path / str(actor.user_id)
        home.mkdir(exist_ok=True)
        tokens = MemoryTokenStore()
        tokens.set_token("http://test", actor.headers["Authorization"].removeprefix("Bearer "))
        config = ClientConfig(
            api_base_url="http://test", profile_id="main", machine_id=actor.machine.id
        )
        async with StudioApiClient(config, tokens, transport=ASGITransport(app=app)) as api:
            projections = await fetch_library_projections(api, None)
        skills, definitions = plan_library_sync(home, projections)
        apply_skill_sync(skills)
        apply_definition_sync(definitions)
        return {path.stem for path in (home / ".claude" / "rules").glob("*.md")}

    for actor in (owner, member):
        actor.machine.studio_id = owner.studio.id
    await db_session.flush()
    personal = _body(change=_create("only-mine"))
    row = await _deposit(client, member.headers, personal)
    await _act(client, await _human(db_session, member), row, "approve")
    row = await _deposit(
        client, owner.headers, _body("studio", change=_create("for-all"), cause="error:a|b")
    )
    await _act(client, human, row, "approve")
    assert {"for-all"} <= await sync(owner) and "only-mine" not in await sync(owner)
    assert {"for-all", "only-mine"} <= await sync(member)

    change = _retire("delete_definition", "for-all")
    row = await _deposit(client, owner.headers, _body("studio", change=change))
    assert (await _act(client, human, row, "approve")).json()["state"] == "applied"
    assert "for-all" not in await sync(owner)
    assert "for-all" not in await sync(member) and "only-mine" in await sync(member)


async def test_a_studio_change_keeps_the_previous_version_and_is_announced(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    resource = await _rule(client, human, "studio", "slow-rule", "Un.")
    row = await _deposit(client, owner.headers, _body("studio", change=_new_version("slow-rule")))
    applied = (await _act(client, human, row, "approve")).json()
    assert applied["state"] == "applied"
    deployment = applied["deployment"]
    assert (deployment["version"], deployment["previous_version"]) == (2, 1)
    assert (await _library(client, owner))["slow-rule"]["active_version"] == 2
    versions = (await client.get(f"{LIBRARY}/{resource['id']}/versions", headers=human)).json()
    assert [item["content"]["text"] for item in versions] == ["Un.", "Deux."]
    types = await db_session.scalars(
        select(EventModel.event_type).where(
            EventModel.payload["resource_id"].astext == resource["id"],
            EventModel.payload["ref"].astext == "v2",
        )
    )
    assert sorted(types) == ["library.version.activated", "library.version.created"]

    # A click sent twice applies once.
    assert _error(await _act(client, human, row, "approve"))[0] == 409
    assert _error(await _act(client, human, applied, "approve")) == (
        409,
        "invalid_improvement_transition",
    )
    count = select(func.count()).where(
        LibraryResourceVersionModel.resource_id == uuid.UUID(resource["id"])
    )
    assert await db_session.scalar(count) == 2


async def test_a_moved_base_applies_nothing_and_asks_for_a_new_approval(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    admin = await _member(db_session, owner.studio, "admin")
    first, second = await _human(db_session, owner), await _human(db_session, admin)
    resource = await _rule(client, first, "studio", "slow-rule", "Un.")
    row = await _deposit(client, owner.headers, _body("studio", change=_new_version("slow-rule")))
    once = (await _act(client, first, row, "approve")).json()
    moved = await client.post(
        f"{LIBRARY}/{resource['id']}/versions",
        json={"title": "slow-rule", "content": {**RULE, "text": "Ailleurs."}},
        headers=first,
    )
    assert moved.status_code == 201, moved.text
    current = (await client.get(f"{LIBRARY}/{resource['id']}", headers=first)).json()
    await client.post(
        f"{LIBRARY}/{resource['id']}/activate",
        json={"version": 2, "expected_resource_version": current["version"]},
        headers=first,
    )
    refused = await _act(client, second, once, "approve")
    assert _error(refused) == (409, "improvement_base_changed")
    assert (await _library(client, owner))["slow-rule"]["active_version"] == 2
    read = (await client.get(f"{URL}/{row['id']}", headers=first)).json()
    assert (read["state"], read["deployment"]) == ("proposed", None)
    rebased = await client.patch(
        f"{URL}/{row['id']}",
        json={"expected_version": read["version"], "change": _new_version("slow-rule", 2)},
        headers=second,
    )
    assert rebased.json()["approvals"] == []


async def test_a_refusal_of_the_library_undoes_the_approval(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    await _rule(client, human, "studio", "base", "Base.")
    change = {
        "action": "create_definition",
        "kind": "skill",
        "stable_key": "uses-base",
        "title": "Lire",
        "content": {"content_schema": "studio.library.skill/v1", "text": "Lire."},
        "dependencies": [{"kind": "rule", "stable_key": "base", "version": 1}],
    }
    row = await _deposit(client, owner.headers, _body("studio", change=change))
    await db_session.commit()
    stored = await db_session.get(ImprovementModel, uuid.UUID(row["id"]))
    assert stored is not None
    pin = {"kind": "rule", "stable_key": "base", "version": 9}
    stored.change = {**row["change"], "dependencies": [pin]}
    await db_session.commit()
    response = await _act(client, human, row, "approve")
    assert _error(response) == (404, "pin_version_not_found")
    assert "uses-base" not in await _library(client, owner)
    read = (await client.get(f"{URL}/{row['id']}", headers=human)).json()
    assert (read["state"], read["approvals"]) == ("proposed", [])


@pytest.mark.parametrize("action", ["disable_definition", "delete_definition"])
async def test_a_retirement_is_told_to_the_workstations_and_can_be_undone(
    client: AsyncClient, db_session: AsyncSession, action: str
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    resource = await _rule(client, human, "studio", "slow-rule", "Un.")
    before = (await _library(client, owner))["slow-rule"]["version"]
    body = _body("studio", change=_retire(action, "slow-rule"))
    applied = (
        await _act(client, human, await _deposit(client, owner.headers, body), "approve")
    ).json()
    assert applied["state"] == "applied"
    deployment = applied["deployment"]
    assert (deployment["version"], deployment["previous_version"]) == (None, 1)
    deleted = action == "delete_definition"
    assert ("slow-rule" in await _library(client, owner)) is not deleted
    assert ("slow-rule" in await _library(client, owner, query="&deleted=true")) is deleted
    told = (await _library(client, owner, daemon=True))["slow-rule"]
    assert (told["status"], told["version"]) == ("deprecated", before + 1)

    restored = await client.post(
        f"{LIBRARY}/{resource['id']}/activate",
        json={"version": 1, "expected_resource_version": told["version"]},
        headers=human,
    )
    assert restored.status_code == 200, restored.text
    assert (await _library(client, owner))["slow-rule"]["status"] == "active"
    assert await _library(client, owner, query="&deleted=true") == {}


async def test_each_workstation_confirms_or_stays_pending(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    member = await _member(db_session, owner.studio, "member")
    project = await _create_project(client, owner)
    await client.put(f"/api/v1/projects/{project}/members/{member.user_id}", headers=owner.headers)
    human = await _human(db_session, owner)
    for actor in (owner, member):
        actor.machine.last_seen_at = datetime.now(UTC)
    await db_session.flush()
    row = await _deposit(client, owner.headers, _body("studio"))
    applied = (await _act(client, human, row, "approve")).json()
    assert applied["deployment"]["machines"] == {"pending": 2}
    await _applied_earlier(db_session, row["id"])

    async def states(headers: dict[str, str] = human) -> dict[str, int]:
        return dict((await _deployment(client, headers, row["id"]))["machines"])

    await _report(client, owner)
    await _report(client, member, age=3600)  # last pass before the change, then offline
    deployment = await _deployment(client, human, row["id"])
    assert deployment["machines"] == {"synced": 1, "pending": 1}
    # The workstation of someone else is counted, never named.
    assert deployment["own_machines"] == [{"name": owner.machine.display_name, "state": "synced"}]
    for fields, state in (
        ({"conflicts": ["rule:read-first"]}, "conflict"),
        ({"conflicts": ["rule:another", "skill:read-first"]}, "synced"),
        ({"invalid": ["rule:read-first"]}, "failed"),
        ({"hooks": "failed"}, "synced"),
        ({"state": "failed"}, "failed"),
        ({"state": "disabled"}, "disabled"),
    ):
        await _report(client, member, **fields)
        expected = {"synced": 2} if state == "synced" else {"synced": 1, state: 1}
        assert await states() == expected, fields
    await _report(client, member, expected=422, conflicts=["rule:C:\\Users\\x"])


async def test_a_hook_waits_for_the_consent_of_its_workstation(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    owner.machine.last_seen_at = datetime.now(UTC)
    await db_session.flush()
    row = await _deposit(client, owner.headers, _body())
    await _act(client, human, row, "approve")
    await _applied_earlier(db_session, row["id"])
    stored = await db_session.get(ImprovementModel, uuid.UUID(row["id"]))
    assert stored is not None
    stored.change = {**row["change"], "kind": "hook"}
    await db_session.flush()
    for fields, state in (
        ({"to_approve": ["hook:read-first"]}, "to_approve"),
        ({"hooks": "unmanaged"}, "to_approve"),
        ({"hooks": "postponed"}, "pending"),
        ({"hooks": "failed"}, "failed"),
        ({"invalid": ["rule:read-first"]}, "synced"),
        ({}, "synced"),
    ):
        await _report(client, owner, **fields)
        assert (await _deployment(client, human, row["id"]))["machines"] == {state: 1}


async def test_a_project_change_is_followed_in_its_checkouts(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    owner.machine.last_seen_at = datetime.now(UTC)
    await db_session.flush()
    row = await _deposit(client, owner.headers, _body("project", project))
    applied = (await _act(client, human, row, "approve")).json()
    assert applied["deployment"]["machines"] == {}  # no checkout
    for age, summary, state in (
        (-60, {"up_to_date": 3}, "synced"),
        (-60, {"absent": 1}, "pending"),
        (-60, {"modified": 1}, "conflict"),
        (60, {"up_to_date": 3}, "pending"),
    ):
        owner.machine.capabilities = {
            "project_ids": [project],
            "bootstrap": [
                {
                    "project_id": project,
                    "checked_at": (datetime.now(UTC) - timedelta(seconds=age)).isoformat(),
                    "summary": summary,
                }
            ],
        }
        await db_session.flush()
        assert (await _deployment(client, human, row["id"]))["machines"] == {state: 1}


@pytest.mark.parametrize("action", ["disable_definition", "delete_definition"])
async def test_only_a_deletion_gives_the_platform_definition_back(
    client: AsyncClient, db_session: AsyncSession, action: str
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    platform = LibraryResourceModel(
        kind="rule",
        stable_key="shared-rule",
        scope="platform",
        status="active",
        active_version=1,
        owner_user_id=owner.user_id,
        created_by_user_id=owner.user_id,
    )
    db_session.add(platform)
    await db_session.flush()
    db_session.add(
        LibraryResourceVersionModel(
            resource_id=platform.id,
            version=1,
            title="Plateforme",
            content={**RULE, "text": "Plateforme."},
            created_by_user_id=owner.user_id,
        )
    )
    await db_session.flush()
    await _rule(client, human, "studio", "shared-rule", "Studio.")
    row = await _deposit(
        client, owner.headers, _body("studio", change=_retire(action, "shared-rule"))
    )
    deleted = action == "delete_definition"
    after = [item["after"] for item in row["review"]["comparisons"]]
    assert [item and item["content"]["text"] for item in after] == [
        "Plateforme." if deleted else None
    ]
    assert (await _act(client, human, row, "approve")).status_code == 200

    # What the card said is what the workstation and the resolution get.
    response = await client.get(
        f"{LIBRARY}?limit=500", headers={**owner.headers, "X-Studio-Client": "daemon"}
    )
    told = {item["scope"]: item["status"] for item in response.json()}
    assert told == {"platform": "active", **({} if deleted else {"studio": "deprecated"})}
    principal = await _principal(db_session, owner)
    resolved = await resolve_definition(db_session, principal, LibraryKind.RULE, "shared-rule")
    assert (resolved.scope.value, resolved.deprecated) == (
        ("platform", False) if deleted else ("studio", True)
    )

    if deleted:
        # A dependency by key follows the same rule.
        pinned = await client.post(
            LIBRARY,
            json={
                "kind": "skill",
                "stable_key": "uses-shared",
                "scope": "studio",
                "title": "Lire",
                "content": {"content_schema": "studio.library.skill/v1", "text": "Lire."},
                "dependencies": [{"kind": "rule", "stable_key": "shared-rule", "version": 1}],
            },
            headers=human,
        )
        assert pinned.status_code == 201, pinned.text
        targets = select(LibraryResourceLinkModel.to_resource_id)
        assert platform.id in (await db_session.scalars(targets)).all()
    if deleted:  # the key is free again: a creation restores it with its new content
        body = _body("studio", change=_create("shared-rule"), cause="another")
        again = await _deposit(client, owner.headers, body)
        applied = (await _act(client, human, again, "approve")).json()
        assert applied["state"] == "applied"
        assert applied["deployment"]["version"] == 2


async def test_the_age_of_a_checkout_report_follows_the_clock_of_the_server(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    ahead = datetime.now(UTC) + timedelta(hours=3)
    body = {
        "machine_id": str(owner.machine.id),
        "client_timestamp": ahead.isoformat(),
        "capabilities": {
            "bootstrap": [
                {
                    "project_id": str(uuid.uuid4()),
                    "checked_at": (ahead - timedelta(minutes=4)).isoformat(),
                    "summary": {"up_to_date": 1},
                }
            ]
        },
    }
    response = await client.post("/api/v1/heartbeats", json=body, headers=owner.headers)
    assert response.status_code == 200, response.text
    checked = response.json()["capabilities"]["bootstrap"][0]["checked_at"]
    age = datetime.now(UTC) - datetime.fromisoformat(checked)
    assert timedelta(minutes=4) < age < timedelta(minutes=5)
