from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.decisions import (
    FOUNDATIONAL_MAX_PER_SCOPE,
    DecisionCreate,
    DecisionStatus,
    FoundationalStatus,
)
from studio_contracts.events import EventCreate, EventType

from studio_api.db.models.decision import DecisionModel
from studio_api.services import decision_vault
from studio_api.services import events as events_service
from studio_api.services.authz import (
    Principal,
    ProjectAction,
    ensure_can_write,
    ensure_optional_project_in_studio,
    ensure_project_access,
    ensure_project_in_studio,
    ensure_shared_access,
    forbidden,
    is_studio_manager,
    project_in_active_studio,
    project_visibility_clause,
    studio_clause,
)

_ALLOWED_TRANSITIONS: dict[DecisionStatus, frozenset[DecisionStatus]] = {
    DecisionStatus.ACCEPTED: frozenset({DecisionStatus.PROPOSED}),
    DecisionStatus.SUPERSEDED: frozenset({DecisionStatus.PROPOSED, DecisionStatus.ACCEPTED}),
    DecisionStatus.REFUSED: frozenset({DecisionStatus.PROPOSED}),
}

_TRANSITION_EVENT_TYPES: dict[DecisionStatus, EventType] = {
    DecisionStatus.ACCEPTED: EventType.DECISION_ACCEPTED,
    DecisionStatus.SUPERSEDED: EventType.DECISION_SUPERSEDED,
    DecisionStatus.REFUSED: EventType.DECISION_REFUSED,
}


async def _next_readable_id(session: AsyncSession) -> str:
    result = await session.execute(text("SELECT nextval('decisions_readable_id_seq')"))
    next_value = result.scalar_one()
    return f"DEC-{next_value:04d}"


def decision_not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "decision not found")


def invalid_decision_transition(current: str, target: str) -> HTTPException:
    return HTTPException(
        status.HTTP_409_CONFLICT,
        detail={
            "error_code": "invalid_decision_transition",
            "message": f"cannot set status {target!r} from {current!r}",
        },
    )


async def list_decisions(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID | None = None,
    foundational: bool | None = None,
    readable_ids: Sequence[str] | None = None,
) -> list[DecisionModel]:
    """Unfiltered, unless `readable_ids` names the wanted ones: the accessible
    projects' decisions plus the global (project-less) ones, the latter only for a
    Principal with at least one project (DEC-0103 §4/§7). Always bounded by the
    active studio (DEC-0382).
    `foundational=True` keeps the proposed and validated ones; a project's then
    include its studio's, which apply to it too."""
    stmt = select(DecisionModel).where(studio_clause(principal, DecisionModel.studio_id))
    if readable_ids is not None:
        stmt = stmt.where(DecisionModel.readable_id.in_(readable_ids))
    if foundational is not None:
        level = DecisionModel.foundational_status
        stmt = stmt.where(level.is_not(None) if foundational else level.is_(None))
    if project_id is not None:
        await ensure_project_in_studio(session, principal, project_id)
        in_project = DecisionModel.project_id == project_id
        stmt = stmt.where(
            or_(in_project, DecisionModel.project_id.is_(None)) if foundational else in_project
        )
    elif (visible := project_visibility_clause(principal, DecisionModel.project_id)) is not None:
        stmt = stmt.where(visible)
    result = await session.execute(stmt)
    return list(result.scalars().all())


async def list_foundational(
    session: AsyncSession, principal: Principal, project_id: uuid.UUID
) -> list[DecisionModel]:
    """The validated foundational decisions that apply to one project: the
    studio's own (project-less) then the project's, oldest validation first."""
    await ensure_project_in_studio(session, principal, project_id)
    result = await session.execute(
        select(DecisionModel)
        .where(
            studio_clause(principal, DecisionModel.studio_id),
            or_(DecisionModel.project_id == project_id, DecisionModel.project_id.is_(None)),
            DecisionModel.status == DecisionStatus.ACCEPTED.value,
            DecisionModel.foundational_status == FoundationalStatus.VALIDATED.value,
        )
        .order_by(
            DecisionModel.project_id.is_not(None),
            DecisionModel.foundational_validated_at,
            DecisionModel.id,
        )
    )
    return list(result.scalars().all())


