"""What the server knows of the improvement account: the cost of the
suggestions it stores. The budget and its refusals stay on the workstation of the
subscription's owner (docs/IMPROVEMENT_CONTRACT.md, section 8)."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

from sqlalchemy import func, not_, select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.improvements import ImprovementState, ImprovementTotals
from studio_contracts.library import LibraryScope

from studio_api.db.models.improvement import ImprovementModel
from studio_api.services.authz import Principal
from studio_api.services.improvement_monitor import is_unmeasured
from studio_api.services.improvements import OPEN_STATES, visible


async def totals(session: AsyncSession, principal: Principal) -> ImprovementTotals:
    """Refused and abandoned suggestions were paid for: they keep counting."""
    shared = (visible(principal), ImprovementModel.scope != LibraryScope.USER.value)
    count, known, spent = (
        await session.execute(
            select(
                func.count(),
                func.count(ImprovementModel.spent_usd),
                func.coalesce(func.sum(ImprovementModel.spent_usd), 0),
            ).where(*shared)
        )
    ).one()
    measurable = not_(is_unmeasured(datetime.now(UTC)))
    per_cause = (
        select(func.min(ImprovementModel.expected_gain_usd_30d).label("gain"))
        .where(*shared, ImprovementModel.state.in_(OPEN_STATES), measurable)
        .group_by(ImprovementModel.cause)
        .subquery()
    )
    unknown_gains = await session.scalar(
        select(func.count()).where(
            *shared,
            ImprovementModel.state.in_(OPEN_STATES),
            measurable,
            ImprovementModel.expected_gain_usd_30d.is_(None),
        )
    )
    measured = (
        select(func.min(ImprovementModel.measured_gain_usd_30d).label("gain"))
        .where(*shared, ImprovementModel.state == ImprovementState.CONFIRMED.value)
        .group_by(ImprovementModel.cause)
        .subquery()
    )
    measured_gain = await session.scalar(select(func.coalesce(func.sum(measured.c.gain), 0)))
    gain = await session.scalar(select(func.coalesce(func.sum(per_cause.c.gain), 0)))
    return ImprovementTotals(
        suggestions=count,
        spent_usd=spent,
        unknown_costs=count - known,
        expected_gain_usd_30d=gain or Decimal(0),
        unknown_gains=unknown_gains or 0,
        measured_gain_usd_30d=measured_gain or Decimal(0),
    )
