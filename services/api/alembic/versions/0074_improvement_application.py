"""Application of a validated suggestion: what it changed, the restorable
deletion of a definition and the last library pass of each workstation.

Nullable columns only, no default: no table rewrite. The downgrade loses the
link between a suggestion and its version, and a deleted definition is listed
again as `deprecated`.

Revision ID: 0074
Revises: 0073
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID

revision: str = "0074"
down_revision: str | None = "0073"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "library_resources", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column("machines", sa.Column("library_sync", JSONB(), nullable=True))
    op.add_column(
        "improvements", sa.Column("applied_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column(
        "improvements",
        sa.Column(
            "applied_resource_id",
            PGUUID(as_uuid=True),
            sa.ForeignKey("library_resources.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.add_column("improvements", sa.Column("applied_version", sa.Integer(), nullable=True))
    op.add_column("improvements", sa.Column("previous_version", sa.Integer(), nullable=True))


def downgrade() -> None:
    for name in ("previous_version", "applied_version", "applied_resource_id", "applied_at"):
        op.drop_column("improvements", name)
    op.drop_column("machines", "library_sync")
    op.drop_column("library_resources", "deleted_at")
