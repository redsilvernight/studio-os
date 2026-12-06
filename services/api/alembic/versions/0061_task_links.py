"""Optional links between tasks (`task_links`): never blocking, same project.

Additive: one new table. Downgrade drops it, and the links with it.

Revision ID: 0061
Revises: 0060
Create Date: 2026-12-05
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0061"
down_revision: str | None = "0060"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    uuid = postgresql.UUID(as_uuid=True)
    op.create_table(
        "task_links",
        sa.Column("id", uuid, primary_key=True),
        sa.Column("project_id", uuid, sa.ForeignKey("projects.id"), nullable=False),
        sa.Column(
            "from_task_id", uuid, sa.ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column(
            "to_task_id", uuid, sa.ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("kind", sa.String(), nullable=False),
        sa.Column("origin", sa.String(), nullable=False),
        sa.Column("actor_type", sa.String(), nullable=False),
        sa.Column("actor_id", uuid, nullable=False),
        sa.Column("agent_id", uuid, sa.ForeignKey("agents.id"), nullable=True),
        sa.Column("machine_id", uuid, sa.ForeignKey("machines.id"), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.UniqueConstraint("from_task_id", "to_task_id", "kind", name="uq_task_link"),
        sa.CheckConstraint("from_task_id <> to_task_id", name="ck_task_link_not_self"),
        sa.CheckConstraint("kind IN ('follows', 'related')", name="ck_task_link_kind"),
    )
    op.create_index("ix_task_links_project_id", "task_links", ["project_id"])
    op.create_index("ix_task_links_to_task_id", "task_links", ["to_task_id"])


def downgrade() -> None:
    op.drop_table("task_links")
