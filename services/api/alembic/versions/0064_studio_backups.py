"""Per-studio backups (kind of a studio archive).

Adds `studio_exports.kind` ('export' | 'backup'); existing rows are exports.
Reversible: the downgrade drops the column and deletes nothing else.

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
    op.add_column(
        "studio_exports",
        sa.Column("kind", sa.String(16), nullable=False, server_default=sa.text("'export'")),
    )


def downgrade() -> None:
    op.drop_column("studio_exports", "kind")
