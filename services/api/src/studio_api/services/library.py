from __future__ import annotations

import uuid
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import ColumnElement, Select, and_, exists, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from starlette.concurrency import run_in_threadpool
from studio_contracts.events import EventCreate, EventType
from studio_contracts.library import (
    BindingRelation,
    DependencyPin,
    DependencyUpdate,
    DependencyUpdates,
    LibraryKind,
    LibraryLockCreate,
    LibraryMergeApply,
    LibraryMergeChoice,
    LibraryMergeInputs,
    LibraryMergePreview,
    LibraryMergeResult,
    LibraryProjectLock,
    LibraryResolution,
    LibraryResourceCreate,
    LibraryScope,
    LibraryStatus,
    LibraryVersion,
    LibraryVersionBatchItem,
    LibraryVersionCreate,
    LibraryVersionRef,
    ResourceDependencyPin,
    VersionOrigin,
    binding_relation_for,
    binding_scope_allows,
    content_validation_errors,
    hook_validation_errors,
    workflow_validation_errors,
)
from studio_contracts.library_merge import (
    CONFLICT_END,
    CONFLICT_SEPARATOR,
    CONFLICT_START,
    MergeResult,
    merge_texts,
)

from studio_api.db.models.event import EventModel
from studio_api.db.models.library import (
    LibraryProjectLockModel,
    LibraryResourceLinkModel,
    LibraryResourceModel,
    LibraryResourceVersionModel,
)
from studio_api.db.models.project import ProjectModel
from studio_api.services import events as events_service
from studio_api.services.authz import (
    Principal,
    ProjectAction,
    StudioWide,
    ensure_can_write,
    ensure_optional_project_in_studio,
    ensure_project_access,
    ensure_project_in_studio,
    ensure_shared_access,
    forbidden,
    has_any_project,
    has_project_access,
    is_studio_manager,
    project_in_active_studio,
    project_visibility_clause,
    studio_clause,
)

_LIBRARY_EVENT_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "studio-os:library")


def _can_read(principal: Principal, resource: LibraryResourceModel) -> bool:
    """User definitions are owner-or-admin only (DEC-0063); Project ones
    follow their project, Studio ones need at least one project (DEC-0103
    §4/§11, composed by AND). Every level is additionally bounded by the
    active studio (DEC-0382). Platform ones are readable by everyone."""
    if resource.scope == LibraryScope.PLATFORM.value:
        return True
    if resource.studio_id != principal.studio_id:
        return False
    if resource.scope == "user":
        return is_studio_manager(principal) or resource.owner_user_id == principal.user.id
    if resource.project_id is not None:
        return has_project_access(principal, resource.project_id)
    return has_any_project(principal)


def _ensure_scope_access(
    principal: Principal, project_id: UUID | None, is_user_scope: bool, action: ProjectAction
) -> None:
    if is_user_scope:
        return
    if project_id is not None:
        ensure_project_access(principal, project_id, action)
    else:
        ensure_shared_access(principal, action)


def ensure_resource_scope(
    principal: Principal, resource: LibraryResourceModel, action: ProjectAction = "read"
) -> None:
    """Project level of a definition, checked before the User-scope 404
    masking (DEC-0103 §8): Project scope needs its project, Studio scope
    at least one project; User scope keeps its owner-or-admin rule.
    Platform definitions are read by everyone and written by no studio."""
    if resource.scope == LibraryScope.PLATFORM.value:
        if action != "read":
            raise _platform_read_only()
        return
    _ensure_scope_access(principal, resource.project_id, resource.scope == "user", action)


def _platform_read_only() -> HTTPException:
    return HTTPException(
        status.HTTP_403_FORBIDDEN,
        detail={
            "error_code": "forbidden",
            "resource": "library",
            "action": "write",
            "reason": "platform_read_only",
        },
    )


def _in_studio(principal: Principal) -> ColumnElement[bool]:
    """Rows of the active studio plus the shared platform catalog."""
    return or_(
        studio_clause(principal, LibraryResourceModel.studio_id),
        LibraryResourceModel.scope == LibraryScope.PLATFORM.value,
    )


def moved_since(
    principal: Principal,
    since: datetime,
    project_id: UUID | None,
    applied_id: UUID | None,
    applied_at: datetime | None,
) -> Select[tuple[UUID]]:
    """Definitions this person receives that moved since, drafts apart; of
    projects, only `project_id` when given. `applied_id` moved at `applied_at`."""
    row = LibraryResourceModel
    in_project = and_(
        row.scope == LibraryScope.PROJECT.value,
        row.project_id == project_id
        if project_id is not None
        else project_visibility_clause(principal, row.project_id),
    )
    moved = row.updated_at >= since
    if applied_id is not None and applied_at is not None:
        # Its `updated_at` is the start of the transaction that applied it.
        moved = or_(
            and_(row.id != applied_id, moved),
            and_(row.id == applied_id, row.updated_at > applied_at),
        )
    return select(row.id).where(
        _in_studio(principal),
        or_(
            row.scope.in_((LibraryScope.PLATFORM.value, LibraryScope.STUDIO.value)),
            and_(row.scope == LibraryScope.USER.value, row.owner_user_id == principal.user.id),
            in_project,
        ),
        row.status != LibraryStatus.DRAFT.value,
        moved,
    )


def _read_clause(principal: Principal) -> ColumnElement[bool] | None:
    """SQL twin of `_can_read`; `None` means no filter (admin)."""
    if is_studio_manager(principal):
        return None
    own = and_(
        LibraryResourceModel.scope == "user",
        LibraryResourceModel.owner_user_id == principal.user.id,
    )
    platform = LibraryResourceModel.scope == "platform"
    scope = principal.project_scope
    if isinstance(scope, StudioWide):
        return or_(own, LibraryResourceModel.scope != "user")
    if not scope:
        return or_(own, platform)
    return or_(
        own,
        platform,
        and_(LibraryResourceModel.scope == "project", LibraryResourceModel.project_id.in_(scope)),
        LibraryResourceModel.scope == "studio",
    )


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "library resource not found")


async def get_resource(
    session: AsyncSession, principal: Principal, resource_id: UUID
) -> LibraryResourceModel | None:
    """Returns `None` for a missing row and for a User-scope row the caller
    may not see — both map to 404 so no surface leaks another user's
    private existence (DEC-0063 precision 1). A definition of an
    inaccessible project answers 403 first (DEC-0103 §8)."""
    resource = await session.get(LibraryResourceModel, resource_id)
    if resource is None:
        return None
    if resource.studio_id not in (None, principal.studio_id):
        # Another studio's resource answers exactly like an unknown id.
        return None
    ensure_resource_scope(principal, resource)
    if not _can_read(principal, resource):
        return None
    await annotate_base_updates(session, [resource])
    return resource


async def find_readable_resource(
    session: AsyncSession, principal: Principal, resource_id: UUID
) -> LibraryResourceModel | None:
    """Resolution lookup: every unreadable row, whatever the reason, is
    masked as missing so resolution keeps its single public 404."""
    resource = await session.get(LibraryResourceModel, resource_id)
    if resource is None or not _can_read(principal, resource):
        return None
    return resource


