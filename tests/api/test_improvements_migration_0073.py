"""Migration 0073: the suggestion tables come and go, nothing else moves.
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


async def _tables(conn: asyncpg.Connection) -> set[str]:
    rows = await conn.fetch("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
    return {row["tablename"] for row in rows}


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0073_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0073_{uuid.uuid4().hex[:8]}"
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
        await asyncio.to_thread(_alembic, "upgrade", "0072")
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

            tables = await _tables(conn)

            await asyncio.to_thread(_alembic, "upgrade", "0073")
            await conn.reload_schema_state()
            assert await _tables(conn) - tables == {"improvements", "improvement_approvals"}
            assert dict(await conn.fetchrow("SELECT * FROM tasks")) == before
            await conn.execute(
                "INSERT INTO improvements (id, version, studio_id, scope, project_id, state, cause,"
                " action, title, summary, risk, dedup_key, change_hash, deposited_hash,"
                " managers_seen) VALUES"
                " ($1, 1, $2, 'project', $3, 'proposed', 'c', 'a', 't', 's', 'low', 'k', 'h', 'h',"
                " '{}')",
                uuid.uuid4(),
                INTERNAL_STUDIO_ID,
                project,
            )

            await asyncio.to_thread(_alembic, "downgrade", "0072")
            await conn.reload_schema_state()
            assert await _tables(conn) == tables
            assert dict(await conn.fetchrow("SELECT * FROM tasks")) == before
            await asyncio.to_thread(_alembic, "upgrade", "0073")
        finally:
            await conn.close()
    finally:
        await drop_database(admin, name)
        await admin.close()
