"""Application of a suggestion by a workstation: which one, and its pull request.

Nullable columns only, no default: no table rewrite.

Revision ID: 0075
Revises: 0074
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID as PGUUID

revision: str = "0075"
down_revision: str | None = "0074"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "improvements",
        sa.Column(
            "executor_machine_id",
            PGUUID(as_uuid=True),
            sa.ForeignKey("machines.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.add_column("improvements", sa.Column("pull_request_url", sa.String(), nullable=True))


def downgrade() -> None:
    op.drop_column("improvements", "pull_request_url")
    op.drop_column("improvements", "executor_machine_id")
