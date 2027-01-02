"""Life of an improvement suggestion (docs/IMPROVEMENT_CONTRACT.md).

Any writer, agents included, deposits; only a person signed in to the dashboard
decides. A suggestion the caller cannot read answers `404`, like an unknown one.
A suggestion emits no event: a personal one must leave no trace in the studio.
Applying a shared one emits those of the library.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from decimal import ROUND_CEILING, Decimal
from typing import Any, NoReturn

from fastapi import HTTPException, status
from pydantic import TypeAdapter
from sqlalchemy import ColumnElement, and_, delete, func, not_, or_, select, text, true, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer
from studio_contracts.improvements import (
    IMPROVEMENT_MAX_BYTES,
    DefinitionComparison,
    DefinitionRef,
    DefinitionRetirement,
    DefinitionText,
    DefinitionWrite,
    Improvement,
    ImprovementAction,
    ImprovementApproval,
    ImprovementChange,
    ImprovementCreate,
    ImprovementExecution,
    ImprovementMeasure,
    ImprovementResult,
    ImprovementReview,
    ImprovementScope,
    ImprovementState,
    ImprovementSummary,
    ImprovementUpdate,
    ImprovementVerdict,
    LocalSettingChange,
    RepositoryPatch,
)
from studio_contracts.library import (
    LibraryKind,
    LibraryScope,
    LibraryStatus,
    content_validation_errors,
    hook_validation_errors,
    workflow_validation_errors,
)

from studio_api.db.models.event import EventModel
from studio_api.db.models.improvement import ImprovementApprovalModel, ImprovementModel
from studio_api.db.models.library import (
    LibraryResourceLinkModel,
    LibraryResourceModel,
    LibraryResourceVersionModel,
)
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.studio import StudioMembershipModel
from studio_api.db.models.user import UserModel
from studio_api.services import events as events_service
from studio_api.services import improvement_apply, improvement_audience, improvement_monitor
from studio_api.services import improvement_guards as guards
from studio_api.services import library as library_service
from studio_api.services.authz import (
    STUDIO_MANAGER_ROLES,
    Principal,
    StudioWide,
    ensure_can_write,
    ensure_project_in_studio,
    ensure_shared_access,
    forbidden,
    has_any_project,
    is_studio_manager,
    project_in_active_studio,
    project_not_found,
    project_visibility_clause,
)

OPEN_STATES = (
    ImprovementState.PROPOSED,
    ImprovementState.DEFERRED,
    ImprovementState.APPROVED,
    ImprovementState.APPLIED,
    ImprovementState.FAILED,
)
UNDECIDED_STATES = (ImprovementState.PROPOSED, ImprovementState.DEFERRED, ImprovementState.FAILED)
FINISHED_STATES = (
    ImprovementState.REFUSED,
    ImprovementState.CONFIRMED,
    ImprovementState.INCONCLUSIVE,
    ImprovementState.REVERTED,
)
REVERSIBLE_STATES = (
    ImprovementState.APPLIED,
    ImprovementState.CONFIRMED,
    ImprovementState.INCONCLUSIVE,
)
ALERT_RETENTION = timedelta(days=30)
"""How long a settled degradation stays among the alerts."""
DETAIL_RETENTION = timedelta(days=365)
MAX_DEFERRAL = timedelta(days=366)
SECOND_MANAGER_LEFT = "Le second administrateur a quitté le studio avant de valider."

_CHANGE: TypeAdapter[ImprovementChange] = TypeAdapter(ImprovementChange)
_Change = DefinitionWrite | DefinitionRetirement | LocalSettingChange | RepositoryPatch


def _fail(code: int, error_code: str, **extra: Any) -> NoReturn:
    raise HTTPException(code, detail={"error_code": error_code, **extra})


def _forbidden_change(reason: str, **extra: Any) -> NoReturn:
    _fail(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "improvement_change_forbidden",
        reason=reason,
        **extra,
    )


# --- Visibility -------------------------------------------------------------------


def visible(principal: Principal) -> ColumnElement[bool]:
    """Section 1: no studio role and no operator right opens a personal one."""
    clauses = [
        and_(
            ImprovementModel.scope == LibraryScope.USER.value,
            ImprovementModel.owner_user_id == principal.user.id,
        ),
        and_(
            ImprovementModel.scope == LibraryScope.PROJECT.value,
            project_visibility_clause(principal, ImprovementModel.project_id),
        ),
    ]
    if has_any_project(principal):
        clauses.append(ImprovementModel.scope == LibraryScope.STUDIO.value)
    return and_(ImprovementModel.studio_id == principal.studio_id, or_(*clauses))


async def _get(
    session: AsyncSession, principal: Principal, improvement_id: uuid.UUID, lock: bool = False
) -> ImprovementModel:
    stmt = select(ImprovementModel).where(ImprovementModel.id == improvement_id, visible(principal))
    if lock:
        stmt = stmt.with_for_update().execution_options(populate_existing=True)
    row = (await session.execute(stmt)).scalar_one_or_none()
    if row is None:
        _fail(status.HTTP_404_NOT_FOUND, "improvement_not_found")
    return row


def _state(row: ImprovementModel, now: datetime) -> ImprovementState:
    """A deferral ends, and an approval nobody applies fails, by themselves: read,
    never swept by a background task."""
    if (
        row.state == ImprovementState.DEFERRED
        and row.deferred_until is not None
        and row.deferred_until <= now
    ):
        return ImprovementState.PROPOSED
    if (
        row.state == ImprovementState.APPROVED
        and row.pull_request_url is None
        and row.state_changed_at <= now - improvement_monitor.ANSWER_DELAY
    ):
        return ImprovementState.FAILED
    if improvement_monitor.unmeasured(row, now):
        return ImprovementState.INCONCLUSIVE
    return ImprovementState(row.state)


def _in_state(state: ImprovementState, now: datetime) -> ColumnElement[bool]:
    stored = ImprovementModel.state == state.value
    if state is ImprovementState.DEFERRED:
        return and_(stored, ImprovementModel.deferred_until > now)
    if state is ImprovementState.PROPOSED:
        ended = and_(
            ImprovementModel.state == ImprovementState.DEFERRED.value,
            ImprovementModel.deferred_until <= now,
        )
        return or_(stored, ended)
    if state in (ImprovementState.APPROVED, ImprovementState.FAILED):
        unanswered = and_(
            ImprovementModel.state == ImprovementState.APPROVED.value,
            ImprovementModel.pull_request_url.is_(None),
            ImprovementModel.state_changed_at <= now - improvement_monitor.ANSWER_DELAY,
        )
        failed = state is ImprovementState.FAILED
        return or_(stored, unanswered) if failed else and_(stored, not_(unanswered))
    if state is ImprovementState.APPLIED:
        return and_(stored, not_(improvement_monitor.is_unmeasured(now)))
    if state is ImprovementState.INCONCLUSIVE:
        return or_(stored, improvement_monitor.is_unmeasured(now))
    return stored


def _alert(now: datetime) -> ColumnElement[bool]:
    return and_(
        ImprovementModel.result["verdict"].astext == ImprovementVerdict.DEGRADED.value,
        or_(
            _in_state(ImprovementState.APPLIED, now),
            ImprovementModel.state_changed_at > now - ALERT_RETENTION,
        ),
    )


def _repayment_days(spent_usd: Decimal | None, gain_usd_30d: Decimal | None) -> int | None:
    if spent_usd is None or gain_usd_30d is None or gain_usd_30d <= 0:
        return None
    return int((30 * spent_usd / gain_usd_30d).to_integral_value(ROUND_CEILING))


def _state_reason(row: ImprovementModel, state: ImprovementState, now: datetime) -> str | None:
    """Delays that ended by themselves give their own reason."""
    if state is ImprovementState.FAILED and row.state == ImprovementState.APPROVED:
        return "no_answer"
    if row.revert_requested_at is not None and not improvement_monitor.reverting(row, now):
        return "revert_no_answer"
    if state is ImprovementState.INCONCLUSIVE and row.state == ImprovementState.APPLIED:
        return _unmeasured_reason(row)
    return row.state_reason


def _unmeasured_reason(row: ImprovementModel) -> str | None:
    return row.state_reason if row.result else "not_measured"


def _summary_fields(row: ImprovementModel, now: datetime) -> dict[str, Any]:
    state = _state(row, now)
    names = ImprovementSummary.model_fields.keys() - {
        "state",
        "deferred_until",
        "repayment_days",
        "measure_due",
        "state_reason",
        "revert_requested_at",
    }
    return {
        **{name: getattr(row, name) for name in names},
        "state": state,
        "state_reason": _state_reason(row, state, now),
        "revert_requested_at": row.revert_requested_at
        if improvement_monitor.reverting(row, now)
        else None,
        "repayment_days": _repayment_days(row.spent_usd, row.expected_gain_usd_30d),
        "deferred_until": row.deferred_until if state is ImprovementState.DEFERRED else None,
        "measure_due": improvement_monitor.due_stage(row, now) is not None,
    }


async def list_improvements(
    session: AsyncSession,
    principal: Principal,
    *,
    limit: int,
    offset: int = 0,
    scope: ImprovementScope | None = None,
    project_id: uuid.UUID | None = None,
    state: ImprovementState | None = None,
    with_reverts: bool = False,
    alert: bool = False,
) -> tuple[list[ImprovementSummary], int]:
    """Newest first, without the change itself: a page stays small. `with_reverts`
    adds to `state` those a workstation must undo; `alert` keeps the degradations."""
    now = datetime.now(UTC)
    where = [visible(principal)]
    if scope is not None:
        where.append(ImprovementModel.scope == scope.value)
    if project_id is not None:
        await ensure_project_in_studio(session, principal, project_id)
        where.append(ImprovementModel.project_id == project_id)
    if state is not None:
        wanted = _in_state(state, now)
        if with_reverts:
            wanted = or_(wanted, improvement_monitor.is_reverting(now))
        where.append(wanted)
    if alert:
        where.append(_alert(now))
    total = await session.scalar(select(func.count()).select_from(ImprovementModel).where(*where))
    rows = await session.scalars(
        select(ImprovementModel)
        .options(defer(ImprovementModel.change))
        .where(*where)
        .order_by(ImprovementModel.created_at.desc(), ImprovementModel.id)
        .limit(limit)
        .offset(offset)
    )
    return [ImprovementSummary(**_summary_fields(row, now)) for row in rows], total or 0


async def get_improvement(
    session: AsyncSession, principal: Principal, improvement_id: uuid.UUID
) -> Improvement:
    return await _detail(session, principal, await _get(session, principal, improvement_id))


async def _detail(
    session: AsyncSession, principal: Principal, row: ImprovementModel
) -> Improvement:
    now = datetime.now(UTC)
    approvals = (
        await session.execute(
            select(ImprovementApprovalModel, UserModel.display_name)
            .join(UserModel, UserModel.id == ImprovementApprovalModel.user_id)
            .where(ImprovementApprovalModel.improvement_id == row.id)
            .order_by(ImprovementApprovalModel.approved_at)
        )
    ).all()
    review = None
    if row.change is not None and _state(row, now) in UNDECIDED_STATES:
        inspected = await _inspect(session, principal, row, _CHANGE.validate_python(row.change))
        members, machines = await improvement_audience.affected(session, row)
        valid = {approval.user_id for approval, _ in approvals}
        possible: dict[uuid.UUID, str] = {}
        if row.scope == LibraryScope.STUDIO.value:
            managers = await improvement_audience.manager_names(session, row.studio_id)
            valid &= managers.keys()
            possible = {user: name for user, name in managers.items() if user not in valid}
        review = ImprovementReview(
            warning_terms=sorted(inspected.warnings),
            affected_definitions=inspected.affected,
            base_changed=inspected.base_changed,
            refusal=inspected.refusal,
            comparisons=inspected.comparisons,
            affected_members=members,
            affected_machines=machines,
            missing_approvals=max(0, _approvals_required(row) - len(valid)),
            possible_approvers=list(possible.values()),
        )
    deployment = None
    if row.change is not None and row.applied_at is not None:
        applied = _CHANGE.validate_python(row.change)
        if isinstance(applied, DefinitionWrite | DefinitionRetirement):
            deployment = await improvement_audience.deployment(
                session, row, applied, principal.user.id
            )
    return Improvement(
        **_summary_fields(row, now),
        deployment=deployment,
        pull_request_url=row.pull_request_url,
        revert_pull_request_url=row.revert_pull_request_url,
        change=row.change,  # type: ignore[arg-type]
        approvals=[
            ImprovementApproval(
                user_id=approval.user_id, name=name, approved_at=approval.approved_at
            )
            for approval, name in approvals
        ],
        approvals_required=_approvals_required(row),
        review=review,
    )


# --- Control of a change ------------------------------------------------------------


@dataclass
class _Inspection:
    refusal: str | None = None
    base_changed: bool = False
    warnings: set[str] = field(default_factory=set)
    affected: list[DefinitionRef] = field(default_factory=list)
    comparisons: list[DefinitionComparison] = field(default_factory=list)


async def _inspect(
    session: AsyncSession, principal: Principal, row: ImprovementModel, change: _Change
) -> _Inspection:
    """Sections 4 and 5 against the definitions as they are now: run at the
    deposit, at each human edit and again at the approval."""
    if isinstance(change, RepositoryPatch):
        return _Inspection(refusal=_patch_refusal(change))
    if isinstance(change, LocalSettingChange):
        refusal = await _setting_refusal(session, principal, change)
        # `restrict` says nothing of what to restrict: no workstation could apply it.
        if refusal is None and change.setting != "disable":
            refusal = "unsupported_setting"
        return _Inspection(refusal=refusal)
    return await _inspect_definition(session, principal, row, change)


def _patch_refusal(change: RepositoryPatch) -> str | None:
    try:
        diff = guards.parse_diff(change.diff)
    except guards.InvalidDiff:
        return "unreadable_diff"
    for path in sorted(diff.paths):
        if reason := guards.path_refusal(path):
            return reason
    return guards.text_refusal([change.diff], change.diff.splitlines()) or guards.text_refusal(
        [*diff.added, *diff.paths]
    )


async def _setting_refusal(
    session: AsyncSession, principal: Principal, change: LocalSettingChange
) -> str | None:
    if guards.is_protected(LibraryKind.HOOK, change.hook_key):
        return "protected_key"
    owner = await session.scalar(
        select(MachineModel.owner_user_id).where(MachineModel.id == change.machine_id)
    )
    if owner != principal.user.id:
        return "unknown_machine"
    hooks = [
        definition
        for resource, definition in await _definitions(
            session, principal, LibraryKind.HOOK, change.hook_key
        )
        if resource.scope != LibraryScope.USER.value or resource.owner_user_id == principal.user.id
    ]
    if not hooks:
        return "unknown_hook"
    return next(
        (r for hook in hooks if (r := guards.definition_refusal(LibraryKind.HOOK, hook, hook))),
        None,
    )


_Found = tuple[LibraryResourceModel, guards.Definition]


async def _definitions(
    session: AsyncSession, principal: Principal, kind: LibraryKind, stable_key: str
) -> list[_Found]:
    """Active definitions of that key in the studio and the platform. The case
    is ignored: on a workstation two keys may land on the same file."""
    rows = (
        await session.execute(
            select(LibraryResourceModel, LibraryResourceVersionModel)
            .join(
                LibraryResourceVersionModel,
                and_(
                    LibraryResourceVersionModel.resource_id == LibraryResourceModel.id,
                    LibraryResourceVersionModel.version == LibraryResourceModel.active_version,
                ),
            )
            .where(
                or_(
                    LibraryResourceModel.studio_id == principal.studio_id,
                    LibraryResourceModel.scope == LibraryScope.PLATFORM.value,
                ),
                LibraryResourceModel.kind == kind.value,
                func.lower(LibraryResourceModel.stable_key) == stable_key.lower(),
                LibraryResourceModel.status == LibraryStatus.ACTIVE.value,
            )
        )
    ).all()
    links = (
        await session.execute(
            select(
                LibraryResourceLinkModel.from_version_id,
                LibraryResourceModel.kind,
                LibraryResourceModel.stable_key,
                LibraryResourceLinkModel.to_version,
            )
            .join(
                LibraryResourceModel,
                LibraryResourceModel.id == LibraryResourceLinkModel.to_resource_id,
            )
            .where(
                LibraryResourceLinkModel.from_version_id.in_([version.id for _, version in rows])
            )
        )
    ).all()
    return [
        (
            resource,
            guards.Definition(
                title=version.title,
                description=version.description,
                content=version.content,
                dependencies=frozenset(
                    (link_kind, key) for origin, link_kind, key, _ in links if origin == version.id
                ),
                pins=tuple(
                    f"{link_kind}:{key} v{pinned}"
                    for origin, link_kind, key, pinned in links
                    if origin == version.id
                ),
            ),
        )
        for resource, version in rows
    ]


def _wider(principal: Principal, row: ImprovementModel, found: Sequence[_Found]) -> list[_Found]:
    """What a definition of this suggestion's scope hides: the closest wider
    one. A personal one also hides that of every project its owner works on."""

    def of(scope: LibraryScope) -> list[_Found]:
        return [item for item in found if item[0].scope == scope.value]

    shared = [] if row.scope == LibraryScope.STUDIO.value else of(LibraryScope.STUDIO)
    shared = shared or of(LibraryScope.PLATFORM)
    if row.scope != LibraryScope.USER.value:
        return shared
    reach = principal.project_scope
    return [
        item
        for item in of(LibraryScope.PROJECT)
        if isinstance(reach, StudioWide) or item[0].project_id in reach
    ] + shared


def _is_target(row: ImprovementModel, resource: LibraryResourceModel) -> bool:
    """A shared definition keeps its creator in `owner_user_id`: that column
    only tells definitions apart in the personal scope."""
    return (resource.scope, resource.project_id) == (row.scope, row.project_id) and (
        row.owner_user_id is None or resource.owner_user_id == row.owner_user_id
    )


def _text(definition: guards.Definition | None) -> DefinitionText | None:
    if definition is None:
        return None
    return DefinitionText(
        title=definition.title,
        description=definition.description,
        content=dict(definition.content),
        dependencies=sorted(definition.pins),
    )


async def _inspect_definition(
    session: AsyncSession,
    principal: Principal,
    row: ImprovementModel,
    change: DefinitionWrite | DefinitionRetirement,
) -> _Inspection:
    result = _Inspection()
    if guards.is_protected(change.kind, change.stable_key):
        result.refusal = "protected_key"
        return result
    found = await _definitions(session, principal, change.kind, change.stable_key)
    current = next(
        (
            (resource, definition)
            for resource, definition in found
            if _is_target(row, resource) and resource.stable_key == change.stable_key
        ),
        None,
    )
    wider = _wider(principal, row, found)
    if (
        change.action is ImprovementAction.DISABLE_DEFINITION
        and row.scope == LibraryScope.STUDIO.value
    ):
        wider = []  # switched off for the studio: only a deletion gives the platform one back
    after = (
        guards.Definition(
            title=change.title,
            description=change.description,
            content=change.content,
            dependencies=frozenset((pin.kind.value, pin.stable_key) for pin in change.dependencies),
            pins=tuple(
                f"{pin.kind.value}:{pin.stable_key} v{pin.version}" for pin in change.dependencies
            ),
        )
        if isinstance(change, DefinitionWrite)
        else None
    )
    moves: list[tuple[guards.Definition | None, guards.Definition | None]]
    if change.action is ImprovementAction.CREATE_DEFINITION:
        result.base_changed = await _exists(session, row, change)
        moves = [(definition, after) for _, definition in wider] or [(None, after)]
    else:
        result.base_changed = current is None or current[0].active_version != change.base_version
        before = current[1] if current else None
        if after is not None:
            moves = [(before, after)]
        else:
            moves = [(before, definition) for _, definition in wider] or [(before, None)]
    if change.action is not ImprovementAction.NEW_DEFINITION_VERSION:
        result.affected = [
            DefinitionRef(
                scope=LibraryScope(resource.scope),
                kind=change.kind,
                stable_key=resource.stable_key,
            )
            for resource, _ in wider
        ]
    result.comparisons = [
        DefinitionComparison(before=_text(old), after=_text(new)) for old, new in moves
    ]
    for old, new in moves:
        result.refusal = result.refusal or guards.definition_refusal(change.kind, old, new)
        result.warnings |= guards.warning_terms(old, new)
    if after is not None:
        result.refusal = result.refusal or guards.definition_text_refusal(
            after, [old for old, _ in moves]
        )
    return result


async def _exists(session: AsyncSession, row: ImprovementModel, change: DefinitionWrite) -> bool:
    """Drafts and deprecated ones included: the key is taken. A deleted one is
    not: the creation restores it with its new content."""
    return (
        await session.scalar(
            select(LibraryResourceModel.id)
            .where(
                LibraryResourceModel.studio_id == row.studio_id,
                LibraryResourceModel.kind == change.kind.value,
                func.lower(LibraryResourceModel.stable_key) == change.stable_key.lower(),
                LibraryResourceModel.scope == row.scope,
                LibraryResourceModel.deleted_at.is_(None),
                LibraryResourceModel.owner_user_id == row.owner_user_id
                if row.owner_user_id
                else true(),
                LibraryResourceModel.project_id.is_not_distinct_from(row.project_id),
            )
            .limit(1)
        )
        is not None
    )


async def _check_change(
    session: AsyncSession, principal: Principal, row: ImprovementModel, change: _Change
) -> _Inspection:
    """Everything a stored change must pass."""
    inspected = await _inspect(session, principal, row, change)
    if inspected.refusal is not None:
        _forbidden_change(inspected.refusal)
    if inspected.base_changed:
        _fail(status.HTTP_409_CONFLICT, "improvement_base_changed")
    return inspected


async def _check_definition_shape(
    session: AsyncSession, principal: Principal, row: ImprovementModel, change: _Change
) -> None:
    """What the library would refuse at the application, told at once."""
    if not isinstance(change, DefinitionWrite):
        return
    details: Sequence[dict[str, Any]] = content_validation_errors(change.kind, change.content)
    if not details and change.kind is LibraryKind.WORKFLOW:
        details = workflow_validation_errors(change.content, change.dependencies)
    if not details and change.kind is LibraryKind.HOOK:
        details = hook_validation_errors(change.content)
    if details:
        _fail(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_content", details=list(details))
    source = LibraryResourceModel(
        kind=change.kind.value,
        stable_key=change.stable_key,
        scope=row.scope,
        owner_user_id=row.owner_user_id,
        project_id=row.project_id,
    )
    await library_service.check_proposed_pins(session, principal, source, change.dependencies)


def _check_texts(texts: Iterable[str]) -> None:
    if reason := guards.text_refusal(texts):
        _forbidden_change(reason)


def _check_size(payload: dict[str, Any]) -> None:
    size = len(json.dumps(payload, ensure_ascii=False, default=str).encode())
    if size > IMPROVEMENT_MAX_BYTES:
        _fail(
            status.HTTP_413_CONTENT_TOO_LARGE,
            "improvement_too_large",
            size=size,
            limit=IMPROVEMENT_MAX_BYTES,
        )


# --- Deposit --------------------------------------------------------------------------


def _hash(value: object) -> str:
    encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(encoded.encode()).hexdigest()


def _target(change: _Change) -> list[str]:
    if isinstance(change, LocalSettingChange):
        return ["local_setting", str(change.machine_id), change.hook_key]
    if isinstance(change, RepositoryPatch):
        try:
            return ["repository", *sorted(guards.parse_diff(change.diff).paths)]
        except guards.InvalidDiff:
            _forbidden_change("unreadable_diff")
    return ["definition", change.kind.value, change.stable_key]


def _change_hash(change: _Change) -> str:
    """The idea, whatever the version it was written against."""
    dumped = change.model_dump(mode="json")
    for name in ("base_version", "base_commit", "branch"):
        dumped.pop(name, None)
    return _hash(dumped)


async def _lock_key(session: AsyncSession, key: str) -> None:
    await session.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": f"improvement:{key}"}
    )


async def _lock_members(session: AsyncSession, studio_id: uuid.UUID, *, shared: bool) -> None:
    """A deposit and a change of members exclude each other: without it, a
    deposit not yet committed would miss a promotion or a departure."""
    lock = func.pg_advisory_xact_lock_shared if shared else func.pg_advisory_xact_lock
    await session.execute(select(lock(func.hashtext(f"improvement-members:{studio_id}"))))


async def deposit(
    session: AsyncSession, principal: Principal, data: ImprovementCreate
) -> tuple[Improvement, bool]:
    """`(suggestion, created)`. The same cause on the same target completes the
    open suggestion with the latest counters; its change, its texts and its
    approvals stay, and so does its version: nothing to re-read for a human."""
    ensure_can_write(principal, "improvement")
    if data.project_id is not None:
        await ensure_project_in_studio(session, principal, data.project_id, "write")
        if not await project_in_active_studio(session, principal, data.project_id):
            raise project_not_found(data.project_id)
    elif data.scope is LibraryScope.STUDIO:
        ensure_shared_access(principal, "write")
    payload = data.model_dump(mode="json")
    _check_size(payload)
    change: _Change = data.change
    owner_id = principal.user.id if data.scope is LibraryScope.USER else None
    change_hash = _change_hash(change)
    row = ImprovementModel(
        studio_id=principal.studio_id,
        scope=data.scope.value,
        owner_user_id=owner_id,
        project_id=data.project_id,
        state=ImprovementState.PROPOSED.value,
        cause=data.cause,
        action=change.action.value,
        title=data.title,
        summary=data.summary,
        risk=data.risk.value,
        change=payload["change"],
        evidence=payload["evidence"],
        spent_usd=data.spent_usd,
        expected_gain_usd_30d=data.expected_gain_usd_30d,
        dedup_key=_hash(
            [
                str(principal.studio_id),
                data.scope.value,
                str(owner_id or data.project_id),
                _target(change),
                data.cause,
            ]
        ),
        change_hash=change_hash,
        deposited_hash=change_hash,
        managers_seen=[],
    )
    _check_texts([data.title, data.summary])

    await _lock_key(session, row.dedup_key)
    existing = await session.scalar(
        select(ImprovementModel)
        .where(
            ImprovementModel.dedup_key == row.dedup_key,
            ImprovementModel.state.in_(OPEN_STATES),
        )
        .with_for_update()
    )
    if existing is not None and improvement_monitor.unmeasured(existing, datetime.now(UTC)):
        # Settled already for who reads it; its place is free for a new try.
        _move(existing, ImprovementState.INCONCLUSIVE, _unmeasured_reason(existing))
        existing.version += 1
        await session.flush()
        existing = None
    if existing is not None:
        if change_hash not in (existing.change_hash, existing.deposited_hash):
            _fail(status.HTTP_409_CONFLICT, "improvement_open", improvement_id=str(existing.id))
        existing.evidence = payload["evidence"]
        existing.spent_usd = data.spent_usd
        existing.expected_gain_usd_30d = data.expected_gain_usd_30d
        await session.commit()
        await session.refresh(existing)
        return await _detail(session, principal, existing), False
    refused = await session.scalar(
        select(ImprovementModel.id)
        .where(
            ImprovementModel.dedup_key == row.dedup_key,
            or_(
                ImprovementModel.change_hash == change_hash,
                ImprovementModel.deposited_hash == change_hash,
            ),
            # Undone: tried here already, and not kept.
            ImprovementModel.state.in_((ImprovementState.REFUSED, ImprovementState.REVERTED)),
            ImprovementModel.decided_by_user_id.is_not(None),
        )
        .limit(1)
    )
    if refused is not None:
        _fail(status.HTTP_409_CONFLICT, "improvement_already_refused", improvement_id=str(refused))
    await _check_change(session, principal, row, change)
    await _check_definition_shape(session, principal, row, change)
    await _lock_members(session, principal.studio_id, shared=True)
    if data.scope is LibraryScope.STUDIO:
        row.managers_seen = await _managers(session, principal.studio_id)
    elif owner_id is not None and owner_id not in await _members(session, principal.studio_id):
        raise forbidden("improvement", "write")
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return await _detail(session, principal, row), True


async def share(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    data: ImprovementCreate,
) -> tuple[Improvement, bool]:
    """« Proposer au studio »: a new suggestion, entirely re-read by its author.
    Nothing links the two: the shared one would reveal the personal one."""
    row = await _get(session, principal, improvement_id)
    if row.scope != LibraryScope.USER.value or data.scope is LibraryScope.USER:
        _fail(status.HTTP_409_CONFLICT, "improvement_not_shareable")
    _ensure_human(principal, "share")
    return await deposit(session, principal, data)


# --- Human decisions ------------------------------------------------------------------


def _ensure_human(principal: Principal, action: str) -> None:
    if not principal.human_authenticated:
        _fail(status.HTTP_403_FORBIDDEN, "improvement_requires_user_session", action=action)


async def _lock_for_decision(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    action: str,
    expected_version: int,
    allowed: Iterable[ImprovementState],
) -> ImprovementModel:
    """Who may decide (section 1), on the version they read, from a state that
    allows it. The row stays locked until the commit."""
    row = await _get(session, principal, improvement_id, lock=True)
    ensure_can_write(principal, "improvement")
    _ensure_human(principal, action)
    if row.scope == LibraryScope.STUDIO.value and not is_studio_manager(principal):
        raise forbidden("improvement", action)
    if row.version != expected_version:
        _fail(status.HTTP_409_CONFLICT, "version_conflict", server_version=row.version)
    state = _state(row, datetime.now(UTC))
    if state not in allowed:
        _fail(
            status.HTTP_409_CONFLICT,
            "invalid_improvement_transition",
            state=state.value,
            action=action,
        )
    return row


def _move(row: ImprovementModel, state: ImprovementState, reason: str | None = None) -> None:
    if row.state != state.value:
        row.state_changed_at = datetime.now(UTC)
    row.state = state.value
    row.state_reason = reason
    row.deferred_until = None
    if state is ImprovementState.PROPOSED:
        row.executor_machine_id = row.pull_request_url = None


async def _clear_approvals(session: AsyncSession, improvement_id: uuid.UUID) -> None:
    await session.execute(
        delete(ImprovementApprovalModel).where(
            ImprovementApprovalModel.improvement_id == improvement_id
        )
    )


async def _commit(
    session: AsyncSession,
    principal: Principal,
    row: ImprovementModel,
    events: Sequence[EventModel] = (),
) -> Improvement:
    """`events`: those of the library change made in this transaction."""
    row.version += 1
    await session.commit()
    for event in events:
        await session.refresh(event)
        await events_service.publish_event(session, event, row.studio_id)
    await session.refresh(row)
    return await _detail(session, principal, row)


async def approve(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    expected_version: int,
    confirm_warning: bool,
) -> Improvement:
    row = await _lock_for_decision(
        session,
        principal,
        improvement_id,
        "approve",
        expected_version,
        {ImprovementState.PROPOSED},
    )
    change = _CHANGE.validate_python(row.change)
    definition = change if isinstance(change, DefinitionWrite | DefinitionRetirement) else None
    target = await improvement_apply.lock_target(session, row, definition) if definition else None
    inspected = await _check_change(session, principal, row, change)
    if inspected.warnings and not confirm_warning:
        _fail(
            status.HTTP_409_CONFLICT,
            "improvement_warning_unconfirmed",
            warning_terms=sorted(inspected.warnings),
        )
    events: list[EventModel] = []
    approvers = set(
        await session.scalars(
            select(ImprovementApprovalModel.user_id).where(
                ImprovementApprovalModel.improvement_id == row.id
            )
        )
    )
    if principal.user.id in approvers:
        _fail(status.HTTP_409_CONFLICT, "improvement_already_approved")
    session.add(ImprovementApprovalModel(improvement_id=row.id, user_id=principal.user.id))
    approvers.add(principal.user.id)
    if row.scope == LibraryScope.STUDIO.value:
        managers = await _managers(session, row.studio_id)
        row.managers_seen = sorted({*row.managers_seen, *managers})
        # An approver who lost the role no longer counts.
        approvers &= set(managers)
    if len(approvers) >= _approvals_required(row):
        row.decided_by_user_id = principal.user.id
        if definition is None:
            # The workstation or the repository applies it, and tells.
            _move(row, ImprovementState.APPROVED)
        else:
            try:
                events = await improvement_apply.apply_definition(
                    session, principal, row, definition, target
                )
            except HTTPException:
                await session.rollback()  # neither a partial version nor an approval
                raise
            _move(row, ImprovementState.APPLIED)
    else:
        _move(row, ImprovementState.PROPOSED)
    return await _commit(session, principal, row, events)


async def refuse(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    expected_version: int,
    reason: str,
) -> Improvement:
    row = await _lock_for_decision(
        session,
        principal,
        improvement_id,
        "refuse",
        expected_version,
        (*UNDECIDED_STATES, ImprovementState.APPROVED),
    )
    # Approved, only once its pull request waits: its workstation may never answer again.
    state = _state(row, datetime.now(UTC))
    if state is ImprovementState.APPROVED and row.pull_request_url is None:
        _fail(
            status.HTTP_409_CONFLICT,
            "invalid_improvement_transition",
            state=state.value,
            action="refuse",
        )
    _check_texts([reason])
    _move(row, ImprovementState.REFUSED, reason)
    row.decided_by_user_id = principal.user.id
    return await _commit(session, principal, row)


async def postpone(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    expected_version: int,
    until: datetime,
) -> Improvement:
    row = await _lock_for_decision(
        session,
        principal,
        improvement_id,
        "defer",
        expected_version,
        {ImprovementState.PROPOSED, ImprovementState.DEFERRED},
    )
    now = datetime.now(UTC)
    if not now < until <= now + MAX_DEFERRAL:
        _fail(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_deferral")
    await _clear_approvals(session, row.id)
    _move(row, ImprovementState.DEFERRED)
    row.deferred_until = until
    return await _commit(session, principal, row)


async def reopen(
    session: AsyncSession, principal: Principal, improvement_id: uuid.UUID, expected_version: int
) -> Improvement:
    """Back to `proposed`: a deferral ended early, or a failure corrected."""
    row = await _lock_for_decision(
        session,
        principal,
        improvement_id,
        "reopen",
        expected_version,
        {ImprovementState.DEFERRED, ImprovementState.FAILED},
    )
    await _clear_approvals(session, row.id)
    _move(row, ImprovementState.PROPOSED)
    return await _commit(session, principal, row)


async def edit(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    data: ImprovementUpdate,
) -> Improvement:
    """Any edit cancels the approvals: nobody approves a text they did not read."""
    row = await _lock_for_decision(
        session, principal, improvement_id, "edit", data.expected_version, UNDECIDED_STATES
    )
    if data.change is not None:
        change: _Change = data.change
        current = _CHANGE.validate_python(row.change)
        if (change.action, _target(change)) != (current.action, _target(current)):
            _fail(status.HTTP_422_UNPROCESSABLE_CONTENT, "improvement_target_changed")
        await _check_change(session, principal, row, change)
        await _check_definition_shape(session, principal, row, change)
        row.change = change.model_dump(mode="json")
        row.change_hash = _change_hash(change)
    row.title = data.title or row.title
    row.summary = data.summary or row.summary
    _check_texts([row.title, row.summary])
    _check_size({name: getattr(row, name) for name in ImprovementCreate.model_fields})
    await _clear_approvals(session, row.id)
    _move(row, ImprovementState.PROPOSED)
    return await _commit(session, principal, row)


# --- Application by a workstation ------------------------------------------------------


async def execute(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    data: ImprovementExecution,
) -> Improvement:
    """A local setting: the named workstation. A repository change: one
    workstation of the person whose approval was the last, since it pushes with
    their access."""
    row = await _get(session, principal, improvement_id, lock=True)
    ensure_can_write(principal, "improvement")
    machine_id = principal.machine.id
    change = _CHANGE.validate_python(row.change) if row.change is not None else None
    if isinstance(change, LocalSettingChange):
        allowed = change.machine_id == machine_id
    else:
        allowed = (
            isinstance(change, RepositoryPatch) and row.decided_by_user_id == principal.user.id
        )
    if not allowed or change is None:
        raise forbidden("improvement", "execute")
    if row.version != data.expected_version:
        _fail(status.HTTP_409_CONFLICT, "version_conflict", server_version=row.version)
    now = datetime.now(UTC)
    state = _state(row, now)
    started = data.status == "started"
    reverting = improvement_monitor.reverting(row, now)
    url = row.revert_pull_request_url if reverting else row.pull_request_url
    if (
        state not in (REVERSIBLE_STATES if reverting else (ImprovementState.APPROVED,))
        or row.executor_machine_id not in ((None, machine_id) if started else (machine_id,))
        or (data.status == "pull_request" and not isinstance(change, RepositoryPatch))
        or (data.status == "applied" and isinstance(change, RepositoryPatch) and url is None)
    ):
        _fail(
            status.HTTP_409_CONFLICT,
            "invalid_improvement_transition",
            state=state.value,
            action=data.status,
        )
    if reverting:
        if started:
            row.executor_machine_id = machine_id
        elif data.status == "pull_request":
            row.revert_pull_request_url = data.pull_request_url
        else:
            row.revert_requested_at = None
            if data.status == "applied":
                _move(row, ImprovementState.REVERTED, row.state_reason)
            else:  # the change stays; a person may ask again
                row.revert_pull_request_url = None
                row.state_reason = data.reason
    elif started:
        inspected = await _inspect(session, principal, row, change)
        if inspected.refusal is not None:  # protected since the approval
            _move(row, ImprovementState.FAILED, inspected.refusal)
        else:
            row.executor_machine_id = machine_id
    elif data.status == "pull_request":
        row.pull_request_url = data.pull_request_url
    elif data.status == "applied":
        row.applied_at = datetime.now(UTC)
        _move(row, ImprovementState.APPLIED)
    else:
        _move(row, ImprovementState.FAILED, data.reason)
    return await _commit(session, principal, row)


# --- Measure and way back ---------------------------------------------------------------


async def measure(
    session: AsyncSession,
    principal: Principal,
    improvement_id: uuid.UUID,
    data: ImprovementMeasure,
) -> Improvement:
    """The server never knows who found a cause (section 8): any workstation that
    reads the suggestion may answer, once a stage."""
    row = await _get(session, principal, improvement_id, lock=True)
    ensure_can_write(principal, "improvement")
    if row.version != data.expected_version:
        _fail(status.HTTP_409_CONFLICT, "version_conflict", server_version=row.version)
    now = datetime.now(UTC)
    stage = improvement_monitor.due_stage(row, now)
    if stage is None or row.applied_at is None or row.change is None:
        _fail(status.HTTP_409_CONFLICT, "improvement_measure_not_due")
    if not stage <= data.window_days <= (now - row.applied_at).days + 1:
        _fail(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_measure_window")
    since = row.applied_at - timedelta(days=data.window_days)
    attributable = data.same_model and not await improvement_monitor.something_else_changed(
        session, principal, row, since
    )
    verdict = improvement_monitor.judge(data, stage, attributable)
    row.result = ImprovementResult(
        measured_at=now,
        stage_days=stage,
        window_days=data.window_days,
        verdict=verdict,
        attributable=attributable,
        cause=data.cause,
        cost=data.cost,
    ).model_dump(mode="json")
    if row.revert_requested_at is not None:  # one that nobody answered
        row.revert_requested_at = row.state_reason = None
    events: list[EventModel] = []
    final = stage >= improvement_monitor.VERDICT_DAYS
    change = _CHANGE.validate_python(row.change)
    if verdict is ImprovementVerdict.CONFIRMED:
        row.measured_gain_usd_30d = data.gain_usd_30d
        _move(row, ImprovementState.CONFIRMED)
    elif verdict is ImprovementVerdict.INCONCLUSIVE:
        _move(row, ImprovementState.INCONCLUSIVE)
    elif verdict is ImprovementVerdict.DEGRADED and not attributable:
        if final:
            _move(row, ImprovementState.INCONCLUSIVE, "degraded_not_attributable")
    elif verdict is ImprovementVerdict.DEGRADED:
        if isinstance(change, DefinitionWrite | DefinitionRetirement):
            try:
                events = await improvement_apply.undo_definition(
                    session, principal, row, change, automatic=True
                )
            except improvement_apply.NewerVersion:
                _move(row, ImprovementState.INCONCLUSIVE, "newer_version")
            else:
                _move(row, ImprovementState.REVERTED, "degraded")
        elif isinstance(change, LocalSettingChange):
            _ask_revert(row, now)
            row.state_reason = "degraded"
        else:  # never by itself for a repository: a person asks for the request
            _move(row, ImprovementState.INCONCLUSIVE, "degraded")
    return await _commit(session, principal, row, events)


def _ask_revert(row: ImprovementModel, now: datetime) -> None:
    row.revert_requested_at = now
    row.executor_machine_id = None


async def revert(
    session: AsyncSession, principal: Principal, improvement_id: uuid.UUID, expected_version: int
) -> Improvement:
    """One person who may decide is enough, even for the studio: it only goes back
    to what was there. Never over a newer version."""
    row = await _lock_for_decision(
        session, principal, improvement_id, "revert", expected_version, REVERSIBLE_STATES
    )
    # Asked again once its request is open: another workstation then follows it.
    waiting = row.revert_pull_request_url is None and improvement_monitor.reverting(
        row, datetime.now(UTC)
    )
    if row.change is None or row.applied_at is None or waiting:
        _fail(
            status.HTTP_409_CONFLICT,
            "invalid_improvement_transition",
            state=row.state,
            action="revert",
        )
    change = _CHANGE.validate_python(row.change)
    row.decided_by_user_id = principal.user.id
    events: list[EventModel] = []
    if isinstance(change, DefinitionWrite | DefinitionRetirement):
        events = await improvement_apply.undo_definition(
            session, principal, row, change, automatic=False
        )
        _move(row, ImprovementState.REVERTED, "asked")
    else:
        _ask_revert(row, datetime.now(UTC))
        row.state_reason = "asked"
    return await _commit(session, principal, row, events)


# --- Studio managers --------------------------------------------------------------------


def _approvals_required(row: ImprovementModel) -> int:
    return 2 if len(row.managers_seen) >= 2 else 1


async def _managers(session: AsyncSession, studio_id: uuid.UUID) -> list[uuid.UUID]:
    return list(
        await session.scalars(
            select(StudioMembershipModel.user_id)
            .where(
                StudioMembershipModel.studio_id == studio_id,
                StudioMembershipModel.role.in_(STUDIO_MANAGER_ROLES),
            )
            .order_by(StudioMembershipModel.user_id)
        )
    )


async def _members(session: AsyncSession, studio_id: uuid.UUID) -> set[uuid.UUID]:
    return set(
        await session.scalars(
            select(StudioMembershipModel.user_id).where(
                StudioMembershipModel.studio_id == studio_id
            )
        )
    )


async def _studio_rows(
    session: AsyncSession, studio_id: uuid.UUID, states: Iterable[ImprovementState]
) -> list[ImprovementModel]:
    return list(
        await session.scalars(
            select(ImprovementModel)
            .options(defer(ImprovementModel.change))
            .where(
                ImprovementModel.studio_id == studio_id,
                ImprovementModel.scope == LibraryScope.STUDIO.value,
                ImprovementModel.state.in_(states),
            )
            .order_by(ImprovementModel.id)
            .with_for_update()
        )
    )


async def managers_changed(session: AsyncSession, studio_id: uuid.UUID) -> None:
    """Call in the transaction that grants a studio role. Demoting the other
    manager later then does not spare their approval (section 1)."""
    await session.flush()
    await _lock_members(session, studio_id, shared=False)
    managers = await _managers(session, studio_id)
    # An approved one may come back to `proposed`: it keeps counting.
    states = (*UNDECIDED_STATES, ImprovementState.APPROVED)
    for row in await _studio_rows(session, studio_id, states):
        row.managers_seen = sorted({*row.managers_seen, *managers})


async def member_left(session: AsyncSession, studio_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Call in the transaction that removes a member, once removed: their
    personal suggestions go with their access, and a studio suggestion that can
    no longer gather two approvals is refused, without being remembered."""
    await session.flush()
    await _lock_members(session, studio_id, shared=False)
    await session.execute(
        delete(ImprovementModel).where(
            ImprovementModel.studio_id == studio_id, ImprovementModel.owner_user_id == user_id
        )
    )
    members = await _members(session, studio_id)
    for row in await _studio_rows(session, studio_id, UNDECIDED_STATES):
        if _approvals_required(row) == 2 and len(members.intersection(row.managers_seen)) < 2:
            _move(row, ImprovementState.REFUSED, SECOND_MANAGER_LEFT)
            row.version += 1


# --- Retention ----------------------------------------------------------------------------


async def purge_details(
    session: AsyncSession, now: datetime | None = None, limit: int = 500
) -> int:
    """One batch of suggestions finished for 12 months: the change and the
    counters go, the summary and the refusal memory stay. The caller commits."""
    now = now or datetime.now(UTC)
    cutoff = now - DETAIL_RETENTION
    due = (
        select(ImprovementModel.id)
        .where(
            ImprovementModel.change.is_not(None),
            # Applied for that long: never measured.
            ImprovementModel.state.in_((*FINISHED_STATES, ImprovementState.APPLIED)),
            not_(improvement_monitor.is_reverting(now)),
            ImprovementModel.state_changed_at < cutoff,
        )
        .order_by(ImprovementModel.state_changed_at)
        .limit(limit)
        .with_for_update(skip_locked=True)
    )
    ids = list(await session.scalars(due))
    await session.execute(
        update(ImprovementModel)
        .where(ImprovementModel.id.in_(ids))
        .values(change=None, evidence=None, result=None)
    )
    return len(ids)
