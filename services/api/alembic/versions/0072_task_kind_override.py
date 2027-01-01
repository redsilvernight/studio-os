"""Task kind set by a person, which the classification rules never replace.

Adds one nullable column to `tasks`, no default: no table rewrite, no scan.
Reversible: the downgrade drops the column, losing the manual kinds only.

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


def downgrade() -> None:
    op.drop_column("tasks", "kind_override")
