"""Self-registered accounts write in their studios (R3-connexion, DEC-0109 amended).

Sign-up used to create `readonly` accounts, which `ensure_can_write` blocks
everywhere: a new owner could create a project but no task. Sign-up now creates
`developer` accounts; this backfills the existing ones. A self-registered
account is recognised as: `readonly`, e-mail verified, and no membership in the
internal studio (since S2 sign-up never joins it, while every provisioned
account does). Accounts registered before S2 sit in the internal studio and
stay `readonly`.

Known limit: a provisioned `readonly` account an admin removed from the
internal studio matches the same rule and is promoted too; downgrade also
demotes a provisioned `developer` who left the internal studio. Count the
matching rows before applying on a populated database.

Writes stay bounded by the studio role (`viewer` never writes) and provisioning
outside the internal studio needs `owner`/`admin` (`authz.can_provision`).

Reversible: the same accounts go back to `readonly`.

Revision ID: 0060
Revises: 0059
Create Date: 2026-12-01
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0060"
down_revision: str | None = "0059"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None

_SELF_REGISTERED = """
    email_verified_at IS NOT NULL
    AND NOT EXISTS (
        SELECT 1 FROM studio_memberships m
        WHERE m.user_id = users.id
          AND m.studio_id = '00000000-0000-0000-0000-000000000001'
    )
"""


def upgrade() -> None:
    op.execute(
        f"UPDATE users SET role = 'developer' WHERE role = 'readonly' AND {_SELF_REGISTERED}"
    )


def downgrade() -> None:
    op.execute(
        f"UPDATE users SET role = 'readonly' WHERE role = 'developer' AND {_SELF_REGISTERED}"
    )
