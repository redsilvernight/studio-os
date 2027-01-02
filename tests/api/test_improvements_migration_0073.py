"""Migrations 0073 and 0074: the suggestion tables and the follow-up columns come
and go, nothing else moves.
Real PostgreSQL."""

from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from tests.api.test_roadmaps_migration_0062 import INTERNAL_STUDIO_ID, _alembic
from tests.databases import drop_database


async def _tables(conn: asyncpg.Connection) -> set[str]:
    rows = await conn.fetch("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
    return {row["tablename"] for row in rows}


@asynccontextmanager
async def _database(monkeypatch: pytest.MonkeyPatch, prefix: str) -> AsyncIterator[str]:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"{prefix}_{uuid.uuid4().hex[:8]}"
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
        yield url.replace("+asyncpg", "")
    finally:
        await drop_database(admin, name)
        await admin.close()


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0073_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    async with _database(monkeypatch, "mig0073") as url:
        await asyncio.to_thread(_alembic, "upgrade", "0072")
        conn = await asyncpg.connect(url)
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


async def _rows(conn: asyncpg.Connection) -> dict[str, list[dict[str, object]]]:
    tables = ("library_resources", "machines", "improvements")
    return {
        table: [dict(row) for row in await conn.fetch(f"SELECT * FROM {table} ORDER BY id")]
        for table in tables
    }


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0074_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    async with _database(monkeypatch, "mig0074") as url:
        await asyncio.to_thread(_alembic, "upgrade", "0073")
        conn = await asyncpg.connect(url)
        try:
            await conn.execute(
                "INSERT INTO improvements (id, version, studio_id, scope, state, cause,"
                " action, title, summary, risk, dedup_key, change_hash, deposited_hash,"
                " managers_seen) VALUES"
                " ($1, 1, $2, 'studio', 'approved', 'c', 'a', 't', 's', 'low', 'k', 'h', 'h',"
                " '{}')",
                uuid.uuid4(),
                INTERNAL_STUDIO_ID,
            )
            stuck = uuid.uuid4()
            person = uuid.uuid4()
            await conn.execute(
                "INSERT INTO users (id, version, display_name, email, role)"
                " VALUES ($1, 1, 'P', 'p@x', 'developer')",
                person,
            )
            await conn.execute(
                "INSERT INTO improvements (id, version, studio_id, scope, state, cause,"
                " action, title, summary, risk, dedup_key, change_hash, deposited_hash,"
                " managers_seen) VALUES"
                " ($1, 1, $2, 'studio', 'approved', 'c', 'delete_definition', 't', 's', 'low',"
                " 'k2', 'h', 'h', '{}')",
                stuck,
                INTERNAL_STUDIO_ID,
            )
            await conn.execute(
                "INSERT INTO improvement_approvals (improvement_id, user_id) VALUES ($1, $2)",
                stuck,
                person,
            )
            await asyncio.to_thread(_alembic, "upgrade", "0074")
            await conn.reload_schema_state()
            # Nobody could apply or refuse it any more: it asks for a new approval.
            read = await conn.fetchrow("SELECT state FROM improvements WHERE id = $1", stuck)
            assert read["state"] == "proposed"
            assert await conn.fetchval("SELECT count(*) FROM improvement_approvals") == 0
            await asyncio.to_thread(_alembic, "downgrade", "0073")
            await conn.reload_schema_state()

            before = await _rows(conn)
            added = {
                "library_resources": {"deleted_at"},
                "machines": {"library_sync"},
                "improvements": {
                    "applied_at",
                    "applied_resource_id",
                    "applied_version",
                    "previous_version",
                },
            }

            await asyncio.to_thread(_alembic, "upgrade", "0074")
            await conn.reload_schema_state()
            after = await _rows(conn)
            for table, names in added.items():
                assert [{**row, **dict.fromkeys(names)} for row in before[table]] == after[table]

            await asyncio.to_thread(_alembic, "downgrade", "0073")
            await conn.reload_schema_state()
            assert await _rows(conn) == before
            await asyncio.to_thread(_alembic, "upgrade", "0076")
            await conn.reload_schema_state()
            row = (await _rows(conn))["improvements"][0]
            assert row["executor_machine_id"] is None and row["pull_request_url"] is None
            assert row["result"] is None and row["revert_requested_at"] is None
            await asyncio.to_thread(_alembic, "downgrade", "0073")
            await conn.reload_schema_state()
            assert await _rows(conn) == before
        finally:
            await conn.close()
