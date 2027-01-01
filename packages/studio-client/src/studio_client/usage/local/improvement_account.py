"""What the improvement system costs and proves, per subscription (P02, DEC-0537).

Kept in the daemon's store and never sent: the budget follows the subscription,
which may serve several studios (docs/IMPROVEMENT_CONTRACT.md, D4 to D6, section 8).
An unknown cost is never zero, and only the low estimate of a gain counts.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import ROUND_DOWN, Decimal
from enum import StrEnum
from typing import Any
from uuid import UUID

from studio_contracts.local.improvement_account import (
    MAX_ACCOUNT_PERIODS,
    ImprovementAccountView,
    ImprovementPeriod,
    SpendingRefusal,
)

from studio_client.outbox import OutboxStore
from studio_client.usage.local.base import as_state

# shortcut: one account per workstation; join them if a subscription serves two.
_PREFIX = "improvement.account"
PERIOD = timedelta(days=30)
START_ENVELOPE = Decimal(35)
SHARE_OF_GAINS = Decimal("0.3")
MIN_GAIN_RATIO = 3
ANALYSIS_INTERVAL = timedelta(days=1)
QUALITY_ENVELOPE: Decimal | None = None
"""Not decided yet (contract, section 6): `None` forbids the expense."""
MIN_SAMPLES = 10
"""Measured cases under which a mean cost proves nothing, as for D1."""
_CENT = Decimal("0.01")


class ExpenseKind(StrEnum):
    ANALYSIS = "analysis"
    TEST = "test"
    QUALITY = "quality"
    """Quality nobody can measure: its own envelope."""
    LABORATORY = "laboratory"
    """Quota that would have been lost: in no balance."""


_BUDGETED = frozenset({ExpenseKind.ANALYSIS, ExpenseKind.TEST})


# --- Records --------------------------------------------------------------------


def record_expense(
    store: OutboxStore,
    expense_id: str,
    kind: ExpenseKind,
    at: datetime,
    cost_usd: Decimal | None,
) -> None:
    """Call before the work with its estimate, then again under the same id with
    the measured cost: a work that is abandoned or crashes stays an expense.
    The first date is kept, so a late correction does not change the period."""
    if cost_usd is not None and cost_usd < 0:
        raise ValueError("a cost is never negative")
    key = f"{_PREFIX}.expense.{expense_id}"
    known = as_state(store.get_sync_state(key))
    store.set_sync_state(
        key,
        {
            "at": known.get("at") or _utc(at),
            "kind": kind.value,
            "usd": None if cost_usd is None else str(cost_usd),
        },
    )


def record_gain(
    store: OutboxStore, studio_id: UUID, cause: str, at: datetime, low_usd: Decimal
) -> bool:
    """A gain observed for 30 days, in the period it is proven. False when this
    cause already counted in this studio: two suggestions never add up."""
    if low_usd <= 0:
        raise ValueError("only a positive gain is recorded")
    digest = hashlib.sha256(json.dumps([str(studio_id), cause]).encode()).hexdigest()
    key = f"{_PREFIX}.gain.{digest}"
    if store.get_sync_state(key) is not None:
        return False
    store.set_sync_state(key, {"at": _utc(at), "usd": str(low_usd)})
    return True


def record_human_time(store: OutboxStore, entry_id: str, at: datetime, minutes: int) -> None:
    """Shown next to the amounts, never converted into money."""
    if minutes < 0:
        raise ValueError("a duration is never negative")
    store.set_sync_state(f"{_PREFIX}.human.{entry_id}", {"at": _utc(at), "minutes": minutes})


def resume(store: OutboxStore, now: datetime) -> None:
    """The owner's decision after a stop: earlier losses no longer block."""
    store.set_sync_state(f"{_PREFIX}.resumed", {"at": _utc(now)})


# --- Gains ------------------------------------------------------------------------


