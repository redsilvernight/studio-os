"""Studio-scope library keys are unique per studio, not globally.

`uq_library_resource_studio` covered (kind, stable_key) across every studio, so
a second studio could not hold a definition whose key another studio already
used. The index now includes `studio_id`. Reversible: the downgrade restores
the global index and fails if two studios already share a key.

Revision ID: 0067
Revises: 0066
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0067"
down_revision: str | None = "0066"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_INDEX = "uq_library_resource_studio"
_WHERE = sa.text("scope = 'studio'")


def upgrade() -> None:
    op.drop_index(_INDEX, table_name="library_resources")
    op.create_index(
        _INDEX,
        "library_resources",
        ["studio_id", "kind", "stable_key"],
        unique=True,
        postgresql_where=_WHERE,
    )


def downgrade() -> None:
    op.drop_index(_INDEX, table_name="library_resources")
    op.create_index(
        _INDEX,
        "library_resources",
        ["kind", "stable_key"],
        unique=True,
        postgresql_where=_WHERE,
    )
