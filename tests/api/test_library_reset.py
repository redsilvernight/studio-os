"""scripts/library_reset.py: listed resources go, kept ones stay, no orphan."""

from __future__ import annotations

import uuid
from contextlib import nullcontext
from pathlib import Path

import pytest
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.library import (
    LibraryResourceLinkModel,
    LibraryResourceModel,
    LibraryResourceVersionModel,
)
from studio_api.db.models.runtime import RuntimeBindingModel
from studio_api.db.models.studio import (
    INTERNAL_STUDIO_ID,
    StudioMembershipModel,
    StudioModel,
)
from studio_api.db.models.user import UserModel

from scripts import library_reset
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


def _link(source: LibraryResourceVersionModel, to: uuid.UUID) -> LibraryResourceLinkModel:
    return LibraryResourceLinkModel(
        from_version_id=source.id, to_resource_id=to, to_version=1, relation="requires"
    )


async def test_reset_blocks_on_pinned_transitive_dependency(db_session: AsyncSession) -> None:
    doomed, _ = await _resource(db_session, f"reset-far-{uuid.uuid4().hex[:8]}")
    mid, mid_v1 = await _resource(db_session, f"reset-mid-{uuid.uuid4().hex[:8]}")
    _, top_version = await _resource(db_session, f"reset-top-{uuid.uuid4().hex[:8]}")
    db_session.add(LibraryResourceVersionModel(resource_id=mid.id, version=2, title="v2"))
    mid.active_version = 2
    db_session.add(_link(mid_v1, doomed.id))
    await db_session.flush()
    entries = parse_entries(_row(doomed))

    unused = await build_plan(db_session, INTERNAL_STUDIO_ID, entries)
    assert not unused.blockers

    db_session.add(_link(top_version, mid.id))
    await db_session.flush()
    pinned = await build_plan(db_session, INTERNAL_STUDIO_ID, entries)
    assert len(pinned.blockers) == 1


async def _binding(session: AsyncSession, key: str, studio_id: uuid.UUID) -> uuid.UUID:
    user = UserModel(email=f"{uuid.uuid4().hex}@example.test", display_name="reset", role="member")
    session.add(user)
    await session.flush()
    # conftest joins every new user to the internal studio: keep only the asked one.
    await session.execute(
        delete(StudioMembershipModel).where(StudioMembershipModel.user_id == user.id)
    )
    session.add(StudioMembershipModel(studio_id=studio_id, user_id=user.id, role="member"))
    binding = RuntimeBindingModel(
        level="user",
        owner_user_id=user.id,
        target_kind="skill",
        target_stable_key=key,
        target={},
    )
    session.add(binding)
    await session.flush()
    return binding.id


async def test_run_keeps_bindings_of_other_studios(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    other = StudioModel(name="reset-other", slug=f"reset-{uuid.uuid4().hex[:8]}")
    db_session.add(other)
    await db_session.flush()
    key = f"reset-bound-{uuid.uuid4().hex[:8]}"
    doomed, _ = await _resource(db_session, key)
    mine = await _binding(db_session, key, INTERNAL_STUDIO_ID)
    theirs = await _binding(db_session, key, other.id)
    entries = parse_entries(_row(doomed))
    monkeypatch.setattr(
        library_reset, "get_session_factory", lambda: lambda: nullcontext(db_session)
    )

    async def bindings() -> set[uuid.UUID]:
        return set(await db_session.scalars(select(RuntimeBindingModel.id)))

    # resource + version + my binding
    assert await library_reset._run(entries, INTERNAL_STUDIO_ID, None) == 0
    assert await library_reset._run(entries, INTERNAL_STUDIO_ID, 99) == 4
    assert {mine, theirs} <= await bindings()
    assert await library_reset._run(entries, INTERNAL_STUDIO_ID, 3) == 0
    left = await bindings()
    assert mine not in left and theirs in left
    assert await library_reset._run(entries, uuid.uuid4(), 0) == 3


def test_validated_audit_list_is_parsed() -> None:
    audit = Path(__file__).resolve().parents[2] / "docs/audit-library.md"
    entries = parse_entries(audit.read_text(encoding="utf-8"))
    assert len(entries) == 55
    assert len({e.resource_id for e in entries}) == 55
