"""Structured brief of a task: objective, criteria, files, references, out of scope.

Adds five nullable columns to `tasks`, no default and no constraint to check: no
table rewrite, no scan, existing rows stay NULL (no brief). Reversible: the
downgrade drops the columns, losing the briefs only.

Revision ID: 0071
Revises: 0070
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0071"
down_revision: str | None = "0070"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_COLUMNS = (
    sa.Column("objective", sa.String(), nullable=True),
    sa.Column("acceptance_criteria", JSONB(), nullable=True),
    sa.Column("files", JSONB(), nullable=True),
    sa.Column("source_references", JSONB(), nullable=True),
    sa.Column("out_of_scope", sa.String(), nullable=True),
)


def upgrade() -> None:
    for column in _COLUMNS:
        op.add_column("tasks", column.copy())


def downgrade() -> None:
    for column in reversed(_COLUMNS):
        op.drop_column("tasks", column.name)
