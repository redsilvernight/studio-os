"""Roadmap MCP tools (Roadmaps P4, DEC-0084/DEC-0087).

Six intention-sized tools — not one per HTTP route (DEC-0046): read the plan
and the current position, propose a structured plan, preview then apply Task
hydration, push bounded step progress, and apply a lifecycle transition.
Lifecycle transitions reuse the same closed table (`ROADMAP_TRANSITIONS`) and
the same authority rule as HTTP (`transition_requires_provision`); only the
proposal *review* (`POST .../proposals/{n}/review`) stays HTTP-only, and an
agent cannot reach provisioned transitions without an `admin`/`developer` role.

Every tool is a thin layer over the same P3 service functions the HTTP routes
use. The concrete interface expected from `studio_api.services.roadmaps` is
documented in DEC-0087; it is imported lazily so this surface builds and is
tested against the frozen P1 contracts before P3 lands.

Absence of a Roadmap is a normal project state: `studio_get_roadmap` answers
with an empty list and a null active position, never an error.
"""

from __future__ import annotations

import json
from typing import Any, cast
from uuid import UUID

from mcp.server.mcpserver import Context
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.services import decision_review as decision_review_service
from studio_api.services import idempotency as idempotency_service
from studio_api.services import roadmap_support
from studio_api.services.authz import Principal, ensure_optional_project_in_studio
from studio_api.services.roadmap_port import ACTIVE_SCAN_LIMIT, RoadmapServicePort
from studio_contracts.roadmaps import (
    HydrationApplyRequest,
    HydrationItem,
    HydrationRequest,
    HydrationResult,
    ProposalCreate,
    RevisionKind,
    RevisionStatus,
    Roadmap,
    RoadmapDocument,
    RoadmapErrorCode,
    RoadmapImport,
    RoadmapOrigin,
    RoadmapRevision,
    RoadmapRevisionSummary,
    RoadmapStatus,
    RoadmapSummary,
    RoadmapTransition,
    RoadmapValidationReason,
    Step,
    StepProgressUpdate,
    StepState,
    StepStateOverride,
    TaskBrief,
    TransitionRequest,
    WriteProvenance,
    roadmap_document_errors,
)

from studio_mcp.errors import run_tool
from studio_mcp.response_budget import fit_roadmap
from studio_mcp.util import parse_uuid

DEFAULT_LIMIT = 20
MAX_LIMIT = 100
DEFAULT_MAX_CHARS = 4000
ROADMAP_PAGE = 50  # default page of the roadmap service
MIN_MAX_CHARS = 500
MAX_MAX_CHARS = 20000
MAX_DETAILED_ACTIVE = 3
MAX_UPCOMING_STEPS = 5


def _roadmaps() -> RoadmapServicePort:
    """The P3 Roadmap service, imported lazily (see module docstring). The
    import is coerced to the typed port so this call site is checked against
    the frozen interface (DEC-0087)."""
    from importlib import import_module

    return cast(RoadmapServicePort, import_module("studio_api.services.roadmaps"))


def _bounded(value: str | None, max_chars: int) -> tuple[str | None, bool]:
    if value is None or len(value) <= max_chars:
        return value, False
    return value[:max_chars], True


def _error(code: RoadmapErrorCode, message: str, **extra: object) -> dict[str, Any]:
    return {"error_code": code.value, "message": message, **extra}


def _compact_summary(summary: RoadmapSummary, max_chars: int) -> dict[str, Any]:
    title, truncated = _bounded(summary.title, max_chars)
    return {
        "id": str(summary.id),
        "title": title,
        "status": summary.status.value,
        "revision_no": summary.revision_no,
        "approved_revision_no": summary.approved_revision_no,
        "current_step_key": summary.current_step_key,
        "progress": summary.progress.model_dump(mode="json"),
        "truncated": truncated,
    }


def _compact_revision(
    revision: RoadmapRevisionSummary | RoadmapRevision, max_chars: int
) -> dict[str, Any]:
    summary, truncated = _bounded(revision.summary, max_chars)
    return {
        "id": str(revision.id),
        "roadmap_id": str(revision.roadmap_id),
        "revision_no": revision.revision_no,
        "kind": revision.kind.value,
        "status": revision.status.value if revision.status is not None else None,
        "base_revision_no": revision.base_revision_no,
        "summary": summary,
        "provenance": {
            "origin": revision.provenance.origin.value,
            "actor_type": revision.provenance.actor_type,
            "agent_id": (
                str(revision.provenance.agent_id)
                if revision.provenance.agent_id is not None
                else None
            ),
        },
        "created_at": revision.provenance.at.isoformat(),
        "truncated": truncated,
    }


