from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import HTTPException
from mcp.server.mcpserver import Context
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.services import improvements as improvements_service
from studio_api.services.authz import Principal
from studio_contracts.improvements import (
    IMPROVEMENT_PAGE_MAX,
    ImprovementCreate,
    ImprovementScope,
    ImprovementState,
)

from studio_mcp.errors import run_tool
from studio_mcp.util import parse_uuid


def _uuid(raw: str | None, field: str) -> UUID | None:
    parsed = parse_uuid(raw, field) if raw is not None else None
    if isinstance(parsed, dict):
        raise HTTPException(422, detail=parsed)
    return parsed


async def studio_deposit_improvement(
    improvement: ImprovementCreate, ctx: Context
) -> dict[str, Any]:
    """Deposit a suggestion. No tool approves one: that needs a person."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        row, created = await improvements_service.deposit(session, principal, improvement)
        return {
            "created": created,
            "improvement": row.model_dump(mode="json", exclude={"change"}, exclude_none=True),
        }

    return await run_tool(ctx, _handler)


async def studio_get_improvements(
    ctx: Context,
    improvement_id: str | None = None,
    scope: ImprovementScope | None = None,
    project_id: str | None = None,
    state: ImprovementState | None = None,
    limit: int = 20,
    offset: int = 0,
) -> dict[str, Any]:
    """One suggestion with its change, or a page of suggestions without it."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        wanted = _uuid(improvement_id, "improvement_id")
        if wanted is not None:
            row = await improvements_service.get_improvement(session, principal, wanted)
            return {"improvement": row.model_dump(mode="json", exclude_none=True)}
        items, total = await improvements_service.list_improvements(
            session,
            principal,
            limit=max(1, min(limit, IMPROVEMENT_PAGE_MAX)),
            offset=max(0, offset),
            scope=scope,
            project_id=_uuid(project_id, "project_id"),
            state=state,
        )
        return {
            "improvements": [item.model_dump(mode="json", exclude_none=True) for item in items],
            "total": total,
        }

    return await run_tool(ctx, _handler)