async def annotate_base_updates(
    session: AsyncSession, resources: Sequence[LibraryResourceModel]
) -> None:
    """Fill the read-only base-update projection on User-scope overrides (P60).

    A stale base means the resource's *active* version derives from a common
    (Studio) version that is no longer that common's active version. Only
    rows the caller may already read are inspected, so the alert can never
    appear for another user's override. Read-only by construction: no version
    is created, no pointer moves, no content is copied.
    """
    overrides = [
        resource
        for resource in resources
        if resource.scope == LibraryScope.USER.value and resource.active_version > 0
    ]
    for resource in resources:
        resource.base_update_available = False
        resource.base_active_version = None
    if not overrides:
        return
    active_versions = {resource.id: resource.active_version for resource in overrides}
    stmt = select(
        LibraryResourceVersionModel.resource_id,
        LibraryResourceVersionModel.version,
        LibraryResourceVersionModel.derived_from_resource_id,
        LibraryResourceVersionModel.derived_from_version,
    ).where(
        LibraryResourceVersionModel.resource_id.in_(list(active_versions)),
        LibraryResourceVersionModel.derived_from_resource_id.is_not(None),
    )
    derived = {
        row.resource_id: row
        for row in (await session.execute(stmt)).all()
        if row.version == active_versions.get(row.resource_id)
    }
    if not derived:
        return
    base_ids = {row.derived_from_resource_id for row in derived.values()}
    base_rows = (
        await session.execute(
            select(LibraryResourceModel.id, LibraryResourceModel.active_version).where(
                LibraryResourceModel.id.in_(base_ids)
            )
        )
    ).all()
    base_active = {row.id: row.active_version for row in base_rows}
    by_id = {resource.id: resource for resource in overrides}
    for resource_id, row in derived.items():
        new_base = base_active.get(row.derived_from_resource_id)
        if new_base is None or new_base <= 0 or new_base == row.derived_from_version:
            continue
        by_id[resource_id].base_update_available = True
        by_id[resource_id].base_active_version = new_base


async def list_resources(
    session: AsyncSession,
    principal: Principal,
    kind: str | None = None,
    scope: str | None = None,
    project_id: UUID | None = None,
    limit: int = 100,
    offset: int = 0,
    *,
    own_user_only: bool = False,
    deleted: bool | None = False,
) -> list[LibraryResourceModel]:
    """Collection filters apply before exposure: another user's private rows
    are never counted, listed, or hinted at (DEC-0063 precision 1).
    `own_user_only` also leaves them out for an admin: listings that feed a
    resolution or a local projection, not an administrative view.
    `deleted`: `None` keeps the deleted ones, still `deprecated`, for a
    workstation, which only removes what the answer says is retired."""
    conditions = []
    if deleted is not None:
        conditions.append(LibraryResourceModel.deleted_at.is_not(None) == deleted)
    else:
        # Deleted, a studio definition no longer hides the platform one: told as
        # retired, it would take the file of the other away.
        wider = aliased(LibraryResourceModel)
        conditions.append(
            or_(
                LibraryResourceModel.deleted_at.is_(None),
                LibraryResourceModel.scope != LibraryScope.STUDIO.value,
                ~exists().where(
                    wider.scope == LibraryScope.PLATFORM.value,
                    wider.status == LibraryStatus.ACTIVE.value,
                    wider.kind == LibraryResourceModel.kind,
                    wider.stable_key == LibraryResourceModel.stable_key,
                ),
            )
        )
    if kind is not None:
        conditions.append(LibraryResourceModel.kind == kind)
    if scope is not None:
        conditions.append(LibraryResourceModel.scope == scope)
    if project_id is not None:
        await ensure_project_in_studio(session, principal, project_id)
        conditions.append(LibraryResourceModel.project_id == project_id)
    conditions.append(_in_studio(principal))
    if (visible := _read_clause(principal)) is not None:
        conditions.append(visible)
    if own_user_only:
        conditions.append(
            or_(
                LibraryResourceModel.scope != "user",
                LibraryResourceModel.owner_user_id == principal.user.id,
            )
        )
    stmt = (
        select(LibraryResourceModel)
        .order_by(LibraryResourceModel.created_at.asc())
        .limit(limit)
        .offset(offset)
    )
    if conditions:
        stmt = stmt.where(and_(*conditions))
    result = await session.execute(stmt)
    resources = list(result.scalars().all())
    await annotate_base_updates(session, resources)
    return resources


async def _resolve_pin(
    session: AsyncSession,
    principal: Principal | None,
    source: LibraryResourceModel,
    pin: DependencyPin,
) -> LibraryResourceModel:
    """A pin names `(kind, stable_key)`; it must resolve to exactly one
    resource visible to the caller, otherwise the dependency is ambiguous
    (409) or unknown (404, same shape as missing — never a leak). By key,
    only the user rows of the source's owner (or the caller, for a shared
    source) compete; a pin by id names its row. A studio's own row wins over
    the platform one of the same key; a platform source (or the operator,
    `principal is None`) only ever binds platform rows."""
    stmt = select(LibraryResourceModel).where(
        LibraryResourceModel.scope == LibraryScope.PLATFORM.value
        if principal is None
        else _in_studio(principal),
        LibraryResourceModel.kind == pin.kind.value,
        LibraryResourceModel.stable_key == pin.stable_key,
    )
    if isinstance(pin, ResourceDependencyPin):
        stmt = stmt.where(LibraryResourceModel.id == pin.resource_id)
    else:  # deleted, it gave its place back
        stmt = stmt.where(LibraryResourceModel.deleted_at.is_(None))
    if not isinstance(pin, ResourceDependencyPin) and principal is not None:
        owner_id = source.owner_user_id if source.scope == "user" else principal.user.id
        stmt = stmt.where(
            or_(
                LibraryResourceModel.scope != "user",
                LibraryResourceModel.owner_user_id == owner_id,
            )
        )
    rows = (await session.execute(stmt)).scalars().all()
    candidates = [r for r in rows if principal is None or _can_read(principal, r)]
    platform = LibraryScope.PLATFORM.value
    if not isinstance(pin, ResourceDependencyPin) and any(r.scope == platform for r in candidates):
        # Against a platform row of the same key, only a row the source may
        # actually depend on can override it: never a private one of a shared
        # source, never another project's.
        candidates = [
            r
            for r in candidates
            if r.scope == platform
            or (
                (r.scope != "project" or r.project_id == source.project_id)
                and binding_scope_allows(
                    LibraryScope(source.scope),
                    source.owner_user_id,
                    LibraryScope(r.scope),
                    r.owner_user_id,
                )
            )
        ]
    local = [r for r in candidates if r.scope != LibraryScope.PLATFORM.value]
    if local and len(local) < len(candidates):
        # A never-activated draft lacking the pinned version does not capture
        # a pin that the platform definition can honour.
        usable = [
            r
            for r in local
            if r.active_version > 0 or await _version_row(session, r.id, pin.version) is not None
        ]
        candidates = usable or [r for r in candidates if r not in local]
    if not candidates:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            detail={"error_code": "pin_not_found", "stable_key": pin.stable_key},
        )
    if len(candidates) > 1:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"error_code": "pin_ambiguous", "stable_key": pin.stable_key},
        )
    return candidates[0]