def _current_position(roadmap: Roadmap, max_chars: int) -> dict[str, Any]:
    steps = [step for phase in roadmap.phases for step in phase.steps]
    current_key = roadmap.current_step_key
    current = next((step for step in steps if step.key == current_key), None)
    current_phase = next(
        (
            phase.key
            for phase in roadmap.phases
            if current is not None and any(step.key == current.key for step in phase.steps)
        ),
        None,
    )
    upcoming = [step for step in steps if step.available and step.key != current_key]
    briefs = [
        {"step_key": step.key, "hydration_key": item.hydration_key, "fields": fields}
        # Unfinished steps first: truncation evicts from the tail.
        for step in sorted(
            steps, key=lambda step: step.state in (StepState.DONE, StepState.SKIPPED)
        )
        for item in step.tasks
        if (fields := [name for name in TaskBrief.model_fields if getattr(item, name)])
    ]
    return {
        "roadmap_id": str(roadmap.id),
        "title": roadmap.title,
        "status": roadmap.status.value,
        "version": roadmap.version,
        "progress": roadmap.progress.model_dump(mode="json"),
        "current_phase_key": current_phase,
        "current_step_key": current_key,
        "current_step": _compact_step(current, max_chars) if current is not None else None,
        "upcoming_steps": [
            _compact_step(step, max_chars) for step in upcoming[:MAX_UPCOMING_STEPS]
        ],
        "blocking": sorted(
            {
                dependency
                for step in steps
                for dependency in step.waiting_on
                if step.state not in (StepState.DONE, StepState.SKIPPED)
            }
        ),
        **({"planned_briefs": briefs} if briefs else {}),
    }


def _compact_step(step: Step, max_chars: int) -> dict[str, Any]:
    title, truncated = _bounded(step.title, max_chars)
    objective, objective_truncated = _bounded(step.objective, max_chars)
    notes, notes_truncated = _bounded(step.notes, max_chars)
    return {
        "key": step.key,
        "version": step.version,
        "title": title,
        "state": step.state.value,
        "available": step.available,
        "waiting_on": step.waiting_on,
        "acceptance_criteria": [
            criteria[0]
            for criteria in (_bounded(item, max_chars) for item in step.acceptance_criteria)
            if criteria[0] is not None
        ],
        "criteria_checked": step.criteria_checked,
        "notes": notes,
        # A write replaces the notes: cut ones must never be written back.
        "notes_truncated": notes_truncated,
        "objective": objective,
        "linked_task_ids": [str(task.task_id) for task in step.linked_tasks],
        "truncated": truncated or objective_truncated or notes_truncated,
    }


def _compact_hydration(result: HydrationResult, limit: int) -> dict[str, Any]:
    body = result.model_dump(mode="json")
    items = list(result.items)
    body["items"] = [_compact_hydration_item(item) for item in items[:limit]]
    body["omitted_for_budget"] = max(0, len(items) - limit)
    return body


def _compact_hydration_item(item: HydrationItem) -> dict[str, Any]:
    return {
        "step_key": item.step_key,
        "hydration_key": item.hydration_key,
        "action": item.action.value,
        "title": item.title,
        "task_id": str(item.task_id) if item.task_id is not None else None,
        "reason": item.reason.value if item.reason is not None else None,
    }


