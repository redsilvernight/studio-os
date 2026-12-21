"""Two-studio isolation of every Library read path (roadmap P01-couverture):
list, definition resolution, batch version reads (DEC-0315), the inputs of the
projection bundle (agent-definition list + versions + resolve, protocol rule)
and the rules/skills section of `prepare_project_context`.

Studio A owns the data; studio B is a separate studio whose users must never
see a row, a version, a title or a hint of it.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from fastapi import HTTPException
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.services import library as library_service
from studio_api.services import project_context
from studio_api.services.authz import Principal, load_principal
from studio_contracts.library import LibraryKind

from tests.api.test_studio_isolation_projects import Actor, _actor, _create_project

pytestmark = pytest.mark.isolation

BATCH = "/api/v1/library/versions/batch-get"
MARK = "zebra-isolation-marker"

CONTENT: dict[str, dict[str, Any]] = {
    "rule": {"content_schema": "studio.library.rule/v1", "text": f"Rule {MARK}."},
    "skill": {
        "content_schema": "studio.library.skill/v1",
        "text": f"Skill body {MARK}.",
    },
    "agent_definition": {
        "content_schema": "studio.library.agent_definition/v1",
        "summary": f"Agent {MARK}.",
        "intended_use": "Isolation checks.",
    },
}


class World:
    """Studio A with one active studio-scope resource of each kind plus a
    project-scope rule, and an empty studio B."""

    def __init__(self, a: Actor, b: Actor) -> None:
        self.a = a
        self.b = b
        self.ids: dict[str, str] = {}
        self.keys: dict[str, str] = {}
        self.project_a = ""
        self.project_b = ""


async def _create_active(
    client: AsyncClient, actor: Actor, kind: str, key: str, **extra: Any
) -> str:
    created = await client.post(
        "/api/v1/library",
        headers=actor.headers,
        json={
            "kind": kind,
            "stable_key": key,
            "scope": extra.pop("scope", "studio"),
            "title": f"{key} {MARK}",
            "content": CONTENT[kind],
            **extra,
        },
    )
    assert created.status_code == 201, created.text
    resource = created.json()
    activated = await client.post(
        f"/api/v1/library/{resource['id']}/activate",
        headers=actor.headers,
        json={"version": 1, "expected_resource_version": resource["version"]},
    )
    assert activated.status_code == 200, activated.text
    return str(resource["id"])


@pytest.fixture
async def world(client: AsyncClient, db_session: AsyncSession) -> World:
    w = World(await _actor(db_session, "owner"), await _actor(db_session, "owner"))
    w.project_a = await _create_project(client, w.a)
    w.project_b = await _create_project(client, w.b)
    suffix = uuid.uuid4().hex[:8]
    for kind in ("rule", "skill", "agent_definition"):
        w.keys[kind] = f"iso-{kind.replace('_', '-')}-{suffix}"
        w.ids[kind] = await _create_active(client, w.a, kind, w.keys[kind])
    w.keys["project_rule"] = f"iso-project-rule-{suffix}"
    w.ids["project_rule"] = await _create_active(
        client, w.a, "rule", w.keys["project_rule"], scope="project", project_id=w.project_a
    )
    return w


async def _principal(db_session: AsyncSession, actor: Actor) -> Principal:
    principal = await load_principal(db_session, actor.machine, requested_studio_id=actor.studio.id)
    return principal


async def test_list_never_returns_another_studios_resources(
    client: AsyncClient, world: World
) -> None:
    cases: list[dict[str, str | int]] = [
        {},
        {"kind": "rule"},
        {"kind": "agent_definition"},
        {"scope": "studio"},
        {"scope": "project"},
        {"scope": "studio", "kind": "rule", "limit": 500},
    ]
    for params in cases:
        listed = await client.get("/api/v1/library", headers=world.b.headers, params=params)
        assert listed.status_code == 200, listed.text
        assert listed.json() == [], params
    own = await client.get("/api/v1/library", headers=world.a.headers)
    assert set(world.ids.values()) <= {item["id"] for item in own.json()}


async def test_list_filtered_on_a_foreign_project_is_refused(
    client: AsyncClient, world: World
) -> None:
    refused = await client.get(
        "/api/v1/library", headers=world.b.headers, params={"project_id": world.project_a}
    )
    assert refused.status_code in (403, 404)
    assert world.ids["project_rule"] not in refused.text


async def test_resolve_definition_never_crosses_studios(
    db_session: AsyncSession, world: World
) -> None:
    principal_b = await _principal(db_session, world.b)
    principal_a = await _principal(db_session, world.a)
    for kind, name in (
        (LibraryKind.RULE, "rule"),
        (LibraryKind.SKILL, "skill"),
        (LibraryKind.AGENT_DEFINITION, "agent_definition"),
    ):
        resolved = await library_service.resolve_definition(
            db_session, principal_a, kind, world.keys[name]
        )
        assert str(resolved.resource_id) == world.ids[name]
        with pytest.raises(HTTPException) as exc:
            await library_service.resolve_definition(
                db_session, principal_b, kind, world.keys[name]
            )
        assert exc.value.status_code == 404
    # Another studio's project id is refused before any read.
    with pytest.raises(HTTPException) as foreign_project:
        await library_service.resolve_definition(
            db_session,
            principal_b,
            LibraryKind.RULE,
            world.keys["project_rule"],
            uuid.UUID(world.project_a),
        )
    assert foreign_project.value.status_code in (403, 404)


async def test_batch_get_masks_another_studios_versions(client: AsyncClient, world: World) -> None:
    refs = [{"resource_id": rid, "version": 1} for rid in world.ids.values()]
    response = await client.post(BATCH, headers=world.b.headers, json={"items": refs})
    # Whole-batch 403 (foreign project row) or per-item not_found, never data.
    assert response.status_code in (200, 403)
    if response.status_code == 200:
        items = response.json()["items"]
        assert [i["status"] for i in items] == ["not_found"] * len(refs)
        assert all(i["detail"] is None for i in items)
    assert MARK not in response.text

    studio_refs = [r for r in refs if r["resource_id"] != world.ids["project_rule"]]
    masked = await client.post(BATCH, headers=world.b.headers, json={"items": studio_refs})
    assert masked.status_code == 200, masked.text
    assert [i["status"] for i in masked.json()["items"]] == ["not_found"] * len(studio_refs)
    assert MARK not in masked.text

    own = await client.post(BATCH, headers=world.a.headers, json={"items": studio_refs})
    assert [i["status"] for i in own.json()["items"]] == ["ok"] * len(studio_refs)


async def test_projection_inputs_never_cross_studios(
    client: AsyncClient, db_session: AsyncSession, world: World
) -> None:
    """`fetch_projection_bundle` = agent-definition list (+ project context),
    one resolve per key, versions of the Studio `studio-protocol` rule."""
    cases: list[dict[str, str | int]] = [
        {"kind": "agent_definition", "limit": 500},
        {"kind": "agent_definition", "project_id": world.project_b, "limit": 500},
        {"kind": "rule", "scope": "studio", "limit": 500},
    ]
    for params in cases:
        listed = await client.get("/api/v1/library", headers=world.b.headers, params=params)
        assert listed.status_code == 200, listed.text
        assert MARK not in listed.text and listed.json() == []
    for name in ("agent_definition", "rule"):
        versions = await client.get(
            f"/api/v1/library/{world.ids[name]}/versions", headers=world.b.headers
        )
        assert versions.status_code == 404
        assert MARK not in versions.text
    principal_b = await _principal(db_session, world.b)
    with pytest.raises(HTTPException) as exc:
        await library_service.resolve_definition(
            db_session, principal_b, LibraryKind.AGENT_DEFINITION, world.keys["agent_definition"]
        )
    assert exc.value.status_code == 404


async def test_prepared_context_rules_and_skills_stay_in_the_studio(
    db_session: AsyncSession, world: World
) -> None:
    principal_a = await _principal(db_session, world.a)
    principal_b = await _principal(db_session, world.b)
    objective = f"apply {MARK} rule and skill"

    mine = await project_context.prepare_project_context(
        db_session, principal_a, uuid.UUID(world.project_a), objective
    )
    assert {r.stable_key for r in mine.rules} >= {world.keys["rule"], world.keys["project_rule"]}
    assert world.keys["skill"] in {s.stable_key for s in mine.skills}

    theirs = await project_context.prepare_project_context(
        db_session, principal_b, uuid.UUID(world.project_b), objective
    )
    leaked = {world.keys["rule"], world.keys["skill"], world.keys["project_rule"]}
    assert not leaked & {r.stable_key for r in theirs.rules}
    assert not leaked & {s.stable_key for s in theirs.skills}
    assert MARK not in theirs.model_dump_json()

    with pytest.raises(HTTPException) as foreign:
        await project_context.prepare_project_context(
            db_session, principal_b, uuid.UUID(world.project_a), objective
        )
    assert foreign.value.status_code in (403, 404)
