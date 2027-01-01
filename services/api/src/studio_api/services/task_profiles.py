"""Kind, size and quality of completed tasks, computed on read from what the
work logs, events and links already record. Shared by the API and MCP."""

from __future__ import annotations

import json
import uuid
from collections import Counter, defaultdict
from collections.abc import Sequence

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified
from studio_contracts.completion import CompletionEvidence
from studio_contracts.events import EventType
from studio_contracts.improvements import (
    TaskKind,
    TaskProfile,
    TaskQuality,
    classify_task,
    files_kind,
    task_size,
)

from studio_api.db.models.ai_work import AIWorkLogModel
from studio_api.db.models.event import EventModel
from studio_api.db.models.task import TaskModel
from studio_api.db.models.task_link import TaskLinkModel
from studio_api.services import tasks as tasks_service
from studio_api.services.authz import Principal, ensure_can_write, ensure_project_access

_REOPENED = "reopened"
_EVIDENCE = "\nCOMPLETION_EVIDENCE "


def _evidence(summary: str) -> CompletionEvidence | None:
    """The evidence `handoff` appends to the summary it logs."""
    if not summary.startswith("COMPLETION kind=") or _EVIDENCE not in summary:
        return None
    try:
        return CompletionEvidence.model_validate(json.loads(summary.rsplit(_EVIDENCE, 1)[1]))
    except (ValueError, ValidationError):
        return None


async def _event_counts(
    session: AsyncSession, project_ids: set[uuid.UUID], task_ids: list[uuid.UUID]
) -> dict[uuid.UUID, Counter[str]]:
    reopened = and_(
        EventModel.payload["previous_status"].astext == "completed",
        EventModel.payload["status"].astext != "completed",
    )
    named = EventModel.event_type.in_(
        [
            EventType.TASK_CREATED,
            EventType.AI_WORK_REVIEW_REQUESTED,
            EventType.AI_WORK_CHANGES_REQUESTED,
        ]
    )
    rows = await session.execute(
        select(EventModel.task_id, EventModel.event_type, reopened).where(
            EventModel.project_id.in_(project_ids),
            EventModel.task_id.in_(task_ids),
            or_(reopened, named),
        )
    )
    counts: dict[uuid.UUID, Counter[str]] = defaultdict(Counter)
    for task_id, event_type, is_reopening in rows:
        counts[task_id][_REOPENED if is_reopening else event_type] += 1
    return counts


async def _linked_fixes(session: AsyncSession, tasks: Sequence[TaskModel]) -> Counter[uuid.UUID]:
    """Corrections created later and linked to the task, in either direction."""
    created = {task.id: task.created_at for task in tasks}
    fixes: set[tuple[uuid.UUID, uuid.UUID]] = set()
    for mine, other in (
        (TaskLinkModel.from_task_id, TaskLinkModel.to_task_id),
        (TaskLinkModel.to_task_id, TaskLinkModel.from_task_id),
    ):
        rows = await session.execute(
            select(mine, other, TaskModel.title, TaskModel.kind_override, TaskModel.created_at)
            .join(TaskModel, TaskModel.id == other)
            .where(mine.in_(created))
        )
        for task_id, fix_id, title, override, created_at in rows:
            if created_at > created[task_id] and (override or classify_task(title, ())) == (
                TaskKind.FIX
            ):
                fixes.add((task_id, fix_id))
    return Counter(task_id for task_id, _ in fixes)


