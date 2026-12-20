"""Candidate tasks for a start with no explicit task (AIB-G): the active
roadmap's current-step linked tasks first, then the suggested follow-ups of
completed tasks, then the project's other unclaimed
tasks — bounded, ordered and explained (`why`), never a claim.

Consumed by `studio_start_work` (task 9dff9368); exposed to nobody directly
yet, so it carries no HTTP/MCP surface of its own.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from sqlalchemy import ColumnElement, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from studio_contracts.project_context import DEFAULT_LIMIT, Why
from studio_contracts.task_links import TaskLinkKind
from studio_contracts.tasks import TaskStatus

from studio_api.db.models.task import TaskModel
from studio_api.db.models.task_link import TaskLinkModel
from studio_api.services import project_context_roadmap
from studio_api.services.authz import (
    Principal,
    ensure_project_in_studio,
    project_in_active_studio,
)


@dataclass(frozen=True)
class CandidateTask:
    """One task a fresh start could pick up, with the relation that surfaced
    it: `active_roadmap` (current step, the facade's deterministic order),
    `linked_to_task` (suggested follow-up of a completed task) or
    `project_scope` (another unclaimed project task, most recently updated
    first)."""

    task: TaskModel
    why: Why


def _candidate_clause() -> tuple[ColumnElement[bool], ColumnElement[bool]]:
    """Unclaimed and not finished — the work a fresh start can take."""
    return (
        TaskModel.claimed_by_machine_id.is_(None),
        TaskModel.status.not_in((TaskStatus.COMPLETED.value, TaskStatus.ABANDONED.value)),
    )


async def _follow_ups(session: AsyncSession, project_id: uuid.UUID, limit: int) -> list[TaskModel]:
    """Takeable tasks that `follows` a completed one, most recently finished
    predecessor first."""
    done = aliased(TaskModel)
    stmt = (
        select(TaskModel)
        .join(TaskLinkModel, TaskLinkModel.from_task_id == TaskModel.id)
        .join(done, done.id == TaskLinkModel.to_task_id)
        .where(
            TaskLinkModel.project_id == project_id,
            TaskLinkModel.kind == TaskLinkKind.FOLLOWS.value,
            TaskModel.project_id == project_id,
            done.status == TaskStatus.COMPLETED.value,
            *_candidate_clause(),
        )
        .group_by(TaskModel.id)
        .order_by(func.max(done.updated_at).desc(), TaskModel.id)
        .limit(limit)
    )
    return list((await session.execute(stmt)).scalars().all())


async def list_candidate_tasks(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    limit: int = DEFAULT_LIMIT,
) -> list[CandidateTask]:
    """Candidates for `project_id`, capped at `limit` (0 returns none). The
    roadmap tier keeps the facade's deterministic order; the project tier is
    most recently updated first. A dangling or foreign linked id is skipped,
    never leaked."""
    await ensure_project_in_studio(session, principal, project_id, "read")
    if limit <= 0:
        return []
    if not await project_in_active_studio(session, principal, project_id):
        return []

    candidates: list[CandidateTask] = []
    seen: set[uuid.UUID] = set()

    linked_ids = await project_context_roadmap.current_step_linked_task_ids(
        session, principal, project_id
    )
    if linked_ids:
        stmt = select(TaskModel).where(
            TaskModel.id.in_(linked_ids),
            TaskModel.project_id == project_id,
            *_candidate_clause(),
        )
        by_id = {task.id: task for task in (await session.execute(stmt)).scalars().all()}
        for task_id in linked_ids:
            task = by_id.get(task_id)
            if task is None:
                continue
            candidates.append(CandidateTask(task, Why(reason="active_roadmap")))
            seen.add(task.id)
            if len(candidates) >= limit:
                return candidates

    for task in await _follow_ups(session, project_id, limit + len(seen)):
        if len(candidates) >= limit:
            return candidates
        if task.id in seen:
            continue
        candidates.append(CandidateTask(task, Why(reason="linked_to_task")))
        seen.add(task.id)

    stmt = (
        select(TaskModel)
        .where(TaskModel.project_id == project_id, *_candidate_clause())
        .order_by(TaskModel.updated_at.desc(), TaskModel.id)
        .limit(limit + len(seen))
    )
    for task in (await session.execute(stmt)).scalars().all():
        if len(candidates) >= limit:
            break
        if task.id in seen:
            continue
        candidates.append(CandidateTask(task, Why(reason="project_scope")))
    return candidates
