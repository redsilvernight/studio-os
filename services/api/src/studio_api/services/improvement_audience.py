"""Who a suggestion reaches, and who may still approve it: what the human reads
before deciding (docs/IMPROVEMENT_CONTRACT.md, section 1). Counts and names of
this studio only."""

from __future__ import annotations

import uuid
from collections import Counter
from datetime import datetime

from sqlalchemy import ColumnElement, Select, and_, distinct, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.improvements import (
    DefinitionRetirement,
    DefinitionWrite,
    ImprovementAction,
    ImprovementDeployment,
    ImprovementMachineSync,
    ImprovementSyncState,
)
from studio_contracts.library import LibraryKind, LibraryScope

from studio_api.db.models.improvement import ImprovementModel
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.project import ProjectModel
from studio_api.db.models.project_membership import ProjectMembershipModel
from studio_api.db.models.studio import StudioMembershipModel
from studio_api.db.models.user import UserModel
from studio_api.services.authz import STUDIO_MANAGER_ROLES


async def manager_names(session: AsyncSession, studio_id: uuid.UUID) -> dict[uuid.UUID, str]:
    rows = await session.execute(
        select(UserModel.id, UserModel.display_name)
        .join(StudioMembershipModel, StudioMembershipModel.user_id == UserModel.id)
        .where(
            StudioMembershipModel.studio_id == studio_id,
            StudioMembershipModel.role.in_(STUDIO_MANAGER_ROLES),
        )
        .order_by(UserModel.display_name, UserModel.id)
    )
    return {user_id: name for user_id, name in rows}


def _members(row: ImprovementModel) -> Select[tuple[uuid.UUID]]:
    if row.scope == LibraryScope.USER.value:
        return select(StudioMembershipModel.user_id).where(
            StudioMembershipModel.studio_id == row.studio_id,
            StudioMembershipModel.user_id == row.owner_user_id,
        )
    # As `has_any_project`: a manager, or a member of at least one project.
    in_project = (
        select(ProjectMembershipModel.user_id)
        .join(ProjectModel, ProjectModel.id == ProjectMembershipModel.project_id)
        .where(ProjectModel.studio_id == row.studio_id)
    )
    if row.project_id is not None:
        in_project = in_project.where(ProjectModel.id == row.project_id)
    return select(StudioMembershipModel.user_id).where(
        StudioMembershipModel.studio_id == row.studio_id,
        or_(
            StudioMembershipModel.role.in_(STUDIO_MANAGER_ROLES),
            StudioMembershipModel.user_id.in_(in_project),
        ),
    )


def _concerned(row: ImprovementModel) -> ColumnElement[bool]:
    """A workstation another studio uses is not told."""
    return and_(
        MachineModel.owner_user_id.in_(_members(row)),
        MachineModel.credential_revoked_at.is_(None),
        MachineModel.last_seen_at.is_not(None),
        or_(MachineModel.studio_id == row.studio_id, MachineModel.studio_id.is_(None)),
    )


async def affected(session: AsyncSession, row: ImprovementModel) -> tuple[int, int]:
    """`(people, workstations)`."""
    members = _members(row)
    people = await session.scalar(select(func.count()).select_from(members.subquery())) or 0
    if row.action == ImprovementAction.REPOSITORY_PR.value:
        return people, 0  # nothing is installed: a person still merges
    if row.action == ImprovementAction.LOCAL_SETTING.value:
        return people, 1  # the named one
    machines = await session.scalar(
        select(
            func.count(distinct(func.coalesce(MachineModel.workstation_id, MachineModel.id)))
        ).where(_concerned(row))
    )
    return people, machines or 0


# --- Follow-up of an applied change --------------------------------------------------

# The workstation worst placed tells the state of a shared one.
_WORST = (
    ImprovementSyncState.FAILED,
    ImprovementSyncState.CONFLICT,
    ImprovementSyncState.DISABLED,
    ImprovementSyncState.TO_APPROVE,
    ImprovementSyncState.PENDING,
    ImprovementSyncState.SYNCED,
)


