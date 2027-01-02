"""Migration 0069: library `platform` scope, both ways. Real PostgreSQL."""

from __future__ import annotations

import asyncio
import os
import uuid
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from tests.api.test_roadmaps_migration_0062 import INTERNAL_STUDIO_ID, _alembic
from tests.databases import drop_database

_INSERT = (
    "INSERT INTO library_resources (id, version, kind, stable_key, scope, status, "
    "active_version, studio_id) VALUES ($1, 1, 'rule', 'k', $2, 'draft', 0, $3)"
)


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0069_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0069_{uuid.uuid4().hex[:8]}"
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
        await asyncio.to_thread(_alembic, "upgrade", "0069")
        conn = await asyncpg.connect(url.replace("+asyncpg", ""))
        try:
            await conn.execute(_INSERT, uuid.uuid4(), "platform", None)
            with pytest.raises(asyncpg.UniqueViolationError):
                await conn.execute(_INSERT, uuid.uuid4(), "platform", None)
            for scope, studio in (("platform", INTERNAL_STUDIO_ID), ("studio", None)):
                with pytest.raises(asyncpg.CheckViolationError):
                    await conn.execute(_INSERT, uuid.uuid4(), scope, studio)
            await conn.execute(_INSERT, uuid.uuid4(), "studio", INTERNAL_STUDIO_ID)

            with pytest.raises(Exception, match="downgrade 0069 refused"):
                await asyncio.to_thread(_alembic, "downgrade", "0068")
            await conn.execute("DELETE FROM library_resources WHERE scope='platform'")
            await asyncio.to_thread(_alembic, "downgrade", "0068")
            assert await conn.fetchval("SELECT count(*) FROM library_resources") == 1
            await asyncio.to_thread(_alembic, "upgrade", "0069")
        finally:
            await conn.close()
    finally:
        await drop_database(admin, name)
        await admin.close()
