"""Optional links between tasks: create, list, delete. Create and delete are
idempotent on `(from, to, kind)`; an event is emitted only when a row changes."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import and_, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.events import EventType
from studio_contracts.roadmaps import WriteProvenance, find_dependency_cycle
from studio_contracts.task_links import (
    TaskLink,
    TaskLinkCreate,
    TaskLinkErrorCode,
    TaskLinkKind,
)

from studio_api.db.models.task import TaskModel
from studio_api.db.models.task_link import TaskLinkModel
from studio_api.services import tasks as tasks_service
from studio_api.services.authz import Principal, ensure_can_write, ensure_project_access
from studio_api.services.roadmap_support import provenance_view, resolve_provenance


def _error(code: int, error_code: TaskLinkErrorCode, message: str, **extra: Any) -> HTTPException:
    return HTTPException(code, detail={"error_code": error_code.value, "message": message, **extra})


def link_view(row: TaskLinkModel) -> TaskLink:
    return TaskLink(
        id=row.id,
        project_id=row.project_id,
        from_task_id=row.from_task_id,
        to_task_id=row.to_task_id,
        kind=TaskLinkKind(row.kind),
        provenance=provenance_view(row),
        created_at=row.created_at,
    )


async def _readable(session: AsyncSession, principal: Principal, task_id: uuid.UUID) -> TaskModel:
    task = await tasks_service.read_task(session, principal, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
    return task


async def _writable(session: AsyncSession, principal: Principal, task_id: uuid.UUID) -> TaskModel:
    task = await _readable(session, principal, task_id)
    ensure_project_access(principal, task.project_id, "write")
    ensure_can_write(principal, "task")
    return task


async def _lock_project(session: AsyncSession, project_id: uuid.UUID) -> None:
    """Serialises link writes of one project, so two concurrent creations can
    neither duplicate a row nor close a `follows` cycle between them."""
    await session.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": f"task_links:{project_id}"}
    )


async def _find(
    session: AsyncSession, first: uuid.UUID, second: uuid.UUID, kind: TaskLinkKind
) -> TaskLinkModel | None:
    ends = and_(TaskLinkModel.from_task_id == first, TaskLinkModel.to_task_id == second)
    if kind is TaskLinkKind.RELATED:
        ends = or_(
            ends, and_(TaskLinkModel.from_task_id == second, TaskLinkModel.to_task_id == first)
        )
    found: TaskLinkModel | None = await session.scalar(
        select(TaskLinkModel).where(TaskLinkModel.kind == kind.value, ends)
    )
    return found


async def _ensure_acyclic(
    session: AsyncSession, project_id: uuid.UUID, from_id: uuid.UUID, to_id: uuid.UUID
) -> None:
    rows = await session.execute(
        select(TaskLinkModel.from_task_id, TaskLinkModel.to_task_id).where(
            TaskLinkModel.project_id == project_id,
            TaskLinkModel.kind == TaskLinkKind.FOLLOWS.value,
        )
    )
    edges: dict[str, list[str]] = {str(from_id): [str(to_id)]}
    for start, end in rows.all():
        edges.setdefault(str(start), []).append(str(end))
    cycle = find_dependency_cycle(edges)
    if cycle is not None:
        raise _error(
            status.HTTP_409_CONFLICT,
            TaskLinkErrorCode.CYCLE,
            "this link would close a cycle of follow-ups",
            cycle=cycle,
        )


async def _commit_link_event(
    session: AsyncSession,
    principal: Principal,
    task: TaskModel,
    link: TaskLinkModel,
    event_type: EventType,
    agent_id: uuid.UUID | None,
) -> None:
    await tasks_service.commit_with_event(
        session,
        principal,
        task,
        event_type,
        {
            "from_task_id": str(link.from_task_id),
            "to_task_id": str(link.to_task_id),
            "kind": link.kind,
        },
        agent_id,
    )


async def create_link(
    session: AsyncSession, principal: Principal, task_id: uuid.UUID, link_in: TaskLinkCreate
) -> tuple[TaskLinkModel, bool]:
    """Returns `(link, created)`; replaying an existing link changes nothing."""
    source = await _writable(session, principal, task_id)
    if link_in.to_task_id == source.id:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            TaskLinkErrorCode.SELF_LINK,
            "a task cannot be linked to itself",
        )
    target = await _readable(session, principal, link_in.to_task_id)
    if target.project_id != source.project_id:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            TaskLinkErrorCode.CROSS_PROJECT,
            "both tasks must belong to the same project",
        )
    provenance = await resolve_provenance(session, principal, link_in.provenance)
    await _lock_project(session, source.project_id)
    existing = await _find(session, source.id, target.id, link_in.kind)
    if existing is not None:
        return existing, False

    from_id, to_id = source.id, target.id
    if link_in.kind is TaskLinkKind.FOLLOWS:
        await _ensure_acyclic(session, source.project_id, from_id, to_id)
    elif to_id < from_id:
        from_id, to_id = to_id, from_id

    link = TaskLinkModel(
        project_id=source.project_id,
        from_task_id=from_id,
        to_task_id=to_id,
        kind=link_in.kind.value,
        origin=provenance.origin,
        actor_type=provenance.actor_type,
        actor_id=provenance.actor_id,
        agent_id=provenance.agent_id,
        machine_id=provenance.machine_id,
    )
    session.add(link)
    await session.flush()
    await session.refresh(link)
    await _commit_link_event(
        session, principal, source, link, EventType.TASK_LINKED, provenance.agent_id
    )
    await session.refresh(link)
    return link, True


async def delete_link(
    session: AsyncSession,
    principal: Principal,
    task_id: uuid.UUID,
    other_task_id: uuid.UUID,
    kind: TaskLinkKind,
    agent_id: uuid.UUID | None = None,
) -> bool:
    """Removes the link if present; `False` when there was nothing to remove."""
    source = await _writable(session, principal, task_id)
    await _lock_project(session, source.project_id)
    provenance = await resolve_provenance(session, principal, WriteProvenance(agent_id=agent_id))
    link = await _find(session, source.id, other_task_id, kind)
    if link is None or link.project_id != source.project_id:
        return False
    await session.delete(link)
    await _commit_link_event(
        session, principal, source, link, EventType.TASK_UNLINKED, provenance.agent_id
    )
    return True


async def links_touching(
    session: AsyncSession, project_id: uuid.UUID, task_ids: Sequence[uuid.UUID]
) -> Sequence[TaskLinkModel]:
    """Links of `project_id` with one end in `task_ids`, oldest first. No
    authorization: callers have already checked the project."""
    if not task_ids:
        return []
    stmt = (
        select(TaskLinkModel)
        .where(
            TaskLinkModel.project_id == project_id,
            or_(TaskLinkModel.from_task_id.in_(task_ids), TaskLinkModel.to_task_id.in_(task_ids)),
        )
        .order_by(TaskLinkModel.created_at, TaskLinkModel.id)
    )
    return (await session.execute(stmt)).scalars().all()


async def list_links(
    session: AsyncSession, principal: Principal, task_id: uuid.UUID
) -> Sequence[TaskLinkModel]:
    task = await _readable(session, principal, task_id)
    return await links_touching(session, task.project_id, [task.id])
