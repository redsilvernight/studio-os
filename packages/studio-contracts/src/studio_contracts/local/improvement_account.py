"""The improvement account of a subscription, as its owner sees it on their own
workstation (docs/IMPROVEMENT_CONTRACT.md, D5 and section 8). It never leaves it:
the server only knows the cost of the suggestions it stores."""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, StringConstraints

from studio_contracts.local.common import LocalContractModel

UsdAmount = Annotated[str, StringConstraints(pattern=r"^-?\d{1,12}(\.\d{1,4})?$")]
MAX_ACCOUNT_PERIODS = 12


class SpendingRefusal(StrEnum):
    STOPPED = "stopped"
    """Two periods in a row lost money: only the owner resumes."""
    UNKNOWN_COST = "unknown_cost"
    """A cost of the period is unknown, so what is left is unknown too."""
    BUDGET_EXHAUSTED = "budget_exhausted"
    DAILY_LIMIT = "daily_limit"
    GAIN_TOO_LOW = "gain_too_low"
    """Under 3 times the cost, or unknown."""
    ENVELOPE_NOT_SET = "envelope_not_set"
    """Forbidden until a person sets the amount."""


class ImprovementPeriod(LocalContractModel):
    """Thirty days. API-equivalent amounts, not an invoice."""

    started_at: datetime
    ended_at: datetime
    envelope_usd: UsdAmount
    spent_usd: UsdAmount
    """Known costs only: read it with `unknown_costs`."""
    unknown_costs: int = Field(ge=0)
    proven_gain_usd: UsdAmount
    balance_usd: UsdAmount | None
    """`None`: a cost is unknown and the known ones do not settle the sign."""
    human_minutes: int = Field(ge=0)


class ImprovementAccountRequest(LocalContractModel):
    """Read-only: the daemon owns the account, the Desktop supplies nothing."""


class ImprovementResumeRequest(LocalContractModel):
    """The owner starts the analyses again after a stop."""

    confirmed: Literal[True]


class ImprovementAnalystRequest(LocalContractModel):
    """The owner of the subscription agrees to the analyses of this workstation, or
    withdraws the agreement (D7)."""

    enabled: bool
    confirmed: Literal[True]


class ImprovementTrialRequest(LocalContractModel):
    """The owner lets the bench play one text they have read, or refuses it."""

    trial_id: UUID
    accepted: bool
    confirmed: Literal[True]


class ImprovementTrial(LocalContractModel):
    """A text written by the analyst that the bench would play on this workstation, in an
    agent that runs code with the rights of the user: nothing starts before they agree."""

    id: UUID
    kind: Literal["rule", "skill"]
    stable_key: str
    scope: Literal["user", "project", "studio"]
    """Where the suggestion is deposited if the trial succeeds."""
    is_new: bool
    title: str
    summary: str
    risk: Literal["low", "medium", "high"]
    before: str
    """Empty for a new definition."""
    after: str
    estimated_usd: UsdAmount
    expires_at: datetime
    accepted: bool = False
    """Agreed: it starts when nobody works on this workstation."""


class ImprovementTrialEnd(LocalContractModel):
    """What became of the last text that was shown."""

    id: UUID
    title: str
    state: Literal["refused", "running", "deposited", "no_gain", "changed", "failed"]


class ImprovementAccountView(LocalContractModel):
    periods: list[ImprovementPeriod] = Field(max_length=MAX_ACCOUNT_PERIODS)
    """The current one first; empty before the first expense."""
    analyses_blocked_by: SpendingRefusal | None
    quality_spent_usd: UsdAmount
    quality_envelope_usd: UsdAmount | None
    """Quality nobody can measure, judged by a person. `None`: not set yet."""
    laboratory_usd: UsdAmount
    """Quota that would have been lost: shown apart, in no balance."""
    analyst_enabled: bool = False
    """Off until the owner agrees: an analysis uses the subscription."""
    trial: ImprovementTrial | None = None
    """Waiting for the owner, or for the workstation once they agreed."""
    last_trial: ImprovementTrialEnd | None = None
    unknown_costs_apart: int = Field(ge=0)
    """Unknown costs of the two amounts above."""
