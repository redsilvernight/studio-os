from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from uuid import UUID

from pydantic import Field, field_validator

from studio_contracts.common import ContractModel, IdempotentCreate, normalize_reason


class AIWorkStatus(StrEnum):
    """Work entry lifecycle. `approved` and `changes_requested` are the only
    valid exits from `review_requested`, and only a privileged role may set
    them — never the owning agent or machine (nobody approves their own
    work)."""

    STARTED = "started"
    COMPLETED = "completed"
    FAILED = "failed"
    REVIEW_REQUESTED = "review_requested"
    APPROVED = "approved"
    CHANGES_REQUESTED = "changes_requested"


class AIWorkLog(ContractModel):
    """A work entry. `agent_profile`, `harness`, `provider` and `model` are
    optional additive observability metadata — open strings snapshotting the
    runtime that produced the work, never whitelisted, never an
    authorization or capability input. `session_id` (L3) links the entry to
    the work session that produced it for handoff traceability."""

    id: UUID
    task_id: UUID | None = None
    project_id: UUID
    agent_id: UUID
    machine_id: UUID | None = None
    session_id: UUID | None = None
    summary: str
    status: AIWorkStatus = AIWorkStatus.STARTED
    status_reason: str | None = None
    changed_files: list[str] = []
    tests_run: list[str] = []
    started_at: datetime
    ended_at: datetime | None = None
    agent_profile: str | None = None
    harness: str | None = None
    provider: str | None = None
    model: str | None = None


class AIWorkLogCreate(IdempotentCreate):
    """`status`, `changed_files` and `tests_run` are optional additive
    fields so work already finished can be logged in one call: a terminal
    status sets `ended_at`. `approved`/`changes_requested` are never a valid
    initial status (they only exit `review_requested`). `session_id` (L3)
    links the entry to the work session that produced it for handoff
    traceability."""

    task_id: UUID | None = None
    project_id: UUID
    agent_id: UUID
    machine_id: UUID | None = None
    session_id: UUID | None = None
    summary: str
    status: AIWorkStatus = AIWorkStatus.STARTED
    changed_files: list[str] = []
    tests_run: list[str] = []
    agent_profile: str | None = None
    harness: str | None = None
    provider: str | None = None
    model: str | None = None


class AIWorkLogUpdate(ContractModel):
    summary: str | None = None
    status: AIWorkStatus | None = None
    # Optional motive of the status change (e.g. changes requested); additive, 500 chars
    # max. Only valid together with `status`; replaces the previous reason.
    reason: str | None = Field(default=None, max_length=500)
    changed_files: list[str] | None = None
    tests_run: list[str] | None = None
    session_id: UUID | None = None

    _reason_normalized = field_validator("reason")(normalize_reason)
