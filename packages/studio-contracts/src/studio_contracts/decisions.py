from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from uuid import UUID

from pydantic import Field, field_validator

from studio_contracts.common import ContractModel, IdempotentCreate, reject_nul

FOUNDATIONAL_SUMMARY_MAX_CHARS = 500
# Validated foundational decisions per scope: one project, or the whole studio.
FOUNDATIONAL_MAX_PER_SCOPE = 10


class DecisionStatus(StrEnum):
    PROPOSED = "proposed"
    ACCEPTED = "accepted"
    SUPERSEDED = "superseded"
    REFUSED = "refused"
    """A proposal turned down (`proposed -> refused`, terminal, additive)."""


class FoundationalStatus(StrEnum):
    """Level of a Decision injected in every prepared context of its scope.
    `proposed` is a request waiting for a human and changes nothing;
    `validated` only exists on an `accepted` Decision."""

    PROPOSED = "proposed"
    VALIDATED = "validated"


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
    status_reason: str | None = None
    # Additive, absent (not `null`) on a Decision that is not foundational.
    foundational_status: FoundationalStatus | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    foundational_summary: str | None = Field(default=None, exclude_if=lambda value: value is None)
    foundational_validated_by: UUID | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    foundational_validated_at: datetime | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class DecisionCreate(IdempotentCreate):
    project_id: UUID | None = None
    task_id: UUID | None = None
    title: str
    body: str
    proposed_by_type: str
    proposed_by_id: UUID


class DecisionRefuse(ContractModel):
    """Optional body of the refuse transition."""

    # Optional free-text motive shown to the author (additive, 500 chars max).
    reason: str | None = Field(default=None, max_length=500)

    @field_validator("reason")
    @classmethod
    def _reason_without_nul(cls, value: str | None) -> str | None:
        return reject_nul(value)


class DecisionSupersede(DecisionRefuse):
    """Body of the supersede transition. Every field is optional: an absent or
    empty body keeps the historical behavior (the Decision is simply
    superseded, no replacement recorded). `superseded_by` names the replacing
    Decision and is what the `supersedes` link is made of — a claim about
    intent, never a validity gate on the transition."""

    superseded_by: UUID | None = None


class DecisionFoundational(ContractModel):
    """Body of the propose and validate transitions of the foundational level:
    the text every prepared context of the scope will carry. Validation names it
    again so that a human only ever validates the text he read."""

    summary: str = Field(max_length=FOUNDATIONAL_SUMMARY_MAX_CHARS)

    @field_validator("summary")
    @classmethod
    def _summary_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("summary must not be blank")
        return value.strip()
