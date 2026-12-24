from __future__ import annotations

import uuid

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.project import ProjectModel
from studio_api.services import projects as projects_service
from studio_api.services import provisioning as provisioning_service
from studio_contracts.library import (
    CapabilityRequirement,
    RuntimeCapabilities,
    check_compatibility,
)


def _rule_payload(scope: str, key: str = "no-silent-upgrade") -> dict[str, object]:
    return {
        "kind": "rule",
        "stable_key": key,
        "scope": scope,
        "title": "Never upgrade silently",
        "description": "Locked resources keep their version.",
        "content": {
            "content_schema": "studio.library.rule/v1",
            "text": "Do not upgrade a locked resource.",
        },
    }


def _skill_payload(scope: str, key: str = "private-skill") -> dict[str, object]:
    return {
        "kind": "skill",
        "stable_key": key,
        "scope": scope,
        "title": "Private skill",
        "description": None,
        "content": {
            "content_schema": "studio.library.skill/v1",
            "text": "Skill body.",
        },
    }


async def test_create_studio_rule_starts_draft_unactivated(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    response = await client.post(
        "/api/v1/library", headers=auth_headers, json=_rule_payload("studio")
    )
    assert response.status_code == 201
    body = response.json()
    assert body["status"] == "draft"
    assert body["active_version"] == 0
    assert body["version"] == 1

    versions = await client.get(f"/api/v1/library/{body['id']}/versions", headers=auth_headers)
    assert versions.status_code == 200
    assert [v["version"] for v in versions.json()] == [1]


async def test_create_then_activate_is_two_steps(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    created = (
        await client.post("/api/v1/library", headers=auth_headers, json=_rule_payload("studio"))
    ).json()

    second = await client.post(
        f"/api/v1/library/{created['id']}/versions",
        headers=auth_headers,
        json={
            "title": "v2 title",
            "content": {"content_schema": "studio.library.rule/v1", "text": "v2"},
        },
    )
    assert second.status_code == 201
    assert second.json()["version"] == 2
    still = (await client.get(f"/api/v1/library/{created['id']}", headers=auth_headers)).json()
    assert still["active_version"] == 0

    activated = await client.post(
        f"/api/v1/library/{created['id']}/activate",
        headers=auth_headers,
        json={"version": 2, "expected_resource_version": still["version"]},
    )
    assert activated.status_code == 200
    assert activated.json()["active_version"] == 2
    assert activated.json()["status"] == "active"


async def test_activate_rejects_stale_version(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    created = (
        await client.post("/api/v1/library", headers=auth_headers, json=_rule_payload("studio"))
    ).json()
    await client.post(
        f"/api/v1/library/{created['id']}/activate",
        headers=auth_headers,
        json={"version": 1, "expected_resource_version": 1},
    )
    stale = await client.post(
        f"/api/v1/library/{created['id']}/activate",
        headers=auth_headers,
        json={"version": 1, "expected_resource_version": 1},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["error_code"] == "version_conflict"
    assert stale.json()["detail"]["server_version"] == 2


async def test_reactivate_active_version_is_noop(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    created = (
        await client.post("/api/v1/library", headers=auth_headers, json=_rule_payload("studio"))
    ).json()
    first = (
        await client.post(
            f"/api/v1/library/{created['id']}/activate",
            headers=auth_headers,
            json={"version": 1, "expected_resource_version": 1},
        )
    ).json()
    again = await client.post(
        f"/api/v1/library/{created['id']}/activate",
        headers=auth_headers,
        json={"version": 1, "expected_resource_version": first["version"]},
    )
    assert again.status_code == 200
    assert again.json()["version"] == first["version"]


async def test_create_replays_on_idempotency_key(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    headers = {**auth_headers, "Idempotency-Key": str(uuid.uuid4())}
    payload = _rule_payload("studio")
    first = await client.post("/api/v1/library", headers=headers, json=payload)
    second = await client.post("/api/v1/library", headers=headers, json=payload)
    assert first.status_code == 201
    assert first.json()["id"] == second.json()["id"]


async def test_create_rejects_payload_mismatch(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    headers = {**auth_headers, "Idempotency-Key": str(uuid.uuid4())}
    await client.post("/api/v1/library", headers=headers, json=_rule_payload("studio"))
    other = _rule_payload("studio", key="other-key")
    response = await client.post("/api/v1/library", headers=headers, json=other)
    assert response.status_code == 409
    assert response.json()["detail"]["error_code"] == "idempotency_key_payload_mismatch"


async def test_duplicate_stable_key_conflicts(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    first = await client.post("/api/v1/library", headers=auth_headers, json=_rule_payload("studio"))
    assert first.status_code == 201
    second = await client.post(
        "/api/v1/library", headers=auth_headers, json=_rule_payload("studio")
    )
    assert second.status_code == 409
    assert second.json()["detail"]["error_code"] == "duplicate_stable_key"


async def test_studio_create_requires_provisioning_role(
    client: AsyncClient,
    agent_auth_headers: dict[str, str],
    readonly_auth_headers: dict[str, str],
) -> None:
    for headers in (agent_auth_headers, readonly_auth_headers):
        response = await client.post(
            "/api/v1/library", headers=headers, json=_rule_payload("studio")
        )
        assert response.status_code == 403


async def test_user_scope_isolated_without_existence_leak(
    client: AsyncClient,
    auth_headers: dict[str, str],
    other_auth_headers: dict[str, str],
    admin_auth_headers: dict[str, str],
) -> None:
    created = (
        await client.post(
            "/api/v1/library",
            headers=auth_headers,
            json=_skill_payload("user"),
        )
    ).json()

    other_list = await client.get("/api/v1/library", headers=other_auth_headers)
    assert other_list.status_code == 200
    assert all(item["id"] != created["id"] for item in other_list.json())

    other_get = await client.get(f"/api/v1/library/{created['id']}", headers=other_auth_headers)
    assert other_get.status_code == 404

    admin_get = await client.get(f"/api/v1/library/{created['id']}", headers=admin_auth_headers)
    assert admin_get.status_code == 200


async def test_admin_views_keep_user_rows_that_the_local_client_never_receives(
    client: AsyncClient,
    other_auth_headers: dict[str, str],
    admin_auth_headers: dict[str, str],
) -> None:
    created = (
        await client.post(
            "/api/v1/library", headers=other_auth_headers, json=_skill_payload("user")
        )
    ).json()

    async def listed(headers: dict[str, str], family: str | None) -> set[str]:
        extra = {"X-Studio-Client": family} if family else {}
        response = await client.get(
            "/api/v1/library", headers={**headers, **extra}, params={"scope": "user"}
        )
        assert response.status_code == 200
        return {item["id"] for item in response.json()}

    for family in (None, "dashboard", "desktop"):
        assert created["id"] in await listed(admin_auth_headers, family)
    assert created["id"] not in await listed(admin_auth_headers, "daemon")
    assert created["id"] in await listed(other_auth_headers, "daemon")

    detail = await client.get(
        f"/api/v1/library/{created['id']}",
        headers={**admin_auth_headers, "X-Studio-Client": "daemon"},
    )
    assert detail.status_code == 200
    deprecated = await client.post(
        f"/api/v1/library/{created['id']}/deprecate",
        headers=admin_auth_headers,
        json={"expected_resource_version": detail.json()["version"]},
    )
    assert deprecated.status_code == 200


async def test_project_scope_create_and_version_event(
    client: AsyncClient, auth_headers: dict[str, str], project: ProjectModel
) -> None:
    payload = {**_rule_payload("project"), "project_id": str(project.id)}
    created = (await client.post("/api/v1/library", headers=auth_headers, json=payload)).json()
    assert created["project_id"] == str(project.id)

    events = (
        await client.get(
            "/api/v1/events", headers=auth_headers, params={"project_id": str(project.id)}
        )
    ).json()
    assert "library.version.created" in [e["event_type"] for e in events]


async def test_reactivating_a_version_emits_a_new_event(
    client: AsyncClient, auth_headers: dict[str, str], project: ProjectModel
) -> None:
    payload = {**_rule_payload("project"), "project_id": str(project.id)}
    created = (await client.post("/api/v1/library", headers=auth_headers, json=payload)).json()
    resource_url = f"/api/v1/library/{created['id']}"
    await client.post(
        f"{resource_url}/versions",
        headers=auth_headers,
        json={
            "title": "v2",
            "content": {"content_schema": "studio.library.rule/v1", "text": "v2"},
        },
    )
    resource_version = (await client.get(resource_url, headers=auth_headers)).json()["version"]
    for version in (2, 1, 2):
        activated = await client.post(
            f"{resource_url}/activate",
            headers=auth_headers,
            json={"version": version, "expected_resource_version": resource_version},
        )
        assert activated.status_code == 200
        resource_version = activated.json()["version"]

    events = (
        await client.get(
            "/api/v1/events", headers=auth_headers, params={"project": str(project.id)}
        )
    ).json()
    activated_versions = sorted(
        e["payload"]["version"] for e in events if e["event_type"] == "library.version.activated"
    )
    assert activated_versions == [1, 2, 2]


async def test_studio_scope_activation_emits_a_single_projectless_event(
    client: AsyncClient,
    admin_auth_headers: dict[str, str],
    project: ProjectModel,
    db_session: AsyncSession,
) -> None:
    """Contract v2: a Studio activation emits ONE project-less event
    (`project_id` null, visible to every authenticated principal) — the
    per-project fan-out is gone."""
    other = await projects_service.create_project(
        db_session, f"proj-{uuid.uuid4().hex[:8]}", "Second Project", None, creator=None
    )
    created = (
        await client.post(
            "/api/v1/library",
            headers=admin_auth_headers,
            json=_rule_payload("studio", key=f"studio-{uuid.uuid4().hex[:8]}"),
        )
    ).json()
    activated = await client.post(
        f"/api/v1/library/{created['id']}/activate",
        headers=admin_auth_headers,
        json={"version": 1, "expected_resource_version": created["version"]},
    )
    assert activated.status_code == 200

    for target in (project, other):
        defaulted = (
            await client.get(
                "/api/v1/events", headers=admin_auth_headers, params={"project": str(target.id)}
            )
        ).json()
        assert [
            e
            for e in defaulted
            if e["event_type"] == "library.version.activated"
            and e["payload"].get("resource_id") == created["id"]
        ] == []
        opted_in = (
            await client.get(
                "/api/v1/events",
                headers=admin_auth_headers,
                params={"project": str(target.id), "include_global": "true"},
            )
        ).json()
        studio_activations = [
            e
            for e in opted_in
            if e["event_type"] == "library.version.activated"
            and e["payload"]["resource_id"] == created["id"]
        ]
        assert len(studio_activations) == 1
        assert studio_activations[0]["project_id"] is None
        assert studio_activations[0]["payload"]["scope"] == "studio"

    unfiltered = (await client.get("/api/v1/events", headers=admin_auth_headers)).json()
    assert (
        sum(
            1
            for e in unfiltered
            if e["event_type"] == "library.version.activated"
            and e["payload"].get("resource_id") == created["id"]
        )
        == 1
    )


async def test_studio_reactivation_v2_v1_v2_emits_three_projectless_events(
    client: AsyncClient, admin_auth_headers: dict[str, str]
) -> None:
    """Same replay-stable identity as project scope (occurrence counter):
    v2, v1, v2 is three distinct project-less events."""
    created = (
        await client.post(
            "/api/v1/library",
            headers=admin_auth_headers,
            json=_rule_payload("studio", key=f"studio-{uuid.uuid4().hex[:8]}"),
        )
    ).json()
    resource_url = f"/api/v1/library/{created['id']}"
    await client.post(
        f"{resource_url}/versions",
        headers=admin_auth_headers,
        json={
            "title": "v2",
            "content": {"content_schema": "studio.library.rule/v1", "text": "v2"},
        },
    )
    resource_version = (await client.get(resource_url, headers=admin_auth_headers)).json()[
        "version"
    ]
    for version in (2, 1, 2):
        activated = await client.post(
            resource_url + "/activate",
            headers=admin_auth_headers,
            json={"version": version, "expected_resource_version": resource_version},
        )
        assert activated.status_code == 200
        resource_version = activated.json()["version"]

    events = (await client.get("/api/v1/events", headers=admin_auth_headers)).json()
    activated_versions = sorted(
        e["payload"]["version"]
        for e in events
        if e["event_type"] == "library.version.activated"
        and e["payload"].get("resource_id") == created["id"]
    )
    assert activated_versions == [1, 2, 2]
    assert all(
        e["project_id"] is None
        for e in events
        if e["event_type"] == "library.version.activated"
        and e["payload"].get("resource_id") == created["id"]
    )


@pytest.mark.isolation
async def test_projectless_studio_events_visible_without_project_access(
    client: AsyncClient,
    db_session: AsyncSession,
    admin_auth_headers: dict[str, str],
    project: ProjectModel,
    machine: tuple[MachineModel, str],
    other_machine: tuple[MachineModel, str],
) -> None:
    """A principal with no access to a project still reads the Studio-wide
    events — but never that project's rows (403 on the project filter,
    no project row in the unfiltered listing), whether it holds other
    memberships or none at all."""
    await _grant(db_session, project, machine)
    await _other_project(db_session, other_machine)
    lonely_user = await provisioning_service.create_user(
        db_session, "Lonely User", f"{uuid.uuid4()}@example.test", "developer"
    )
    _, lonely_token = await provisioning_service.create_machine(
        db_session, lonely_user.id, "lonely-machine"
    )
    lonely_headers = {"Authorization": f"Bearer {lonely_token}"}
    outsider_headers = _headers(other_machine)

    created = (
        await client.post(
            "/api/v1/library",
            headers=admin_auth_headers,
            json=_rule_payload("studio", key=f"studio-{uuid.uuid4().hex[:8]}"),
        )
    ).json()
    activated = await client.post(
        f"/api/v1/library/{created['id']}/activate",
        headers=admin_auth_headers,
        json={"version": 1, "expected_resource_version": created["version"]},
    )
    assert activated.status_code == 200

    forbidden = await client.get(
        "/api/v1/events", headers=outsider_headers, params={"project": str(project.id)}
    )
    assert forbidden.status_code == 403

    for headers in (outsider_headers, lonely_headers):
        visible = (await client.get("/api/v1/events", headers=headers)).json()
        assert any(
            e["event_type"] == "library.version.activated"
            and e["payload"].get("resource_id") == created["id"]
            and e["project_id"] is None
            for e in visible
        )
        assert all(e["project_id"] != str(project.id) for e in visible)
    lonely_visible = (await client.get("/api/v1/events", headers=lonely_headers)).json()
    assert all(e["project_id"] is None for e in lonely_visible)

    # Opt-in: a member's project filter excludes the project-less events by
    # default (deployed readers keep parsing `project_id` as non-null) and
    # includes them with `include_global=true`.
    member_headers = _headers(machine)
    member_default = (
        await client.get(
            "/api/v1/events", headers=member_headers, params={"project": str(project.id)}
        )
    ).json()
    assert all(e["project_id"] is not None for e in member_default)
    member_global = (
        await client.get(
            "/api/v1/events",
            headers=member_headers,
            params={"project": str(project.id), "include_global": "true"},
        )
    ).json()
    assert any(
        e["event_type"] == "library.version.activated"
        and e["payload"].get("resource_id") == created["id"]
        and e["project_id"] is None
        for e in member_global
    )


async def test_user_scope_mutation_emits_no_event(
    client: AsyncClient, auth_headers: dict[str, str], project: ProjectModel
) -> None:
    await client.post(
        "/api/v1/library", headers=auth_headers, json=_rule_payload("user", key="quiet-skill")
    )
    events = (
        await client.get(
            "/api/v1/events", headers=auth_headers, params={"project_id": str(project.id)}
        )
    ).json()
    assert [e for e in events if e["event_type"].startswith("library.")] == []


async def test_version_pins_reference_without_duplication(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    rule = (
        await client.post(
            "/api/v1/library", headers=auth_headers, json=_rule_payload("studio", key="base-rule")
        )
    ).json()
    skill = (
        await client.post(
            "/api/v1/library",
            headers=auth_headers,
            json={
                "kind": "skill",
                "stable_key": "uses-base",
                "scope": "studio",
                "title": "Skill on base rule",
                "content": {"content_schema": "studio.library.skill/v1", "text": "skill body"},
                "dependencies": [{"kind": "rule", "stable_key": "base-rule", "version": 1}],
            },
        )
    ).json()
    versions = (
        await client.get(f"/api/v1/library/{skill['id']}/versions", headers=auth_headers)
    ).json()
    assert versions[0]["dependencies"] == [
        {"kind": "rule", "stable_key": "base-rule", "version": 1, "relation": "refines_skill_rule"}
    ]
    assert versions[0]["content"] == {
        "content_schema": "studio.library.skill/v1",
        "text": "skill body",
    }
    assert rule["id"] != skill["id"]


async def test_unknown_pin_is_not_found(client: AsyncClient, auth_headers: dict[str, str]) -> None:
    response = await client.post(
        "/api/v1/library",
        headers=auth_headers,
        json={
            "kind": "skill",
            "stable_key": "dangling",
            "scope": "studio",
            "title": "Dangling",
            "content": {"content_schema": "studio.library.skill/v1", "text": "Dangling skill."},
            "dependencies": [{"kind": "rule", "stable_key": "missing", "version": 1}],
        },
    )
    assert response.status_code == 404
    assert response.json()["detail"]["error_code"] == "pin_not_found"


async def test_ambiguous_pin_conflicts(
    client: AsyncClient, auth_headers: dict[str, str], project: ProjectModel
) -> None:
    await client.post(
        "/api/v1/library", headers=auth_headers, json=_rule_payload("studio", key="shared-key")
    )
    await client.post(
        "/api/v1/library",
        headers=auth_headers,
        json={**_rule_payload("project", key="shared-key"), "project_id": str(project.id)},
    )
    response = await client.post(
        "/api/v1/library",
        headers=auth_headers,
        json={
            "kind": "skill",
            "stable_key": "needs-disambiguation",
            "scope": "studio",
            "title": "Ambiguous",
            "content": {"content_schema": "studio.library.skill/v1", "text": "Ambiguous skill."},
            "dependencies": [{"kind": "rule", "stable_key": "shared-key", "version": 1}],
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["error_code"] == "pin_ambiguous"


async def test_readonly_may_list_locks(
    client: AsyncClient,
    auth_headers: dict[str, str],
    readonly_auth_headers: dict[str, str],
    project: ProjectModel,
) -> None:
    """TECH/04: `readonly` keeps full read access on every GET, locks included."""
    resource = (
        await client.post(
            "/api/v1/library",
            headers=auth_headers,
            json={**_rule_payload("project"), "project_id": str(project.id)},
        )
    ).json()
    await client.post(
        "/api/v1/library-locks",
        headers=auth_headers,
        json={
            "project_id": str(project.id),
            "resource_id": resource["id"],
            "locked_version": 1,
        },
    )
    listing = await client.get(
        "/api/v1/library-locks",
        headers=readonly_auth_headers,
        params={"project_id": str(project.id)},
    )
    assert listing.status_code == 200
    assert len(listing.json()) == 1


async def test_project_lock_lifecycle(
    client: AsyncClient,
    auth_headers: dict[str, str],
    other_auth_headers: dict[str, str],
    project: ProjectModel,
) -> None:
    resource = (
        await client.post(
            "/api/v1/library",
            headers=auth_headers,
            json={**_rule_payload("project"), "project_id": str(project.id)},
        )
    ).json()
    lock = (
        await client.post(
            "/api/v1/library-locks",
            headers=auth_headers,
            json={
                "project_id": str(project.id),
                "resource_id": resource["id"],
                "locked_version": 1,
            },
        )
    ).json()
    assert lock["locked_version"] == 1

    duplicate = await client.post(
        "/api/v1/library-locks",
        headers=auth_headers,
        json={
            "project_id": str(project.id),
            "resource_id": resource["id"],
            "locked_version": 1,
        },
    )
    assert duplicate.status_code == 409

    foreign_release = await client.delete(
        f"/api/v1/library-locks/{lock['id']}", headers=other_auth_headers
    )
    assert foreign_release.status_code == 403

    released = await client.delete(f"/api/v1/library-locks/{lock['id']}", headers=auth_headers)
    assert released.status_code == 200
    assert released.json()["id"] == lock["id"]


async def test_deprecate_keeps_history_and_is_idempotent(
    client: AsyncClient, auth_headers: dict[str, str]
) -> None:
    created = (
        await client.post("/api/v1/library", headers=auth_headers, json=_rule_payload("studio"))
    ).json()
    activated = (
        await client.post(
            f"/api/v1/library/{created['id']}/activate",
            headers=auth_headers,
            json={"version": 1, "expected_resource_version": 1},
        )
    ).json()
    deprecated = (
        await client.post(
            f"/api/v1/library/{created['id']}/deprecate",
            headers=auth_headers,
            json={"expected_resource_version": activated["version"]},
        )
    ).json()
    assert deprecated["status"] == "deprecated"
    assert deprecated["active_version"] == 1

    again = await client.post(
        f"/api/v1/library/{created['id']}/deprecate",
        headers=auth_headers,
        json={"expected_resource_version": deprecated["version"]},
    )
    assert again.status_code == 200
    assert again.json()["version"] == deprecated["version"]


async def test_agent_definition_is_not_a_valid_actor(
    client: AsyncClient, auth_headers: dict[str, str], project: ProjectModel
) -> None:
    """DEC-0062: an `AgentDefinition` id must never satisfy `actor_not_owned`
    paths — only `Agent` provenance is a valid actor."""
    definition = (
        await client.post(
            "/api/v1/library",
            headers=auth_headers,
            json={
                "kind": "agent_definition",
                "stable_key": "godot-debugger",
                "scope": "studio",
                "title": "Godot debugger",
                "content": {
                    "content_schema": "studio.library.agent_definition/v1",
                    "summary": "Debugs Godot projects.",
                },
            },
        )
    ).json()
    assert definition["kind"] == "agent_definition"

    worklog = await client.post(
        "/api/v1/ai-work",
        headers=auth_headers,
        json={
            "project_id": str(project.id),
            "agent_id": definition["id"],
            "summary": "attempted cross-attribution",
        },
    )
    assert worklog.status_code == 409
    assert worklog.json()["detail"]["error_code"] == "actor_not_owned"


def test_capability_unknown_is_not_compatible() -> None:
    requirement = CapabilityRequirement(coding=True, tools_required=["mcp"], reasoning="deep")
    assert check_compatibility(requirement, RuntimeCapabilities()) != []
    assert check_compatibility(CapabilityRequirement(), RuntimeCapabilities()) == []
    satisfied = check_compatibility(
        CapabilityRequirement(coding=True),
        RuntimeCapabilities(coding=True, tools=["mcp"]),
    )
    assert satisfied == []


@pytest_asyncio.fixture
async def auth_headers(admin_auth_headers: dict[str, str]) -> dict[str, str]:
    """Studio-scope writes are admin-only (P70a): these suites seed Studio
    definitions through the default caller, so it is an admin here."""
    return admin_auth_headers


async def test_developer_cannot_touch_studio_resources(
    client: AsyncClient, auth_headers: dict[str, str], other_auth_headers: dict[str, str]
) -> None:
    """P70a: create, version, activate and deprecate on Studio scope are
    admin-only; the developer keeps Project and User scope."""
    denied = await client.post(
        "/api/v1/library", headers=other_auth_headers, json=_rule_payload("studio", key="dev-rule")
    )
    assert denied.status_code == 403
    assert denied.json()["detail"] == {
        "error_code": "forbidden",
        "resource": "library",
        "action": "provision",
    }

    created = (
        await client.post("/api/v1/library", headers=auth_headers, json=_rule_payload("studio"))
    ).json()
    rid = created["id"]
    version = {
        "title": "dev v2",
        "content": {"content_schema": "studio.library.rule/v1", "text": "v2"},
    }
    attempts = [
        client.post(f"/api/v1/library/{rid}/versions", headers=other_auth_headers, json=version),
        client.post(
            f"/api/v1/library/{rid}/activate",
            headers=other_auth_headers,
            json={"version": 1, "expected_resource_version": created["version"]},
        ),
        client.post(
            f"/api/v1/library/{rid}/deprecate",
            headers=other_auth_headers,
            json={"expected_resource_version": created["version"]},
        ),
    ]
    for attempt in attempts:
        assert (await attempt).status_code == 403

    user_scope = await client.post(
        "/api/v1/library",
        headers=other_auth_headers,
        json=_skill_payload("user", key="dev-private"),
    )
    assert user_scope.status_code == 201

    # The admin keeps every right on the same resource.
    assert (
        await client.post(f"/api/v1/library/{rid}/versions", headers=auth_headers, json=version)
    ).status_code == 201
    activated = await client.post(
        f"/api/v1/library/{rid}/activate",
        headers=auth_headers,
        json={"version": 2, "expected_resource_version": created["version"] + 1},
    )
    assert activated.status_code == 200
    deprecated = await client.post(
        f"/api/v1/library/{rid}/deprecate",
        headers=auth_headers,
        json={"expected_resource_version": activated.json()["version"]},
    )
    assert deprecated.status_code == 200


# --- P70b: Project scope writes belong to the project, not to the creator ----


def _headers(machine: tuple[MachineModel, str]) -> dict[str, str]:
    return {"Authorization": f"Bearer {machine[1]}"}


async def _grant(
    db_session: AsyncSession, project: ProjectModel, *machines: tuple[MachineModel, str]
) -> None:
    """Memberships are written through the service (the API only lets an
    admin manage them); the granter is a throwaway admin."""
    grantor = await provisioning_service.create_user(
        db_session, "Grantor", f"{uuid.uuid4()}@example.test", "admin"
    )
    for machine_model, _ in machines:
        await projects_service.grant_member(
            db_session, project.id, machine_model.owner_user_id, granted_by_user_id=grantor.id
        )


async def _other_project(
    db_session: AsyncSession, *machines: tuple[MachineModel, str]
) -> ProjectModel:
    """An accessible project the caller belongs to but which owns nothing
    under test: it keeps a 403 distinguishable from "no membership at all"."""
    project = await projects_service.create_project(
        db_session, f"proj-{uuid.uuid4().hex[:8]}", "Elsewhere", None, creator=None
    )
    await _grant(db_session, project, *machines)
    return project


@pytest.mark.isolation
async def test_project_member_in_write_role_versions_and_activates_another_members_resource(
    client: AsyncClient,
    db_session: AsyncSession,
    project: ProjectModel,
    machine: tuple[MachineModel, str],
    other_machine: tuple[MachineModel, str],
) -> None:
    """P70b criterion 1: a `developer` member versions and activates a Project
    definition created by another member (deprecation follows the same rule)."""
    creator_headers, actor_headers = _headers(machine), _headers(other_machine)
    await _grant(db_session, project, machine, other_machine)

    created = (
        await client.post(
            "/api/v1/library",
            headers=creator_headers,
            json={**_rule_payload("project"), "project_id": str(project.id)},
        )
    ).json()
    rid = created["id"]

    version = await client.post(
        f"/api/v1/library/{rid}/versions",
        headers=actor_headers,
        json={
            "title": "Other member v2",
            "content": {"content_schema": "studio.library.rule/v1", "text": "v2"},
        },
    )
    assert version.status_code == 201, version.text
    assert version.json()["created_by_user_id"] == str(other_machine[0].owner_user_id)

    current = (await client.get(f"/api/v1/library/{rid}", headers=actor_headers)).json()
    activated = await client.post(
        f"/api/v1/library/{rid}/activate",
        headers=actor_headers,
        json={"version": 2, "expected_resource_version": current["version"]},
    )
    assert activated.status_code == 200, activated.text
    assert activated.json()["active_version"] == 2

    deprecated = await client.post(
        f"/api/v1/library/{rid}/deprecate",
        headers=actor_headers,
        json={"expected_resource_version": activated.json()["version"]},
    )
    assert deprecated.status_code == 200, deprecated.text
    assert deprecated.json()["status"] == "deprecated"


@pytest.mark.isolation
async def test_project_non_member_cannot_version_or_activate(
    client: AsyncClient,
    db_session: AsyncSession,
    project: ProjectModel,
    machine: tuple[MachineModel, str],
    other_machine: tuple[MachineModel, str],
) -> None:
    """P70b criterion 2: a `developer` outside the project gets the canonical
    403, like any other project surface, before any write happens."""
    creator_headers, outsider_headers = _headers(machine), _headers(other_machine)
    await _grant(db_session, project, machine)
    await _other_project(db_session, other_machine)

    created = (
        await client.post(
            "/api/v1/library",
            headers=creator_headers,
            json={**_rule_payload("project"), "project_id": str(project.id)},
        )
    ).json()
    rid = created["id"]

    denied = await client.post(
        f"/api/v1/library/{rid}/versions",
        headers=outsider_headers,
        json={
            "title": "Outsider v2",
            "content": {"content_schema": "studio.library.rule/v1", "text": "v2"},
        },
    )
    assert denied.status_code == 403, denied.text
    # The read-level project gate answers first (as every by-id Library surface
    # does, DEC-0103 §8); the write gate is never reached, so nothing is written.
    assert denied.json()["detail"] == {
        "error_code": "forbidden",
        "resource": "project",
        "action": "read",
    }

    activation = await client.post(
        f"/api/v1/library/{rid}/activate",
        headers=outsider_headers,
        json={"version": 1, "expected_resource_version": created["version"]},
    )
    assert activation.status_code == 403, activation.text

    versions = await client.get(f"/api/v1/library/{rid}/versions", headers=creator_headers)
    assert [v["version"] for v in versions.json()] == [1]


async def test_user_scope_writes_stay_owner_only(
    client: AsyncClient,
    machine: tuple[MachineModel, str],
    other_machine: tuple[MachineModel, str],
) -> None:
    """P70b criterion 3: User scope is unchanged — another user cannot version
    or activate it (masked as 404, no existence leak), the owner can."""
    owner_headers, other_headers = _headers(machine), _headers(other_machine)
    created = (
        await client.post(
            "/api/v1/library", headers=owner_headers, json=_skill_payload("user", key="owner-skill")
        )
    ).json()
    rid = created["id"]
    body = {
        "title": "Owner v2",
        "content": {"content_schema": "studio.library.skill/v1", "text": "v2"},
    }

    denied = await client.post(f"/api/v1/library/{rid}/versions", headers=other_headers, json=body)
    assert denied.status_code == 404, denied.text
    denied_activation = await client.post(
        f"/api/v1/library/{rid}/activate",
        headers=other_headers,
        json={"version": 1, "expected_resource_version": created["version"]},
    )
    assert denied_activation.status_code == 404, denied_activation.text

    version = await client.post(f"/api/v1/library/{rid}/versions", headers=owner_headers, json=body)
    assert version.status_code == 201, version.text
    current = (await client.get(f"/api/v1/library/{rid}", headers=owner_headers)).json()
    activated = await client.post(
        f"/api/v1/library/{rid}/activate",
        headers=owner_headers,
        json={"version": 2, "expected_resource_version": current["version"]},
    )
    assert activated.status_code == 200, activated.text
    assert activated.json()["active_version"] == 2
