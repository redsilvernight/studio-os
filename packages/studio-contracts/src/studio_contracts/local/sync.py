"""Synchronization screen (`sync.*`): what Studi'OS installs on this machine, the choices
it leaves to its owner, the backups, the one-off tidying and the queue of sendings.

No absolute path and no secret is carried: a folder goes by its name, a file by its path
inside the account home or the checkout. Every write is asked for from this local
interface only.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import Field, model_validator

from studio_contracts.local.common import (
    Identifier,
    LocalContractModel,
    RelativePath,
    Sha256Hex,
    UtcDatetime,
)
from studio_contracts.local.library_hooks import HookKey

SyncText = Annotated[str, Field(max_length=2000)]
SyncName = Annotated[str, Field(min_length=1, max_length=255)]
SyncKind = Literal["skill", "rule", "agent"]


class SyncState(StrEnum):
    CURRENT = "current"
    MISSING = "missing"
    OUTDATED = "outdated"
    MODIFIED = "modified"
    # A file Studi'OS never wrote holds the name of a Library element.
    UNKNOWN = "unknown"
    # Edited, and not UTF-8 text: it cannot be compared nor published.
    UNREADABLE = "unreadable"
    # Edited, and its owner keeps it on this machine until the next version.
    KEPT = "kept"
    # In use by another program: tried again automatically.
    RETRY = "retry"
    # Its folder is a shortcut to somewhere else: never written.
    REDIRECTED = "redirected"
    # Project files only: Git follows it, the tidying takes it out first.
    TRACKED = "tracked"
    # Project files only: a copy of a shared element, removed once the home has it.
    WAITING = "waiting"


class SyncItem(LocalContractModel):
    """One skill, rule or agent of the account home."""

    kind: SyncKind
    stable_key: str = Field(min_length=1, max_length=200)
    title: SyncText
    description: SyncText | None = None
    origin: Literal["platform", "studio", "user"]
    version: int = Field(ge=0)
    state: SyncState
    tools: list[Identifier] = Field(default=[], max_length=4)
    # How the tools other than the first one read it: a link to one file, or a copy.
    mode: Literal["link", "copy"] | None = None
    # The version this one hides: only the effective one is listed.
    replaces: Literal["platform", "studio"] | None = None


class SyncRetired(LocalContractModel):
    """Retired by the Library, but edited here: kept, never removed."""

    kind: SyncKind
    stable_key: str = Field(min_length=1, max_length=200)
    files: list[RelativePath] = Field(min_length=1, max_length=200)


class SyncProjectFile(LocalContractModel):
    path: RelativePath
    kind: Literal["skill", "rule", "agent", "hook", "other"]
    state: SyncState
    checkouts: list[SyncName] = Field(min_length=1, max_length=64)


class SyncCheckout(LocalContractModel):
    name: SyncName
    main: bool
    # Updates wait for an agreement, after the tidying was undone.
    paused: bool = False
    # False when an approved protection of the project does not run in this copy.
    protected: bool = True
    current: bool = True


class SyncProjectItem(LocalContractModel):
    kind: SyncKind
    stable_key: str = Field(min_length=1, max_length=200)
    # Installed under another name: the account home holds the original one.
    installed_as: str | None = Field(default=None, max_length=210)
    replaces_common: bool = False


class SyncProject(LocalContractModel):
    workspace_id: UUID
    project_id: UUID
    name: SyncName
    missing: bool = False
    error: SyncText | None = None
    items: list[SyncProjectItem] = Field(default=[], max_length=500)
    checkouts: list[SyncCheckout] = Field(default=[], max_length=64)
    files: list[SyncProjectFile] = Field(default=[], max_length=500)
    ignored: list[RelativePath] = Field(default=[], max_length=500)
    notices: list[SyncText] = Field(default=[], max_length=50)


class SyncBackup(LocalContractModel):
    backup_id: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,128}$")
    created_at: UtcDatetime
    # Null for the account home, else the project it belongs to.
    project: SyncName | None = None
    files: list[RelativePath] = Field(default=[], max_length=500)


class SyncHookRefusal(LocalContractModel):
    """A version the owner refused: asked again only for another one."""

    stable_key: HookKey
    workspace_id: UUID | None = None
    fingerprint: Sha256Hex


class SyncChange(LocalContractModel):
    """One thing an unattended pass did in the account home."""

    kind: Literal["skill", "rule", "agent", "hook"]
    stable_key: str = Field(min_length=1, max_length=200)
    change: Literal["added", "updated", "removed"]
    at: UtcDatetime


class SyncOverviewRequest(LocalContractModel):
    """Read-only: the daemon resolves the home, the workspaces and the Library."""


class SyncOverview(LocalContractModel):
    items: list[SyncItem] = Field(default=[], max_length=1000)
    retired: list[SyncRetired] = Field(default=[], max_length=500)
    invalid: list[SyncText] = Field(default=[], max_length=100)
    projects: list[SyncProject] = Field(default=[], max_length=64)
    backups: list[SyncBackup] = Field(default=[], max_length=20)
    hook_refusals: list[SyncHookRefusal] = Field(default=[], max_length=500)
    changes: list[SyncChange] = Field(default=[], max_length=20)
    # What the owner must know about this machine, in plain words.
    notices: list[SyncText] = Field(default=[], max_length=20)
    auto_sync: bool
    auto_link: bool
    checked_at: UtcDatetime


class SyncTarget(LocalContractModel):
    """An element of the account home, or a file of a project."""

    kind: SyncKind | None = None
    stable_key: str | None = Field(default=None, min_length=1, max_length=200)
    workspace_id: UUID | None = None
    path: RelativePath | None = None

    @model_validator(mode="after")
    def _one_target(self) -> Self:
        home = self.kind is not None and self.stable_key is not None
        project = self.workspace_id is not None and self.path is not None
        partial = (self.kind is None) != (self.stable_key is None) or (
            self.workspace_id is None
        ) != (self.path is None)
        if partial or home == project:
            raise ValueError("a target is either kind + stable_key or workspace_id + path")
        return self


class SyncCompareRequest(LocalContractModel):
    target: SyncTarget


class SyncComparison(LocalContractModel):
    state: SyncState
    title: SyncText
    version: int | None = Field(default=None, ge=0)
    files: list[RelativePath] = Field(default=[], max_length=500)
    diff: str = Field(default="", max_length=400_000)
    # The local copies differ from one another: none can be published as it is.
    copies_differ: bool = False
    # The local content can become a Library version (readable, one single content).
    publishable: bool = False
    preview_hash: Sha256Hex


class SyncResolveRequest(LocalContractModel):
    """The owner's choice, bound to what was shown to them.

    `shared` takes the common version, `mine` publishes the local content for its owner
    only, `here` keeps the file on this machine until the next version, `studio` and
    `project` publish it for everybody (the server checks the right)."""

    target: SyncTarget
    choice: Literal["shared", "mine", "here", "studio", "project"]
    preview_hash: Sha256Hex
    confirmed: Literal[True]


class SyncRevertRequest(LocalContractModel):
    """Drop the personal version of one element and return to the common one."""

    kind: SyncKind
    stable_key: str = Field(min_length=1, max_length=200)
    # From `sync.compare`: files or versions changed since then stop the return.
    preview_hash: Sha256Hex
    confirmed: Literal[True]


class SyncRestoreRequest(LocalContractModel):
    backup_id: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,128}$")
    confirmed: Literal[True]


class SyncChangeResult(LocalContractModel):
    files: list[SyncText] = Field(default=[], max_length=500)
    # Asked for, not done: in use, or changed in the meantime.
    left: list[SyncText] = Field(default=[], max_length=500)
    notices: list[SyncText] = Field(default=[], max_length=50)


class SyncMigrationStep(LocalContractModel):
    # Null for the account home, else the name of the checkout.
    folder: SyncName | None = None
    path: SyncText
    action: Literal["create", "replace", "link", "remove", "update", "keep", "duplicate", "report"]
    reason: SyncText = ""


class SyncMigrationPreviewRequest(LocalContractModel):
    workspace_id: UUID


class SyncMigrationPreview(LocalContractModel):
    fingerprint: Sha256Hex
    steps: list[SyncMigrationStep] = Field(default=[], max_length=2000)
    total: int = Field(ge=0)
    # Steps that write something, out of `total`.
    writes: int = Field(ge=0)
    # The instruction files of the repository are shown apart.
    entry_files: list[SyncName] = Field(default=[], max_length=16)
    # Committed files holding a personal path or what looks like a key.
    findings: list[SyncText] = Field(default=[], max_length=200)
    # The latest tidying covers this project and can be undone.
    undo_available: bool = False


class SyncMigrationApplyRequest(LocalContractModel):
    workspace_id: UUID
    fingerprint: Sha256Hex
    confirmed: Literal[True]


class SyncMigrationUndoRequest(LocalContractModel):
    workspace_id: UUID
    confirmed: Literal[True]


class SyncSending(LocalContractModel):
    id: str = Field(min_length=1, max_length=200)
    kind: Literal["event", "note", "mutation", "marker", "file"]
    label: SyncText
    project_id: UUID | None = None
    note_id: UUID | None = None
    created_at: UtcDatetime
    status: Literal["waiting", "failed"]
    reason: Literal["secret", "conflict", "access", "other"] | None = None
    attempts: int = Field(default=0, ge=0)
    # What was going to be sent, for its owner to read back.
    title: SyncText | None = None
    content: str | None = Field(default=None, max_length=20_000)


class SyncPendingRequest(LocalContractModel):
    """Read-only."""


class SyncPending(LocalContractModel):
    sendings: list[SyncSending] = Field(default=[], max_length=200)
    waiting: int = Field(ge=0)
    failed: int = Field(ge=0)
    # A pass asked from the screen still runs in the background.
    sending: bool = False
    # The studio refuses this machine: everything waits for a reconnection.
    access_expired: bool = False
    # Queues bound to another account or machine: kept, never sent from this one.
    other_accounts: int = Field(default=0, ge=0)
    legacy: int = Field(default=0, ge=0)


class SyncPendingActionRequest(LocalContractModel):
    action: Literal["send", "retry", "discard"]
    # Required to retry or discard one failed sending.
    id: str | None = Field(default=None, min_length=1, max_length=200)
    # A refused note, corrected by its owner before the new try.
    title: Annotated[str, Field(min_length=1, max_length=2000)] | None = None
    content: Annotated[str, Field(min_length=1, max_length=20_000)] | None = None
    confirmed: Literal[True]

    @model_validator(mode="after")
    def _id_when_needed(self) -> Self:
        if (self.action == "send") != (self.id is None):
            raise ValueError("an id is required to retry or discard, and only then")
        if self.action != "retry" and (self.title is not None or self.content is not None):
            raise ValueError("only a new try carries a corrected text")
        return self


class SyncLegacyActionRequest(LocalContractModel):
    """`discard` needs the word its owner typed."""

    action: Literal["export", "discard"]
    confirmation: str | None = Field(default=None, max_length=64)


class SyncAutoLinkRequest(LocalContractModel):
    enabled: bool


class SyncHookDecisionRequest(LocalContractModel):
    """`refuse` keeps what runs today and stops asking for this version, `reopen` asks
    again, `restore` puts the approved script back in place."""

    action: Literal["refuse", "reopen", "restore"]
    stable_key: HookKey
    workspace_id: UUID | None = None
    fingerprint: Sha256Hex | None = None

    @model_validator(mode="after")
    def _fingerprint_when_refused(self) -> Self:
        if self.action == "refuse" and self.fingerprint is None:
            raise ValueError("a refusal names the version it is about")
        return self
