from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column
from studio_contracts.decisions import FOUNDATIONAL_SUMMARY_MAX_CHARS

from studio_api.db.models.base import Base, TimestampMixin, UUIDPKMixin
from studio_api.db.models.studio import StudioScopedMixin


class DecisionModel(StudioScopedMixin, UUIDPKMixin, TimestampMixin, Base):
    __tablename__ = "decisions"

    readable_id: Mapped[str] = mapped_column(unique=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("projects.id"), default=None
    )
    task_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("tasks.id"), default=None
    )
    title: Mapped[str]
    body: Mapped[str]
    status: Mapped[str] = mapped_column(default="proposed")
    status_reason: Mapped[str | None] = mapped_column(default=None)
    proposed_by_type: Mapped[str]
    proposed_by_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True))
    # `validated` only while `status` is `accepted`: leaving it clears the four.
    foundational_status: Mapped[str | None] = mapped_column(default=None)
    foundational_summary: Mapped[str | None] = mapped_column(
        String(FOUNDATIONAL_SUMMARY_MAX_CHARS), default=None
    )
    foundational_validated_by: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), default=None
    )
    foundational_validated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
