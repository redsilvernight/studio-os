"""Foundational decisions: always injected in a prepared context.

Adds four nullable columns to `decisions`, no default and no constraint to
check: no table rewrite, no scan, existing rows stay NULL (not foundational).
Reversible: the downgrade drops the columns, losing the foundational level and
its summaries only.

Revision ID: 0070
Revises: 0069
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID as PGUUID

revision: str = "0070"
down_revision: str | None = "0069"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_COLUMNS = (
    sa.Column("foundational_status", sa.String(), nullable=True),
    sa.Column("foundational_summary", sa.String(500), nullable=True),
    sa.Column("foundational_validated_by", PGUUID(as_uuid=True), nullable=True),
    sa.Column("foundational_validated_at", sa.DateTime(timezone=True), nullable=True),
)


def upgrade() -> None:
    for column in _COLUMNS:
        op.add_column("decisions", column.copy())


def downgrade() -> None:
    for column in reversed(_COLUMNS):
        op.drop_column("decisions", column.name)
