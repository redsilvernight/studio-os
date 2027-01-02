"""Migration 0062: several active roadmaps per project. The downgrade refuses
to run while a project has more than one, then restores the unique index.
Real PostgreSQL."""

from __future__ import annotations

import asyncio
import os
import uuid
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest
from alembic import command
from alembic.config import Config

from tests.databases import drop_database

API_DIR = Path(__file__).resolve().parents[2] / "services" / "api"
INDEX = "uq_roadmaps_one_active_per_project"
INTERNAL_STUDIO_ID = uuid.UUID("00000000-0000-0000-0000-000000000001")


def _alembic(action: str, revision: str) -> None:
    config = Config(str(API_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(API_DIR / "alembic"))
    getattr(command, action)(config, revision)


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0062_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0062_{uuid.uuid4().hex[:8]}"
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
            project = uuid.uuid4()
            await conn.execute(
                "INSERT INTO projects (id, version, slug, name, archived, studio_id) "
                "VALUES ($1, 1, 'p', 'P', false, $2)",
                project,
                INTERNAL_STUDIO_ID,
            )
            insert = (
                "INSERT INTO roadmaps (id, version, project_id, title, status, metadata, "
                "revision_no, origin, actor_type, actor_id) "
                "VALUES ($1, 1, $2, 't', 'active', '{}', 1, 'manual', 'user', $3)"
            )
            first, second = uuid.uuid4(), uuid.uuid4()
            await conn.execute(insert, first, project, uuid.uuid4())
            await conn.execute(insert, second, project, uuid.uuid4())

            with pytest.raises(RuntimeError, match=str(project)):
                await asyncio.to_thread(_alembic, "downgrade", "0061")
            assert await conn.fetchval("SELECT count(*) FROM roadmaps WHERE status='active'") == 2
            assert await conn.fetchval("SELECT version_num FROM alembic_version") == "0062"

            await conn.execute("UPDATE roadmaps SET status='archived' WHERE id=$1", second)
            await asyncio.to_thread(_alembic, "downgrade", "0061")
            with pytest.raises(asyncpg.UniqueViolationError):
                await conn.execute(insert, uuid.uuid4(), project, uuid.uuid4())
            await asyncio.to_thread(_alembic, "upgrade", "0062")
            assert (
                await conn.fetchval("SELECT count(*) FROM pg_indexes WHERE indexname=$1", INDEX)
                == 0
            )
        finally:
            await conn.close()
    finally:
        await drop_database(admin, name)
        await admin.close()
