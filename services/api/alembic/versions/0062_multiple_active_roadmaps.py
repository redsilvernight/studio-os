"""Several `active` roadmaps per project: drop the partial unique index.

Downgrade recreates it. It refuses to run, without touching data, while a
project still has more than one `active` roadmap.

Revision ID: 0062
Revises: 0061
Create Date: 2026-12-05
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0062"
down_revision: str | None = "0061"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None

INDEX = "uq_roadmaps_one_active_per_project"


def upgrade() -> None:
    op.drop_index(INDEX, table_name="roadmaps")


def downgrade() -> None:
    crowded = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT project_id FROM roadmaps WHERE status = 'active' "
                "GROUP BY project_id HAVING count(*) > 1 ORDER BY project_id LIMIT 10"
            )
        )
        .scalars()
        .all()
    )
    if crowded:
        raise RuntimeError(
            "cannot downgrade below 0062: several active roadmaps in project(s) "
            + ", ".join(str(project_id) for project_id in crowded)
            + "; complete or archive all but one per project first"
        )
    op.create_index(
        INDEX,
        "roadmaps",
        ["project_id"],
        unique=True,
        postgresql_where=sa.text("status = 'active'"),
    )