async def profiles(session: AsyncSession, tasks: Sequence[TaskModel]) -> list[TaskProfile]:
    """Profiles of tasks the caller was already allowed to read."""
    if not tasks:
        return []
    ids = [task.id for task in tasks]
    project_ids = {task.project_id for task in tasks}
    files: dict[uuid.UUID, set[str]] = defaultdict(set)
    evidence: dict[uuid.UUID, list[CompletionEvidence]] = defaultdict(list)
    for task_id, changed, summary in await session.execute(
        select(AIWorkLogModel.task_id, AIWorkLogModel.changed_files, AIWorkLogModel.summary)
        # A log names its project and its task separately: both must match.
        .join(
            TaskModel,
            and_(
                TaskModel.id == AIWorkLogModel.task_id,
                TaskModel.project_id == AIWorkLogModel.project_id,
            ),
        )
        .where(AIWorkLogModel.task_id.in_(ids))
        .order_by(AIWorkLogModel.started_at, AIWorkLogModel.id)
    ):
        files[task_id].update(changed)
        if (found := _evidence(summary)) is not None:
            evidence[task_id].append(found)
    events = await _event_counts(session, project_ids, ids)
    fixes = await _linked_fixes(session, tasks)
    # Retention purges old events. Reopenings are known while the task's creation, or an
    # older event of its project (a hydrated task has no creation event), is still there.
    oldest = {
        project_id: first
        for project_id, first in await session.execute(
            select(EventModel.project_id, func.min(EventModel.server_timestamp))
            .where(EventModel.project_id.in_(project_ids))
            .group_by(EventModel.project_id)
        )
    }

    def profile(task: TaskModel) -> TaskProfile:
        proofs = evidence[task.id]
        seen = events[task.id]
        requested = seen[EventType.AI_WORK_REVIEW_REQUESTED]
        refused = seen[EventType.AI_WORK_CHANGES_REQUESTED]
        checks = [check for proof in proofs for check in proof.checks]
        reviews = [check for check in checks if check.kind == "review"]
        rejected = sum(check.status == "failed" for check in reviews)
        known = bool(proofs or requested or refused)
        first = oldest.get(task.project_id)
        kind = (
            TaskKind(task.kind_override)
            if task.kind_override
            else classify_task(task.title, files[task.id], proofs[-1].kind if proofs else None)
        )
        return TaskProfile(
            task_id=task.id,
            kind=kind,
            fixed_area=files_kind(files[task.id]) if kind is TaskKind.FIX else None,
            kind_is_human=task.kind_override is not None,
            size=task_size(files[task.id]),
            quality=TaskQuality(
                # The same review may be both an event and a check of the evidence.
                reviews=max(len(reviews), requested) if known else None,
                changes_requested=max(rejected, refused) if known else None,
                # A failed finding, such as a reproduced bug, is an expected result.
                failed_checks=sum(
                    check.status == "failed" and check.purpose == "validation" for check in checks
                )
                if proofs
                else None,
                reopenings=seen[_REOPENED]
                if seen[EventType.TASK_CREATED] or (first is not None and first <= task.created_at)
                else None,
                linked_fixes=fixes[task.id],
            ),
        )

    return [profile(task) for task in tasks]


async def list_profiles(
    session: AsyncSession, principal: Principal, project_id: uuid.UUID, limit: int, offset: int
) -> list[TaskProfile]:
    tasks = await tasks_service.list_tasks(
        session, principal, project_id, limit=limit, offset=offset, statuses=["completed"]
    )
    return await profiles(session, tasks)


async def set_kind(
    session: AsyncSession, principal: Principal, task_id: uuid.UUID, kind: TaskKind | None
) -> TaskProfile:
    """A person corrects the kind: a machine token (an agent, MCP) cannot, or the
    measure would be set by what it measures."""
    task = await tasks_service.read_task(session, principal, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
    ensure_project_access(principal, task.project_id, "write")
    ensure_can_write(principal, "task")
    if not principal.human_authenticated:
        raise HTTPException(
            status.HTTP_403_FORBIDDEN, detail={"error_code": "task_kind_requires_user_session"}
        )
    value = None if kind is None else kind.value
    if task.kind_override != value:
        task.kind_override = value
        # The work did not move: its place in the lists and its recency stay.
        flag_modified(task, "updated_at")
        await tasks_service.commit_with_event(
            session, principal, task, EventType.TASK_UPDATED, {"transition": "kind", "kind": value}
        )
    return (await profiles(session, [task]))[0]