async def studio_get_roadmap(
    project_id: str,
    ctx: Context,
    status: str | None = None,
    limit: int = DEFAULT_LIMIT,
    max_chars: int = DEFAULT_MAX_CHARS,
) -> dict[str, Any]:
    """Read a project's roadmap summary and the current phase/step position.
    Several roadmaps may be active: `active` is the newest, `other_active` the
    next ones (3 detailed at most, reduced to references under a tight budget;
    `active_count` gives the total; list them with `status="active"`, raising
    `limit` (up to 100) and `max_chars` as needed).
    Absence of a roadmap is a normal state, not an error. `max_chars` bounds
    the whole serialized answer (except that `other_active` references are
    kept even below about 1000); trimmed units are counted in
    `trimmed_for_budget`. Steps carry the `version`, `criteria_checked` and
    `notes` to read before `studio_update_roadmap_step`; cut notes are flagged
    `notes_truncated`. `planned_briefs` names the brief fields already filled
    on planned tasks: a proposal that omits them erases them."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(project_id, "project_id")
        if isinstance(parsed, dict):
            return parsed
        parsed_status: RoadmapStatus | None = None
        if status is not None:
            try:
                parsed_status = RoadmapStatus(status)
            except ValueError:
                return {"error_code": "invalid_argument", "message": f"unknown status: {status!r}"}
        bounded_limit = max(1, min(limit, MAX_LIMIT))
        bounded_chars = max(MIN_MAX_CHARS, min(max_chars, MAX_MAX_CHARS))
        page = ACTIVE_SCAN_LIMIT if parsed_status is RoadmapStatus.ACTIVE else ROADMAP_PAGE
        summaries = await _roadmaps().list_roadmaps(session, principal, parsed, parsed_status, page)
        roadmaps = [
            _compact_summary(summary, bounded_chars) for summary in summaries[:bounded_limit]
        ]
        actives = [summary for summary in summaries if summary.status is RoadmapStatus.ACTIVE]
        if parsed_status is None and len(summaries) >= ROADMAP_PAGE:
            # The unfiltered page is full: an older active roadmap may sit past it.
            actives = await _roadmaps().list_roadmaps(
                session, principal, parsed, RoadmapStatus.ACTIVE, ACTIVE_SCAN_LIMIT
            )
        positions: list[dict[str, Any]] = []
        pending_proposals: list[dict[str, Any]] = []
        for summary in actives[:MAX_DETAILED_ACTIVE]:
            detail = await _roadmaps().get_roadmap(session, principal, summary.id)
            positions.append(_current_position(detail, bounded_chars))
            pending_proposals += [
                _compact_revision(revision, bounded_chars)
                for revision in await _roadmaps().list_revisions(
                    session, principal, summary.id, RevisionKind.PROPOSAL, RevisionStatus.PENDING
                )
            ]
        drafts = sum(
            1 for s in summaries if s.status in (RoadmapStatus.DRAFT, RoadmapStatus.PROPOSED)
        )
        result: dict[str, Any] = {
            "project_id": project_id,
            "roadmaps": roadmaps,
            "active": positions[0] if positions else None,
            "draft_pending": drafts,
            "pending_proposals": pending_proposals,
            "omitted_for_budget": max(0, len(summaries) - bounded_limit),
        }
        # Additive: a project with at most one active roadmap answers as before.
        if len(actives) > 1:
            result["active_count"] = len(actives)
            result["other_active"] = positions[1:]
        return fit_roadmap(result, bounded_chars)

    return await run_tool(ctx, _handler)


async def studio_propose_roadmap(
    project_id: str,
    document: RoadmapDocument,
    ctx: Context,
    submit: bool = True,
    idempotency_key: str | None = None,
    agent_id: str | None = None,
    roadmap_id: str | None = None,
    base_revision_no: int | None = None,
    summary: str | None = None,
) -> dict[str, Any]:
    """Propose a structured roadmap plan (draft, or `proposed` for human
    validation when `submit` is true). Never creates Tasks and never activates
    the roadmap.

    To revise a `draft`, pass `roadmap_id` and its current `revision_no` as
    `base_revision_no`; `submit` controls submission. A `proposed` roadmap
    requires `request_changes` by an authorized reviewer before revision.
    To change an already `active` roadmap, pass `roadmap_id` and
    `base_revision_no` (the `approved_revision_no` read beforehand): the change
    is recorded as a *pending proposal revision* instead of being applied, and
    a human reviews it. The roadmap content is untouched until approval; a base
    that moved meanwhile makes the approval fail (`base_revision_stale`), so the
    agent must re-read and re-propose."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(project_id, "project_id")
        if isinstance(parsed, dict):
            return parsed
        errors = roadmap_document_errors(document)
        if errors:
            return {
                "error_code": RoadmapErrorCode.INVALID_ROADMAP.value,
                "reason": errors[0].get("reason", RoadmapValidationReason.LIMIT_EXCEEDED.value),
                "field": errors[0].get("field"),
            }
        parsed_agent: UUID | None = None
        if agent_id is not None:
            candidate = parse_uuid(agent_id, "agent_id")
            if isinstance(candidate, dict):
                return candidate
            parsed_agent = candidate
        provenance = WriteProvenance(origin=RoadmapOrigin.AI_PROPOSAL, agent_id=parsed_agent)

        if roadmap_id is not None:
            parsed_roadmap = parse_uuid(roadmap_id, "roadmap_id")
            if isinstance(parsed_roadmap, dict):
                return parsed_roadmap
            if base_revision_no is None:
                return {
                    "error_code": "invalid_argument",
                    "message": "base_revision_no is required when roadmap_id is given",
                }
            await roadmap_support.authorize_roadmap_write(session, principal, parsed_roadmap)
            proposal = ProposalCreate(
                base_revision_no=base_revision_no,
                document=document,
                submit=submit,
                summary=summary,
                provenance=provenance,
            )

            async def _propose() -> dict[str, Any]:
                revision = await _roadmaps().create_proposal(
                    session, principal, parsed_roadmap, proposal
                )
                return _compact_revision(revision, DEFAULT_MAX_CHARS)

            request_hash = idempotency_service.hash_request(
                json.dumps(
                    {
                        "roadmap_id": roadmap_id,
                        "base_revision_no": base_revision_no,
                        "submit": submit,
                        "summary": summary,
                        "agent_id": agent_id,
                        "document": document.model_dump(mode="json"),
                    },
                    sort_keys=True,
                ).encode()
            )
            return await idempotency_service.run_idempotent_dict(
                session,
                idempotency_key,
                "MCP studio_propose_roadmap",
                request_hash,
                _propose,
                studio_id=principal.studio_id,
            )

        roadmap_support.authorize_roadmap_create(principal, parsed)
        await ensure_optional_project_in_studio(session, principal, parsed, "write")
        request = RoadmapImport(
            project_id=parsed, document=document, submit=submit, provenance=provenance
        )

        async def _create() -> dict[str, Any]:
            roadmap = await _roadmaps().import_roadmap(session, principal, request)
            return _compact_summary(roadmap, DEFAULT_MAX_CHARS)

        request_hash = idempotency_service.hash_request(
            json.dumps(
                {
                    "project_id": project_id,
                    "submit": submit,
                    "agent_id": agent_id,
                    "document": document.model_dump(mode="json"),
                },
                sort_keys=True,
            ).encode()
        )
        return await idempotency_service.run_idempotent_dict(
            session,
            idempotency_key,
            "MCP studio_propose_roadmap",
            request_hash,
            _create,
            studio_id=principal.studio_id,
        )

    return await run_tool(ctx, _handler)


