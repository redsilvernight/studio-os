"""Migration 0067: the internal studio of an instance with users moves to Pro;
a fresh install stays free. Real PostgreSQL."""

from __future__ import annotations

import asyncio
import os
import uuid
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from tests.api.test_roadmaps_migration_0062 import INTERNAL_STUDIO_ID, _alembic
from tests.databases import drop_database

PLAN = "SELECT plan FROM studios WHERE id = $1"


async def _with_database(monkeypatch: pytest.MonkeyPatch, scenario) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0067_{uuid.uuid4().hex[:8]}"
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
        await asyncio.to_thread(_alembic, "upgrade", "0066")
        conn = await asyncpg.connect(url.replace("+asyncpg", ""))
        try:
            await scenario(conn)
        finally:
            await conn.close()
    finally:
        await drop_database(admin, name)
        await admin.close()


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0067_existing_instance_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario(conn: asyncpg.Connection) -> None:
        await conn.execute(
            "INSERT INTO users (id, version, display_name, email, role) "
            "VALUES ($1, 1, 'U', 'u@example.test', 'developer')",
            uuid.uuid4(),
        )
        assert await conn.fetchval(PLAN, INTERNAL_STUDIO_ID) == "free"
        await asyncio.to_thread(_alembic, "upgrade", "0067")
        assert await conn.fetchval(PLAN, INTERNAL_STUDIO_ID) == "pro"
        await asyncio.to_thread(_alembic, "downgrade", "0066")
        assert await conn.fetchval(PLAN, INTERNAL_STUDIO_ID) == "free"

    await _with_database(monkeypatch, scenario)


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0067_fresh_install_stays_free(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario(conn: asyncpg.Connection) -> None:
        await asyncio.to_thread(_alembic, "upgrade", "0067")
        assert await conn.fetchval(PLAN, INTERNAL_STUDIO_ID) == "free"

    await _with_database(monkeypatch, scenario)
