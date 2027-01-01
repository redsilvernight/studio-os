"""Suggestions over MCP: a tool deposits and reads, none decides."""

from __future__ import annotations

from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.improvements import ImprovementCreate
from studio_mcp.tools.improvements import studio_deposit_improvement, studio_get_improvements

from tests.api.test_improvements import _body
from tests.api.test_studio_isolation_projects import Actor, _actor
from tests.mcp.conftest import FakeContext


def _context(actor: Actor) -> FakeContext:
    return FakeContext({name.lower(): value for name, value in actor.headers.items()})


async def _get(actor: Actor, **query: Any) -> dict[str, Any]:
    return await studio_get_improvements(_context(actor), **query)


async def test_a_personal_suggestion_is_deposited_once_and_stays_private(
    db_session: AsyncSession,
) -> None:
    actor, stranger = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    draft = ImprovementCreate.model_validate(_body())
    first = await studio_deposit_improvement(draft, _context(actor))
    again = await studio_deposit_improvement(draft, _context(actor))
    row = first["improvement"]
    assert (first["created"], again["created"]) == (True, False)
    assert again["improvement"]["id"] == row["id"]
    assert "change" not in row

    page = await _get(actor)
    assert ([item["id"] for item in page["improvements"]], page["total"]) == ([row["id"]], 1)
    full = await _get(actor, improvement_id=row["id"])
    assert full["improvement"]["change"]["stable_key"] == "read-first"
    assert (await _get(stranger))["improvements"] == []
    hidden = await _get(stranger, improvement_id=row["id"])
    assert hidden["error_code"] == "improvement_not_found"
    assert (await _get(actor, improvement_id="x"))["error_code"] == "invalid_argument"
