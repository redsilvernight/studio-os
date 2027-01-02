from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, Field, StringConstraints

from studio_contracts.bootstrap import BootstrapFileSummary
from studio_contracts.common import ContractModel, IdempotentCreate, VersionedModel

NonEmptyStr100 = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)
]


class Role(StrEnum):
    """Account roles, weakest to strongest: `readonly` (reads plus heartbeat
    and self-service of its own machines, no business writes); `agent`
    (writes, but never project, machine or user provisioning); `developer`
    (writes, plus project creation); `admin` (everything, including
    machine/user provisioning for any user and work review resolution).
    The role always belongs to the machine owner's user, never to a
    harness, provider, model or profile."""

    ADMIN = "admin"
    DEVELOPER = "developer"
    AGENT = "agent"
    READONLY = "readonly"


class MachineStatus(StrEnum):
    ONLINE = "online"
    IDLE = "idle"
    OFFLINE = "offline"


class AccountStatus(StrEnum):
    """Derived, never stored: `disabled` when `disabled_at` is set, else
    `pending` while `email_verified_at` is null, else `active`. Only an
    `active` account gets a principal; the state is orthogonal to project
    access."""

    PENDING = "pending"
    ACTIVE = "active"
    DISABLED = "disabled"


class User(VersionedModel):
    """`email` is normalized (trimmed, lower-case) and unique regardless of
    case."""

    id: UUID
    display_name: str
    email: str
    role: Role
    status: AccountStatus = AccountStatus.ACTIVE
    email_verified_at: datetime | None = None
    disabled_at: datetime | None = None


class Machine(VersionedModel):
    """A machine owns its own revocable credential: an opaque token whose
    hash alone is stored server-side, so a leaked database never leaks
    access. `workstation_id` (additive) is the physical
    workstation this machine belongs to: the Desktop's own machine for a
    tool machine, `None` for a workstation itself and for a legacy machine
    never attached. One level only, same owner, never an authorization
    input."""

    id: UUID
    owner_user_id: UUID
    display_name: str
    last_seen_at: datetime | None = None
    status: MachineStatus = MachineStatus.OFFLINE
    workstation_id: UUID | None = None


class Agent(VersionedModel):
    """Provenance identity owned by a user, or by one machine for legacy rows.
    `machine_id` records registration; execution machines stay on sessions.
    `owner_user_id` marks canonical user identities. Permissions come
    from the machine owner's role alone. `agent_profile`, `harness`,
    `provider` and `model` are optional additive observability metadata:
    open strings, never whitelisted, never a capability or compatibility
    condition, never read to make a decision. `stable_key` (AIB-I, additive)
    is the local stable key set by `agents ensure` (default
    `agents-ensure-{harness}`), unique per owning machine: the idempotent
    lookup key for session-start, never an authorization input, and never
    `AgentDefinition.stable_key` (a resolution parameter, not an identity).
    `superseded_by_agent_id` (additive) records an explicit,
    reversible reconciliation of a former identity into its canonical one:
    the former row keeps its machine, metadata and history untouched."""

    id: UUID
    machine_id: UUID | None = None
    display_name: str
    agent_kind: str
    agent_profile: str | None = None
    harness: str | None = None
    provider: str | None = None
    model: str | None = None
    stable_key: str | None = None
    owner_user_id: UUID | None = None
    superseded_by_agent_id: UUID | None = None


class AgentCreate(IdempotentCreate):
    """Public registration of a provenance identity: `machine_id` is always
    derived from the authenticated machine, never client-supplied.
    `display_name` and `agent_kind` are free-form metadata — never
    authorization inputs, never the canonical identity (the
    server-generated `Agent.id` is). `agent_profile`, `harness`, `provider`
    and `model` are optional open-string observability metadata: any value
    is accepted, unknown values are never rejected, and none of them is ever
    required. `stable_key` (AIB-I, additive, optional) is the local stable
    key for `POST /agents/ensure`: same machine + same key returns the
    existing agent, same key + different metadata is `409
    idempotency_key_payload_mismatch`. Never `AgentDefinition.stable_key`."""

    display_name: str
    agent_kind: str = ""
    agent_profile: str | None = None
    harness: str | None = None
    provider: str | None = None
    model: str | None = None
    stable_key: str | None = None


class AgentEnsureResult(ContractModel):
    """Result of `POST /agents/ensure` (AIB-I, additive): the caller's own
    machine's agent for `stable_key`, plus whether this call created it."""

    agent: Agent
    created: bool


class UserCreate(ContractModel):
    """Admin-only, non-replayable — no `Idempotency-Key` support, unlike
    task/claim/decision/transfer/project creation (a replayable user
    creation would persist sensitive material)."""

    display_name: str
    email: str
    role: Role = Role.DEVELOPER


class MachineCreate(ContractModel):
    """`owner_user_id` is optional (A5): absent, the machine belongs to the
    caller's own User. A non-admin may only name itself — the server never
    lets it choose another owner, and never looks that other User up. Only
    `admin` provisions a machine for someone else. `display_name` is the
    workstation name shown in « Postes » (default: the enrollment station's
    own hostname, editable): stripped, never blank, at most 100 characters.
    `workstation_id` (optional) attaches the new machine to an
    active workstation machine of the same owner that is not itself
    attached."""

    owner_user_id: UUID | None = None
    display_name: NonEmptyStr100
    workstation_id: UUID | None = None


