"""What an applied suggestion changed on this workstation: the sessions since,
against as many days before (docs/IMPROVEMENT_CONTRACT.md, sections 2 and 7).
Nothing but ratios and counters leaves; the server gives the verdict."""

from __future__ import annotations

import logging
import math
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from decimal import ROUND_DOWN, Decimal
from pathlib import Path
from statistics import fmean
from typing import Any
from uuid import UUID

from studio_contracts.improvements import (
    Improvement,
    ImprovementMeasure,
    ImprovementState,
    ImprovementSummary,
    MeasuredChange,
    TaskSize,
)

from studio_client.api_client import StudioApiClient
from studio_client.errors import StudioApiError
from studio_client.outbox import OutboxStore, transaction
from studio_client.usage.local.base import as_state, parse_timestamp
from studio_client.usage.local.improvement_account import (
    Observed,
    observed_gain,
    open_account,
    record_gain,
)
from studio_client.usage.local.improvement_detector import (
    _UNSIZED_KINDS,
    Profiles,
    _Found,
    _repeated_errors,
    _tasks,
    studio_profiles,
)
from studio_client.usage.local.pricing import PriceTable
from studio_client.usage.local.signals import project_studios, studio_signals

logger = logging.getLogger(__name__)

_LEFT = (403, 404, 409)
"""No longer readable, or decided meanwhile: this suggestion only is left aside."""

_STATE_PREFIX = "improvement.watch"
_INTERVAL = timedelta(hours=24)
_Z = 2.1
"""95 % with about twenty values, the least the server concludes on."""
_CENT = Decimal("0.01")

Sessions = list[dict[str, Any]]


def _sides(
    sessions: Iterable[dict[str, Any]], applied: datetime, days: int, project: UUID | None
) -> tuple[Sessions, Sessions]:
    """Whole sessions before, then after. One that was open on the day of the
    application keeps its old context: it is on neither side."""
    day = applied.astimezone(UTC).date()
    first, turn = (day - timedelta(days=days)).isoformat(), day.isoformat()
    before, after = [], []
    for session in sessions:
        buckets = session["buckets"]
        if not buckets or (project and {item["project_id"] for item in buckets} != {str(project)}):
            continue
        seen = [item["day"] for item in buckets]
        if first <= min(seen) and max(seen) < turn:
            before.append(session)
        elif min(seen) > turn:
            after.append(session)
    return before, after


def _ratio(log_ratio: float, error: float) -> tuple[float, float]:
    """An interval of relative change, kept finite for a tiny sample."""
    low, high = (min(log_ratio + sign * _Z * error, 20.0) for sign in (-1, 1))
    return math.expm1(low), math.expm1(high)


def _errors(before: Sessions, after: Sessions, label: str) -> MeasuredChange | None:
    """Errors per call. They come in bursts: the spread between sessions widens
    the interval."""
    sides = []
    for sessions in (before, after):
        counts = []
        for session in sessions:
            calls = sum(sum(item["models"].values()) for item in session["buckets"])
            if calls and all(item["errors"] is not None for item in session["buckets"]):
                errors = sum(item["errors"].get(label, 0) for item in session["buckets"])
                counts.append((errors, calls))
        if not counts:
            return None
        sides.append(counts)
    rates, variance, spread = [], 0.0, 0.0
    for counts in sides:
        errors, calls = (sum(column) for column in zip(*counts, strict=True))
        rates.append((errors + 0.5) / calls)
        variance += 1 / (errors + 0.5)
        if errors:
            mean = errors / calls
            spread += sum((found - mean * n) ** 2 / (mean * n) for found, n in counts)
    freedom = sum(map(len, sides)) - 2
    burst = max(1.0, spread / freedom) if freedom > 0 else 1.0
    low, high = _ratio(math.log(rates[1] / rates[0]), math.sqrt(variance * burst))
    return MeasuredChange(before=len(sides[0]), after=len(sides[1]), low=low, high=high)


def _costs(
    before: Sessions, after: Sessions, every: Sessions, profiles: Profiles, prices: PriceTable
) -> tuple[MeasuredChange | None, Decimal]:
    """Finished tasks of the same kind and size, and what those since cost, among
    those compared. A task worked on both sides is on neither."""
    whole: Counter[str] = Counter()
    for session in every:
        whole.update({item["task_id"] for item in session["usage"] if item["task_id"]})
    groups: dict[tuple[str, str], tuple[list[float], list[float]]] = defaultdict(lambda: ([], []))
    costs: dict[tuple[str, str], Decimal] = defaultdict(Decimal)
    for side, sessions in enumerate((before, after)):
        for task_id, task in _tasks(sessions, prices, "").items():
            kind, size = profiles.get(task_id, (None, TaskSize.UNKNOWN))
            cost = task.cost()
            if (
                cost is None
                or kind is None
                or kind in _UNSIZED_KINDS
                or size == TaskSize.UNKNOWN
                or len(task.sessions) != whole[task_id]
            ):
                continue
            groups[kind, size][side].append(math.log(cost))
            costs[kind, size] += cost if side else 0
    spent = Decimal(0)
    weight = gap = squares = 0.0
    counts, freedom = [0, 0], 0
    for group, (old, new) in groups.items():
        if not old or not new:
            continue
        spent += costs[group]
        share = len(old) * len(new) / (len(old) + len(new))
        weight += share
        gap += share * (fmean(new) - fmean(old))
        for side, values in enumerate((old, new)):
            squares += sum((value - fmean(values)) ** 2 for value in values)
            counts[side] += len(values)
            freedom += len(values) - 1
    if not weight or freedom <= 0:
        return None, spent
    low, high = _ratio(gap / weight, math.sqrt(squares / freedom / weight))
    return MeasuredChange(before=counts[0], after=counts[1], low=low, high=high), spent