@dataclass(frozen=True)
class Observed:
    """One cause over 30 days, from the detector."""

    avoidable_usd: Decimal | None
    calls: int


def observed_gain(before: Observed, after: Observed) -> Decimal | None:
    """Low estimate: the drop, or the drop at the activity of `after` when it
    is smaller, so that a quiet month is not a saving. None: nothing proven."""
    if before.avoidable_usd is None or after.avoidable_usd is None:
        return None
    if before.calls <= 0 or after.calls <= 0:
        return None
    expected = before.avoidable_usd * min(Decimal(1), Decimal(after.calls) / before.calls)
    gain = (expected - after.avoidable_usd).quantize(_CENT, ROUND_DOWN)
    return gain if gain > 0 else None


def quality_gain(
    avoided: Mapping[str, int], costs: Mapping[str, Sequence[Decimal | None]]
) -> tuple[Decimal, set[str]]:
    """Reviews, corrections and bugs avoided, at their mean measured cost; and
    those that prove nothing yet, for lack of enough measured costs."""
    gain = Decimal(0)
    unproven = set()
    for name, count in avoided.items():
        if count <= 0:
            continue
        known = [cost for cost in costs.get(name, ()) if cost is not None]
        if len(known) < MIN_SAMPLES:
            unproven.add(name)
        else:
            gain += count * sum(known, Decimal(0)) / len(known)
    return gain.quantize(_CENT, ROUND_DOWN), unproven


# --- Periods ------------------------------------------------------------------------


@dataclass
class _Period:
    start: datetime
    envelope: Decimal = START_ENVELOPE
    spent: Decimal = Decimal(0)
    unknown: int = 0
    gain: Decimal = Decimal(0)
    minutes: int = 0

    @property
    def end(self) -> datetime:
        return self.start + PERIOD

    def balance(self) -> Decimal | None:
        known = self.gain - self.spent
        # An unknown cost only makes a loss worse.
        return known if not self.unknown or known < 0 else None


def _utc(at: datetime) -> str:
    return at.astimezone(UTC).isoformat()


def _records(store: OutboxStore, name: str) -> list[tuple[datetime, dict[str, Any]]]:
    return [
        (datetime.fromisoformat(str(row["at"])), row)
        for row in store.sync_states(f"{_PREFIX}.{name}.")
    ]


def _expenses(
    store: OutboxStore, kinds: Iterable[ExpenseKind]
) -> list[tuple[datetime, ExpenseKind, Decimal | None]]:
    return [
        (at, ExpenseKind(row["kind"]), None if row["usd"] is None else Decimal(row["usd"]))
        for at, row in _records(store, "expense")
        if row["kind"] in kinds
    ]


