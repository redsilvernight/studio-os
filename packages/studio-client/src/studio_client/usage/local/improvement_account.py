"""What the improvement system costs and proves, per subscription (P02, DEC-0537).

Kept in its own file and never sent: the budget follows the subscription, which
may serve several studios and profiles, and a new enrolment must not reset it
(docs/IMPROVEMENT_CONTRACT.md, D4 to D6, section 8). An unknown cost is never zero,
and only the low estimate of a gain counts. `now` is always the time of the call.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from collections.abc import Iterable, Iterator, Mapping, Sequence
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import ROUND_DOWN, Decimal
from enum import StrEnum
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

from pydantic import ValidationError
from studio_contracts.local.improvement_account import (
    MAX_ACCOUNT_PERIODS,
    ImprovementAccountView,
    ImprovementPeriod,
    ImprovementTrial,
    ImprovementTrialEnd,
    SpendingRefusal,
)

from studio_client.outbox import OutboxStore, connect, transaction
from studio_client.usage.local.base import as_state

# shortcut: one account per workstation; join them if a subscription is used on two.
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


@contextmanager
def open_account(data_root: Path) -> Iterator[OutboxStore]:
    """Openings wait for each other, in every process: SQLite does not queue the
    switch to WAL nor the creation of the tables. The empty lock file stays."""
    data_root.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(data_root / "improvement-account.lock", timeout=30)) as lock:
        lock.execute("BEGIN EXCLUSIVE")
        connection = connect(data_root / "improvement-account.db")
    try:
        yield OutboxStore(connection)
    finally:
        connection.close()


@contextmanager
def _writing(store: OutboxStore, now: datetime) -> Iterator[None]:
    """One writer at a time from the reading on, committed at the end. A stop
    already reached is kept first: a later correction must not lift it."""
    with transaction(store.connection):
        store.connection.execute("BEGIN IMMEDIATE")
        if _stopped(store, _periods(store, now)):
            store.set_sync_state(f"{_PREFIX}.stopped", {"at": _utc(now)})
        yield


# --- Records --------------------------------------------------------------------


def start_expense(
    store: OutboxStore,
    expense_id: str,
    kind: ExpenseKind,
    now: datetime,
    estimate_usd: Decimal,
    possible_gain_usd: Decimal | None = None,
) -> SpendingRefusal | None:
    """Call before any work: checks the budget and records the estimate at once,
    so that two works never share the same money. A refusal records nothing.
    One id per attempt: a known one would erase a measured cost."""
    with _writing(store, now):
        if store.get_sync_state(f"{_PREFIX}.expense.{expense_id}") is not None:
            raise ValueError("this expense is already recorded")
        refusal = _spending_refusal(store, kind, now, estimate_usd, possible_gain_usd)
        if refusal is None:
            _set_expense(store, expense_id, kind, now, estimate_usd)
    return refusal


def record_expense(
    store: OutboxStore,
    expense_id: str,
    kind: ExpenseKind,
    now: datetime,
    cost_usd: Decimal | None,
) -> None:
    """The measured cost, under the id of `start_expense`. Never called for a
    work that is abandoned or crashes: its estimate stays an expense."""
    with _writing(store, now):
        _set_expense(store, expense_id, kind, now, cost_usd)


def _set_expense(
    store: OutboxStore,
    expense_id: str,
    kind: ExpenseKind,
    now: datetime,
    cost_usd: Decimal | None,
) -> None:
    """The first date is kept: a late correction does not change the period."""
    if cost_usd is not None and cost_usd < 0:
        raise ValueError("a cost is never negative")
    key = f"{_PREFIX}.expense.{expense_id}"
    known = as_state(store.get_sync_state(key))
    store.set_sync_state(
        key,
        {
            "at": known.get("at") or _utc(now),
            "kind": kind.value,
            "usd": None if cost_usd is None else str(cost_usd),
        },
    )


def record_gain(
    store: OutboxStore, studio_id: UUID, cause: str, now: datetime, low_usd: Decimal
) -> bool:
    """A gain observed for 30 days, in the period it is proven. False when this
    cause already counted in this studio: two suggestions never add up."""
    if low_usd <= 0:
        raise ValueError("only a positive gain is recorded")
    digest = hashlib.sha256(json.dumps([str(studio_id), cause]).encode()).hexdigest()
    key = f"{_PREFIX}.gain.{digest}"
    with _writing(store, now):
        if store.get_sync_state(key) is not None:
            return False
        store.set_sync_state(key, {"at": _utc(now), "usd": str(low_usd)})
    return True


def record_human_time(store: OutboxStore, entry_id: str, now: datetime, minutes: int) -> None:
    """Shown next to the amounts, never converted into money."""
    if minutes < 0:
        raise ValueError("a duration is never negative")
    with _writing(store, now):
        store.set_sync_state(f"{_PREFIX}.human.{entry_id}", {"at": _utc(now), "minutes": minutes})


def resume(store: OutboxStore, now: datetime) -> None:
    """The owner's decision after a stop: earlier losses no longer block.
    Without a stop it does nothing, so that no loss is forgotten in advance."""
    with _writing(store, now):
        if _stopped(store, _periods(store, now)):
            store.set_sync_state(f"{_PREFIX}.resumed", {"at": _utc(now)})


def analyst_enabled(store: OutboxStore) -> bool:
    return as_state(store.get_sync_state(f"{_PREFIX}.analyst")).get("enabled") is True


def enable_analyst(store: OutboxStore, now: datetime, enabled: bool) -> None:
    """The owner's agreement to the analyses of this workstation (D7), or its withdrawal,
    which also withdraws the one given to a waiting trial."""
    with _writing(store, now):
        if not enabled:
            store.set_sync_state(f"{_PREFIX}.trial", {})
        store.set_sync_state(f"{_PREFIX}.analyst", {"enabled": enabled, "at": _utc(now)})


def keep_trial(
    store: OutboxStore, now: datetime, trial: ImprovementTrial, work: Mapping[str, Any]
) -> bool:
    """What the owner is asked about, and what the analyst needs to go on. False when they
    withdrew the analyses in the meantime."""
    with _writing(store, now):
        if not analyst_enabled(store):
            return False
        shown = trial.model_dump(mode="json")
        store.set_sync_state(f"{_PREFIX}.trial", {"shown": shown, "work": dict(work)})
    return True


def waiting_trial(store: OutboxStore) -> tuple[ImprovementTrial, dict[str, Any]] | None:
    kept = as_state(store.get_sync_state(f"{_PREFIX}.trial"))
    try:
        return ImprovementTrial.model_validate(kept["shown"]), as_state(kept["work"])
    except (KeyError, ValidationError):  # none, or kept by another version
        return None


def decide_trial(store: OutboxStore, now: datetime, trial_id: UUID, accepted: bool) -> None:
    """Only for the text that was shown, and while it waits: anything else changes nothing."""
    with _writing(store, now):
        kept = waiting_trial(store)
        if kept is None or kept[0].id != trial_id or now >= kept[0].expires_at:
            return
        if accepted:
            _update_trial(store, *kept, accepted=True)
        else:
            store.set_sync_state(f"{_PREFIX}.trial", {})
            _end_trial(store, kept[0], "refused")


def ask_again(store: OutboxStore, now: datetime, trial_id: UUID, estimated_usd: Decimal) -> None:
    """The trial now costs more than what the owner agreed to. Under another id, so that
    an answer to the old price is not one to the new."""
    with _writing(store, now):
        kept = waiting_trial(store)
        if kept is not None and kept[0].id == trial_id:
            _update_trial(
                store, *kept, id=uuid4(), accepted=False, estimated_usd=str(estimated_usd)
            )


def take_trial(store: OutboxStore, now: datetime, trial_id: UUID) -> bool:
    """Removes it, before the bench is paid: a crash never pays for it twice. False when
    the owner refused it in the meantime."""
    with _writing(store, now):
        kept = waiting_trial(store)
        if kept is None or kept[0].id != trial_id or not kept[0].accepted:
            return False
        store.set_sync_state(f"{_PREFIX}.trial", {})
        _end_trial(store, kept[0], "running")
    return True


def end_trial(store: OutboxStore, now: datetime, trial: ImprovementTrial, state: str) -> None:
    with _writing(store, now):
        _end_trial(store, trial, state)


def close_cut_trial(store: OutboxStore, now: datetime) -> None:
    """Nothing runs when this is called: a trial still running was cut by a stop."""
    end = last_trial(store)
    if end is not None and end.state == "running":
        with _writing(store, now):
            cut = end.model_copy(update={"state": "failed"})
            store.set_sync_state(f"{_PREFIX}.trial_end", cut.model_dump(mode="json"))


def last_trial(store: OutboxStore) -> ImprovementTrialEnd | None:
    try:
        return ImprovementTrialEnd.model_validate(store.get_sync_state(f"{_PREFIX}.trial_end"))
    except ValidationError:  # none, or kept by another version
        return None


def _end_trial(store: OutboxStore, trial: ImprovementTrial, state: str) -> None:
    end: dict[str, object] = {"id": str(trial.id), "title": trial.title, "state": state}
    store.set_sync_state(f"{_PREFIX}.trial_end", end)


def _update_trial(
    store: OutboxStore, trial: ImprovementTrial, work: dict[str, Any], **changes: object
) -> None:
    shown = trial.model_copy(update=changes).model_dump(mode="json")
    store.set_sync_state(f"{_PREFIX}.trial", {"shown": shown, "work": work})


def spending_refusal(
    store: OutboxStore, kind: ExpenseKind, now: datetime, estimate_usd: Decimal
) -> SpendingRefusal | None:
    """What `start_expense` would answer. Nothing is recorded."""
    return _spending_refusal(store, kind, now, estimate_usd, None)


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

    def lost(self) -> bool:
        """An unknown cost that no gain faces is a loss, whatever its amount."""
        return self.gain < self.spent or (self.unknown > 0 and self.gain == 0)


def _utc(at: datetime) -> str:
    return at.astimezone(UTC).isoformat()


def _date(store: OutboxStore, name: str) -> datetime | None:
    at = as_state(store.get_sync_state(f"{_PREFIX}.{name}")).get("at")
    return datetime.fromisoformat(str(at)) if at else None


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
    for previous, period in zip(periods, periods[1:], strict=False):
        if previous.gain > 0:  # else the starting envelope: 0 would end every analysis
            period.envelope = (previous.gain * SHARE_OF_GAINS).quantize(_CENT, ROUND_DOWN)
    return periods


def _stopped(store: OutboxStore, periods: Sequence[_Period]) -> bool:
    """Two losses in a row since the last resumption. The stop holds: without
    analyses the next periods cost nothing, which proves nothing."""
    stopped, resumed = (_date(store, name) for name in ("stopped", "resumed"))
    if stopped is not None and (resumed is None or stopped > resumed):
        return True
    lost = [period.lost() and (resumed is None or period.end > resumed) for period in periods[:-1]]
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


def _spending_refusal(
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
    trial = waiting_trial(store)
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
        analyst_enabled=analyst_enabled(store),
        trial=trial[0] if trial and now < trial[0].expires_at else None,
        last_trial=last_trial(store),
    )
