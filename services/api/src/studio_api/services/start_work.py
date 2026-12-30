"""`studio_start_work` (L2, DEC-0159): start or resume work on a task in one
call, or — with no task — return the project context and the candidate tasks,
claiming nothing (AIB-G).

Composes the existing claim, session, project-context and candidate services.
No new table, no new event type, and `prepare_context` gains no side effect
(DEC-0080). Replay-safe two ways: the route's `Idempotency-Key` returns the
original result without re-running, and each composed step is itself
idempotent (claim is a no-op for the same machine/agent, session resume
reuses the open session). Not a single database transaction: the composed
services own their own commits (the constraint the P0 audit recorded), so a
mid-call failure converges on retry rather than rolling everything back.
"""

from __future__ import annotations

from fastapi import HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.project_context import MAX_FILES, MAX_PATH_CHARS, OBJECTIVE_MAX_CHARS
from studio_contracts.sessions import WorkSession, WorkSessionCreate
from studio_contracts.start_work import (
    StartWorkCandidate,
    StartWorkRequest,
    StartWorkResult,
)
from studio_contracts.tasks import TaskStatus

from studio_api.db.models.agent import AgentModel
from studio_api.db.models.task import TaskModel
from studio_api.db.models.work_session import WorkSessionModel
from studio_api.services import ai_work as ai_work_service
from studio_api.services import candidates as candidates_service
from studio_api.services import project_context as context_service
from studio_api.services import sessions as sessions_service
from studio_api.services import sync as sync_service
from studio_api.services import tasks as tasks_service
from studio_api.services.authz import (
    Principal,
    ensure_can_write,
    ensure_project_in_studio,
    owns_agent,
)
from studio_api.settings import Settings


async def authorize_start_work(
    session: AsyncSession, principal: Principal, request: StartWorkRequest
) -> None:
    """Project then role check, plus agent ownership, run ahead of the
    idempotency replay short-circuit (DEC-0036). The task, when named, must
    belong to the given project — a foreign or unknown task is a plain `404`,
    never an existence oracle beyond project access."""
    await ensure_project_in_studio(session, principal, request.project_id, "write")
    ensure_can_write(principal, "start_work")
    agent = await session.get(AgentModel, request.agent_id)
    if not owns_agent(agent, principal.machine):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "error_code": "actor_not_owned",
                "message": "agent_id must be an agent attached to the authenticated machine",
            },
        )
    if request.task_id is not None:
        task = await tasks_service.get_task(session, request.task_id)
        if task is None or task.project_id != request.project_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")


async def _task_files(session: AsyncSession, principal: Principal, task: TaskModel) -> list[str]:
    """Files a task points at, used when the caller names none: its files
    and source references, then what its latest AI work with changed files touched.
    Deduplicated and cut to the `files` bounds."""
    works = await ai_work_service.list_ai_work(
        session, principal, project_id=task.project_id, task_id=task.id
    )
    latest = max(
        (work for work in works if work.changed_files),
        key=lambda work: (work.started_at, str(work.id)),
        default=None,
    )
    paths = [*(task.files or []), *context_service.task_references(task)]
    if latest is not None:
        paths += latest.changed_files
    usable = [path.strip() for path in paths if 0 < len(path.strip()) <= MAX_PATH_CHARS]
    return list(dict.fromkeys(usable))[:MAX_FILES]


def _session_contract(work_session: WorkSessionModel, settings: Settings) -> WorkSession:
    """Session reads carry derived presence (C1): `status` and `expires_at`
    computed at read time, exactly like the sessions router."""
    return WorkSession.model_validate(work_session).model_copy(
        update={
            "status": sessions_service.derive_session_status(work_session, settings),
            "expires_at": sessions_service.derive_session_expiry(work_session, settings),
        }
    )


async def start_work(
    session: AsyncSession,
    principal: Principal,
    request: StartWorkRequest,
    settings: Settings,
) -> StartWorkResult:
    """Run the composite. Caller has already run `authorize_start_work`."""
    if request.task_id is not None:
        task = await tasks_service.get_task(session, request.task_id)
        if task is None or task.project_id != request.project_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
        claimed = await tasks_service.claim_task(
            session, principal, task, principal.machine.id, request.agent_id
        )
        work_session, resumed = await sessions_service.resume_or_start_session(
            session,
            principal,
            WorkSessionCreate(
                task_id=claimed.id,
                machine_id=principal.machine.id,
                agent_id=request.agent_id,
            ),
            settings,
        )
        files = request.files
        if files is None:
            files = await _task_files(session, principal, claimed)
        context = await context_service.prepare_project_context(
            session,
            principal,
            request.project_id,
            # None: the context builds it from the task itself.
            request.objective,
            task_id=claimed.id,
            files=files,
            limit=request.limit,
            max_chars=request.max_chars,
            agent_stable_key=request.agent_stable_key,
            foundational_apart=True,
        )
        # C4: initial bounded sync block from the session's inherited cursor.
        # No ack of `next_cursor` (a lost response redelivers, at-least-once); the
        # only writes are the sync's own baseline cursor and session activity.
        initial_sync = await sync_service.sync(
            session,
            principal,
            session_id=work_session.id,
            files=files,
            limit=request.limit,
            max_chars=request.max_chars,
        )
        return StartWorkResult(
            task=tasks_service.task_contract(claimed),
            session=_session_contract(work_session, settings),
            claimed=True,
            resumed=resumed,
            prepared_context=context,
            sync=initial_sync,
        )

    objective = (request.objective or "").strip()
    candidates = await candidates_service.list_candidate_tasks(
        session,
        principal,
        request.project_id,
        limit=request.limit,
        terms=context_service.query_terms(objective),
        files=request.files or (),
    )
    # No objective given: the titles of the best candidates say what is next.
    titles = "\n".join(c.task.title for c in candidates[:3])[:OBJECTIVE_MAX_CHARS].strip()
    context = await context_service.prepare_project_context(
        session,
        principal,
        request.project_id,
        objective or titles or "vue projet",
        files=request.files,
        limit=request.limit,
        max_chars=request.max_chars,
        agent_stable_key=request.agent_stable_key,
        foundational_apart=True,
    )
    return StartWorkResult(
        prepared_context=context,
        candidates=[
            StartWorkCandidate(
                task_id=candidate.task.id,
                title=candidate.task.title,
                status=TaskStatus(candidate.task.status),
                why=candidate.why,
            )
            for candidate in candidates
        ],
    )
