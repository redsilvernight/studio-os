from __future__ import annotations

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

import sqlalchemy as sa
from sqlalchemy import DateTime, ForeignKey, Numeric, func
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from studio_api.db.models.base import Base, TimestampMixin, UUIDPKMixin, VersionMixin
from studio_api.db.models.studio import StudioScopedMixin


class ImprovementModel(StudioScopedMixin, UUIDPKMixin, TimestampMixin, VersionMixin, Base):
    """One suggestion of change (docs/IMPROVEMENT_CONTRACT.md). Nothing here
    names who deposited a shared one: it would point at a person's sessions."""

    __tablename__ = "improvements"
    __table_args__ = (
        sa.CheckConstraint(
            "(scope = 'user' AND owner_user_id IS NOT NULL AND project_id IS NULL)"
            " OR (scope = 'project' AND owner_user_id IS NULL AND project_id IS NOT NULL)"
            " OR (scope = 'studio' AND owner_user_id IS NULL AND project_id IS NULL)",
            name="ck_improvements_scope",
        ),
        sa.Index(
            "uq_improvements_open",
            "dedup_key",
            unique=True,
            postgresql_where=sa.text(
                "state IN ('proposed', 'deferred', 'approved', 'applied', 'failed')"
            ),
        ),
        sa.Index("ix_improvements_listing", "studio_id", "state", "created_at"),
        sa.Index(
            "ix_improvements_refusals",
            "dedup_key",
            "change_hash",
            postgresql_where=sa.text("state = 'refused'"),
        ),
        sa.Index(
            "ix_improvements_purge",
            "state_changed_at",
            postgresql_where=sa.text("change IS NOT NULL"),
        ),
    )

    scope: Mapped[str]
    owner_user_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("users.id"), default=None
    )
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("projects.id"), default=None
    )
    state: Mapped[str] = mapped_column(default="proposed")
    state_reason: Mapped[str | None] = mapped_column(default=None)
    state_changed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    deferred_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    decided_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("users.id"), default=None
    )
    """`None` on a refusal the server decided: it is not remembered."""
    cause: Mapped[str]
    action: Mapped[str]
    title: Mapped[str]
    summary: Mapped[str]
    risk: Mapped[str]
    # Both are emptied 12 months after the end; the refusal memory stays.
    change: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), default=None)
    evidence: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), default=None)
    spent_usd: Mapped[Decimal | None] = mapped_column(Numeric(12, 4), default=None)
    expected_gain_usd_30d: Mapped[Decimal | None] = mapped_column(Numeric(12, 4), default=None)
    dedup_key: Mapped[str] = mapped_column(sa.String(64))
    change_hash: Mapped[str] = mapped_column(sa.String(64))
    deposited_hash: Mapped[str] = mapped_column(sa.String(64))
    """The change before any human edit: its depositor still recognises it."""
    # What the application did, for the follow-up and the way back.
    applied_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    applied_resource_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True),
        ForeignKey("library_resources.id", ondelete="SET NULL"),
        default=None,
    )
    applied_version: Mapped[int | None] = mapped_column(default=None)
    """`None` for a retirement: no version was created."""
    previous_version: Mapped[int | None] = mapped_column(default=None)
    """Active before; `None` for a creation."""
    previous_changed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
    """Last change of the definition before this one, which hides it."""
    executor_machine_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("machines.id", ondelete="SET NULL"), default=None
    )
    """Workstation that applies a local setting or opens the pull request."""
    pull_request_url: Mapped[str | None] = mapped_column(default=None)
    result: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), default=None)
    """Last measure after the application (`ImprovementResult`)."""
    measured_gain_usd_30d: Mapped[Decimal | None] = mapped_column(Numeric(12, 4), default=None)
    revert_requested_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
    """A workstation must undo it; the library is undone at once."""
    revert_pull_request_url: Mapped[str | None] = mapped_column(default=None)
    managers_seen: Mapped[list[uuid.UUID]] = mapped_column(
        ARRAY(PGUUID(as_uuid=True)), default=list
    )
    """Studio scope: every `owner`/`admin` the studio had since the deposit."""


class ImprovementApprovalModel(Base):
    __tablename__ = "improvement_approvals"

    improvement_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("improvements.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("users.id"), primary_key=True
    )
    approved_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
