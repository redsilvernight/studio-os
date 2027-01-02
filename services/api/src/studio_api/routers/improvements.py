from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Query, Response, status
from studio_contracts.common import Page
from studio_contracts.improvements import (
    IMPROVEMENT_PAGE_MAX,
    Improvement,
    ImprovementApprove,
    ImprovementCreate,
    ImprovementDefer,
    ImprovementExecution,
    ImprovementMeasure,
    ImprovementRefuse,
    ImprovementReopen,
    ImprovementRevert,
    ImprovementScope,
    ImprovementState,
    ImprovementSummary,
    ImprovementTotals,
    ImprovementUpdate,
)

from studio_api.deps import CurrentPrincipal, DbSession
from studio_api.openapi_meta import (
    RESP_401_UNAUTHORIZED,
    RESP_403_FORBIDDEN,
    RESP_404_NOT_FOUND,
    RESP_409_IMPROVEMENT,
    RESP_413_IMPROVEMENT,
    RESP_422_IMPROVEMENT,
    ErrorResponses,
)
from studio_api.services import improvement_account
from studio_api.services import improvements as improvements_service

router = APIRouter(prefix="/api/v1/improvements", tags=["improvements"])

_READ: ErrorResponses = {**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN, **RESP_404_NOT_FOUND}
_DECIDE: ErrorResponses = {**_READ, **RESP_409_IMPROVEMENT, **RESP_422_IMPROVEMENT}
_WRITE: ErrorResponses = {**_DECIDE, **RESP_413_IMPROVEMENT}
_HUMAN = (
    " Dashboard session only: a machine token, so an agent, gets `403 "
    "improvement_requires_user_session`. Personal: its owner; project: a writer of the "
    "project; studio: an `owner`/`admin`."
)


@router.get(
    "/totals",
    response_model=ImprovementTotals,
    description=(
        "Cost and expected gain of the project and studio suggestions the caller may read. "
        "An unknown cost is counted apart, never as zero; two suggestions on one cause, "
        "even in two projects, count one gain. Nothing about personal "
        "suggestions or the budget of a subscription."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN},
)
async def improvement_totals(session: DbSession, principal: CurrentPrincipal) -> ImprovementTotals:
    return await improvement_account.totals(session, principal)


@router.get(
    "",
    response_model=Page[ImprovementSummary],
    description=(
        "Improvement suggestions the caller may read, newest first, without their change. "
        "A personal one is only ever listed to its owner, and never counted for anyone else. "
        "An ended deferral reads as `proposed`. `with_reverts` adds to `state` those a "
        "workstation must undo; `alert` keeps the changes measured as a degradation."
    ),
    responses=_READ,
)
async def list_improvements(
    session: DbSession,
    principal: CurrentPrincipal,
    scope: ImprovementScope | None = Query(default=None),
    project_id: UUID | None = Query(default=None),
    state: ImprovementState | None = Query(default=None),
    with_reverts: bool = Query(default=False),
    alert: bool = Query(default=False),
    limit: int = Query(default=50, ge=1, le=IMPROVEMENT_PAGE_MAX),
    offset: int = Query(default=0, ge=0),
) -> Page[ImprovementSummary]:
    items, total = await improvements_service.list_improvements(
        session,
        principal,
        limit=limit,
        offset=offset,
        scope=scope,
        project_id=project_id,
        state=state,
        with_reverts=with_reverts,
        alert=alert,
    )
    return Page(items=items, limit=limit, offset=offset, total=total)


