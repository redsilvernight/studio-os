"""The internal studio of an existing instance moves to the Pro plan.

0046 attaches every pre-existing user and resource to the internal studio on
the `free` plan, whose limits (5 machines, 5 SSE connections, 30-day
retention...) are below what an instance already in use relies on. When the
instance already has users at upgrade time, the internal studio becomes `pro`.
A fresh install (no user yet, test databases included) keeps `free`.

No billing side effect: the studio has no Stripe customer and no
`billing_past_due_since`, so `studios downgrade-overdue` never selects it.

Downgrade returns the internal studio to `free`, whatever set it to `pro`.

Revision ID: 0067
Revises: 0066
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0067"
down_revision: str | None = "0066"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        "UPDATE studios SET plan = 'pro' "
        "WHERE is_internal AND plan = 'free' AND EXISTS (SELECT 1 FROM users)"
    )


def downgrade() -> None:
    op.execute("UPDATE studios SET plan = 'free' WHERE is_internal")
