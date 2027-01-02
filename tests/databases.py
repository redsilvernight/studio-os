"""Throwaway databases of the tests."""

from __future__ import annotations

from typing import Any


async def drop_database(admin: Any, name: str) -> None:
    """`WITH (FORCE)` fails at random: it also has to cut the autovacuum when it happens to
    be there, which takes more rights than the test account has. Our own connections are
    cut first, then a plain DROP sends the autovacuum away itself. `admin`: asyncpg."""
    await admin.execute(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity"
        " WHERE datname = $1 AND usename = current_user AND pid <> pg_backend_pid()",
        name,
    )
    await admin.execute(f'DROP DATABASE IF EXISTS "{name}"')