async def check_proposed_pins(
    session: AsyncSession,
    principal: Principal,
    source: LibraryResourceModel,
    pins: Sequence[DependencyPin],
) -> None:
    """Dependencies of a version that is only proposed: `source` is a row that
    is never stored, it carries the scope. Same refusals as a real creation."""
    for pin in pins:
        target = await _resolve_pin(session, principal, source, pin)
        if await _version_row(session, target.id, pin.version) is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND,
                detail={"error_code": "pin_version_not_found", "stable_key": pin.stable_key},
            )
        if binding_relation_for(LibraryKind(source.kind), LibraryKind(target.kind)) is None:
            raise _invalid_binding("forbidden_kind_pair")
        if not binding_scope_allows(
            LibraryScope(source.scope),
            source.owner_user_id,
            LibraryScope(target.scope),
            target.owner_user_id,
        ):
            raise _invalid_binding("forbidden_scope")


async def _version_row(
    session: AsyncSession, resource_id: UUID, version: int
) -> LibraryResourceVersionModel | None:
    stmt = select(LibraryResourceVersionModel).where(
        LibraryResourceVersionModel.resource_id == resource_id,
        LibraryResourceVersionModel.version == version,
    )
    return (await session.execute(stmt)).scalar_one_or_none()


async def get_version(
    session: AsyncSession, resource_id: UUID, version: int
) -> LibraryResourceVersionModel | None:
    """Public single-version read for consumers that already hold a resolved
    `(resource_id, version)` (e.g. project context selection) and must not
    load every version of the resource."""
    return await _version_row(session, resource_id, version)


@dataclass(frozen=True)
class _MergeSources:
    override: LibraryResourceModel
    ours: LibraryResourceVersionModel
    common: LibraryResourceModel
    base_text: str
    our_text: str
    their_text: str


async def _merge_sources(
    session: AsyncSession, principal: Principal, resource_id: UUID
) -> _MergeSources:
    override = await find_readable_resource(session, principal, resource_id)
    if (
        override is None
        or override.scope != LibraryScope.USER.value
        or override.owner_user_id != principal.user.id
        or override.status != LibraryStatus.ACTIVE.value
    ):
        raise _not_found()
    ours = await get_version(session, override.id, override.active_version)
    if ours is None or ours.derived_from_resource_id is None or ours.derived_from_version is None:
        raise _not_found()
    common = await find_readable_resource(session, principal, ours.derived_from_resource_id)
    if (
        common is None
        or common.status != LibraryStatus.ACTIVE.value
        or common.active_version == ours.derived_from_version
    ):
        raise _not_found()
    base = await get_version(session, common.id, ours.derived_from_version)
    theirs = await get_version(session, common.id, common.active_version)
    if base is None or theirs is None:
        raise _not_found()
    base_text, our_text, their_text = (
        version.content.get("text") for version in (base, ours, theirs)
    )
    if not (
        isinstance(base_text, str) and isinstance(our_text, str) and isinstance(their_text, str)
    ):
        raise _not_found()
    return _MergeSources(override, ours, common, base_text, our_text, their_text)


async def _merge(sources: _MergeSources) -> MergeResult:
    texts = (sources.base_text, sources.our_text, sources.their_text)
    if any(text.count("\n") + text.count("\r") - text.count("\r\n") > 1_000 for text in texts):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"error_code": "merge_preview_too_many_lines"},
        )
    return await run_in_threadpool(merge_texts, *texts)


async def preview_merge(
    session: AsyncSession, principal: Principal, resource_id: UUID
) -> LibraryMergePreview:
    sources = await _merge_sources(session, principal, resource_id)
    result = await _merge(sources)
    return LibraryMergePreview(
        inputs=LibraryMergeInputs(
            base=sources.base_text, ours=sources.our_text, theirs=sources.their_text
        ),
        result=LibraryMergeResult.model_validate(asdict(result)),
    )


def _has_conflict_marker(text: str) -> bool:
    markers = (CONFLICT_START, CONFLICT_SEPARATOR, CONFLICT_END)
    return any(line.startswith(markers) for line in text.splitlines())


async def apply_merge(
    session: AsyncSession, principal: Principal, resource_id: UUID, data: LibraryMergeApply
) -> LibraryResourceModel:
    """Keep the override, merge it with the moved common, or revert to the
    common. Nothing is written while a merge conflict is unresolved; the
    previous override version stays in history and can be reactivated."""
    sources = await _merge_sources(session, principal, resource_id)
    common = sources.common
    authorize_mutation(principal, sources.override)
    override = (
        await session.execute(
            select(LibraryResourceModel)
            .where(LibraryResourceModel.id == sources.override.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    if override.version != data.expected_resource_version:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"error_code": "version_conflict", "server_version": override.version},
        )
    if common.active_version != data.base_active_version:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"error_code": "base_moved", "base_active_version": common.active_version},
        )
    if data.choice == LibraryMergeChoice.REVERT_TO_COMMON:
        return await deprecate_resource(session, principal, override, override.version)
    if data.choice == LibraryMergeChoice.KEEP_OVERRIDE:
        text = sources.our_text
    elif data.content is not None:
        if _has_conflict_marker(data.content):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail={"error_code": "unresolved_merge_conflict"},
            )
        text = data.content
    else:
        result = await _merge(sources)
        if result.conflicts:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                detail={"error_code": "merge_conflict", "conflicts": len(result.conflicts)},
            )
        text = result.content
    ours = await version_detail(session, sources.ours)
    max_version = (
        await session.execute(
            select(func.max(LibraryResourceVersionModel.version)).where(
                LibraryResourceVersionModel.resource_id == override.id
            )
        )
    ).scalar_one()
    next_version = int(max_version or 0) + 1
    try:
        await _create_version_row(
            session,
            principal,
            override,
            next_version,
            ours.title,
            ours.description,
            {**ours.content, "text": text},
            ours.dependencies,
            LibraryVersionRef(resource_id=common.id, version=common.active_version),
        )
    except HTTPException:
        await session.rollback()
        raise
    override.active_version = next_version
    override.status = LibraryStatus.ACTIVE.value
    override.version += 1
    await session.commit()
    await session.refresh(override)
    await _emit_library_event(
        session,
        principal,
        EventType.LIBRARY_VERSION_CREATED,
        override,
        f"v{next_version}",
        {"version": next_version},
    )
    await _emit_library_event(
        session,
        principal,
        EventType.LIBRARY_VERSION_ACTIVATED,
        override,
        f"v{next_version}",
        {"version": next_version},
        occurrence=override.version,
    )
    await annotate_base_updates(session, [override])
    return override


def _invalid_binding(reason: str) -> HTTPException:
    """422 for a structurally invalid Library Binding (P5/DEC-0067).

    Only ever raised after the pin resolved to an existing, visible target
    at an existing version — so it never leaks another user's private
    existence (that stays 404 `pin_not_found`)."""
    return HTTPException(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail={"error_code": "invalid_binding", "reason": reason},
    )