async def studio_preview_roadmap_hydration(
    roadmap_id: str, ctx: Context, step_keys: list[str] | None = None, limit: int = 50
) -> dict[str, Any]:
    """Preview the Tasks a roadmap would create/reuse/skip — read-only, writes
    nothing, works on any non-archived status."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(roadmap_id, "roadmap_id")
        if isinstance(parsed, dict):
            return parsed
        request = HydrationRequest(step_keys=step_keys)
        result = await _roadmaps().preview_hydration(session, principal, parsed, request)
        return _compact_hydration(result, max(1, min(limit, MAX_LIMIT)))

    return await run_tool(ctx, _handler)


async def studio_apply_roadmap_hydration(
    roadmap_id: str,
    expected_version: int,
    ctx: Context,
    step_keys: list[str] | None = None,
    idempotency_key: str | None = None,
    limit: int = 50,
) -> dict[str, Any]:
    """Apply roadmap hydration: create the missing Tasks, reuse the linked
    ones, skip done/skipped steps. Requires an active roadmap and the version
    read at preview; replaying with another key still reuses by hydration key,
    so it never duplicates."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(roadmap_id, "roadmap_id")
        if isinstance(parsed, dict):
            return parsed
        await roadmap_support.authorize_roadmap_write(session, principal, parsed)
        request = HydrationApplyRequest(step_keys=step_keys, expected_version=expected_version)

        async def _apply() -> dict[str, Any]:
            result = await _roadmaps().apply_hydration(session, principal, parsed, request)
            return _compact_hydration(result, max(1, min(limit, MAX_LIMIT)))

        request_hash = idempotency_service.hash_request(
            json.dumps(
                {
                    "roadmap_id": roadmap_id,
                    "step_keys": step_keys,
                    "expected_version": expected_version,
                },
                sort_keys=True,
            ).encode()
        )
        return await idempotency_service.run_idempotent_dict(
            session,
            idempotency_key,
            "MCP studio_apply_roadmap_hydration",
            request_hash,
            _apply,
            studio_id=principal.studio_id,
        )

    return await run_tool(ctx, _handler)