def _ensure_decision_scope(
    principal: Principal, project_id: uuid.UUID | None, action: ProjectAction
) -> None:
    if project_id is None:
        ensure_shared_access(principal, action)
    else:
        ensure_project_access(principal, project_id, action)


def authorize_create(principal: Principal, project_id: uuid.UUID | None) -> None:
    """Project (or shared-data) then role check of a decision creation, run
    ahead of the idempotency replay short-circuit (DEC-0036, DEC-0103 §12)."""
    _ensure_decision_scope(principal, project_id, "write")
    ensure_can_write(principal, "decision")


async def create_decision(
    session: AsyncSession, principal: Principal, decision_in: DecisionCreate
) -> DecisionModel:
    authorize_create(principal, decision_in.project_id)
    await ensure_optional_project_in_studio(session, principal, decision_in.project_id, "write")
    if decision_in.project_id is not None and not await project_in_active_studio(
        session, principal, decision_in.project_id
    ):
        # Missing and foreign projects answer the same 404 for a manager.
        raise HTTPException(status.HTTP_404_NOT_FOUND, "project not found")
    decision_vault.reject_secrets(decision_in.title, decision_in.body)
    decision = DecisionModel(
        studio_id=principal.studio_id,
        readable_id=await _next_readable_id(session),
        project_id=decision_in.project_id,
        task_id=decision_in.task_id,
        title=decision_in.title,
        body=decision_in.body,
        proposed_by_type=decision_in.proposed_by_type,
        proposed_by_id=decision_in.proposed_by_id,
    )
    session.add(decision)
    await session.flush()
    await decision_vault.stage_note(session, decision, principal.user.id)
    await session.commit()
    await session.refresh(decision)
    return decision


async def _lock_decision(
    session: AsyncSession, principal: Principal, decision_id: uuid.UUID
) -> DecisionModel:
    """`SELECT ... FOR UPDATE`: the row lock serializes concurrent transitions
    on the same Decision so the status check and the write are atomic —
    two admins accepting the same Decision at once can never both succeed
    (the second waits for the lock, then sees the already-updated status
    and gets `409 invalid_decision_transition`).

    Bounded by the active studio: another studio's id is unknown here
    (`404`), exactly like a missing one (DEC-0382)."""
    result = await session.execute(
        select(DecisionModel)
        .where(
            DecisionModel.id == decision_id,
            DecisionModel.studio_id == principal.studio_id,
        )
        .with_for_update()
    )
    decision = result.scalar_one_or_none()
    if decision is None:
        raise decision_not_found()
    return decision


async def _commit_decision_transition(
    session: AsyncSession, decision: DecisionModel, principal: Principal, event_type: EventType
) -> None:
    """Stage the event in the same transaction as the status write, commit
    once (state and audit trail become durable atomically), then fan the
    committed event out to the realtime SSE stream — mirrors
    `roadmap_support.finish_result`. The event envelope's `project_id` is
    required (`.claude/rules/contracts.md`, `EventEnvelope`/`EventModel`),
    but a Decision's is optional (a global, project-less Decision) — such a
    transition still commits, it just has no event to emit."""
    if decision.project_id is None:
        await session.commit()
        await session.refresh(decision)
        return
    event = await events_service.stage_event(
        session,
        EventCreate(
            event_id=uuid.uuid4(),
            event_type=event_type,
            project_id=decision.project_id,
            task_id=decision.task_id,
            machine_id=principal.machine.id,
            actor_type="user",
            actor_id=principal.user.id,
            client_timestamp=datetime.now(UTC),
            payload={
                "decision_id": str(decision.id),
                "readable_id": decision.readable_id,
                "status": decision.status,
                **({"reason": decision.status_reason} if decision.status_reason else {}),
            },
        ),
    )
    await session.commit()
    await session.refresh(decision)
    await session.refresh(event)
    await events_service.publish_event(session, event)


