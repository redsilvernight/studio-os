from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import HTTPException, status
from sqlalchemy import exists, select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.events import EventCreate, EventType
from studio_contracts.roadmaps import TaskBrief
from studio_contracts.tasks import Task, TaskCreate, TaskRoadmapRef, TaskUpdate

from studio_api.db.models.agent import AgentModel
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.roadmap import (
    RoadmapModel,
    RoadmapStepModel,
    RoadmapStepTaskLinkModel,
)
from studio_api.db.models.task import TaskModel
from studio_api.services import events as events_service
from studio_api.services.authz import (
    Principal,
    ensure_can_write,
    ensure_machine_owned,
    ensure_optional_project_in_studio,
    ensure_project_access,
    ensure_project_in_studio,
    owns_agent,
    project_in_active_studio,
    project_visibility_clause,
)

BRIEF_FIELDS = tuple(TaskBrief.model_fields)
# What an unattended agent cannot do without: the expected result and how to tell
# it is reached. The other brief fields may be empty on purpose (no known file,
# nothing to read, nothing excluded).
LAUNCH_REQUIRED_FIELDS = ("objective", "acceptance_criteria")

_STATUS_EVENT_TYPES: dict[str, EventType] = {
    "in_progress": EventType.TASK_STARTED,
    "blocked": EventType.TASK_BLOCKED,
    "completed": EventType.TASK_COMPLETED,
}


def missing_launch_fields(task: Task | TaskModel) -> list[str]:
    """Single definition of "ready for an autonomous launch": empty = ready."""
    return [name for name in LAUNCH_REQUIRED_FIELDS if not getattr(task, name)]


def task_contract(source: object) -> Task:
    """`Task` as every surface returns it, with its computed ready state."""
    task = Task.model_validate(source)
    return task.model_copy(update={"missing_launch_fields": missing_launch_fields(task)})


async def list_tasks(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID | None = None,
    limit: int = 100,
    offset: int = 0,
    statuses: Sequence[str] | None = None,
    mine: bool = False,
    roadmap_id: uuid.UUID | None = None,
    linked: bool | None = None,
    claimed: bool | None = None,
) -> list[TaskModel]:
    # Without ORDER BY, Postgres returns physical order: rows rewritten by an
    # update (claims → in_progress) drift past the first page, and offset
    # paging skips or repeats rows. Most recently touched first, id tie-break.
    stmt = (
        select(TaskModel)
        .order_by(TaskModel.updated_at.desc(), TaskModel.id)
        .limit(limit)
        .offset(offset)
    )
    if project_id is not None:
        ensure_project_access(principal, project_id)
        stmt = stmt.where(TaskModel.project_id == project_id)
        visible = project_visibility_clause(principal, TaskModel.project_id)
        if visible is not None:
            stmt = stmt.where(visible)
    elif (visible := project_visibility_clause(principal, TaskModel.project_id)) is not None:
        stmt = stmt.where(visible)
    if statuses:
        stmt = stmt.where(TaskModel.status.in_([str(s) for s in statuses]))
    if mine:
        owned = select(MachineModel.id).where(MachineModel.owner_user_id == principal.user.id)
        stmt = stmt.where(TaskModel.claimed_by_machine_id.in_(owned))
    if claimed is not None:
        stmt = stmt.where(
            TaskModel.claimed_by_machine_id.is_not(None)
            if claimed
            else TaskModel.claimed_by_machine_id.is_(None)
        )
    if roadmap_id is not None or linked is not None:
        link = (
            select(RoadmapStepTaskLinkModel.id)
            .join(RoadmapStepModel, RoadmapStepModel.id == RoadmapStepTaskLinkModel.step_id)
            .where(RoadmapStepTaskLinkModel.task_id == TaskModel.id)
        )
        if roadmap_id is not None:
            link = link.where(RoadmapStepModel.roadmap_id == roadmap_id)
        stmt = stmt.where(exists(link) if linked is not False else ~exists(link))
    result = await session.execute(stmt)
    return list(result.scalars().all())


