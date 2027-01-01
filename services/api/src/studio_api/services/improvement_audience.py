"""Who a suggestion reaches, and who may still approve it: what the human reads
before deciding (docs/IMPROVEMENT_CONTRACT.md, section 1). Counts and names of
this studio only."""

from __future__ import annotations

import uuid

from sqlalchemy import distinct, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.improvements import ImprovementAction
from studio_contracts.library import LibraryScope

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


async def affected(session: AsyncSession, row: ImprovementModel) -> tuple[int, int]:
    """`(people, workstations)`. A workstation another studio uses is not told."""
    if row.scope == LibraryScope.USER.value:
        members = select(StudioMembershipModel.user_id).where(
            StudioMembershipModel.studio_id == row.studio_id,
            StudioMembershipModel.user_id == row.owner_user_id,
        )
    else:
        # As `has_any_project`: a manager, or a member of at least one project.
        in_project = (
            select(ProjectMembershipModel.user_id)
            .join(ProjectModel, ProjectModel.id == ProjectMembershipModel.project_id)
            .where(ProjectModel.studio_id == row.studio_id)
        )
        if row.project_id is not None:
            in_project = in_project.where(ProjectModel.id == row.project_id)
        members = select(StudioMembershipModel.user_id).where(
            StudioMembershipModel.studio_id == row.studio_id,
            or_(
                StudioMembershipModel.role.in_(STUDIO_MANAGER_ROLES),
                StudioMembershipModel.user_id.in_(in_project),
            ),
        )
    people = await session.scalar(select(func.count()).select_from(members.subquery())) or 0
    if row.action == ImprovementAction.REPOSITORY_PR.value:
        return people, 0  # nothing is installed: a person still merges
    if row.action == ImprovementAction.LOCAL_SETTING.value:
        return people, 1  # the named one
    machines = await session.scalar(
        select(
            func.count(distinct(func.coalesce(MachineModel.workstation_id, MachineModel.id)))
        ).where(
            MachineModel.owner_user_id.in_(members),
            MachineModel.credential_revoked_at.is_(None),
            MachineModel.last_seen_at.is_not(None),
            or_(MachineModel.studio_id == row.studio_id, MachineModel.studio_id.is_(None)),
        )
    )
    return people, machines or 0