async def _replacement(
    session: AsyncSession, principal: Principal, decision_id: uuid.UUID, superseded_by: uuid.UUID
) -> DecisionModel:
    if superseded_by == decision_id:
        raise decision_vault.invalid_supersede_link("a decision cannot supersede itself")
    replacement = await session.get(DecisionModel, superseded_by)
    if replacement is None or replacement.studio_id != principal.studio_id:
        raise decision_not_found()
    _ensure_decision_scope(principal, replacement.project_id, "write")
    await ensure_optional_project_in_studio(session, principal, replacement.project_id, "write")
    return replacement


async def _transition_decision(
    session: AsyncSession,
    principal: Principal,
    decision_id: uuid.UUID,
    target: DecisionStatus,
    superseded_by: uuid.UUID | None = None,
    reason: str | None = None,
) -> DecisionModel:
    """Admin-only status transition: `proposed -> accepted`,
    `proposed|accepted -> superseded`. `superseded` is terminal — no
    transition is ever allowed out of it. Not a creation: no
    `Idempotency-Key`, a retried transition simply fails the status check
    again (`409 invalid_decision_transition`)."""
    ensure_can_write(principal, "decision")
    if not is_studio_manager(principal):
        raise forbidden("decision", target.value)
    decision = await _lock_decision(session, principal, decision_id)
    _ensure_decision_scope(principal, decision.project_id, "write")
    await ensure_optional_project_in_studio(session, principal, decision.project_id, "write")
    current = DecisionStatus(decision.status)
    if current not in _ALLOWED_TRANSITIONS[target]:
        raise invalid_decision_transition(decision.status, target.value)
    if decision.foundational_status == FoundationalStatus.VALIDATED:
        # Superseding it takes it out of every context: a withdrawal in disguise.
        _ensure_human_manager(principal, target.value)
    replacement = (
        await _replacement(session, principal, decision_id, superseded_by)
        if superseded_by is not None
        else None
    )
    decision.status = target.value
    decision.status_reason = (reason or "").strip() or None
    if target is not DecisionStatus.ACCEPTED:
        _clear_foundational(decision)
    note = await decision_vault.sync_status(session, decision, principal.user.id)
    if replacement is not None:
        await decision_vault.link_supersedes(session, note, replacement, principal.user.id)
    await _commit_decision_transition(session, decision, principal, _TRANSITION_EVENT_TYPES[target])
    return decision


async def accept_decision(
    session: AsyncSession, principal: Principal, decision_id: uuid.UUID
) -> DecisionModel:
    return await _transition_decision(session, principal, decision_id, DecisionStatus.ACCEPTED)


async def refuse_decision(
    session: AsyncSession,
    principal: Principal,
    decision_id: uuid.UUID,
    reason: str | None = None,
) -> DecisionModel:
    return await _transition_decision(
        session, principal, decision_id, DecisionStatus.REFUSED, reason=reason
    )


async def supersede_decision(
    session: AsyncSession,
    principal: Principal,
    decision_id: uuid.UUID,
    superseded_by: uuid.UUID | None = None,
    reason: str | None = None,
) -> DecisionModel:
    return await _transition_decision(
        session, principal, decision_id, DecisionStatus.SUPERSEDED, superseded_by, reason
    )


def _ensure_human_manager(principal: Principal, action: str) -> None:
    """Foundational decisions steer every agent of their scope: only a studio
    `owner`/`admin` signed in to the dashboard decides, never a machine token
    (nor MCP, which only knows machine tokens), whoever owns the machine."""
    if not is_studio_manager(principal):
        raise forbidden("decision", action)
    if not principal.human_authenticated:
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            detail={"error_code": "foundational_requires_user_session", "action": action},
        )