def _main_model(sessions: Sessions) -> str | None:
    calls: Counter[str] = Counter()
    for session in sessions:
        for item in session["buckets"]:
            calls.update(item["models"])
    return calls.most_common(1)[0][0] if calls else None


def _calls(sessions: Sessions) -> int:
    return sum(sum(item["models"].values()) for s in sessions for item in s["buckets"])


def measure(
    row: ImprovementSummary,
    sessions: Sessions,
    profiles: Profiles,
    prices: PriceTable,
    now: datetime,
) -> ImprovementMeasure | None:
    if row.applied_at is None:
        return None
    days = (now - row.applied_at).days
    before, after = _sides(sessions, row.applied_at, days, row.project_id)
    cost, spent = _costs(before, after, sessions, profiles, prices)
    label = row.cause.removeprefix("error:") if row.cause.startswith("error:") else None
    cause = _errors(before, after, label) if label else None
    gain: Decimal | None = None
    if label:
        sides = []
        for side in (before, after):
            found: dict[str, _Found] = defaultdict(_Found)
            _repeated_errors(side, prices, "", found)
            mine = found[row.cause]
            sides.append(Observed(None if mine.unpriced else mine.avoidable, _calls(side)))
        gain = observed_gain(*sides)
        # Never more than the least favourable end of the interval allows.
        most = observed_gain(sides[0], Observed(Decimal(0), sides[1].calls))
        if gain is not None and most is not None and cause is not None and cause.high < 0:
            gain = min(gain, most * Decimal(-cause.high))
        else:
            gain = None
    elif cost is not None and cost.high < 0:
        # What the same tasks would have cost, at the least favourable end.
        gain = spent * (1 / (1 + Decimal(cost.high)) - 1)
    if gain is not None:
        gain = (gain * 30 / days).quantize(_CENT, ROUND_DOWN) if days else None
    return ImprovementMeasure(
        expected_version=row.version,
        window_days=days,
        cause=cause,
        cost=cost,
        same_model=_main_model(before) == _main_model(after),
        gain_usd_30d=gain or None,
    )


async def watch_applied(
    store: OutboxStore,
    client: StudioApiClient,
    prices: PriceTable,
    data_root: Path,
    found_here: Callable[[str], Mapping[str, Any]],
    clock: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> None:
    """Once a day and a studio. `found_here`: the causes this workstation had
    deposited, which alone are measured here."""
    if prices.currency != "USD":
        return
    now = clock()
    for studio in sorted(set(project_studios(store).values())):
        key = f"{_STATE_PREFIX}.{studio}"
        state = as_state(store.get_sync_state(key))
        asked = parse_timestamp(state.get("asked_at"))
        causes = found_here(studio)
        if not causes or (asked is not None and now - asked < _INTERVAL):
            continue
        measured: list[str] = list(state.get("measured") or [])

        def keep(key: str = key, measured: Sequence[str] = measured) -> None:
            with transaction(store.connection):
                store.set_sync_state(key, {"asked_at": now.isoformat(), "measured": list(measured)})

        keep()  # an error also waits for the next day
        named = client.for_studio(UUID(studio))
        try:
            rows = await named.list_improvements(ImprovementState.APPLIED)
            # An answer that was lost: the verdict is read again.
            for known in [item for item in measured if item not in {str(row.id) for row in rows}]:
                try:
                    _account(data_root, studio, await named.get_improvement(UUID(known)), now)
                except StudioApiError as exc:
                    if exc.status_code not in _LEFT:
                        raise
                measured.remove(known)
                keep()
            for row in rows:
                if not row.measure_due or row.cause not in causes:
                    if str(row.id) in measured:  # an answer came: the next may be another's
                        measured.remove(str(row.id))
                        keep()
                    continue
                told = measure(
                    row,
                    studio_signals(store, UUID(studio)),
                    studio_profiles(store, studio),
                    prices,
                    now,
                )
                if told is None:
                    continue
                if str(row.id) not in measured:
                    measured.append(str(row.id))
                    keep()  # before sending: the gain belongs to who measured
                try:
                    _account(data_root, studio, await named.measure_improvement(row.id, told), now)
                except StudioApiError as exc:
                    if exc.status_code not in _LEFT:
                        raise
                measured.remove(str(row.id))  # only a lost answer is read again
                keep()
        except StudioApiError as exc:
            logger.info("improvement measure postponed: %s", type(exc).__name__)


def _account(data_root: Path, studio: str, row: Improvement, now: datetime) -> None:
    if row.state is ImprovementState.CONFIRMED and row.measured_gain_usd_30d:
        with open_account(data_root) as account:
            record_gain(account, UUID(studio), row.cause, now, row.measured_gain_usd_30d)
