"""Measure of an applied suggestion and its way back.

Nullable columns only, no default: no table rewrite.

Revision ID: 0076
Revises: 0075
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0076"
down_revision: str | None = "0075"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_COLUMNS = (
    "result",
    "measured_gain_usd_30d",
    "revert_requested_at",
    "revert_pull_request_url",
    "previous_changed_at",
)


def upgrade() -> None:
    moment = sa.DateTime(timezone=True)
    types = (JSONB(), sa.Numeric(12, 4), moment, sa.String(), moment)
    for name, kind in zip(_COLUMNS, types, strict=True):
        op.add_column("improvements", sa.Column(name, kind, nullable=True))


def downgrade() -> None:
    for name in reversed(_COLUMNS):
        op.drop_column("improvements", name)
