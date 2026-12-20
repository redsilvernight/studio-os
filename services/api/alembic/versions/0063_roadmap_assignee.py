"""Optional roadmap assignee (Roadmaps T5).

Adds the nullable `roadmaps.assignee_user_id`. Existing rows stay unassigned.
Deleting a user only clears the attribution. Reversible: the downgrade drops
the column, losing the attributions only.

Revision ID: 0063
Revises: 0062
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0063"
down_revision: str | None = "0062"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_FK = "fk_roadmaps_assignee_user_id_users"


def upgrade() -> None:
    op.add_column(
        "roadmaps", sa.Column("assignee_user_id", postgresql.UUID(as_uuid=True), nullable=True)
    )
    op.create_foreign_key(
        _FK, "roadmaps", "users", ["assignee_user_id"], ["id"], ondelete="SET NULL"
    )


def downgrade() -> None:
    op.drop_constraint(_FK, "roadmaps", type_="foreignkey")
    op.drop_column("roadmaps", "assignee_user_id")