async def studio_update_roadmap_step(
    roadmap_id: str,
    step_key: str,
    expected_version: int,
    ctx: Context,
    state_override: str | None = None,
    clear_state_override: bool = False,
    state_override_reason: str | None = None,
    notes: str | None = None,
    criteria_checked: list[int] | None = None,
    agent_id: str | None = None,
) -> dict[str, Any]:
    """Push bounded step progress (manual override, notes, checked criteria)
    on a roadmap. Progress-type writes are applied directly, even for an agent:
    they never change the plan's structure. `expected_version` is the step
    version read beforehand — a stale version is refused, never overwritten.
    `notes` and `criteria_checked` replace the stored values: start from the ones
    read, and never write back notes flagged `notes_truncated`."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(roadmap_id, "roadmap_id")
        if isinstance(parsed, dict):
            return parsed
        override: StepStateOverride | None = None
        if state_override is not None:
            try:
                override = StepStateOverride(state_override)
            except ValueError:
                return {
                    "error_code": "invalid_argument",
                    "message": f"unknown state_override: {state_override!r}",
                }
        parsed_agent: UUID | None = None
        if agent_id is not None:
            candidate = parse_uuid(agent_id, "agent_id")
            if isinstance(candidate, dict):
                return candidate
            parsed_agent = candidate
        await roadmap_support.authorize_roadmap_write(session, principal, parsed)
        progress = StepProgressUpdate(
            state_override=override,
            clear_state_override=clear_state_override,
            state_override_reason=state_override_reason,
            notes=notes,
            criteria_checked=criteria_checked,
            provenance=WriteProvenance(agent_id=parsed_agent),
        )
        roadmap = await _roadmaps().update_step_progress(
            session, principal, parsed, step_key, progress, expected_version
        )
        updated = next(
            (
                candidate
                for phase in roadmap.phases
                for candidate in phase.steps
                if candidate.key == step_key
            ),
            None,
        )
        if updated is None:
            return {"error_code": "not_found", "message": f"unknown step: {step_key!r}"}
        compact = _compact_step(updated, DEFAULT_MAX_CHARS)
        if override is not None and override == StepStateOverride.DONE:
            # DEC-0363: closing a step re-surfaces the linked tasks whose AI
            # work carries no decision review — a read-only warning, never a
            # second gate and no stop-check hookup.
            compact[
                "decision_review_warnings"
            ] = await decision_review_service.tasks_missing_decision_review(
                session,
                principal,
                [link.task_id for link in updated.linked_tasks],
            )
        return compact

    return await run_tool(ctx, _handler)


async def studio_transition_roadmap(
    roadmap_id: str,
    transition: str,
    expected_version: int,
    ctx: Context,
    comment: str | None = None,
    agent_id: str | None = None,
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    """Apply a lifecycle transition to a roadmap (closed table
    `ROADMAP_TRANSITIONS`): `submit`, `approve`, `request_changes`, `reject`,
    `activate`, `complete`, `reopen`, `archive`. Requires a writer role, and
    `admin`/`developer` for every transition except `draft -> proposed` and
    `draft -> archived` (same authority rule as HTTP). `comment` is required
    for `request_changes`, `reject` and `reopen`. `approve` and `activate` also
    create the planned Tasks in the same transaction (no separate hydration
    call; idempotent by `hydration_key`). `expected_version` is the
    roadmap version read beforehand — a stale version is refused with
    `version_conflict` carrying the live `server_version`, never overwritten.
    Idempotent: replaying the same `idempotency_key` returns the original
    result instead of a duplicate."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(roadmap_id, "roadmap_id")
        if isinstance(parsed, dict):
            return parsed
        try:
            parsed_transition = RoadmapTransition(transition)
        except ValueError:
            return {
                "error_code": "invalid_argument",
                "message": f"unknown transition: {transition!r}",
            }
        parsed_agent: UUID | None = None
        if agent_id is not None:
            candidate = parse_uuid(agent_id, "agent_id")
            if isinstance(candidate, dict):
                return candidate
            parsed_agent = candidate
        try:
            request = TransitionRequest(
                transition=parsed_transition,
                expected_version=expected_version,
                comment=comment,
                provenance=WriteProvenance(agent_id=parsed_agent),
            )
        except ValidationError as exc:
            return {"error_code": "invalid_argument", "message": str(exc.errors()[0].get("msg"))}
        await roadmap_support.authorize_roadmap_write(session, principal, parsed)

        async def _apply() -> dict[str, Any]:
            roadmap = await _roadmaps().transition_roadmap(session, principal, parsed, request)
            return {
                "id": str(roadmap.id),
                "title": roadmap.title,
                "status": roadmap.status.value,
                "version": roadmap.version,
                "revision_no": roadmap.revision_no,
                "approved_revision_no": roadmap.approved_revision_no,
                "current_step_key": roadmap.current_step_key,
                "progress": roadmap.progress.model_dump(mode="json"),
            }

        request_hash = idempotency_service.hash_request(
            json.dumps(
                {
                    "roadmap_id": roadmap_id,
                    "transition": transition,
                    "expected_version": expected_version,
                    "comment": comment,
                    "agent_id": agent_id,
                },
                sort_keys=True,
            ).encode()
        )
        return await idempotency_service.run_idempotent_dict(
            session,
            idempotency_key,
            "MCP studio_transition_roadmap",
            request_hash,
            _apply,
            studio_id=principal.studio_id,
        )

    return await run_tool(ctx, _handler)
