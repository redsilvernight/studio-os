"""Library hooks on this machine (`library_hooks.*`): list, show, enable, disable.

A hook is executable code: it is off until the user approves, from this local
interface only, the exact fingerprint of the content shown to them. No command
here exists on the server side. Script bodies are Library content (never a
secret, rejected at publication); no local filesystem path is carried.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, StringConstraints

from studio_contracts.library import HOOK_SCRIPT_MAX_LENGTH, HookEvent, HookMode, HookOs, HookShell
from studio_contracts.local.common import LocalContractModel, Sha256Hex, UtcDatetime

HookKey = Annotated[str, StringConstraints(min_length=1, max_length=200)]


class LibraryHookOrigin(StrEnum):
    PLATFORM = "platform"
    STUDIO = "studio"
    PROJECT = "project"
    USER = "user"


class LibraryHookState(StrEnum):
    # Approved at this exact content, script and command in place.
    ENABLED = "enabled"
    # The default: never approved, or turned off.
    DISABLED = "disabled"
    # Approved at another content: needs a new approval. `installed` tells whether
    # the previously approved script is still in place.
    NEEDS_RECONSENT = "needs_reconsent"
    # No script variant for this operating system.
    UNSUPPORTED = "unsupported"
    # Approved at this content, but the script or its command is gone: enable again.
    MISSING = "missing"
    # What runs is not what this user approved here (versioned or altered files).
    UNAPPROVED = "unapproved"
    # No longer active in the Library, still installed: can only be disabled.
    RETIRED = "retired"


class LibraryHookChange(StrEnum):
    TRIGGER = "trigger"
    MATCHER = "matcher"
    MODE = "mode"
    TIMEOUT = "timeout"
    SCRIPT = "script"
    DESCRIPTION = "description"
    OTHER_PLATFORMS = "other_platforms"


class LibraryHookSummary(LocalContractModel):
    stable_key: HookKey
    origin: LibraryHookOrigin
    # Set for a project hook: the workspace whose checkout it is installed in.
    workspace_id: UUID | None = None
    title: str = Field(max_length=1000)
    description: str | None = Field(default=None, max_length=1000)
    # `version`, `mode`, `timeout_seconds`, `fingerprint` are null only for a
    # retired hook this machine has no approval record of.
    version: int | None = Field(default=None, ge=1)
    trigger: HookEvent
    matcher: str | None = Field(default=None, max_length=200)
    mode: HookMode | None = None
    timeout_seconds: int | None = Field(default=None, ge=1, le=600)
    state: LibraryHookState
    # The harness settings run a script of this hook right now.
    installed: bool
    # The installed script differs from what Studi'OS wrote.
    locally_modified: bool = False
    # Fingerprint of the content to approve; send it back to `enable`.
    fingerprint: Sha256Hex | None = None
    approved_version: int | None = Field(default=None, ge=1)


class LibraryHookScript(LocalContractModel):
    """The variant that runs on this operating system, in full."""

    os: HookOs
    interpreter: HookShell
    body: str = Field(max_length=HOOK_SCRIPT_MAX_LENGTH)


class LibraryHookApproved(LocalContractModel):
    """The content the user last approved on this machine."""

    version: int = Field(ge=1)
    trigger: HookEvent
    matcher: str | None = Field(default=None, max_length=200)
    mode: HookMode
    timeout_seconds: int = Field(ge=1, le=600)
    description: str | None = Field(default=None, max_length=1000)
    source: LibraryHookScript | None = None


class LibraryHooksListRequest(LocalContractModel):
    """Read-only: the daemon resolves the home, the workspaces and the Library."""


class LibraryHooksScopeError(LocalContractModel):
    """One folder (or the account, `workspace_id` null) that could not be read."""

    workspace_id: UUID | None = None
    message: str = Field(max_length=500)


class LibraryHooksListResult(LocalContractModel):
    errors: list[LibraryHooksScopeError] = Field(default=[], max_length=500)
    hooks: list[LibraryHookSummary] = Field(default=[], max_length=500)
    checked_at: UtcDatetime


class LibraryHookGetRequest(LocalContractModel):
    stable_key: HookKey
    workspace_id: UUID | None = None


class LibraryHookDetail(LocalContractModel):
    hook: LibraryHookSummary
    source: LibraryHookScript | None = None
    # The script actually on disk, when it is neither `source` nor the approved one.
    installed_source: LibraryHookScript | None = None
    # The command lines that really run, for an unapproved or retired hook.
    installed_commands: list[str] = Field(default=[], max_length=50)
    approved: LibraryHookApproved | None = None
    # Differences between `approved` and the current content.
    changes: list[LibraryHookChange] = Field(default=[], max_length=8)


class LibraryHookEnableRequest(LocalContractModel):
    """Consent: bound to the fingerprint of the content the user was shown."""

    stable_key: HookKey
    workspace_id: UUID | None = None
    fingerprint: Sha256Hex
    confirmed: Literal[True]


class LibraryHookDisableRequest(LocalContractModel):
    stable_key: HookKey
    workspace_id: UUID | None = None


class LibraryHookChangeResult(LocalContractModel):
    hook: LibraryHookSummary
    # Hand-edited hook files left untouched by this change.
    left_modified: int = Field(default=0, ge=0)
    backups_created: bool = False
