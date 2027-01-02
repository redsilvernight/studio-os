"""Migration 0068: library unique indexes scoped by studio, both ways.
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

_INSERT = (
    "INSERT INTO library_resources (id, version, kind, stable_key, scope, status, "
    "active_version, studio_id) VALUES ($1, 1, 'rule', 'k', 'studio', 'draft', 0, $2)"
)


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0068_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0068_{uuid.uuid4().hex[:8]}"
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
        await asyncio.to_thread(_alembic, "upgrade", "0067")
        conn = await asyncpg.connect(url.replace("+asyncpg", ""))
        try:
            other = uuid.uuid4()
            await conn.execute(
                "INSERT INTO studios (id, version, slug, name) VALUES ($1, 1, 'other', 'Other')",
                other,
            )
            await conn.execute(_INSERT, uuid.uuid4(), INTERNAL_STUDIO_ID)
            with pytest.raises(asyncpg.UniqueViolationError):
                await conn.execute(_INSERT, uuid.uuid4(), other)

            await asyncio.to_thread(_alembic, "upgrade", "0068")
            await conn.execute(_INSERT, uuid.uuid4(), other)  # same key, other studio
            with pytest.raises(asyncpg.UniqueViolationError):
                await conn.execute(_INSERT, uuid.uuid4(), other)  # same studio still unique

            with pytest.raises(Exception, match="downgrade 0068 refused"):
                await asyncio.to_thread(_alembic, "downgrade", "0067")
            await conn.execute("DELETE FROM library_resources WHERE studio_id=$1", other)
            await asyncio.to_thread(_alembic, "downgrade", "0067")
            assert await conn.fetchval("SELECT count(*) FROM library_resources") == 1
            await asyncio.to_thread(_alembic, "upgrade", "0068")
        finally:
            await conn.close()
    finally:
        await drop_database(admin, name)
        await admin.close()
