from __future__ import annotations

from enum import StrEnum
from uuid import UUID

from pydantic import Field, field_validator

from studio_contracts.common import (
    ContractModel,
    IdempotentCreate,
    VersionedModel,
    normalize_reason,
)
from studio_contracts.roadmaps import (
    BriefCriteria,
    BriefFiles,
    BriefObjective,
    BriefReferences,
    BriefScope,
    TaskBrief,
)


class TaskStatus(StrEnum):
    """Task lifecycle. Claiming a task moves it to `in_progress`; releasing
    clears the holder without changing the status."""

    CREATED = "created"
    IN_PROGRESS = "in_progress"
    BLOCKED = "blocked"
    COMPLETED = "completed"
    ABANDONED = "abandoned"
    """Closed without delivery (from created/in_progress/blocked, never from
    completed). Not active, never a candidate; may be reopened to created."""


class TaskRoadmapRef(ContractModel):
    """Roadmap step a task is linked to (read-only, computed from
    `roadmap_step_task_links`; `tasks` has no roadmap column)."""

    roadmap_id: UUID
    step_key: str
    roadmap_status: str


class Task(TaskBrief, VersionedModel):
    id: UUID
    readable_id: str | None = None
    project_id: UUID
    title: str
    description: str | None = None
    status: TaskStatus = TaskStatus.CREATED
    status_reason: str | None = None
    claimed_by_machine_id: UUID | None = None
    claimed_by_agent_id: UUID | None = None
    roadmap_refs: list[TaskRoadmapRef] = []
    """Filled on `GET /tasks` and `GET /tasks/{id}`; empty elsewhere and for
    a task linked to no roadmap step."""


class TaskCreate(TaskBrief, IdempotentCreate):
    project_id: UUID
    title: str
    description: str | None = None


class TaskUpdate(ContractModel):
    title: str | None = None
    description: str | None = None
    # Brief: omitted or `null` leaves the field unchanged, `""` / `[]` clears it.
    objective: BriefObjective | None = None
    acceptance_criteria: BriefCriteria | None = None
    files: BriefFiles | None = None
    source_references: BriefReferences | None = None
    out_of_scope: BriefScope | None = None
    status: TaskStatus | None = None
    # Optional motive of the status change (e.g. why blocked); additive, 500 chars max.
    # Only valid together with `status`; replaces the previous reason.
    reason: str | None = Field(default=None, max_length=500)

    _reason_normalized = field_validator("reason")(normalize_reason)
