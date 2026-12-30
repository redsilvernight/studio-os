from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field

from studio_contracts.local.common import LocalContractModel, RelativePath, UtcDatetime


class PendingProjectionFile(LocalContractModel):
    """`modified`: edited by somebody, replaced only on confirmation. `tracked`: followed
    by Git, never written; it must leave the index first."""

    path: RelativePath
    state: Literal["absent", "obsolete", "modified", "tracked"]


class PendingProjectionUpdate(LocalContractModel):
    """What waits for its owner in the checkouts of one workspace, worktrees included.
    They are identified by their workspace, never by a path."""

    workspace_id: UUID
    project_id: UUID
    files: list[PendingProjectionFile] = Field(default=[], max_length=500)
    notices: list[Annotated[str, Field(max_length=1000)]] = Field(default=[], max_length=50)
    checked_at: UtcDatetime


class ProjectProjectionsStatus(LocalContractModel):
    updates: list[PendingProjectionUpdate] = Field(default=[], max_length=32)


class ProjectProjectionsApplyRequest(LocalContractModel):
    """Bound to one pending update by workspace; nothing is written without an
    explicit confirmation."""

    workspace_id: UUID
    confirmed: Literal[True]


class ProjectProjectionsApplyResult(LocalContractModel):
    workspace_id: UUID
    written: list[RelativePath] = Field(default=[], max_length=500)
    ignored: list[RelativePath] = Field(default=[], max_length=500)