async def _check_derived_from(
    session: AsyncSession,
    principal: Principal,
    resource: LibraryResourceModel,
    ref: LibraryVersionRef,
) -> None:
    """Only a user version derives, from an existing common (studio or platform) version
    of the same `(kind, stable_key)` (P50a/D1)."""
    source = await session.get(LibraryResourceModel, ref.resource_id)
    if (
        source is None
        or not _can_read(principal, source)
        or await _version_row(session, source.id, ref.version) is None
    ):
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, detail={"error_code": "derived_from_not_found"}
        )
    reason = (
        "not_user_scope"
        if resource.scope != "user"
        else "not_common_scope"
        if source.scope not in ("studio", "platform")
        else "key_mismatch"
        if (source.kind, source.stable_key) != (resource.kind, resource.stable_key)
        else None
    )
    if reason is not None:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"error_code": "invalid_derived_from", "reason": reason},
        )


async def _create_version_row(
    session: AsyncSession,
    principal: Principal | None,
    resource: LibraryResourceModel,
    version: int,
    title: str,
    description: str | None,
    content: dict[str, Any],
    dependencies: Sequence[DependencyPin],
    derived_from: LibraryVersionRef | None = None,
) -> LibraryResourceVersionModel:
    # P3/DEC-0066: per-kind semantic validation, applied identically to the
    # initial version and every later one. Both callers (`create_resource`,
    # `create_resource_version`) enforce scope/ownership gates before reaching
    # this point, so a 422 here only ever describes the caller's own payload
    # — validation is never an oracle over invisible resources.
    content_errors = content_validation_errors(LibraryKind(resource.kind), dict(content))
    if content_errors:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"error_code": "invalid_content", "details": content_errors},
        )
    # P11/DEC-0075: static workflow-definition validation, on the submitted
    # content and dependency list only (duplicate participants, unknown/cyclic
    # dependencies, participant agent agreement, static dataflow references).
    # Purely structural, so it runs before any pin lookup and is never an
    # existence oracle; a workflow version is stored only when it is coherent.
    if LibraryKind(resource.kind) == LibraryKind.WORKFLOW:
        workflow_errors = workflow_validation_errors(dict(content), dependencies)
        if workflow_errors:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail={"error_code": "invalid_workflow", **workflow_errors[0]},
            )
    if LibraryKind(resource.kind) == LibraryKind.HOOK:
        hook_errors = hook_validation_errors(dict(content))
        if hook_errors:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail={"error_code": "invalid_hook", **hook_errors[0]},
            )
    if derived_from is not None and principal is not None:
        await _check_derived_from(session, principal, resource, derived_from)
    version_row = LibraryResourceVersionModel(
        resource_id=resource.id,
        version=version,
        title=title,
        description=description,
        content=dict(content),
        created_by_user_id=principal.user.id if principal else None,
        derived_from_resource_id=derived_from.resource_id if derived_from else None,
        derived_from_version=derived_from.version if derived_from else None,
    )
    session.add(version_row)
    await session.flush()
    # P5/DEC-0067: Library Binding validation, after existence/visibility
    # gates (404/409 above) so a 422 only ever describes visible resources.
    source_kind = LibraryKind(resource.kind)
    seen_targets: set[UUID] = set()
    model_profile_count = 0
    for pin in dependencies:
        target = await _resolve_pin(
            session,
            None if resource.scope == LibraryScope.PLATFORM.value else principal,
            resource,
            pin,
        )
        target_version = await _version_row(session, target.id, pin.version)
        if target_version is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND,
                detail={"error_code": "pin_version_not_found", "stable_key": pin.stable_key},
            )
        expected = binding_relation_for(source_kind, LibraryKind(target.kind))
        if expected is None:
            raise _invalid_binding("forbidden_kind_pair")
        if pin.relation is not None and pin.relation != expected:
            raise _invalid_binding("relation_mismatch")
        if expected == BindingRelation.REQUIRES_MODEL_PROFILE:
            model_profile_count += 1
            if model_profile_count > 1:
                raise _invalid_binding("too_many_model_profiles")
        if target.id in seen_targets:
            raise _invalid_binding("duplicate_binding")
        seen_targets.add(target.id)
        if not binding_scope_allows(
            LibraryScope(resource.scope),
            resource.owner_user_id,
            LibraryScope(target.scope),
            target.owner_user_id,
        ):
            raise _invalid_binding("forbidden_scope")
        session.add(
            LibraryResourceLinkModel(
                from_version_id=version_row.id,
                to_resource_id=target.id,
                to_version=pin.version,
                relation=expected.value,
            )
        )
    return version_row


def _library_event(
    principal: Principal,
    event_type: EventType,
    resource: LibraryResourceModel,
    ref: str,
    extra: dict[str, object] | None = None,
    occurrence: int | None = None,
) -> EventCreate | None:
    """Server-internal traceability (contract v2): a project resource emits
    to its project (`project_id` set); a Studio resource, shared by every
    project, emits ONE project-less event (`project_id=None`, visible to
    every authenticated principal); User resources stay private and emit
    nothing, auditable through the immutable version rows.

    `ref` makes the deterministic `event_id` unique per action: a
    release/re-lock cycle on the same `(resource, version)` must emit again,
    never be swallowed by `create_event`'s get-or-create. A state that can
    flip back (activate v2, v1, v2 again; deprecate, reactivate, deprecate)
    passes `occurrence`, the resource's optimistic `version` after the
    transition, so each transition keeps a distinct, replay-stable id."""
    identity = f"{resource.id}:{event_type.value}:{ref}"
    if occurrence is not None:
        identity = f"{identity}:{occurrence}"
    if resource.project_id is not None:
        project_id: UUID | None = resource.project_id
    elif resource.scope == LibraryScope.STUDIO.value:
        project_id = None
    elif resource.scope == LibraryScope.PLATFORM.value and extra and "project_id" in extra:
        # A platform lock is the project's own configuration: traced there.
        project_id = UUID(str(extra["project_id"]))
    else:
        return None
    return EventCreate(
        event_id=uuid.uuid5(_LIBRARY_EVENT_NAMESPACE, identity),
        event_type=event_type,
        project_id=project_id,
        task_id=None,
        machine_id=principal.machine.id,
        actor_type="user",
        actor_id=principal.user.id,
        client_timestamp=datetime.now(UTC),
        payload={
            "resource_id": str(resource.id),
            "kind": resource.kind,
            "stable_key": resource.stable_key,
            "scope": resource.scope,
            "ref": ref,
            **(extra or {}),
        },
        schema_version=2 if project_id is None else 1,
    )


async def _emit_library_event(
    session: AsyncSession,
    principal: Principal,
    event_type: EventType,
    resource: LibraryResourceModel,
    ref: str,
    extra: dict[str, object] | None = None,
    occurrence: int | None = None,
) -> None:
    event = _library_event(principal, event_type, resource, ref, extra, occurrence)
    if event is not None:
        await events_service.create_event(session, event)


def authorize_write(principal: Principal, resource: LibraryResourceModel) -> None:
    """Project then role check of a definition mutation, run ahead of the
    idempotency replay short-circuit (DEC-0036, DEC-0103 §12). Another
    studio's resource is unknown here (404), a platform one is read-only."""
    if resource.studio_id not in (None, principal.studio_id):
        raise _not_found()
    ensure_resource_scope(principal, resource, "write")
    ensure_can_write(principal, "library")
    if resource.scope == "studio":
        _ensure_studio_admin(principal)


