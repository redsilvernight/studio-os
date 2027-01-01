"""Improvement suggestions and their approvals.

Two new tables, nothing existing is touched. Reversible: the downgrade drops
the suggestions only.

Revision ID: 0073
Revises: 0072
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID

revision: str = "0073"
down_revision: str | None = "0072"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_UUID = PGUUID(as_uuid=True)
_NOW = sa.func.now()


def upgrade() -> None:
    op.create_table(
        "improvements",
        sa.Column("id", _UUID, primary_key=True),
        sa.Column(
            "studio_id", _UUID, sa.ForeignKey("studios.id", ondelete="RESTRICT"), nullable=False
        ),
        sa.Column("scope", sa.String(), nullable=False),
        sa.Column("owner_user_id", _UUID, sa.ForeignKey("users.id"), nullable=True),
        sa.Column("project_id", _UUID, sa.ForeignKey("projects.id"), nullable=True),
        sa.Column("state", sa.String(), nullable=False),
        sa.Column("state_reason", sa.String(), nullable=True),
        sa.Column(
            "state_changed_at", sa.DateTime(timezone=True), server_default=_NOW, nullable=False
        ),
        sa.Column("deferred_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("decided_by_user_id", _UUID, sa.ForeignKey("users.id"), nullable=True),
        sa.Column("cause", sa.String(), nullable=False),
        sa.Column("action", sa.String(), nullable=False),
        sa.Column("title", sa.String(), nullable=False),
        sa.Column("summary", sa.String(), nullable=False),
        sa.Column("risk", sa.String(), nullable=False),
        sa.Column("change", JSONB(), nullable=True),
        sa.Column("evidence", JSONB(), nullable=True),
        sa.Column("spent_usd", sa.Numeric(12, 4), nullable=True),
        sa.Column("expected_gain_usd_30d", sa.Numeric(12, 4), nullable=True),
        sa.Column("dedup_key", sa.String(64), nullable=False),
        sa.Column("change_hash", sa.String(64), nullable=False),
        sa.Column("deposited_hash", sa.String(64), nullable=False),
        sa.Column("managers_seen", ARRAY(_UUID), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=_NOW, nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=_NOW, nullable=False),
        sa.CheckConstraint(
            "(scope = 'user' AND owner_user_id IS NOT NULL AND project_id IS NULL)"
            " OR (scope = 'project' AND owner_user_id IS NULL AND project_id IS NOT NULL)"
            " OR (scope = 'studio' AND owner_user_id IS NULL AND project_id IS NULL)",
            name="ck_improvements_scope",
        ),
    )
    op.create_index("ix_improvements_studio_id", "improvements", ["studio_id"])
    op.create_index("ix_improvements_listing", "improvements", ["studio_id", "state", "created_at"])
    op.create_index(
        "uq_improvements_open",
        "improvements",
        ["dedup_key"],
        unique=True,
        postgresql_where=sa.text(
            "state IN ('proposed', 'deferred', 'approved', 'applied', 'failed')"
        ),
    )
    op.create_index(
        "ix_improvements_refusals",
        "improvements",
        ["dedup_key", "change_hash"],
        postgresql_where=sa.text("state = 'refused'"),
    )
    op.create_index(
        "ix_improvements_purge",
        "improvements",
        ["state_changed_at"],
        postgresql_where=sa.text("change IS NOT NULL"),
    )
    op.create_table(
        "improvement_approvals",
        sa.Column(
            "improvement_id",
            _UUID,
            sa.ForeignKey("improvements.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("user_id", _UUID, sa.ForeignKey("users.id"), primary_key=True),
        sa.Column("approved_at", sa.DateTime(timezone=True), server_default=_NOW, nullable=False),
    )


def downgrade() -> None:
    op.drop_table("improvement_approvals")
    op.drop_table("improvements")