class MachineUpdate(ContractModel):
    """Update a machine's display name. Only the owner or an admin."""

    display_name: NonEmptyStr100


class MachineWorkstationUpdate(ContractModel):
    """Attach a machine to a workstation, or detach it with `None`
    Only the owner or an admin."""

    workstation_id: UUID | None = None


class MachineCreated(Machine):
    """Returned once, at creation time: the opaque credential in clear text.
    Never retrievable again afterwards — only its hash is stored."""

    credential: str


CapabilityToken = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$")]
"""Opaque identifier or version string: no separator, whitespace or drive
letter, so a filesystem path cannot be represented."""


class HarnessReport(ContractModel):
    """One harness as reported by a machine (AIB R1): `detected` means the
    tool is present on the machine, `configured` means it is wired for
    Studio OS. IDs and stable tokens only: never a path, secret,
    fingerprint or file listing."""

    harness_id: CapabilityToken
    version: CapabilityToken | None = None
    detected: bool = False
    configured: bool = False


class ProjectBootstrapStatus(ContractModel):
    """Machine-observed state of one project's AI bundle (AIB P6): the result
    of the machine's own local `bootstrap check` at `checked_at`. Counts only
    - never a path or file name. It says what the machine observed, not what
    the server expects."""

    project_id: UUID
    checked_at: datetime
    summary: BootstrapFileSummary


class MachineCapabilities(ContractModel):
    """Machine-reported launch aptitude (AIB R1, additive). Ids only - never a
    path, hostname or secret. The server stores the latest report with its
    reception time and never presents a stale one as current."""

    harnesses: list[HarnessReport] = Field(default_factory=list, max_length=32)
    project_ids: list[UUID] = Field(default_factory=list, max_length=256)
    accepts_launches: bool = False
    running_launches: int = Field(default=0, ge=0)
    max_launches: int = Field(default=0, ge=0)
    bootstrap: list[ProjectBootstrapStatus] | None = Field(default=None, max_length=256)
    launch_profiles: bool | None = None
    launch_safety: bool | None = None


LibraryItemKey = Annotated[
    str, StringConstraints(pattern=r"^(rule|skill|agent_definition|hook):[^\\/:\s]{1,200}$")
]
"""`kind:stable_key`, never a path."""


class LibrarySyncReport(ContractModel):
    """Last library pass over the account home of a workstation: keys only."""

    started_at: AwareDatetime
    """Before the library was read, on the same clock as `client_timestamp`."""
    state: Literal["done", "failed", "disabled"]
    conflicts: list[LibraryItemKey] = Field(default=[], max_length=500)
    """Edited on the workstation, so left as they are."""
    to_approve: list[LibraryItemKey] = Field(default=[], max_length=500)
    """Hooks waiting for the consent of this workstation, or switched off there."""
    invalid: list[LibraryItemKey] = Field(default=[], max_length=500)
    """What could not be written there."""
    hooks: Literal["done", "unmanaged", "postponed", "failed"] = "done"
    """Hooks follow their own pass. `unmanaged`: none was ever approved there."""


class HeartbeatRequest(ContractModel):
    """`capabilities` is optional and additive: absent, the previous report
    is kept untouched."""

    machine_id: UUID
    agent_id: UUID | None = None
    client_timestamp: datetime
    capabilities: MachineCapabilities | None = None
    library_sync: LibrarySyncReport | None = None


class HeartbeatResponse(ContractModel):
    machine_id: UUID
    status: MachineStatus
    last_seen_at: datetime
    server_timestamp: datetime
    capabilities: MachineCapabilities | None = None


class IneligibilityReason(StrEnum):
    """Deterministic, evaluated in this declaration order."""

    OFFLINE = "offline"
    NO_CAPABILITIES_REPORT = "no_capabilities_report"
    CAPABILITIES_STALE = "capabilities_stale"
    OWNER_NO_PROJECT_ACCESS = "owner_no_project_access"
    PROJECT_NOT_REGISTERED = "project_not_registered"
    LAUNCHES_NOT_ACCEPTED = "launches_not_accepted"
    LAUNCH_SAFETY_UNSUPPORTED = "launch_safety_unsupported"
    HARNESS_INCOMPATIBLE = "harness_incompatible"
    AT_CAPACITY = "at_capacity"


class MachineEligibility(ContractModel):
    machine_id: UUID
    display_name: str
    status: MachineStatus
    eligible: bool
    reasons: list[IneligibilityReason] = Field(default_factory=list)
    harnesses: list[HarnessReport] = Field(default_factory=list)
    free_slots: int = 0
    reported_at: datetime | None = None


class EligibleMachines(ContractModel):
    task_id: UUID
    project_id: UUID
    harness_id: CapabilityToken | None = None
    machines: list[MachineEligibility]
