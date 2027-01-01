"""Task kind set by a person, and the indexes that read a task's profile.

Adds one nullable column to `tasks`, no default: no table rewrite. The two
indexes scan `events` and `ai_work_logs` once. Reversible: the downgrade loses
the manual kinds only.

Revision ID: 0072
Revises: 0071
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0072"
down_revision: str | None = "0071"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("tasks", sa.Column("kind_override", sa.String(), nullable=True))
    op.create_index("ix_events_task_id", "events", ["task_id"])
    op.create_index("ix_ai_work_logs_task_id", "ai_work_logs", ["task_id"])


def downgrade() -> None:
    op.drop_index("ix_ai_work_logs_task_id", table_name="ai_work_logs")
    op.drop_index("ix_events_task_id", table_name="events")
    op.drop_column("tasks", "kind_override")
