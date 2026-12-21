"""Library: the same (kind, stable_key) in two studios (roadmap P01-test-isolation).

RED on purpose: the unique indexes `uq_library_resource_studio/user`
(migration 0009, db/models/library.py) do not include `studio_id`, so a key
taken in studio A makes the same key fail in studio B with
409 `duplicate_stable_key`, which also reveals that the key exists elsewhere.
The fix comes with P01-migration-index; these tests then turn green.

RLS finding (roadmap question Q1, checked 2026-12-18 on a PostgreSQL 18.6
database migrated to head 0066): NO row-level security on `library_resources`
(`relrowsecurity` = false, `relforcerowsecurity` = false, 0 rows in
`pg_policies` for the table and for the whole database; no `CREATE POLICY` or
`ENABLE ROW LEVEL SECURITY` in `services/api/alembic`). Isolation relies only
on `studio_id` filters in `services/library.py`. Not checked: the production
database, which could only differ by a manual change outside the migrations.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.project import ProjectModel
from studio_api.db.models.studio import StudioMembershipModel, StudioModel
from studio_api.services import provisioning as provisioning_service

pytestmark = pytest.mark.isolation


def _payload(key: str, scope: str, **extra: Any) -> dict[str, Any]:
    return {
        "kind": "rule",
        "stable_key": key,
        "scope": scope,
        "title": "Two-studio key",
        "content": {"content_schema": "studio.library.rule/v1", "text": "Same key, two studios."},
        **extra,
    }


async def _studio(db_session: AsyncSession) -> StudioModel:
    studio = StudioModel(slug=f"key-{uuid.uuid4().hex[:10]}", name="Key studio")
    db_session.add(studio)
    await db_session.flush()
    return studio


async def _admin_in(
    db_session: AsyncSession, studio: StudioModel | None
) -> tuple[uuid.UUID, dict[str, str]]:
    """Admin user; with `studio`, it is also an owner of that second studio and
    selects it with `X-Studio-Id`. Without it, it acts in the internal studio."""
    user = await provisioning_service.create_user(
        db_session, "Key User", f"{uuid.uuid4()}@example.test", "admin"
    )
    _, token = await provisioning_service.create_machine(
        db_session, user.id, f"key-machine-{uuid.uuid4().hex[:8]}"
    )
    headers = {"Authorization": f"Bearer {token}"}
    if studio is not None:
        db_session.add(
            StudioMembershipModel(
                studio_id=studio.id, user_id=user.id, role="owner", created_at=datetime.now(UTC)
            )
        )
        await db_session.flush()
        headers["X-Studio-Id"] = str(studio.id)
    return user.id, headers


async def test_studio_scope_key_is_free_in_another_studio(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"shared-key-{uuid.uuid4().hex[:8]}"
    _, headers_a = await _admin_in(db_session, await _studio(db_session))
    _, headers_b = await _admin_in(db_session, None)

    first = await client.post("/api/v1/library", headers=headers_a, json=_payload(key, "studio"))
    assert first.status_code == 201, first.text
    second = await client.post("/api/v1/library", headers=headers_b, json=_payload(key, "studio"))
    # Today: 409 duplicate_stable_key, i.e. studio B learns studio A holds `key`.
    assert second.status_code == 201, second.text


async def test_user_scope_key_is_free_in_another_studio_for_the_same_user(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    key = f"my-key-{uuid.uuid4().hex[:8]}"
    studio = await _studio(db_session)
    user_id, headers_a = await _admin_in(db_session, studio)
    # Same user in the internal studio (no X-Studio-Id header).
    headers_b = {"Authorization": headers_a["Authorization"]}

    first = await client.post("/api/v1/library", headers=headers_a, json=_payload(key, "user"))
    assert first.status_code == 201, first.text
    assert first.json()["owner_user_id"] == str(user_id)
    second = await client.post("/api/v1/library", headers=headers_b, json=_payload(key, "user"))
    assert second.status_code == 201, second.text


async def test_project_scope_key_is_free_in_another_studio(
    client: AsyncClient, db_session: AsyncSession, project: ProjectModel
) -> None:
    """Control: the project index carries `project_id`, so a key reused in the
    projects of two studios already works (passes today, must keep passing)."""
    key = f"proj-key-{uuid.uuid4().hex[:8]}"
    studio = await _studio(db_session)
    project_a = ProjectModel(
        slug=f"key-proj-{uuid.uuid4().hex[:8]}", name="Key project", studio_id=studio.id
    )
    db_session.add(project_a)
    await db_session.flush()
    _, headers_a = await _admin_in(db_session, studio)
    _, headers_b = await _admin_in(db_session, None)

    first = await client.post(
        "/api/v1/library",
        headers=headers_a,
        json=_payload(key, "project", project_id=str(project_a.id)),
    )
    assert first.status_code == 201, first.text
    second = await client.post(
        "/api/v1/library",
        headers=headers_b,
        json=_payload(key, "project", project_id=str(project.id)),
    )
    assert second.status_code == 201, second.text