async def roadmap_refs(
    session: AsyncSession, task_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, list[TaskRoadmapRef]]:
    """Roadmap steps each task is linked to, by join on the step links."""
    if not task_ids:
        return {}
    rows = await session.execute(
        select(
            RoadmapStepTaskLinkModel.task_id,
            RoadmapStepModel.roadmap_id,
            RoadmapStepModel.key,
            RoadmapModel.status,
        )
        .join(RoadmapStepModel, RoadmapStepModel.id == RoadmapStepTaskLinkModel.step_id)
        .join(RoadmapModel, RoadmapModel.id == RoadmapStepModel.roadmap_id)
        .where(RoadmapStepTaskLinkModel.task_id.in_(task_ids))
        .order_by(RoadmapModel.created_at, RoadmapStepModel.key)
    )
    refs: dict[uuid.UUID, list[TaskRoadmapRef]] = {}
    for task_id, rid, step_key, rstatus in rows:
        refs.setdefault(task_id, []).append(
            TaskRoadmapRef(roadmap_id=rid, step_key=step_key, roadmap_status=rstatus)
        )
    return refs


async def get_task(session: AsyncSession, task_id: uuid.UUID) -> TaskModel | None:
    """Unscoped lookup for callers that check the project themselves or hand
    the task to a mutation below (which checks it)."""
    return await session.get(TaskModel, task_id)


async def read_task(
    session: AsyncSession, principal: Principal, task_id: uuid.UUID
) -> TaskModel | None:
    """`get_task` for a read surface: a task of an inaccessible project
    answers the project 403 (DEC-0103 §8), and a task of another studio's
    project answers like an unknown task."""
    task = await session.get(TaskModel, task_id)
    if task is not None:
        await ensure_project_in_studio(session, principal, task.project_id)
        if not await project_in_active_studio(session, principal, task.project_id):
            return None
    return task


def authorize_create(principal: Principal, project_id: uuid.UUID) -> None:
    """Project then role check of a task creation. Callers run it ahead of the
    idempotency replay short-circuit (DEC-0036, DEC-0103 §12)."""
    ensure_project_access(principal, project_id, "write")
    ensure_can_write(principal, "task")


async def event_actor(
    session: AsyncSession, principal: Principal, agent_id: uuid.UUID | None
) -> tuple[Literal["user", "agent"], uuid.UUID]:
    """Actor of a server-emitted event: the declared agent when it is attached
    to the calling machine, otherwise the machine's user."""
    if agent_id is not None:
        agent = await session.get(AgentModel, agent_id)
        if owns_agent(agent, principal.machine):
            return "agent", agent.id
    return "user", principal.user.id


async def commit_with_event(
    session: AsyncSession,
    principal: Principal,
    task: TaskModel,
    event_type: EventType,
    payload: dict[str, Any],
    agent_id: uuid.UUID | None = None,
) -> TaskModel:
    """Commits the task write and its event atomically, then fans the event
    out to the SSE stream (TECH/03_EVENT_CONTRACT.md, emission serveur Tasks)."""
    actor_type, actor_id = await event_actor(session, principal, agent_id)
    event = await events_service.stage_event(
        session,
        EventCreate(
            event_id=uuid.uuid4(),
            event_type=event_type,
            project_id=task.project_id,
            task_id=task.id,
            machine_id=principal.machine.id,
            actor_type=actor_type,
            actor_id=actor_id,
            client_timestamp=datetime.now(UTC),
            payload={"status": task.status, "version": task.version, **payload},
        ),
    )
    await session.commit()
    await session.refresh(task)
    await session.refresh(event)
    await events_service.publish_event(session, event)
    return task


async def add_task(session: AsyncSession, principal: Principal, task_in: TaskCreate) -> TaskModel:
    """`create_task` without the commit (DEC-0084 F1): stages the row and
    flushes so its id exists, leaving the transaction to the caller — used by
    units of work (Roadmap hydration) that must create several Tasks atomically."""
    authorize_create(principal, task_in.project_id)
    await ensure_optional_project_in_studio(session, principal, task_in.project_id, "write")
    await ensure_project_in_studio(session, principal, task_in.project_id, "write")
    task = TaskModel(
        project_id=task_in.project_id,
        title=task_in.title,
        description=task_in.description,
        **{name: getattr(task_in, name) or None for name in BRIEF_FIELDS},
    )
    session.add(task)
    await session.flush()
    return task


async def create_task(
    session: AsyncSession, principal: Principal, task_in: TaskCreate
) -> TaskModel:
    task = await add_task(session, principal, task_in)
    await session.refresh(task)
    return await commit_with_event(
        session, principal, task, EventType.TASK_CREATED, {"transition": "created"}
    )