def _periods(store: OutboxStore, now: datetime) -> list[_Period]:
    """From the first budgeted expense to the current period, oldest first."""
    expenses = _expenses(store, _BUDGETED)
    if not expenses:
        return []
    start = min(at for at, _, _ in expenses)
    count = max(0, (now - start) // PERIOD) + 1
    periods = [_Period(start + index * PERIOD) for index in range(count)]

    def of(at: datetime) -> _Period:
        """What precedes the first expense, or follows `now`, stays countable."""
        return periods[min(max(0, (at - start) // PERIOD), count - 1)]

    for at, _, cost in expenses:
        if cost is None:
            of(at).unknown += 1
        else:
            of(at).spent += cost
    for at, row in _records(store, "gain"):
        of(at).gain += Decimal(row["usd"])
    for at, row in _records(store, "human"):
        of(at).minutes += int(row["minutes"])
    proven = False
    for previous, period in zip(periods, periods[1:], strict=False):
        proven = proven or previous.gain > 0
        if proven:
            period.envelope = (previous.gain * SHARE_OF_GAINS).quantize(_CENT, ROUND_DOWN)
    return periods


def _stopped(store: OutboxStore, periods: Sequence[_Period]) -> bool:
    """Two losses in a row since the last resumption. The stop holds: without
    analyses the next periods cost nothing, which proves nothing."""
    at = as_state(store.get_sync_state(f"{_PREFIX}.resumed")).get("at")
    resumed = datetime.fromisoformat(str(at)) if at else None
    lost = [
        (balance := period.balance()) is not None
        and balance < 0
        and (resumed is None or period.end > resumed)
        for period in periods[:-1]
    ]
    return any(first and second for first, second in zip(lost, lost[1:], strict=False))


def _blocked(
    store: OutboxStore, periods: Sequence[_Period], now: datetime, cost: Decimal
) -> SpendingRefusal | None:
    if _stopped(store, periods):
        return SpendingRefusal.STOPPED
    current = periods[-1] if periods else _Period(now)
    if current.unknown:
        return SpendingRefusal.UNKNOWN_COST
    left = current.envelope - current.spent
    return SpendingRefusal.BUDGET_EXHAUSTED if left <= 0 or cost > left else None


def spending_refusal(
    store: OutboxStore,
    kind: ExpenseKind,
    now: datetime,
    cost_usd: Decimal,
    possible_gain_usd: Decimal | None,
) -> SpendingRefusal | None:
    """Why this work may not start now. The studio only ever learns « analysis
    not available »: the reason is for the owner of the subscription."""
    if kind not in _BUDGETED:
        if kind is ExpenseKind.LABORATORY or QUALITY_ENVELOPE is None:
            return SpendingRefusal.ENVELOPE_NOT_SET
        spent = [cost for _, _, cost in _expenses(store, {ExpenseKind.QUALITY})]
        if None in spent:
            return SpendingRefusal.UNKNOWN_COST
        total = sum((cost for cost in spent if cost is not None), cost_usd)
        return SpendingRefusal.BUDGET_EXHAUSTED if total > QUALITY_ENVELOPE else None
    if reason := _blocked(store, _periods(store, now), now, cost_usd):
        return reason
    if kind is ExpenseKind.ANALYSIS:
        if possible_gain_usd is None or possible_gain_usd < MIN_GAIN_RATIO * cost_usd:
            return SpendingRefusal.GAIN_TOO_LOW
        if any(now - at < ANALYSIS_INTERVAL for at, _, _ in _expenses(store, {kind})):
            return SpendingRefusal.DAILY_LIMIT
    return None


# --- Display ----------------------------------------------------------------------------


def _usd(amount: Decimal) -> str:
    return str(amount.quantize(_CENT))


def account_view(store: OutboxStore, now: datetime) -> ImprovementAccountView:
    periods = _periods(store, now)
    apart: dict[ExpenseKind, Decimal] = {
        ExpenseKind.QUALITY: Decimal(0),
        ExpenseKind.LABORATORY: Decimal(0),
    }
    unknown = 0
    for _, kind, cost in _expenses(store, apart):
        if cost is None:
            unknown += 1
        else:
            apart[kind] += cost
    return ImprovementAccountView(
        periods=[
            ImprovementPeriod(
                started_at=period.start,
                ended_at=period.end,
                envelope_usd=_usd(period.envelope),
                spent_usd=_usd(period.spent),
                unknown_costs=period.unknown,
                proven_gain_usd=_usd(period.gain),
                balance_usd=None if (balance := period.balance()) is None else _usd(balance),
                human_minutes=period.minutes,
            )
            for period in periods[::-1][:MAX_ACCOUNT_PERIODS]
        ],
        analyses_blocked_by=_blocked(store, periods, now, Decimal(0)),
        quality_spent_usd=_usd(apart[ExpenseKind.QUALITY]),
        quality_envelope_usd=None if QUALITY_ENVELOPE is None else _usd(QUALITY_ENVELOPE),
        laboratory_usd=_usd(apart[ExpenseKind.LABORATORY]),
        unknown_costs_apart=unknown,
    )
