"""Application of an approved library suggestion, in the transaction of the last
approval: the definition changes and the suggestion reads `applied`, or neither
(docs/IMPROVEMENT_CONTRACT.md, sections 2 and 3)."""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.improvements import (
    DefinitionRetirement,
    DefinitionWrite,
    ImprovementAction,
)
from studio_contracts.library import LibraryScope, LibraryStatus

from studio_api.db.models.event import EventModel
from studio_api.db.models.improvement import ImprovementModel
from studio_api.db.models.library import LibraryResourceModel
from studio_api.services import library as library_service
from studio_api.services.authz import Principal


def _base_changed() -> HTTPException:
    return HTTPException(
        status.HTTP_409_CONFLICT, detail={"error_code": "improvement_base_changed"}
    )


async def lock_target(
    session: AsyncSession, row: ImprovementModel, change: DefinitionWrite | DefinitionRetirement
) -> LibraryResourceModel | None:
    """Before the last control, so nobody moves the definition after it."""
    return await library_service.lock_definition(
        session,
        studio_id=row.studio_id,
        kind=change.kind,
        stable_key=change.stable_key,
        scope=LibraryScope(row.scope),
        owner_user_id=row.owner_user_id,
        project_id=row.project_id,
    )


async def apply_definition(
    session: AsyncSession,
    principal: Principal,
    row: ImprovementModel,
    change: DefinitionWrite | DefinitionRetirement,
    target: LibraryResourceModel | None,
) -> list[EventModel]:
    """`target` comes from `lock_target`. The caller commits, then publishes the
    events. A refusal of the library rolls the approval back with it."""
    row.previous_changed_at = None if target is None else target.updated_at
    if change.action is ImprovementAction.CREATE_DEFINITION:
        if target is not None and target.deleted_at is None:
            raise _base_changed()
        library_service.authorize_create(principal, row.scope, row.project_id)
        target = target or LibraryResourceModel(
            studio_id=row.studio_id,
            kind=change.kind.value,
            stable_key=change.stable_key,
            scope=row.scope,
            status=LibraryStatus.DRAFT.value,
            active_version=0,
            owner_user_id=row.owner_user_id or principal.user.id,
            project_id=row.project_id,
            created_by_user_id=principal.user.id,
        )
        session.add(target)
        try:
            await session.flush()
        except IntegrityError as exc:  # created by someone else since the control
            raise _base_changed() from exc
        previous = None
    else:
        if (
            target is None
            or target.status != LibraryStatus.ACTIVE.value
            or target.active_version != change.base_version
        ):
            raise _base_changed()
        previous = target.active_version
    if isinstance(change, DefinitionWrite):
        events = await library_service.stage_version(
            session,
            principal,
            target,
            title=change.title,
            description=change.description,
            content=change.content,
            dependencies=change.dependencies,
        )
        row.applied_version = target.active_version
    else:
        events = await library_service.stage_retirement(
            session,
            principal,
            target,
            delete=change.action is ImprovementAction.DELETE_DEFINITION,
        )
        row.applied_version = None
    row.applied_resource_id = target.id
    row.previous_version = previous
    row.applied_at = datetime.now(UTC)
    return events


class NewerVersion(HTTPException):
    def __init__(self) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT, detail={"error_code": "improvement_newer_version"}
        )


async def undo_definition(
    session: AsyncSession,
    principal: Principal,
    row: ImprovementModel,
    change: DefinitionWrite | DefinitionRetirement,
    *,
    automatic: bool,
) -> list[EventModel]:
    """Back to the version active before. Anything done since wins: `409
    improvement_newer_version`, and nothing moves."""
    target = await lock_target(session, row, change)
    if isinstance(change, DefinitionWrite):
        expected = (LibraryStatus.ACTIVE.value, row.applied_version, False)
    else:
        deleted = change.action is ImprovementAction.DELETE_DEFINITION
        expected = (LibraryStatus.DEPRECATED.value, row.previous_version, deleted)
    if (
        target is None
        or target.id != row.applied_resource_id
        or (target.status, target.active_version, target.deleted_at is not None) != expected
    ):
        raise NewerVersion
    return await library_service.stage_return(
        session,
        principal,
        target,
        row.previous_version,
        improvement_id=row.id,
        automatic=automatic,
    )
