"""Library unique indexes scoped by studio.

`uq_library_resource_{studio,project,user}` (migration 0009) ignored
`studio_id`: the same (kind, stable_key) in two studios conflicted and leaked
the key's existence. `studio_id` now leads each index.

Upgrade needs no duplicate pre-check: the new indexes are strictly looser than
the old ones, so existing rows always satisfy them. Downgrade restores the
stricter indexes and refuses (explicit error, nothing changed) when rows of
different studios share a key.

Revision ID: 0068
Revises: 0067
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0068"
down_revision: str | None = "0067"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "library_resources"
_NAMES = ("uq_library_resource_studio", "uq_library_resource_project", "uq_library_resource_user")
_OLD = {
    "uq_library_resource_studio": (["kind", "stable_key"], "studio"),
    "uq_library_resource_project": (["kind", "stable_key", "project_id"], "project"),
    "uq_library_resource_user": (["kind", "stable_key", "owner_user_id"], "user"),
}


def _recreate(with_studio: bool) -> None:
    for name in _NAMES:
        cols, scope = _OLD[name]
        op.drop_index(name, table_name=_TABLE)
        op.create_index(
            name,
            _TABLE,
            (["studio_id", *cols] if with_studio else cols),
            unique=True,
            postgresql_where=sa.text(f"scope = '{scope}'"),
        )


def upgrade() -> None:
    _recreate(with_studio=True)


def downgrade() -> None:
    bind = op.get_bind()
    for name in _NAMES:
        cols, scope = _OLD[name]
        group = ", ".join(cols)
        dup = bind.execute(
            sa.text(
                f"SELECT 1 FROM {_TABLE} WHERE scope = '{scope}' "  # noqa: S608 - constants
                f"GROUP BY {group} HAVING count(*) > 1 LIMIT 1"
            )
        ).first()
        if dup:
            raise RuntimeError(
                f"downgrade 0068 refused: duplicate ({group}) across studios in {name}"
            )
    _recreate(with_studio=False)
