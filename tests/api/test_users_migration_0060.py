"""Migration 0060: verified accounts outside the internal studio go from
`readonly` to `developer`, internal members and unverified accounts stay
`readonly`, and the downgrade restores them. Real PostgreSQL."""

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
INTERNAL_STUDIO_ID = uuid.UUID("00000000-0000-0000-0000-000000000001")


def _alembic(action: str, revision: str) -> None:
    config = Config(str(API_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(API_DIR / "alembic"))
    getattr(command, action)(config, revision)


async def _roles(url: str) -> dict[str, str]:
    conn = await asyncpg.connect(url.replace("+asyncpg", ""))
    try:
        rows = await conn.fetch("select display_name, role from users")
    finally:
        await conn.close()
    return {row["display_name"]: row["role"] for row in rows}


@pytest.mark.infra
@pytest.mark.timeout(300)
async def test_0060_self_registered_round_trip(monkeypatch: pytest.MonkeyPatch) -> None:
    base = urlsplit(os.environ["STUDIO_TEST_DATABASE_URL"])
    name = f"mig0060_{uuid.uuid4().hex[:8]}"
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
        await asyncio.to_thread(_alembic, "upgrade", "0059")
        conn = await asyncpg.connect(url.replace("+asyncpg", ""))
        try:
            internal_member = uuid.uuid4()
            for label, user_id, verified in (
                ("signup", uuid.uuid4(), True),
                ("internal", internal_member, True),
                ("pending", uuid.uuid4(), False),
            ):
                await conn.execute(
                    "INSERT INTO users (id, version, display_name, email, role, email_verified_at) "
                    "VALUES ($1, 1, $2, $3, 'readonly', CASE WHEN $4 THEN now() END)",
                    user_id,
                    label,
                    f"{label}@example.test",
                    verified,
                )
            await conn.execute(
                "INSERT INTO studio_memberships (studio_id, user_id, role) "
                "VALUES ($1, $2, 'member')",
                INTERNAL_STUDIO_ID,
                internal_member,
            )
        finally:
            await conn.close()

        await asyncio.to_thread(_alembic, "upgrade", "0060")
        assert await _roles(url) == {
            "signup": "developer",
            "internal": "readonly",
            "pending": "readonly",
        }

        await asyncio.to_thread(_alembic, "downgrade", "0059")
        assert set((await _roles(url)).values()) == {"readonly"}
    finally:
        await drop_database(admin, name)
        await admin.close()
