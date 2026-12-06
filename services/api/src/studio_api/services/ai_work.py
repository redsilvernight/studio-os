from __future__ import annotations

import uuid
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.ai_work import AIWorkLogCreate, AIWorkLogUpdate, AIWorkStatus
from studio_contracts.events import ActorType, EventCreate, EventType

from studio_api.db.models.agent import AgentModel
from studio_api.db.models.ai_work import AIWorkLogModel
from studio_api.db.models.work_session import WorkSessionModel
from studio_api.services import events as events_service
from studio_api.services import tasks as tasks_service
from studio_api.services.authz import (
    Principal,
    ensure_can_write,
    ensure_machine_owned,
    ensure_optional_project_in_studio,
    ensure_project_access,
    ensure_project_in_studio,
    forbidden,
    is_studio_manager,
    owns_agent,
    project_visibility_clause,
)

_EVENT_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "studio-os/ai-work-events")

_STATUS_EVENT_TYPES: dict[AIWorkStatus, EventType] = {
    AIWorkStatus.COMPLETED: EventType.AI_WORK_COMPLETED,
    AIWorkStatus.FAILED: EventType.AI_WORK_FAILED,
    AIWorkStatus.REVIEW_REQUESTED: EventType.AI_WORK_REVIEW_REQUESTED,
    AIWorkStatus.APPROVED: EventType.AI_WORK_APPROVED,
    AIWorkStatus.CHANGES_REQUESTED: EventType.AI_WORK_CHANGES_REQUESTED,
}

_REVIEW_RESOLUTIONS = (AIWorkStatus.APPROVED, AIWorkStatus.CHANGES_REQUESTED)


def _derive_event_id(work_id: uuid.UUID, event_type: EventType) -> uuid.UUID:
    """Deterministic on (ai_work_id, event_type): an idempotent HTTP retry of
    `POST /ai-work`/`PATCH /ai-work/{id}`, or the MCP tool invoked twice for
    the same target status, must resolve to the same event via
    `events_service.create_event`'s get-or-create-by-id, never a duplicate."""
    return uuid.uuid5(_EVENT_NAMESPACE, f"{work_id}:{event_type.value}")


async def _emit_ai_work_event(
    session: AsyncSession,
    work: AIWorkLogModel,
    event_type: EventType,
    actor_type: ActorType,
    actor_id: uuid.UUID,
) -> None:
    await events_service.create_event(
        session,
        EventCreate(
            event_id=_derive_event_id(work.id, event_type),
            event_type=event_type,
            project_id=work.project_id,
            task_id=work.task_id,
            machine_id=work.machine_id,
            actor_type=actor_type,
            actor_id=actor_id,
            client_timestamp=datetime.now(UTC),
            payload={"ai_work_id": str(work.id), "summary": work.summary, "status": work.status},
        ),
    )


async def list_ai_work(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID | None = None,
    task_id: uuid.UUID | None = None,
) -> list[AIWorkLogModel]:
    stmt = select(AIWorkLogModel)
    if project_id is not None:
        await ensure_project_in_studio(session, principal, project_id)
        stmt = stmt.where(AIWorkLogModel.project_id == project_id)
        visible = project_visibility_clause(principal, AIWorkLogModel.project_id)
        if visible is not None:
            stmt = stmt.where(visible)
    elif (visible := project_visibility_clause(principal, AIWorkLogModel.project_id)) is not None:
        stmt = stmt.where(visible)
    if task_id is not None:
        # A task of an inaccessible project answers the project 403, not an
        # empty listing (DEC-0103 §8); an unknown task filters to nothing.
        await tasks_service.read_task(session, principal, task_id)
        stmt = stmt.where(AIWorkLogModel.task_id == task_id)
    result = await session.execute(stmt)
    return list(result.scalars().all())


def authorize_create(principal: Principal, project_id: uuid.UUID) -> None:
    """Project then role check of an AI work entry creation, run ahead of the
    idempotency replay short-circuit (DEC-0036, DEC-0103 §12)."""
    ensure_project_access(principal, project_id, "write")
    ensure_can_write(principal, "ai_work")


async def _ensure_session_link(
    session: AsyncSession,
    principal: Principal,
    session_id: uuid.UUID,
    project_id: uuid.UUID,
    task_id: uuid.UUID | None,
) -> None:
    """A linked session must exist, belong to the caller's machine and to
    the same task/project as the work entry (DEC-0163): a `session_id`
    pointing at another task, project or machine is rejected instead of
    silently recorded."""
    work_session = await session.get(WorkSessionModel, session_id)
    if work_session is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "session not found")
    ensure_machine_owned(principal, work_session.machine_id, "session", "link")
    if task_id is not None and work_session.task_id is not None and work_session.task_id != task_id:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "error_code": "invalid_session",
                "message": "session belongs to another task",
            },
        )
    linked_task_id = work_session.task_id if work_session.task_id is not None else task_id
    if linked_task_id is not None:
        linked_task = await tasks_service.get_task(session, linked_task_id)
        if linked_task is not None and linked_task.project_id != project_id:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                detail={
                    "error_code": "invalid_session",
                    "message": "session belongs to another project",
                },
            )


