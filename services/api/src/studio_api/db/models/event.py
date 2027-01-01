from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import BigInteger, CheckConstraint, DateTime, ForeignKey, Identity
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from studio_api.db.models.base import Base, UUIDPKMixin


class EventModel(UUIDPKMixin, Base):
    """`event_id` (== `id`) is client-supplied and unique — replaying the same
    event_id must return the original row, never create a duplicate
    (TECH/04_AUTH_SYNC_CONTRACT.md, TECH/08_OFFLINE_SYNC.md)."""

    __tablename__ = "events"

    event_type: Mapped[str] = mapped_column(index=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("projects.id"), index=True, nullable=True
    )
    task_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("tasks.id"), default=None, index=True
    )
    machine_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("machines.id"), default=None
    )
    actor_type: Mapped[str]
    actor_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True))
    client_timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    server_timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    schema_version: Mapped[int] = mapped_column(default=1)
    seq: Mapped[int] = mapped_column(BigInteger, Identity(always=True), unique=True)

    __table_args__ = (
        CheckConstraint(
            "(project_id IS NOT NULL) OR (event_type LIKE 'library.%')",
            name="ck_events_project_scope",
        ),
    )

    @property
    def event_id(self) -> uuid.UUID:
        """`EventEnvelope.event_id` is `id` under its contract name — the fixed
        event envelope (.claude/rules/contracts.md) names it `event_id`, the PK
        mixin names it `id`; this alias is what `model_validate(from_attributes)`
        reads to fill the contract field."""
        return self.id