def _ensure_studio_admin(principal: Principal) -> None:
    """Studio scope is shared by every project: only an admin mutates it
    (P70a, DEC D3); a developer keeps Project and User scope."""
    if not is_studio_manager(principal):
        raise forbidden("library", "provision")


def authorize_create(principal: Principal, scope: str, project_id: UUID | None) -> None:
    """Project (or shared-data) then role check of a definition creation,
    run ahead of the idempotency replay short-circuit."""
    if scope == LibraryScope.PLATFORM.value:
        raise _platform_read_only()
    _ensure_scope_access(principal, project_id, scope == "user", "write")
    if scope == "studio":
        _ensure_studio_admin(principal)
    else:
        ensure_can_write(principal, "library")


def authorize_mutation(principal: Principal, resource: LibraryResourceModel) -> None:
    """Write gate of an existing definition (P70b, DEC-0063 amende).

    Project scope belongs to the project, not to whichever member created the
    row: any member in a write role (`developer`/`agent`) may version,
    activate and deprecate a definition another member owns. User scope stays
    owner-or-admin (the row is private, DEC-0063) and Studio scope stays
    admin-only (P70a)."""
    authorize_write(principal, resource)
    if resource.scope != "user" or is_studio_manager(principal):
        return
    if resource.owner_user_id != principal.user.id:
        raise forbidden("library", "write")


async def create_resource(
    session: AsyncSession, principal: Principal, data: LibraryResourceCreate
) -> tuple[LibraryResourceModel, LibraryResourceVersionModel]:
    """Creates the resource row plus draft version 1 (which never activates
    itself — DEC-0064 precision 3)."""
    authorize_create(principal, data.scope.value, data.project_id)
    await ensure_optional_project_in_studio(session, principal, data.project_id, "write")
    owner_id: UUID | None = None
    project_id: UUID | None = None
    if data.scope.value == "studio":
        _ensure_studio_admin(principal)
        if data.project_id is not None:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail={"error_code": "invalid_scope_context"},
            )
    elif data.scope.value == "project":
        ensure_can_write(principal, "library")
        if data.project_id is None:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail={"error_code": "invalid_scope_context"},
            )
        if not await project_in_active_studio(session, principal, data.project_id):
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, detail={"error_code": "project_not_found"}
            )
        project_id = data.project_id
    else:
        ensure_can_write(principal, "library")
        if data.project_id is not None:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail={"error_code": "invalid_scope_context"},
            )
    # The creator owns the row in every scope (DEC-0063): for User scope it
    # also gates reads, for Studio/Project scopes it gates mutations while
    # reads stay shared.
    owner_id = principal.user.id

    resource = LibraryResourceModel(
        studio_id=principal.studio_id,
        kind=data.kind.value,
        stable_key=data.stable_key,
        scope=data.scope.value,
        status="draft",
        active_version=0,
        owner_user_id=owner_id,
        project_id=project_id,
        created_by_user_id=principal.user.id,
    )
    session.add(resource)
    try:
        await session.flush()
    except IntegrityError as exc:
        await session.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT, detail={"error_code": "duplicate_stable_key"}
        ) from exc
    try:
        version_row = await _create_version_row(
            session,
            principal,
            resource,
            1,
            data.title,
            data.description,
            data.content,
            data.dependencies,
            data.derived_from,
        )
    except HTTPException:
        # Atomicity (P5/DEC-0067): a rejected pin/binding must leave neither
        # a partial version row nor partial links behind, whatever the
        # caller's session lifecycle is.
        await session.rollback()
        raise
    await session.commit()
    await session.refresh(resource)
    await _emit_library_event(
        session,
        principal,
        EventType.LIBRARY_VERSION_CREATED,
        resource,
        "v1",
        {"version": 1},
    )
    return resource, version_row


async def publish_platform_resource(
    session: AsyncSession,
    *,
    kind: LibraryKind,
    stable_key: str,
    title: str,
    content: dict[str, Any],
    description: str | None = None,
    dependencies: Sequence[DependencyPin] = (),
    actor_user_id: UUID | None = None,
) -> tuple[LibraryResourceModel, int]:
    """Operator-only (seed tooling, never routed): create or update the platform
    definition `(kind, stable_key)` and activate it (DEC-0517). Dependencies
    must name platform definitions already published. Identical input is a
    no-op; a change adds one immutable version. Commits, and returns the
    resource with its active version number. No event: the row has no studio."""
    resource = (
        await session.execute(
            select(LibraryResourceModel)
            .where(
                LibraryResourceModel.scope == LibraryScope.PLATFORM.value,
                LibraryResourceModel.kind == kind.value,
                LibraryResourceModel.stable_key == stable_key,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if resource is None:
        resource = LibraryResourceModel(
            studio_id=None,
            kind=kind.value,
            stable_key=stable_key,
            scope=LibraryScope.PLATFORM.value,
            status=LibraryStatus.DRAFT.value,
            active_version=0,
            created_by_user_id=actor_user_id,
        )
        session.add(resource)
        await session.flush()
    elif resource.status == LibraryStatus.ACTIVE.value:
        current = await _version_row(session, resource.id, resource.active_version)
        if current is not None:
            detail = await version_detail(session, current)
            if (detail.title, detail.description, detail.content) == (
                title,
                description,
                content,
            ) and sorted(
                (p.kind, p.stable_key, p.version, p.relation) for p in detail.dependencies
            ) == sorted(
                (p.kind, p.stable_key, p.version, p.relation or binding_relation_for(kind, p.kind))
                for p in dependencies
            ):
                number = resource.active_version
                await session.commit()
                return resource, number
    max_version = await session.scalar(
        select(func.max(LibraryResourceVersionModel.version)).where(
            LibraryResourceVersionModel.resource_id == resource.id
        )
    )
    number = int(max_version or 0) + 1
    try:
        row = await _create_version_row(
            session, None, resource, number, title, description, content, dependencies
        )
    except HTTPException:
        await session.rollback()
        raise
    row.created_by_user_id = actor_user_id
    resource.active_version = number
    resource.status = LibraryStatus.ACTIVE.value
    resource.version += 1
    await session.commit()
    await session.refresh(resource)
    return resource, number


async def create_resource_version(
    session: AsyncSession,
    principal: Principal,
    resource: LibraryResourceModel,
    data: LibraryVersionCreate,
) -> LibraryResourceVersionModel:
    """Adds draft version N+1. The resource row is locked (`FOR UPDATE`) so
    two concurrent creators serialize instead of colliding on the
    `(resource_id, version)` unique constraint."""
    authorize_mutation(principal, resource)
    locked = (
        await session.execute(
            select(LibraryResourceModel)
            .where(LibraryResourceModel.id == resource.id)
            .with_for_update()
        )
    ).scalar_one()
    max_version = (
        await session.execute(
            select(func.max(LibraryResourceVersionModel.version)).where(
                LibraryResourceVersionModel.resource_id == locked.id
            )
        )
    ).scalar_one()
    next_version = int(max_version or 0) + 1
    try:
        version_row = await _create_version_row(
            session,
            principal,
            locked,
            next_version,
            data.title,
            data.description,
            data.content,
            data.dependencies,
            data.derived_from,
        )
    except HTTPException:
        # Same atomicity as `create_resource`: no partial version/links.
        await session.rollback()
        raise
    locked.version += 1
    await session.commit()
    await session.refresh(version_row)
    await _emit_library_event(
        session,
        principal,
        EventType.LIBRARY_VERSION_CREATED,
        locked,
        f"v{next_version}",
        {"version": next_version},
    )
    return version_row


async def activate_resource_version(
    session: AsyncSession,
    principal: Principal,
    resource: LibraryResourceModel,
    version: int,
    expected_resource_version: int,
) -> LibraryResourceModel:
    """Explicit activation (DEC-0064 precision 3). Reactivating the already
    active version is a successful no-op."""
    authorize_mutation(principal, resource)
    await session.refresh(resource, with_for_update=True)  # a suggestion may apply meanwhile
    if resource.version != expected_resource_version:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"error_code": "version_conflict", "server_version": resource.version},
        )
    if await _version_row(session, resource.id, version) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail={"error_code": "version_not_found"})
    if resource.active_version != version or resource.status != "active":
        resource.active_version = version
        resource.status = "active"
        resource.deleted_at = None
        resource.version += 1
        await session.commit()
        await session.refresh(resource)
        await _emit_library_event(
            session,
            principal,
            EventType.LIBRARY_VERSION_ACTIVATED,
            resource,
            f"v{version}",
            {"version": version},
            occurrence=resource.version,
        )
    await annotate_base_updates(session, [resource])
    return resource


