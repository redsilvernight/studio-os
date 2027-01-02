"""Migration 0063: the optional roadmap assignee, both ways, on existing rows.
Real PostgreSQL."""

from __future__ import annotations

import asyncio
import os
import uuid
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from tests.api.test_roadmaps_migration_0062 import INTERNAL_STUDIO_ID, _alembic
from tests.databases import drop_database


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0063_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0063_{uuid.uuid4().hex[:8]}"
    admin = await asyncpg.connect(
        host=base.hostname,
        port=base.port,
        user=base.username,
        password=base.password,
        database="postgres",
    )
    await admin.execute(f'CREATE DATABASE "{name}"')
    url = urlunsplit(base._replace(path=f"/{name}"))
    monkeypatch.setenv("STUDIO_DATABASE_URL", url)
    try:
        await asyncio.to_thread(_alembic, "upgrade", "0062")
        conn = await asyncpg.connect(url.replace("+asyncpg", ""))
        try:
            project, roadmap, user = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
            await conn.execute(
                "INSERT INTO projects (id, version, slug, name, archived, studio_id) "
                "VALUES ($1, 1, 'p', 'P', false, $2)",
                project,
                INTERNAL_STUDIO_ID,
            )
            await conn.execute(
                "INSERT INTO roadmaps (id, version, project_id, title, status, metadata, "
                "revision_no, origin, actor_type, actor_id) "
                "VALUES ($1, 1, $2, 't', 'active', '{}', 1, 'manual', 'user', $3)",
                roadmap,
                project,
                uuid.uuid4(),
            )
            await asyncio.to_thread(_alembic, "upgrade", "0063")
            assignee = "SELECT assignee_user_id FROM roadmaps WHERE id=$1"
            assert await conn.fetchval(assignee, roadmap) is None
            await conn.execute(
                "INSERT INTO users (id, version, display_name, email, role) "
                "VALUES ($1, 1, 'U', 'u@example.test', 'developer')",
                user,
            )
            await conn.execute("UPDATE roadmaps SET assignee_user_id=$1", user)
            await conn.execute("DELETE FROM users WHERE id=$1", user)
            assert await conn.fetchval(assignee, roadmap) is None

            await asyncio.to_thread(_alembic, "downgrade", "0062")
            assert await conn.fetchval("SELECT count(*) FROM roadmaps") == 1
            await asyncio.to_thread(_alembic, "upgrade", "0063")
        finally:
            await conn.close()
    finally:
        await drop_database(admin, name)
        await admin.close()
