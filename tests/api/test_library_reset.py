"""scripts/library_reset.py: listed resources go, kept ones stay, no orphan."""

from __future__ import annotations

import uuid
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.library import (
    LibraryResourceLinkModel,
    LibraryResourceModel,
    LibraryResourceVersionModel,
)
from studio_api.db.models.studio import INTERNAL_STUDIO_ID

from scripts.library_reset import apply_plan, build_plan, parse_entries


async def _resource(
    session: AsyncSession, key: str, derived_from: uuid.UUID | None = None
) -> tuple[LibraryResourceModel, LibraryResourceVersionModel]:
    resource = LibraryResourceModel(
        studio_id=INTERNAL_STUDIO_ID,
        kind="skill",
        stable_key=key,
        scope="studio",
        active_version=1,
    )
    session.add(resource)
    await session.flush()
    version = LibraryResourceVersionModel(
        resource_id=resource.id,
        version=1,
        title=key,
        derived_from_resource_id=derived_from,
        derived_from_version=1 if derived_from else None,
    )
    session.add(version)
    await session.flush()
    return resource, version


def _row(resource: LibraryResourceModel) -> str:
    return f"| supprimer | skill | studio | {resource.stable_key} | `{resource.id}` |"


async def test_reset_removes_only_listed_resources(db_session: AsyncSession) -> None:
    doomed, _ = await _resource(db_session, f"reset-doomed-{uuid.uuid4().hex[:8]}")
    kept, kept_version = await _resource(
        db_session, f"reset-kept-{uuid.uuid4().hex[:8]}", derived_from=doomed.id
    )
    entries = parse_entries(_row(doomed))

    plan = await build_plan(db_session, INTERNAL_STUDIO_ID, entries)
    assert not plan.blockers
    assert plan.resources == [doomed.id]
    assert plan.detached == [kept_version.id]

    await apply_plan(db_session, plan)
    left = (await db_session.execute(select(LibraryResourceModel.id))).scalars().all()
    assert doomed.id not in left and kept.id in left


async def test_reset_blocks_on_active_dependency_and_mismatch(db_session: AsyncSession) -> None:
    doomed, _ = await _resource(db_session, f"reset-dep-{uuid.uuid4().hex[:8]}")
    _, user_version = await _resource(db_session, f"reset-user-{uuid.uuid4().hex[:8]}")
    db_session.add(
        LibraryResourceLinkModel(
            from_version_id=user_version.id,
            to_resource_id=doomed.id,
            to_version=1,
            relation="requires",
        )
    )
    await db_session.flush()

    blocked = await build_plan(db_session, INTERNAL_STUDIO_ID, parse_entries(_row(doomed)))
    assert len(blocked.blockers) == 1
    foreign = await build_plan(db_session, uuid.uuid4(), parse_entries(_row(doomed)))
    assert foreign.blockers and not foreign.resources


def test_validated_audit_list_is_parsed() -> None:
    audit = Path(__file__).resolve().parents[2] / "docs/audit-library.md"
    entries = parse_entries(audit.read_text(encoding="utf-8"))
    assert len(entries) == 35
    assert len({e.resource_id for e in entries}) == 35