async def deprecate_resource(
    session: AsyncSession,
    principal: Principal,
    resource: LibraryResourceModel,
    expected_resource_version: int,
) -> LibraryResourceModel:
    """Deprecation replaces deletion: the row and its history stay, only the
    status flips. Already deprecated is a successful no-op."""
    authorize_mutation(principal, resource)
    await session.refresh(resource, with_for_update=True)
    if resource.version != expected_resource_version:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"error_code": "version_conflict", "server_version": resource.version},
        )
    if resource.status != "deprecated":
        resource.status = "deprecated"
        resource.version += 1
        await session.commit()
        await session.refresh(resource)
        await _emit_library_event(
            session,
            principal,
            EventType.LIBRARY_RESOURCE_DEPRECATED,
            resource,
            f"v{resource.active_version}",
            {"version": resource.active_version},
            occurrence=resource.version,
        )
    await annotate_base_updates(session, [resource])
    return resource


async def lock_definition(
    session: AsyncSession,
    *,
    studio_id: UUID,
    kind: LibraryKind,
    stable_key: str,
    scope: LibraryScope,
    owner_user_id: UUID | None,
    project_id: UUID | None,
) -> LibraryResourceModel | None:
    """The definition a validated suggestion changes, locked until the commit."""
    conditions = [
        LibraryResourceModel.studio_id == studio_id,
        LibraryResourceModel.kind == kind.value,
        LibraryResourceModel.stable_key == stable_key,
        LibraryResourceModel.scope == scope.value,
        LibraryResourceModel.project_id.is_not_distinct_from(project_id),
    ]
    if scope is LibraryScope.USER:
        conditions.append(LibraryResourceModel.owner_user_id == owner_user_id)
    row: LibraryResourceModel | None = await session.scalar(
        select(LibraryResourceModel)
        .where(*conditions)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    return row


async def _stage(session: AsyncSession, event: EventCreate | None) -> list[EventModel]:
    return [] if event is None else [await events_service.stage_event(session, event)]


async def stage_version(
    session: AsyncSession,
    principal: Principal,
    resource: LibraryResourceModel,
    *,
    title: str,
    description: str | None,
    content: dict[str, Any],
    dependencies: Sequence[DependencyPin],
) -> list[EventModel]:
    """Create the next version and activate it, in the caller's transaction: both
    or nothing. `resource` is locked, or new (`active_version == 0`). The caller
    commits, then publishes the returned events."""
    authorize_mutation(principal, resource)
    last = await session.scalar(
        select(func.max(LibraryResourceVersionModel.version)).where(
            LibraryResourceVersionModel.resource_id == resource.id
        )
    )
    # A personal override keeps its base, so its updates are still announced.
    current = await _version_row(session, resource.id, resource.active_version)
    derived_from = (
        LibraryVersionRef(
            resource_id=current.derived_from_resource_id, version=current.derived_from_version
        )
        if current and current.derived_from_resource_id and current.derived_from_version
        else None
    )
    number = int(last or 0) + 1
    await _create_version_row(
        session,
        principal,
        resource,
        number,
        title,
        description,
        content,
        dependencies,
        derived_from,
    )
    resource.active_version = number
    resource.status = LibraryStatus.ACTIVE.value
    resource.deleted_at = None
    resource.version += 1
    await session.flush()
    ref, extra = f"v{number}", {"version": number}
    created = _library_event(
        principal, EventType.LIBRARY_VERSION_CREATED, resource, ref, dict(extra)
    )
    activated = _library_event(
        principal,
        EventType.LIBRARY_VERSION_ACTIVATED,
        resource,
        ref,
        dict(extra),
        occurrence=resource.version,
    )
    return await _stage(session, created) + await _stage(session, activated)


async def stage_retirement(
    session: AsyncSession, principal: Principal, resource: LibraryResourceModel, *, delete: bool
) -> list[EventModel]:
    """Deprecate, and hide from the lists when `delete`: the history stays and
    activating a version restores it. Same transaction rules as `stage_version`."""
    authorize_mutation(principal, resource)
    resource.status = LibraryStatus.DEPRECATED.value
    if delete:
        resource.deleted_at = datetime.now(UTC)
    resource.version += 1
    await session.flush()
    return await _stage(
        session,
        _library_event(
            principal,
            EventType.LIBRARY_RESOURCE_DEPRECATED,
            resource,
            f"v{resource.active_version}",
            {"version": resource.active_version},
            occurrence=resource.version,
        ),
    )


async def stage_return(
    session: AsyncSession,
    principal: Principal,
    resource: LibraryResourceModel,
    version: int | None,
    *,
    improvement_id: UUID,
    automatic: bool,
) -> list[EventModel]:
    """Way back of a suggestion: activate `version` again, or delete what it had
    created (`None`), which gives its place back to what it hid. Same transaction
    rules as `stage_version`. No role is read here: the caller decided it
    (docs/IMPROVEMENT_CONTRACT.md, section 7)."""
    if version is None:
        resource.status = LibraryStatus.DEPRECATED.value
        resource.deleted_at = datetime.now(UTC)
        event_type = EventType.LIBRARY_RESOURCE_DEPRECATED
    else:
        resource.active_version = version
        resource.status = LibraryStatus.ACTIVE.value
        resource.deleted_at = None
        event_type = EventType.LIBRARY_VERSION_ACTIVATED
    resource.version += 1
    await session.flush()
    number = resource.active_version
    event = _library_event(
        principal,
        event_type,
        resource,
        f"v{number}",
        {"version": number, "reverted_improvement_id": str(improvement_id)},
        occurrence=resource.version,
    )
    if event is not None and automatic:  # nobody asked: no person is named
        event = event.model_copy(
            update={"actor_type": "system", "actor_id": improvement_id, "machine_id": None}
        )
    return await _stage(session, event)


async def preview_dependency_updates(
    session: AsyncSession,
    principal: Principal,
    resource_id: UUID,
    version: int,
    *,
    limit: int = 20,
    offset: int = 0,
) -> DependencyUpdates:
    if not 1 <= limit <= 100 or offset < 0:
        raise HTTPException(422, detail={"error_code": "invalid_argument"})
    resource = await get_resource(session, principal, resource_id)
    if resource is None:
        raise HTTPException(404, detail={"error_code": "resource_not_found"})
    source = await _version_row(session, resource.id, version)
    if source is None:
        raise HTTPException(404, detail={"error_code": "version_not_found"})
    total = (
        await session.execute(
            select(func.count())
            .select_from(LibraryResourceLinkModel)
            .where(LibraryResourceLinkModel.from_version_id == source.id)
        )
    ).scalar_one()
    links = (
        (
            await session.execute(
                select(LibraryResourceLinkModel)
                .where(LibraryResourceLinkModel.from_version_id == source.id)
                .order_by(LibraryResourceLinkModel.to_resource_id)
                .offset(offset)
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )
    items = []
    for link in links:
        target = await session.get(LibraryResourceModel, link.to_resource_id)
        if target is None or not _can_read(principal, target):
            raise HTTPException(404, detail={"error_code": "pin_not_found"})
        deprecated = target.status == LibraryStatus.DEPRECATED.value
        available = not deprecated and target.active_version > link.to_version
        items.append(
            DependencyUpdate(
                resource_id=target.id,
                scope=LibraryScope(target.scope),
                pinned_version=link.to_version,
                active_version=target.active_version,
                deprecated=deprecated,
                update_available=available,
                suggested_pin=ResourceDependencyPin(
                    resource_id=target.id,
                    kind=LibraryKind(target.kind),
                    stable_key=target.stable_key,
                    version=target.active_version if available else link.to_version,
                    relation=BindingRelation(link.relation),
                ),
            )
        )
    return DependencyUpdates(
        resource_id=resource.id,
        version=version,
        items=items,
        offset=offset,
        additional_available=max(0, total - offset - len(items)),
    )


async def list_versions(
    session: AsyncSession, resource_id: UUID
) -> list[LibraryResourceVersionModel]:
    stmt = (
        select(LibraryResourceVersionModel)
        .where(LibraryResourceVersionModel.resource_id == resource_id)
        .order_by(LibraryResourceVersionModel.version.asc())
    )
    return list((await session.execute(stmt)).scalars().all())


async def batch_get_versions(
    session: AsyncSession, principal: Principal, refs: Sequence[LibraryVersionRef]
) -> list[LibraryVersionBatchItem]:
    """Exact versions: one resource query, one version query, then one detail
    per resolved row (<= 500), answered in request order (each distinct pair
    is resolved once). A project
    the caller cannot read fails the whole batch (403, as `get_resource`);
    absent, other users' User-scope and absent-version rows are all
    `not_found`."""
    wanted = list(dict.fromkeys((ref.resource_id, ref.version) for ref in refs))
    resource_ids = {resource_id for resource_id, _ in wanted}
    resources = {
        row.id: row
        for row in (
            await session.execute(
                select(LibraryResourceModel).where(LibraryResourceModel.id.in_(resource_ids))
            )
        )
        .scalars()
        .all()
    }
    for resource in resources.values():
        if resource.studio_id in (None, principal.studio_id):
            ensure_resource_scope(principal, resource)
    readable = {rid for rid, resource in resources.items() if _can_read(principal, resource)}
    rows = {
        (row.resource_id, row.version): row
        for row in (
            await session.execute(
                select(LibraryResourceVersionModel).where(
                    LibraryResourceVersionModel.resource_id.in_(readable)
                )
            )
        )
        .scalars()
        .all()
    }
    resolved: dict[tuple[UUID, int], LibraryVersionBatchItem] = {}
    for resource_id, version in wanted:
        row = rows.get((resource_id, version))
        resolved[(resource_id, version)] = LibraryVersionBatchItem(
            resource_id=resource_id,
            version=version,
            status="ok" if row is not None else "not_found",
            detail=await version_detail(session, row) if row is not None else None,
        )
    return [resolved[(ref.resource_id, ref.version)] for ref in refs]


async def get_lock(
    session: AsyncSession, lock_id: UUID, principal: Principal | None = None
) -> LibraryProjectLockModel | None:
    """One project lock. With a `principal`, a lock whose project belongs to
    another studio is unknown (`None` → 404), never a 403 oracle."""
    lock = await session.get(LibraryProjectLockModel, lock_id)
    if lock is None or principal is None:
        return lock
    studio_id = await session.scalar(
        select(ProjectModel.studio_id).where(ProjectModel.id == lock.project_id)
    )
    if studio_id != principal.studio_id:
        return None
    return lock


async def version_detail(
    session: AsyncSession, version_row: LibraryResourceVersionModel
) -> LibraryVersion:
    """Assembles the contract with its pinned dependencies resolved back to
    `(kind, stable_key, version)` (DEC-0064: no duplicated content, pins
    only)."""
    stmt = select(LibraryResourceLinkModel).where(
        LibraryResourceLinkModel.from_version_id == version_row.id
    )
    pins: list[DependencyPin] = []
    for link in (await session.execute(stmt)).scalars().all():
        target = await session.get(LibraryResourceModel, link.to_resource_id)
        if target is None:  # pragma: no cover - FK guarantees presence
            continue
        pins.append(
            DependencyPin(
                kind=LibraryKind(target.kind),
                stable_key=target.stable_key,
                version=link.to_version,
                relation=BindingRelation(link.relation),
            )
        )
    return LibraryVersion(
        id=version_row.id,
        resource_id=version_row.resource_id,
        version=version_row.version,
        title=version_row.title,
        description=version_row.description,
        content=dict(version_row.content),
        dependencies=pins,
        derived_from=(
            LibraryVersionRef(
                resource_id=version_row.derived_from_resource_id,
                version=version_row.derived_from_version,
            )
            if version_row.derived_from_resource_id is not None
            and version_row.derived_from_version is not None
            else None
        ),
        created_by_user_id=version_row.created_by_user_id,
        created_at=version_row.created_at,
    )


async def list_locks(
    session: AsyncSession, principal: Principal, project_id: UUID | None = None
) -> list[LibraryProjectLockModel]:
    """Open to `readonly` (TECH/04): no write gate here. A lock follows its
    project (DEC-0103 §11) and locks on unreadable resources are filtered
    out like the resources themselves (DEC-0063 precision 1)."""
    stmt = select(LibraryProjectLockModel).join(
        LibraryResourceModel,
        LibraryProjectLockModel.resource_id == LibraryResourceModel.id,
    )
    stmt = stmt.where(_in_studio(principal))
    stmt = stmt.where(
        LibraryProjectLockModel.project_id.in_(
            select(ProjectModel.id).where(ProjectModel.studio_id == principal.studio_id)
        )
    )
    if project_id is not None:
        await ensure_project_in_studio(session, principal, project_id)
        stmt = stmt.where(LibraryProjectLockModel.project_id == project_id)
    elif not isinstance(principal.project_scope, StudioWide):
        stmt = stmt.where(LibraryProjectLockModel.project_id.in_(principal.project_scope))
    if (visible := _read_clause(principal)) is not None:
        stmt = stmt.where(visible)
    return list((await session.execute(stmt)).scalars().all())


async def set_lock(
    session: AsyncSession, principal: Principal, data: LibraryLockCreate
) -> LibraryProjectLockModel:
    authorize_lock(principal, data.project_id)
    await ensure_optional_project_in_studio(session, principal, data.project_id, "write")
    if not await project_in_active_studio(session, principal, data.project_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail={"error_code": "project_not_found"})
    resource = await session.get(LibraryResourceModel, data.resource_id)
    if resource is None or not _can_read(principal, resource):
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, detail={"error_code": "lock_target_not_found"}
        )
    if await _version_row(session, resource.id, data.locked_version) is None:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, detail={"error_code": "pin_version_not_found"}
        )
    existing = (
        await session.execute(
            select(LibraryProjectLockModel).where(
                LibraryProjectLockModel.project_id == data.project_id,
                LibraryProjectLockModel.resource_id == data.resource_id,
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"error_code": "already_locked"})
    lock = LibraryProjectLockModel(
        project_id=data.project_id,
        resource_id=data.resource_id,
        locked_version=data.locked_version,
        created_by_user_id=principal.user.id,
    )
    session.add(lock)
    await session.commit()
    await session.refresh(lock)
    await _emit_library_event(
        session,
        principal,
        EventType.LIBRARY_LOCK_SET,
        resource,
        f"lock:{lock.id}",
        {
            "lock_id": str(lock.id),
            "project_id": str(data.project_id),
            "locked_version": data.locked_version,
        },
    )
    return lock


def authorize_lock(principal: Principal, project_id: UUID) -> None:
    """Project then role check of a lock creation, run ahead of the
    idempotency replay short-circuit (DEC-0036, DEC-0103 §12)."""
    ensure_project_access(principal, project_id, "write")
    ensure_can_write(principal, "library")


async def release_lock(
    session: AsyncSession, principal: Principal, lock: LibraryProjectLockModel
) -> LibraryProjectLock:
    """Release by the creating user or an admin (claims pattern). The
    response contract is snapshotted before deletion: reading attributes
    off a deleted, committed row would fail on session expiry."""
    await ensure_project_in_studio(session, principal, lock.project_id, "write")
    ensure_can_write(principal, "library")
    if not is_studio_manager(principal) and lock.created_by_user_id != principal.user.id:
        raise forbidden("library", "release")
    released = LibraryProjectLock.model_validate(lock)
    resource = await session.get(LibraryResourceModel, lock.resource_id)
    lock_id = lock.id
    lock_project_id = lock.project_id
    locked_version = lock.locked_version
    await session.delete(lock)
    await session.commit()
    if resource is not None:
        await _emit_library_event(
            session,
            principal,
            EventType.LIBRARY_LOCK_RELEASED,
            resource,
            f"lock:{lock_id}:released",
            {
                "lock_id": str(lock_id),
                "project_id": str(lock_project_id),
                "locked_version": locked_version,
            },
        )
    return released


_SCOPE_RANK = {"user": 0, "project": 1, "studio": 2, "platform": 3}


class _Unresolvable(Exception):
    """Internal diagnostic only, never serialized to a caller: every case
    maps to the single public 404 `definition_not_found`, so an invisible
    resource stays indistinguishable from a missing one."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _definition_not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, detail={"error_code": "definition_not_found"})


async def resolve_definition(
    session: AsyncSession,
    principal: Principal,
    kind: LibraryKind,
    stable_key: str,
    project_id: UUID | None = None,
) -> LibraryResolution:
    """Deterministic scope resolution (DEC-0065): filter visible candidates
    first, then shadow `User > Project(project_id) > Studio > Platform`, then pick the
    effective version (project lock, else active). Pure read: open to every
    authenticated role, and identical inputs always yield identical outputs.
    No endpoint exposes this in P2. An inaccessible `project_id` answers
    403 before any read (DEC-0103 §10)."""
    if project_id is not None:
        await ensure_project_in_studio(session, principal, project_id)
    try:
        return await _resolve_inner(session, principal, kind, stable_key, project_id)
    except _Unresolvable:
        raise _definition_not_found() from None


async def _resolve_inner(
    session: AsyncSession,
    principal: Principal,
    kind: LibraryKind,
    stable_key: str,
    project_id: UUID | None,
) -> LibraryResolution:
    stmt = select(LibraryResourceModel).where(
        _in_studio(principal),
        LibraryResourceModel.kind == kind.value,
        LibraryResourceModel.stable_key == stable_key,
    )
    if project_id is not None:
        stmt = stmt.where(
            or_(
                LibraryResourceModel.scope != "project",
                LibraryResourceModel.project_id == project_id,
            )
        )
    else:
        stmt = stmt.where(LibraryResourceModel.scope != "project")
    rows = (await session.execute(stmt)).scalars().all()
    visible = sorted(
        (
            r
            for r in rows
            if r.scope in _SCOPE_RANK
            and _can_read(principal, r)
            and (r.scope != "user" or r.owner_user_id == principal.user.id)
        ),
        key=lambda r: _SCOPE_RANK[r.scope],
    )
    if not visible:
        raise _Unresolvable("missing_or_invisible_definition")
    locks: dict[UUID, int] = {}
    if project_id is not None:
        lock_stmt = select(LibraryProjectLockModel).where(
            LibraryProjectLockModel.project_id == project_id,
            LibraryProjectLockModel.resource_id.in_([r.id for r in visible]),
        )
        locks = {
            lock.resource_id: lock.locked_version
            for lock in (await session.execute(lock_stmt)).scalars()
        }
    # A never-activated draft is not yet a customization: unless the project
    # locked it, it must not hide the platform definition of the same key.
    has_platform = visible[-1].scope == LibraryScope.PLATFORM.value
    live = [
        r
        for r in visible
        if not (r.scope == "user" and r.status == "deprecated")
        and (r.deleted_at is None or r.id in locks)
        and not (has_platform and r.active_version == 0 and r.id not in locks)
    ]
    effective = (live or visible)[0]

    origin = VersionOrigin.ACTIVE
    version_number = effective.active_version
    if effective.id in locks:
        version_number = locks[effective.id]
        origin = VersionOrigin.LOCK
    if version_number <= 0:
        raise _Unresolvable("no_usable_version")
    target = await _version_row(session, effective.id, version_number)
    if target is None:
        raise _Unresolvable("no_usable_version")

    link_stmt = select(LibraryResourceLinkModel).where(
        LibraryResourceLinkModel.from_version_id == target.id
    )
    for link in (await session.execute(link_stmt)).scalars().all():
        dependency = await session.get(LibraryResourceModel, link.to_resource_id)
        if dependency is None or not _can_read(principal, dependency):
            raise _Unresolvable("unresolvable_dependency")
        if await _version_row(session, dependency.id, link.to_version) is None:
            raise _Unresolvable("unresolvable_dependency")

    return LibraryResolution(
        resource_id=effective.id,
        kind=kind,
        stable_key=effective.stable_key,
        scope=LibraryScope(effective.scope),
        version=version_number,
        version_origin=origin,
        deprecated=(effective.status == "deprecated"),
    )
