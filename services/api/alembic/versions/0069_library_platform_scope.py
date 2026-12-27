"""Library `platform` scope: a catalog shared by every studio (DEC-0517).

`library_resources.studio_id` becomes nullable, NULL exactly for
`scope = 'platform'` (check constraint), unique per (kind, stable_key). The
other library tables (versions, links, locks) carry no `studio_id`. Downgrade
refuses (explicit error, nothing changed) while platform rows exist.

Revision ID: 0069
Revises: 0068
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0069"
down_revision: str | None = "0068"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "library_resources"
_CHECK = "ck_library_resource_platform_studio"
_INDEX = "uq_library_resource_platform"


def upgrade() -> None:
    op.alter_column(_TABLE, "studio_id", nullable=True)
    op.create_check_constraint(_CHECK, _TABLE, "(scope = 'platform') = (studio_id IS NULL)")
    op.create_index(
        _INDEX,
        _TABLE,
        ["kind", "stable_key"],
        unique=True,
        postgresql_where=sa.text("scope = 'platform'"),
    )


def downgrade() -> None:
    row = op.get_bind().execute(
        sa.text("SELECT 1 FROM library_resources WHERE scope = 'platform' LIMIT 1")
    )
    if row.first():
        raise RuntimeError("downgrade 0069 refused: platform library resources exist")
    op.drop_index(_INDEX, table_name=_TABLE)
    op.drop_constraint(_CHECK, _TABLE, type_="check")
    op.alter_column(_TABLE, "studio_id", nullable=False)
