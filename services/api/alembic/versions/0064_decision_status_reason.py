"""Optional decision status reason (refus motivé, R4).

Adds the nullable `decisions.status_reason`. Existing rows stay NULL.
Reversible: the downgrade drops the column, losing the reasons only.

Revision ID: 0064
Revises: 0063
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0064"
down_revision: str | None = "0063"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("decisions", sa.Column("status_reason", sa.String(), nullable=True))


def downgrade() -> None:
    op.drop_column("decisions", "status_reason")