async def update_task(
    session: AsyncSession,
    principal: Principal,
    task: TaskModel,
    task_in: TaskUpdate,
    expected_version: int,
) -> TaskModel:
    await ensure_project_in_studio(session, principal, task.project_id, "write")
    ensure_can_write(principal, "task")
    await session.refresh(task, with_for_update=True)
    if task.version != expected_version:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"error_code": "version_conflict", "server_version": task.version},
        )
    previous_status = task.status
    if task_in.reason is not None and task_in.status is None:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"error_code": "reason_requires_status"},
        )
    if task_in.title is not None:
        task.title = task_in.title
    if task_in.description is not None:
        task.description = task_in.description
    for name in BRIEF_FIELDS:
        value = getattr(task_in, name)
        if value is not None:
            setattr(task, name, value or None)
    if task_in.status is not None:
        if task_in.status.value == "abandoned" and previous_status == "completed":
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                detail={
                    "error_code": "invalid_transition",
                    "message": "a completed task cannot be abandoned",
                },
            )
        task.status = task_in.status.value
        task.status_reason = task_in.reason
        if task.status == "abandoned":
            task.claimed_by_machine_id = None
            task.claimed_by_agent_id = None
    task.version += 1
    event_type = EventType.TASK_UPDATED
    if task.status != previous_status:
        event_type = _STATUS_EVENT_TYPES.get(task.status, EventType.TASK_UPDATED)
    return await commit_with_event(
        session,
        principal,
        task,
        event_type,
        {"transition": "updated", "previous_status": previous_status},
        agent_id=task.claimed_by_agent_id,
    )


def authorize_claim(principal: Principal, task: TaskModel) -> None:
    """Project (via the task) then role check of a claim, run ahead of the
    idempotency replay short-circuit (DEC-0036, same pattern as
    `sessions.authorize_start`)."""
    ensure_project_access(principal, task.project_id, "write")
    ensure_can_write(principal, "task")


async def claim_task(
    session: AsyncSession,
    principal: Principal,
    task: TaskModel,
    machine_id: uuid.UUID,
    agent_id: uuid.UUID | None,
) -> TaskModel:
    """Claim a task for `machine_id`. Idempotent by construction while the
    task is already `in_progress` for this same machine and agent: it is
    returned untouched — no version bump, no duplicate `task.started` — so a
    replayed start is safe even without an `Idempotency-Key`. A differing
    holder fails with `already_claimed`; re-claiming a released, blocked or
    completed task with the same holder is a real (re)claim
    (version bump + `task.started`)."""
    authorize_claim(principal, task)
    await ensure_optional_project_in_studio(session, principal, task.project_id, "write")
    await ensure_project_in_studio(session, principal, task.project_id, "write")
    await session.refresh(task, with_for_update=True)
    if task.claimed_by_machine_id is not None and (
        task.claimed_by_machine_id != machine_id or task.claimed_by_agent_id != agent_id
    ):
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"error_code": "already_claimed"})
    if (
        task.status == "in_progress"
        and task.claimed_by_machine_id == machine_id
        and task.claimed_by_agent_id == agent_id
    ):
        return task
    previous_status = task.status
    task.claimed_by_machine_id = machine_id
    task.claimed_by_agent_id = agent_id
    task.status = "in_progress"
    task.status_reason = None
    task.version += 1
    return await commit_with_event(
        session,
        principal,
        task,
        EventType.TASK_STARTED,
        {"transition": "claimed", "previous_status": previous_status},
        agent_id=agent_id,
    )


async def release_task(
    session: AsyncSession,
    principal: Principal,
    task: TaskModel,
    expected_version: int | None = None,
) -> TaskModel:
    """`expected_version` is optional: when given, a stale version is rejected
    with `version_conflict` (like `update_task`) instead of releasing a claim
    taken since the caller's read."""
    await ensure_project_in_studio(session, principal, task.project_id, "write")
    ensure_machine_owned(principal, task.claimed_by_machine_id, "task", "release")
    await session.refresh(task, with_for_update=True)
    ensure_machine_owned(principal, task.claimed_by_machine_id, "task", "release")
    if expected_version is not None and task.version != expected_version:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"error_code": "version_conflict", "server_version": task.version},
        )
    agent_id = task.claimed_by_agent_id
    task.claimed_by_machine_id = None
    task.claimed_by_agent_id = None
    task.version += 1
    return await commit_with_event(
        session,
        principal,
        task,
        EventType.TASK_UPDATED,
        {"transition": "released"},
        agent_id=agent_id,
    )
