"""Optional links between two tasks of one project. A link never blocks work:
it only surfaces related work and a suggested follow-up."""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from uuid import UUID

from pydantic import Field

from studio_contracts.common import ContractModel
from studio_contracts.roadmaps import Provenance, WriteProvenance


class TaskLinkKind(StrEnum):
    FOLLOWS = "follows"
    """`from_task_id` is a suggested follow-up of `to_task_id` (directed, acyclic)."""
    RELATED = "related"
    """Undirected: the server stores the pair in a canonical order."""


class TaskLinkErrorCode(StrEnum):
    SELF_LINK = "self_link"
    CROSS_PROJECT = "cross_project_link"
    CYCLE = "dependency_cycle"


class TaskLinkCreate(ContractModel):
    to_task_id: UUID
    kind: TaskLinkKind = TaskLinkKind.FOLLOWS
    provenance: WriteProvenance = Field(default_factory=WriteProvenance)


class TaskLink(ContractModel):
    id: UUID
    project_id: UUID
    from_task_id: UUID
    to_task_id: UUID
    kind: TaskLinkKind
    provenance: Provenance
    created_at: datetime
