"""Library `platform` scope (DEC-0517): one catalog every studio reads, none
writes, and any studio/project/user definition of the same key wins over it."""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from fastapi import HTTPException
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.library import LibraryResourceLinkModel, LibraryResourceVersionModel
from studio_api.services import library as library_service
from studio_api.services.authz import load_principal
from studio_api.services.initialization import StudioServicesInitializationTarget
from studio_contracts.initialization import InitializationResourceRef
from studio_contracts.library import BindingRelation, DependencyPin, LibraryKind

from tests.api.test_studio_isolation_projects import Actor, _actor, _create_project

pytestmark = pytest.mark.isolation


def _rule(text: str) -> dict[str, object]:
    return {"content_schema": "studio.library.rule/v1", "text": text}


async def _publish(
    db_session: AsyncSession, key: str, text: str = "Platform text."
) -> tuple[uuid.UUID, int]:
    resource, version = await library_service.publish_platform_resource(
        db_session, kind=LibraryKind.RULE, stable_key=key, title="Platform", content=_rule(text)
    )
    return resource.id, version


async def _create(
    client: AsyncClient, actor: Actor, key: str, scope: str, **extra: Any
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/library",
        headers=actor.headers,
        json={
            "kind": "rule",
            "stable_key": key,
            "scope": scope,
            "title": "Local",
            "content": _rule(f"{scope} text."),
            **extra,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


async def _activate(client: AsyncClient, actor: Actor, resource: dict[str, Any]) -> None:
    response = await client.post(
        f"/api/v1/library/{resource['id']}/activate",
        headers=actor.headers,
        json={"version": 1, "expected_resource_version": resource["version"]},
    )
    assert response.status_code == 200, response.text


async def _resolved(
    db_session: AsyncSession, actor: Actor, key: str, project_id: str | None = None
) -> tuple[str, int]:
    principal = await load_principal(db_session, actor.machine, requested_studio_id=actor.studio.id)
    result = await library_service.resolve_definition(
        db_session,
        principal,
        LibraryKind.RULE,
        key,
        uuid.UUID(project_id) if project_id else None,
    )
    return result.scope.value, result.version


async def test_every_studio_sees_it_including_one_without_project(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"platform-{uuid.uuid4().hex[:8]}"
    resource_id, _ = await _publish(db_session, key)
    for actor in (await _actor(db_session, "owner"), await _actor(db_session, "member")):
        listed = await client.get(
            "/api/v1/library", headers=actor.headers, params={"scope": "platform"}
        )
        assert listed.status_code == 200, listed.text
        assert key in {row["stable_key"] for row in listed.json()}
        one = await client.get(f"/api/v1/library/{resource_id}", headers=actor.headers)
        assert one.status_code == 200, one.text
        versions = await client.get(
            f"/api/v1/library/{resource_id}/versions", headers=actor.headers
        )
        assert versions.status_code == 200, versions.text
        assert await _resolved(db_session, actor, key) == ("platform", 1)


async def test_no_studio_can_write_it(client: AsyncClient, db_session: AsyncSession) -> None:
    key = f"platform-{uuid.uuid4().hex[:8]}"
    resource_id, _ = await _publish(db_session, key)
    owner = await _actor(db_session, "owner")
    base = f"/api/v1/library/{resource_id}"
    version_body = {"title": "Hijack", "content": _rule("Hijack.")}
    attempts = [
        (
            "/api/v1/library",
            {"kind": "rule", "stable_key": "x", "scope": "platform", **version_body},
        ),
        (f"{base}/versions", version_body),
        (f"{base}/activate", {"version": 1, "expected_resource_version": 2}),
        (f"{base}/deprecate", {"expected_resource_version": 2}),
    ]
    for url, body in attempts:
        response = await client.post(url, headers=owner.headers, json=body)
        assert response.status_code == 403, (url, response.status_code, response.text)
    assert await _resolved(db_session, owner, key) == ("platform", 1)


async def test_a_project_can_lock_a_platform_version(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"locked-{uuid.uuid4().hex[:8]}"
    resource_id, _ = await _publish(db_session, key)
    owner, other = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    project_id = await _create_project(client, owner)
    body = {"project_id": project_id, "resource_id": str(resource_id), "locked_version": 1}

    foreign = await client.post("/api/v1/library-locks", headers=other.headers, json=body)
    assert foreign.status_code == 404, foreign.text
    locked = await client.post("/api/v1/library-locks", headers=owner.headers, json=body)
    assert locked.status_code == 201, locked.text
    mine = await client.get("/api/v1/library-locks", headers=owner.headers)
    assert [lock["id"] for lock in mine.json()] == [locked.json()["id"]]
    theirs = await client.get("/api/v1/library-locks", headers=other.headers)
    assert theirs.json() == []

    await _publish(db_session, key, "Platform text, v2.")
    assert await _resolved(db_session, owner, key, project_id) == ("platform", 1)
    assert await _resolved(db_session, owner, key) == ("platform", 2)
    assert await _resolved(db_session, other, key) == ("platform", 2)

    released = await client.delete(
        f"/api/v1/library-locks/{locked.json()['id']}", headers=owner.headers
    )
    assert released.status_code in (200, 204), released.text
    assert await _resolved(db_session, owner, key, project_id) == ("platform", 2)


async def test_initialization_attaches_a_platform_resource(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"init-{uuid.uuid4().hex[:8]}"
    resource_id, _ = await _publish(db_session, key)
    owner = await _actor(db_session, "owner")
    project_id = uuid.UUID(await _create_project(client, owner))
    principal = await load_principal(db_session, owner.machine, requested_studio_id=owner.studio.id)
    target = StudioServicesInitializationTarget(db_session, principal)
    ref = InitializationResourceRef(kind=LibraryKind.RULE, stable_key=key)

    resolved = await target.resolve_resource(ref, project_id)
    assert resolved is not None and resolved.resource_id == resource_id
    lock_id = await target.attach_resource(project_id, ref, resolved)
    assert lock_id is not None
    assert await target.attached_resource_id(project_id, resource_id) == lock_id


async def test_platform_rows_do_not_open_other_studios(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"private-{uuid.uuid4().hex[:8]}"
    a, b = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    own = await _create(client, a, key, "studio")
    await _publish(db_session, f"platform-{uuid.uuid4().hex[:8]}")
    listed = await client.get("/api/v1/library", headers=b.headers, params={"limit": 500})
    assert key not in {row["stable_key"] for row in listed.json()}
    assert {row["scope"] for row in listed.json()} == {"platform"}
    hidden = await client.get(f"/api/v1/library/{own['id']}", headers=b.headers)
    assert hidden.status_code == 404, hidden.text


async def test_local_definitions_win_and_survive_platform_updates(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"override-{uuid.uuid4().hex[:8]}"
    await _publish(db_session, key)
    owner, other = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    project_id = await _create_project(client, owner)

    studio = await _create(client, owner, key, "studio")
    # A draft that was never activated does not hide the platform definition.
    assert await _resolved(db_session, owner, key) == ("platform", 1)
    await _activate(client, owner, studio)
    assert await _resolved(db_session, owner, key, project_id) == ("studio", 1)

    assert (await _publish(db_session, key, "Platform text, v2."))[1] == 2
    assert (await _publish(db_session, key, "Platform text, v2."))[1] == 2  # idempotent
    assert await _resolved(db_session, owner, key, project_id) == ("studio", 1)
    assert await _resolved(db_session, other, key) == ("platform", 2)

    project = await _create(client, owner, key, "project", project_id=project_id)
    await _activate(client, owner, project)
    assert await _resolved(db_session, owner, key, project_id) == ("project", 1)
    user = await _create(client, owner, key, "user")
    await _activate(client, owner, user)
    assert await _resolved(db_session, owner, key, project_id) == ("user", 1)


async def test_platform_bindings_stay_in_the_catalog(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"bound-{uuid.uuid4().hex[:8]}"
    owner = await _actor(db_session, "owner")
    local = await _create(client, owner, key, "studio")
    skill = {"content_schema": "studio.library.skill/v1", "text": "Skill."}
    pin = DependencyPin(kind=LibraryKind.RULE, stable_key=key, version=1)
    with pytest.raises(HTTPException) as refused:
        await library_service.publish_platform_resource(
            db_session,
            kind=LibraryKind.SKILL,
            stable_key=key,
            title="Skill",
            content=skill,
            dependencies=[pin],
        )
    assert refused.value.status_code == 404
    assert local["scope"] == "studio"

    platform_id, _ = await _publish(db_session, key)
    # A studio pin by key binds its own row, not the platform twin (no ambiguity).
    created = await client.post(
        "/api/v1/library",
        headers=owner.headers,
        json={
            "kind": "skill",
            "stable_key": f"{key}-skill",
            "scope": "studio",
            "title": "Skill",
            "content": skill,
            "dependencies": [pin.model_dump(mode="json")],
        },
    )
    assert created.status_code == 201, created.text
    resource, _ = await library_service.publish_platform_resource(
        db_session,
        kind=LibraryKind.SKILL,
        stable_key=key,
        title="Skill",
        content=skill,
        dependencies=[pin],
    )
    updates = await client.get(
        f"/api/v1/library/{resource.id}/versions/1/dependency-updates", headers=owner.headers
    )
    assert updates.status_code == 200, updates.text
    assert updates.json()["items"][0]["resource_id"] == str(platform_id)


async def test_locked_draft_keeps_hiding_the_platform_definition(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"locked-draft-{uuid.uuid4().hex[:8]}"
    owner = await _actor(db_session, "owner")
    project_id = await _create_project(client, owner)
    await _publish(db_session, key)
    draft = await _create(client, owner, key, "studio")
    assert await _resolved(db_session, owner, key, project_id) == ("platform", 1)

    locked = await client.post(
        "/api/v1/library-locks",
        headers=owner.headers,
        json={"project_id": project_id, "resource_id": draft["id"], "locked_version": 1},
    )
    assert locked.status_code == 201, locked.text
    assert await _resolved(db_session, owner, key, project_id) == ("studio", 1)
    assert await _resolved(db_session, owner, key) == ("platform", 1)


async def test_draft_does_not_capture_a_platform_only_version_pin(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"pin-draft-{uuid.uuid4().hex[:8]}"
    owner = await _actor(db_session, "owner")
    await _publish(db_session, key)
    await _publish(db_session, key, "Platform text, v2.")
    await _create(client, owner, key, "studio")
    response = await client.post(
        "/api/v1/library",
        headers=owner.headers,
        json={
            "kind": "skill",
            "stable_key": f"{key}-skill",
            "scope": "studio",
            "title": "Skill",
            "content": {"content_schema": "studio.library.skill/v1", "text": "Skill."},
            "dependencies": [{"kind": "rule", "stable_key": key, "version": 2}],
        },
    )
    assert response.status_code == 201, response.text


async def test_platform_idempotency_compares_the_relation(db_session: AsyncSession) -> None:
    key = f"relation-{uuid.uuid4().hex[:8]}"
    await _publish(db_session, key)

    async def publish(relation: BindingRelation | None) -> int:
        _, version = await library_service.publish_platform_resource(
            db_session,
            kind=LibraryKind.SKILL,
            stable_key=key,
            title="Skill",
            content={"content_schema": "studio.library.skill/v1", "text": "Skill."},
            dependencies=[
                DependencyPin(kind=LibraryKind.RULE, stable_key=key, version=1, relation=relation)
            ],
        )
        return version

    assert await publish(None) == 1
    assert await publish(BindingRelation.REFINES_SKILL_RULE) == 1
    with pytest.raises(HTTPException) as refused:
        await publish(BindingRelation.USES_SKILL)
    assert refused.value.status_code == 422


@pytest.mark.parametrize("override", ["user", "project"])
async def test_override_never_captures_a_shared_definition_pin(
    client: AsyncClient, db_session: AsyncSession, override: str
) -> None:
    key = f"platform-{uuid.uuid4().hex[:8]}"
    platform_id, version = await _publish(db_session, key)
    actor = await _actor(db_session, "owner")
    extra = {}
    if override == "project":
        extra["project_id"] = await _create_project(client, actor)
    await _create(client, actor, key, override, **extra)

    response = await client.post(
        "/api/v1/library",
        headers=actor.headers,
        json={
            "kind": "agent_definition",
            "stable_key": f"{key}-agent",
            "scope": "studio",
            "title": "Shared agent",
            "content": {
                "content_schema": "studio.library.agent_definition/v1",
                "summary": "Fictional helper.",
                "intended_use": "Exercises.",
            },
            "dependencies": [{"kind": "rule", "stable_key": key, "version": version}],
        },
    )
    assert response.status_code == 201, response.text
    bound = await db_session.scalars(
        select(LibraryResourceLinkModel.to_resource_id)
        .join(
            LibraryResourceVersionModel,
            LibraryResourceVersionModel.id == LibraryResourceLinkModel.from_version_id,
        )
        .where(LibraryResourceVersionModel.resource_id == uuid.UUID(response.json()["id"]))
    )
    assert list(bound) == [platform_id]
