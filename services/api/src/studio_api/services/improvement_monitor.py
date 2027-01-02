"""Verdict of an applied suggestion, from the measures of a workstation that had
found its cause (docs/IMPROVEMENT_CONTRACT.md, sections 2 and 7). Nothing runs in
the background: a stage is reached when a measure is asked for."""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import ColumnElement, and_, exists, not_, or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.improvements import (
    ImprovementMeasure,
    ImprovementState,
    ImprovementVerdict,
    MeasuredChange,
)
from studio_contracts.library import LibraryScope

from studio_api.db.models.improvement import ImprovementModel
from studio_api.services import library as library_service
from studio_api.services.authz import Principal

STAGES = (14, 30, 60, 90)
"""Days after the application. 14: only a clear degradation concludes. 30: the
verdict. Then only while there is too little to compare."""
VERDICT_DAYS = 30
MIN_SAMPLES = 10
"""Sessions or similar tasks on each side, as the detector asks (D1)."""
CLEAR_DEGRADATION = 0.10
"""Worse by 10 % at least, even at the favourable end of the interval."""

MEASURE_LIMIT = timedelta(days=120)
"""After this, no workstation will answer: nobody found the cause here, or it left."""
ANSWER_DELAY = timedelta(days=7)
"""For a workstation to apply or undo a change, or to open its pull request."""


def reverting(row: ImprovementModel, now: datetime) -> bool:
    """A way back waits for its workstation, or its pull request for a person."""
    return row.revert_requested_at is not None and (
        row.revert_pull_request_url is not None or row.revert_requested_at > now - ANSWER_DELAY
    )


def is_reverting(now: datetime) -> ColumnElement[bool]:
    """SQL twin of `reverting`, never null."""
    row = ImprovementModel
    return and_(
        row.revert_requested_at.is_not(None),
        or_(
            row.revert_pull_request_url.is_not(None),
            row.revert_requested_at > now - ANSWER_DELAY,
        ),
    )


def unmeasured(row: ImprovementModel, now: datetime) -> bool:
    return (
        row.state == ImprovementState.APPLIED
        and row.applied_at is not None
        and row.applied_at <= now - MEASURE_LIMIT
        and not reverting(row, now)
    )


def is_unmeasured(now: datetime) -> ColumnElement[bool]:
    """SQL twin of `unmeasured`, never null."""
    row = ImprovementModel
    return and_(
        row.state == ImprovementState.APPLIED.value,
        row.applied_at.is_not(None),
        row.applied_at <= now - MEASURE_LIMIT,
        not_(is_reverting(now)),
    )


def due_stage(row: ImprovementModel, now: datetime) -> int | None:
    if (
        row.state != ImprovementState.APPLIED
        or row.applied_at is None
        or unmeasured(row, now)
        or reverting(row, now)
    ):
        return None
    reached = [days for days in STAGES if row.applied_at + timedelta(days=days) <= now]
    done = (row.result or {}).get("stage_days", 0)
    return reached[-1] if reached and reached[-1] > done else None


def _enough(change: MeasuredChange | None) -> bool:
    return change is not None and min(change.before, change.after) >= MIN_SAMPLES


def judge(measure: ImprovementMeasure, stage: int, attributable: bool) -> ImprovementVerdict | None:
    """`None`: the measure goes on. A degradation is told at any stage, whoever
    caused it: what is done about it depends on `attributable`."""
    known = [change for change in (measure.cause, measure.cost) if change and _enough(change)]
    if any(change.low >= CLEAR_DEGRADATION for change in known):
        return ImprovementVerdict.DEGRADED
    if stage < VERDICT_DAYS:
        return None
    target = measure.cause or measure.cost
    if target is None or not _enough(target):
        return None if stage < STAGES[-1] else ImprovementVerdict.INCONCLUSIVE
    if attributable and target.high < 0 and measure.gain_usd_30d:
        return ImprovementVerdict.CONFIRMED
    return ImprovementVerdict.INCONCLUSIVE


async def something_else_changed(
    session: AsyncSession, principal: Principal, row: ImprovementModel, since: datetime
) -> bool:
    """Another suggestion applied or undone, or a definition moved, among those
    that reach the person who measured. Nothing tells them which one."""
    # The applied definition was already new, or changed, in the days before.
    if row.previous_changed_at is not None and row.previous_changed_at >= since:
        return True
    other = ImprovementModel
    concerned = [
        other.scope == LibraryScope.STUDIO.value,
        and_(
            other.scope == LibraryScope.USER.value,
            other.owner_user_id == principal.user.id,
        ),
        # The sessions of a project suggestion are those of its project.
        and_(
            other.scope == LibraryScope.PROJECT.value,
            other.project_id == row.project_id if row.project_id else true(),
        ),
    ]
    suggestion = exists().where(
        other.id != row.id,
        other.studio_id == row.studio_id,
        or_(*concerned),
        or_(
            other.applied_at >= since,
            and_(
                other.state == ImprovementState.REVERTED.value,
                other.state_changed_at >= since,
            ),
        ),
    )
    # The applied definition itself moved on its application: it counts only later.
    definition = library_service.moved_since(
        principal, since, row.project_id, row.applied_resource_id, row.applied_at
    )
    return bool(await session.scalar(select(or_(suggestion, definition.exists()))))
