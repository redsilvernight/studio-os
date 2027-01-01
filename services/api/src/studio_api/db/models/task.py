from __future__ import annotations

import uuid

from sqlalchemy import ForeignKey, Integer
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from studio_api.db.models.base import Base, TimestampMixin, UUIDPKMixin, VersionMixin


class TaskModel(UUIDPKMixin, TimestampMixin, VersionMixin, Base):
    __tablename__ = "tasks"

    readable_id: Mapped[str | None] = mapped_column(unique=True, default=None)
    project_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), ForeignKey("projects.id"))
    title: Mapped[str]
    description: Mapped[str | None] = mapped_column(default=None)
    objective: Mapped[str | None] = mapped_column(default=None)
    acceptance_criteria: Mapped[list[str] | None] = mapped_column(
        JSONB(none_as_null=True), default=None
    )
    files: Mapped[list[str] | None] = mapped_column(JSONB(none_as_null=True), default=None)
    source_references: Mapped[list[str] | None] = mapped_column(
        JSONB(none_as_null=True), default=None
    )
    out_of_scope: Mapped[str | None] = mapped_column(default=None)
    status: Mapped[str] = mapped_column(default="created")
    status_reason: Mapped[str | None] = mapped_column(default=None)
    claimed_by_machine_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("machines.id"), default=None
    )
    claimed_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("agents.id"), default=None
    )
    kind_override: Mapped[str | None] = mapped_column(default=None)
    """Kind set by a person (`studio_contracts.improvements.TaskKind`)."""
    handoff_cursor_seq: Mapped[int | None] = mapped_column(Integer, default=None)
