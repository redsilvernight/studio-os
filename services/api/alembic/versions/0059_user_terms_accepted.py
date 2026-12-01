"""Server-side record of the terms acceptance (R3-connexion).

`users.terms_accepted_at` is set by `verify-email` when the person ticked the
terms box. Nullable and additive: older accounts stay null.

Reversible: drop the column.

Revision ID: 0059
Revises: 0058
Create Date: 2026-12-01
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0059"
down_revision: str | None = "0058"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users", sa.Column("terms_accepted_at", sa.DateTime(timezone=True), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("users", "terms_accepted_at")