@router.post(
    "",
    response_model=Improvement,
    status_code=status.HTTP_201_CREATED,
    description=(
        "Deposit a suggestion; agents included. Naturally replayable, so no "
        "`Idempotency-Key`: the same cause on the same target answers `200` with the open "
        "suggestion, its counters replaced, its change and its approvals untouched. A change "
        "already refused by a person is not proposed again."
    ),
    responses={200: {"model": Improvement, "description": "Already open"}, **_WRITE},
)
async def deposit_improvement(
    body: ImprovementCreate, response: Response, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    improvement, created = await improvements_service.deposit(session, principal, body)
    if not created:
        response.status_code = status.HTTP_200_OK
    return improvement


@router.get(
    "/{improvement_id}",
    response_model=Improvement,
    description=(
        "One suggestion with its change, its approvals and what the reader must know before "
        "deciding (`review`). `404` when the caller may not read it."
    ),
    responses=_READ,
)
async def get_improvement(
    improvement_id: UUID, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.get_improvement(session, principal, improvement_id)


@router.patch(
    "/{improvement_id}",
    response_model=Improvement,
    description=(
        "Edit the texts or the change, same action and same target. Cancels every approval "
        "and goes back to `proposed`." + _HUMAN
    ),
    responses=_WRITE,
)
async def edit_improvement(
    improvement_id: UUID, body: ImprovementUpdate, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.edit(session, principal, improvement_id, body)


@router.post(
    "/{improvement_id}/approve",
    response_model=Improvement,
    description=(
        "Approve the version that was read. A studio suggestion stays `proposed` until "
        "`approvals_required` distinct managers approved it. The last approval of a library "
        "change applies it at once: `applied`, or an error and nothing changed. A local "
        "setting or a repository change reads `approved` until it is done." + _HUMAN
    ),
    responses=_DECIDE,
)
async def approve_improvement(
    improvement_id: UUID, body: ImprovementApprove, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.approve(
        session, principal, improvement_id, body.expected_version, body.confirm_warning
    )


@router.post(
    "/{improvement_id}/refuse",
    response_model=Improvement,
    description="Refuse for good, with a reason. One refusal is enough." + _HUMAN,
    responses=_DECIDE,
)
async def refuse_improvement(
    improvement_id: UUID, body: ImprovementRefuse, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.refuse(
        session, principal, improvement_id, body.expected_version, body.reason
    )


@router.post(
    "/{improvement_id}/defer",
    response_model=Improvement,
    description=(
        "Hide until a date, one year ahead at most; cancels the approvals already given." + _HUMAN
    ),
    responses=_DECIDE,
)
async def defer_improvement(
    improvement_id: UUID, body: ImprovementDefer, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.postpone(
        session, principal, improvement_id, body.expected_version, body.until
    )


@router.post(
    "/{improvement_id}/reopen",
    response_model=Improvement,
    description="Back to `proposed` from `deferred` or `failed`, without any approval." + _HUMAN,
    responses=_DECIDE,
)
async def reopen_improvement(
    improvement_id: UUID, body: ImprovementReopen, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.reopen(
        session, principal, improvement_id, body.expected_version
    )


@router.post(
    "/{improvement_id}/share",
    response_model=Improvement,
    status_code=status.HTTP_201_CREATED,
    description=(
        "Propose a personal suggestion to its project or studio: a new suggestion, whose whole "
        "text was re-read by its author. Nothing in it names the personal one. Dashboard "
        "session only."
    ),
    responses={200: {"model": Improvement, "description": "Already open"}, **_WRITE},
)
async def share_improvement(
    improvement_id: UUID,
    body: ImprovementCreate,
    response: Response,
    session: DbSession,
    principal: CurrentPrincipal,
) -> Improvement:
    improvement, created = await improvements_service.share(
        session, principal, improvement_id, body
    )
    if not created:
        response.status_code = status.HTTP_200_OK
    return improvement


@router.post(
    "/{improvement_id}/execution",
    response_model=Improvement,
    description=(
        "Follow-up of an approved local setting or repository change, told by the workstation "
        "that applies it: the named one, or one of the person who gave the last approval. "
        "`started` reserves it and reads the forbidden zones again: the answer is then "
        "`failed` when the change became forbidden. A repository change reads `applied` only "
        "once a person merged its pull request. Without an answer for 7 days, an approval "
        "reads `failed`."
    ),
    responses=_DECIDE,
)
async def execute_improvement(
    improvement_id: UUID,
    data: ImprovementExecution,
    session: DbSession,
    principal: CurrentPrincipal,
) -> Improvement:
    return await improvements_service.execute(session, principal, improvement_id, data)


@router.post(
    "/{improvement_id}/measure",
    response_model=Improvement,
    description=(
        "Measure of an applied suggestion, by a workstation that had found its cause: once "
        "14, 30, 60 then 90 days after (`measure_due`). `confirmed`, `inconclusive`, or "
        "`reverted` when the degradation is clear and nothing else changed: the library goes "
        "back at once, never over a newer version, and a local setting is undone by its "
        "workstation. A repository change is never undone without a person."
    ),
    responses=_DECIDE,
)
async def measure_improvement(
    improvement_id: UUID, data: ImprovementMeasure, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.measure(session, principal, improvement_id, data)


@router.post(
    "/{improvement_id}/revert",
    response_model=Improvement,
    description=(
        "Undo an applied suggestion. A library change goes back at once, or answers `409 "
        "improvement_newer_version`. A local setting, or the pull request that cancels a "
        "repository change, waits for its workstation (`revert_requested_at`)." + _HUMAN
    ),
    responses=_DECIDE,
)
async def revert_improvement(
    improvement_id: UUID, body: ImprovementRevert, session: DbSession, principal: CurrentPrincipal
) -> Improvement:
    return await improvements_service.revert(
        session, principal, improvement_id, body.expected_version
    )
