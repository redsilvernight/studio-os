from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from uuid import UUID

from studio_contracts.common import ContractModel, IdempotentCreate


class DecisionStatus(StrEnum):
    PROPOSED = "proposed"
    ACCEPTED = "accepted"
    SUPERSEDED = "superseded"
    REFUSED = "refused"
    """A proposal turned down (`proposed -> refused`, terminal, additive)."""


class Decision(ContractModel):
    """A recorded project decision with a stable human-readable id
    (`readable_id`, e.g. DEC-XXXX) alongside its internal UUID."""

    id: UUID
    readable_id: str
    project_id: UUID | None = None
    task_id: UUID | None = None
    title: str
    body: str
    status: DecisionStatus = DecisionStatus.PROPOSED
    proposed_by_type: str
    proposed_by_id: UUID
    created_at: datetime


class DecisionCreate(IdempotentCreate):
    project_id: UUID | None = None
    task_id: UUID | None = None
    title: str
    body: str
    proposed_by_type: str
    proposed_by_id: UUID


class DecisionSupersede(ContractModel):
    """Body of the supersede transition. Every field is optional: an absent or
    empty body keeps the historical behavior (the Decision is simply
    superseded, no replacement recorded). `superseded_by` names the replacing
    Decision and is what the `supersedes` link is made of — a claim about
    intent, never a validity gate on the transition."""

    superseded_by: UUID | None = None
