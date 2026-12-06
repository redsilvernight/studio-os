"""Optional status reason on tasks and AI work entries (Atelier gaps).

Adds the nullable `tasks.status_reason` and `ai_work_logs.status_reason`.
Existing rows stay NULL. Reversible: the downgrade drops the columns, losing
the reasons only.

Revision ID: 0065
Revises: 0064
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0065"
down_revision: str | None = "0064"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("tasks", sa.Column("status_reason", sa.String(), nullable=True))
    op.add_column("ai_work_logs", sa.Column("status_reason", sa.String(), nullable=True))


def downgrade() -> None:
    op.drop_column("ai_work_logs", "status_reason")
    op.drop_column("tasks", "status_reason")