async def deployment(
    session: AsyncSession,
    row: ImprovementModel,
    change: DefinitionWrite | DefinitionRetirement,
    reader_id: uuid.UUID,
) -> ImprovementDeployment | None:
    if row.applied_at is None:
        return None
    machines = await session.scalars(
        select(MachineModel).where(_concerned(row)).order_by(MachineModel.display_name)
    )
    groups: dict[uuid.UUID, list[MachineModel]] = {}
    for machine in machines:
        groups.setdefault(machine.workstation_id or machine.id, []).append(machine)
    counts: Counter[ImprovementSyncState] = Counter()
    own: list[ImprovementMachineSync] = []
    for workstation, rows in groups.items():
        # Several credentials of one workstation: those that report tell for it.
        reporting = [item for item in rows if item.library_sync or item.capabilities] or rows
        if row.project_id is not None:
            reporting = [item for item in reporting if _works_on(item, row.project_id)]
            if not reporting:
                continue  # no checkout there: nothing to install
        else:  # an old credential without a report never holds the others back
            reporting = [item for item in rows if item.library_sync] or reporting
        states = {_sync_state(item, row, change, row.applied_at) for item in reporting}
        state = next(item for item in _WORST if item in states)
        counts[state] += 1
        main = next((item for item in rows if item.id == workstation), rows[0])
        if main.owner_user_id == reader_id:
            own.append(ImprovementMachineSync(name=main.display_name, state=state))
    return ImprovementDeployment(
        applied_at=row.applied_at,
        version=row.applied_version,
        previous_version=row.previous_version,
        own_machines=own,
        machines=dict(counts),
    )


def _works_on(machine: MachineModel, project_id: uuid.UUID) -> bool:
    return str(project_id) in ((machine.capabilities or {}).get("project_ids") or [])


def _sync_state(
    machine: MachineModel,
    row: ImprovementModel,
    change: DefinitionWrite | DefinitionRetirement,
    applied_at: datetime,
) -> ImprovementSyncState:
    if row.project_id is not None:
        return _checkout_state(machine, row.project_id, applied_at)
    report = machine.library_sync
    if report is None:
        return ImprovementSyncState.PENDING
    if report["state"] == "disabled":
        return ImprovementSyncState.DISABLED
    # shortcut: a workstation that changed studio since keeps its last report,
    # to be told apart when the client names the studio it read.
    if datetime.fromisoformat(report["read_at"]) < applied_at:
        return ImprovementSyncState.PENDING
    key = f"{change.kind.value}:{change.stable_key}"
    hooks = report["hooks"] if change.kind is LibraryKind.HOOK else "done"
    if "failed" in (report["state"], hooks) or key in report["invalid"]:
        return ImprovementSyncState.FAILED
    if hooks == "postponed":
        return ImprovementSyncState.PENDING
    if key in report["conflicts"]:
        return ImprovementSyncState.CONFLICT
    if change.kind is LibraryKind.HOOK and isinstance(change, DefinitionWrite):
        if hooks == "unmanaged" or key in report["to_approve"]:
            return ImprovementSyncState.TO_APPROVE
    return ImprovementSyncState.SYNCED


def _checkout_state(
    machine: MachineModel, project_id: uuid.UUID, applied_at: datetime
) -> ImprovementSyncState:
    """A project definition lives in the checkouts, which already report the
    count of their files that differ from the library."""
    for item in (machine.capabilities or {}).get("bootstrap") or []:
        if item["project_id"] != str(project_id):
            continue
        if datetime.fromisoformat(item["checked_at"]) < applied_at:
            break
        summary = item["summary"]
        if summary.get("modified") or summary.get("incompatible"):
            return ImprovementSyncState.CONFLICT
        if not summary.get("absent") and not summary.get("obsolete"):
            return ImprovementSyncState.SYNCED
    return ImprovementSyncState.PENDING
