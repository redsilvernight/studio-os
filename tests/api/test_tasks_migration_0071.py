"""Migration 0071: the optional task brief, both ways, on an existing task.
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
async def test_0071_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0071_{uuid.uuid4().hex[:8]}"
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
        await asyncio.to_thread(_alembic, "upgrade", "0070")
        conn = await asyncpg.connect(url.replace("+asyncpg", ""))
        try:
            project, task = uuid.uuid4(), uuid.uuid4()
            await conn.execute(
                "INSERT INTO projects (id, version, slug, name, archived, studio_id) "
                "VALUES ($1, 1, 'p', 'P', false, $2)",
                project,
                INTERNAL_STUDIO_ID,
            )
            await conn.execute(
                "INSERT INTO tasks (id, version, project_id, title, description, status) "
                "VALUES ($1, 3, $2, 't', 'd', 'blocked')",
                task,
                project,
            )
            before = dict(await conn.fetchrow("SELECT * FROM tasks"))

            await asyncio.to_thread(_alembic, "upgrade", "0071")
            await conn.reload_schema_state()
            after = dict(await conn.fetchrow("SELECT * FROM tasks"))
            added = {
                "objective",
                "acceptance_criteria",
                "files",
                "source_references",
                "out_of_scope",
            }
            assert after == {**before, **dict.fromkeys(added)}
            await conn.execute("UPDATE tasks SET objective='o', files='[\"a\"]'")

            await asyncio.to_thread(_alembic, "downgrade", "0070")
            await conn.reload_schema_state()
            assert dict(await conn.fetchrow("SELECT * FROM tasks")) == before
            await asyncio.to_thread(_alembic, "upgrade", "0071")
        finally:
            await conn.close()
    finally:
        await drop_database(admin, name)
        await admin.close()