async def create_ai_work(
    session: AsyncSession, principal: Principal, work_in: AIWorkLogCreate
) -> AIWorkLogModel:
    authorize_create(principal, work_in.project_id)
    await ensure_optional_project_in_studio(session, principal, work_in.project_id, "write")
    await ensure_project_in_studio(session, principal, work_in.project_id, "write")
    agent = await session.get(AgentModel, work_in.agent_id)
    if not owns_agent(agent, principal.machine):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "error_code": "actor_not_owned",
                "message": "agent_id must be an agent attached to the authenticated machine",
            },
        )
    if work_in.session_id is not None:
        await _ensure_session_link(
            session, principal, work_in.session_id, work_in.project_id, work_in.task_id
        )
    if work_in.status in _REVIEW_RESOLUTIONS:
        # A review resolution only exits `review_requested` (DEC-0041): a
        # fresh entry has no such state, so nobody can self-approve on create.
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "error_code": "invalid_status_transition",
                "message": f"cannot create an entry with status {work_in.status.value!r}",
            },
        )
    now = datetime.now(UTC)
    work = AIWorkLogModel(
        task_id=work_in.task_id,
        project_id=work_in.project_id,
        agent_id=work_in.agent_id,
        machine_id=work_in.machine_id,
        session_id=work_in.session_id,
        summary=work_in.summary,
        status=work_in.status.value,
        changed_files=work_in.changed_files,
        tests_run=work_in.tests_run,
        started_at=now,
        ended_at=now if work_in.status in (AIWorkStatus.COMPLETED, AIWorkStatus.FAILED) else None,
        agent_profile=work_in.agent_profile,
        harness=work_in.harness,
        provider=work_in.provider,
        model=work_in.model,
    )
    session.add(work)
    await session.commit()
    await session.refresh(work)
    # `ai_work.started` always opens the lifecycle; a non-initial status adds
    # its own event, as if a PATCH had followed (same deterministic ids).
    await _emit_ai_work_event(session, work, EventType.AI_WORK_STARTED, "agent", work.agent_id)
    status_event = _STATUS_EVENT_TYPES.get(work_in.status)
    if status_event is not None:
        await _emit_ai_work_event(session, work, status_event, "agent", work.agent_id)
    return work


async def _ensure_ai_work_owned(
    session: AsyncSession, principal: Principal, work: AIWorkLogModel
) -> None:
    """Ownership for a PATCH: `AIWorkLogModel.machine_id` is nullable (an
    entry logged by a coordinator not tied to a specific machine), so the
    non-null `agent_id` (per the audit's "agent_id sur AIWorkLog") is the
    fallback — the same actor-ownership shape `events.resolve_event_identity`
    already uses for `actor_type=agent`."""
    ensure_can_write(principal, "ai_work")
    if is_studio_manager(principal):
        return
    if work.machine_id is not None:
        if work.machine_id != principal.machine.id:
            raise forbidden("ai_work", "update")
        return
    agent = await session.get(AgentModel, work.agent_id)
    if not owns_agent(agent, principal.machine):
        raise forbidden("ai_work", "update")


def _ensure_can_resolve_review(
    principal: Principal, work: AIWorkLogModel, target: AIWorkStatus
) -> None:
    """Approving or requesting changes (DEC-0041) is a human decision distinct
    from the owning agent/machine's own writes: only `admin` may set these two
    statuses — the non-admin owning machine never can, unlike every other
    AIWorkLog PATCH (`_ensure_ai_work_owned`) — and only out of
    `review_requested`. Like every other ownership check in this module
    (`ensure_machine_owned`, `_ensure_ai_work_owned`), `admin` bypasses
    ownership by design: an admin machine that also happens to own the work
    can still resolve its own review, the same systemic trust boundary as
    anywhere else `Role.ADMIN` is checked, not a gap specific to review."""
    ensure_can_write(principal, "ai_work")
    if not is_studio_manager(principal):
        raise forbidden("ai_work", "resolve_review")
    if work.status != AIWorkStatus.REVIEW_REQUESTED.value:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "error_code": "invalid_status_transition",
                "message": f"cannot set status {target.value!r} from {work.status!r}",
            },
        )


async def update_ai_work(
    session: AsyncSession, principal: Principal, work: AIWorkLogModel, work_in: AIWorkLogUpdate
) -> AIWorkLogModel:
    await ensure_project_in_studio(session, principal, work.project_id, "write")
    previous_status = work.status
    if work_in.reason is not None and work_in.status is None:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"error_code": "reason_requires_status"},
        )
    if work_in.status in _REVIEW_RESOLUTIONS:
        _ensure_can_resolve_review(principal, work, work_in.status)
    else:
        await _ensure_ai_work_owned(session, principal, work)

    if work_in.summary is not None:
        work.summary = work_in.summary
    if work_in.status is not None:
        work.status = work_in.status.value
        work.status_reason = (work_in.reason or "").strip() or None
        if work_in.status in (AIWorkStatus.COMPLETED, AIWorkStatus.FAILED):
            work.ended_at = datetime.now(UTC)
    if work_in.changed_files is not None:
        work.changed_files = work_in.changed_files
    if work_in.tests_run is not None:
        work.tests_run = work_in.tests_run
    if work_in.session_id is not None:
        await _ensure_session_link(
            session, principal, work_in.session_id, work.project_id, work.task_id
        )
        work.session_id = work_in.session_id
    await session.commit()
    await session.refresh(work)

    if work_in.status is not None and work_in.status.value != previous_status:
        event_type = _STATUS_EVENT_TYPES.get(work_in.status)
        if event_type is not None:
            actor_type: ActorType
            actor_id: uuid.UUID
            if work_in.status in _REVIEW_RESOLUTIONS:
                actor_type, actor_id = "user", principal.user.id
            else:
                actor_type, actor_id = "agent", work.agent_id
            await _emit_ai_work_event(session, work, event_type, actor_type, actor_id)
    return work