def _clear_foundational(decision: DecisionModel) -> None:
    decision.foundational_status = None
    decision.foundational_summary = None
    decision.foundational_validated_by = None
    decision.foundational_validated_at = None


def _invalid_foundational(message: str) -> HTTPException:
    return HTTPException(
        status.HTTP_409_CONFLICT,
        detail={"error_code": "invalid_foundational_transition", "message": message},
    )


async def _lock_for_foundational(
    session: AsyncSession, principal: Principal, decision_id: uuid.UUID
) -> DecisionModel:
    decision = await _lock_decision(session, principal, decision_id)
    _ensure_decision_scope(principal, decision.project_id, "write")
    await ensure_optional_project_in_studio(session, principal, decision.project_id, "write")
    return decision


async def propose_foundational(
    session: AsyncSession, principal: Principal, decision_id: uuid.UUID, summary: str
) -> DecisionModel:
    """Ask for the foundational level; open to every writer, agents included,
    and without any effect on a context until a human validates it."""
    ensure_can_write(principal, "decision")
    decision_vault.reject_secrets("", summary)
    decision = await _lock_for_foundational(session, principal, decision_id)
    if decision.status not in (DecisionStatus.PROPOSED, DecisionStatus.ACCEPTED):
        raise _invalid_foundational(f"a {decision.status} decision cannot be foundational")
    if decision.foundational_status == FoundationalStatus.VALIDATED:
        raise _invalid_foundational("this decision is already foundational")
    decision.foundational_status = FoundationalStatus.PROPOSED.value
    decision.foundational_summary = summary
    await session.commit()
    await session.refresh(decision)
    return decision


async def validate_foundational(
    session: AsyncSession, principal: Principal, decision_id: uuid.UUID, summary: str
) -> DecisionModel:
    """Make an `accepted` Decision foundational with exactly `summary`, whether
    or not it was proposed before; on an already foundational one, replace its
    summary. The advisory lock serializes the validations of one scope, so the
    ceiling holds under concurrency."""
    ensure_can_write(principal, "decision")
    _ensure_human_manager(principal, "validate_foundational")
    decision_vault.reject_secrets("", summary)
    decision = await _lock_for_foundational(session, principal, decision_id)
    if decision.status != DecisionStatus.ACCEPTED:
        raise _invalid_foundational("only an accepted decision can be foundational")
    await session.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
        {"key": f"foundational:{decision.studio_id}:{decision.project_id}"},
    )
    others = await session.scalar(
        select(func.count())
        .select_from(DecisionModel)
        .where(
            DecisionModel.studio_id == decision.studio_id,
            DecisionModel.project_id.is_not_distinct_from(decision.project_id),
            DecisionModel.foundational_status == FoundationalStatus.VALIDATED.value,
            DecisionModel.id != decision.id,
        )
    )
    if (others or 0) >= FOUNDATIONAL_MAX_PER_SCOPE:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "error_code": "foundational_limit_reached",
                "limit": FOUNDATIONAL_MAX_PER_SCOPE,
                "scope": "project" if decision.project_id else "studio",
            },
        )
    decision.foundational_status = FoundationalStatus.VALIDATED.value
    decision.foundational_summary = summary
    decision.foundational_validated_by = principal.user.id
    decision.foundational_validated_at = datetime.now(UTC)
    await session.commit()
    await session.refresh(decision)
    return decision


async def withdraw_foundational(
    session: AsyncSession, principal: Principal, decision_id: uuid.UUID
) -> DecisionModel:
    """Back to an ordinary Decision, its status untouched: turns a proposal down
    or takes a validated one out of every context."""
    ensure_can_write(principal, "decision")
    _ensure_human_manager(principal, "withdraw_foundational")
    decision = await _lock_for_foundational(session, principal, decision_id)
    if decision.foundational_status is None:
        raise _invalid_foundational("this decision is not foundational")
    _clear_foundational(decision)
    await session.commit()
    await session.refresh(decision)
    return decision
