"""Daily detection of what makes the work of a studio cost too much (P01, DEC-0537).

Runs on the workstation only, from the signals already kept in the daemon's
store, for one studio at a time: a median, a count or an anomaly never mixes
two studios. It finds causes, not solutions. Thresholds, replay and limits:
docs/IMPROVEMENT_DETECTION.md.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from statistics import median
from typing import Any
from uuid import UUID

from studio_contracts.improvements import TaskKind, TaskSize

from studio_client.api_client import StudioApiClient
from studio_client.errors import StudioApiError
from studio_client.outbox import OutboxStore
from studio_client.usage.local.base import BilledTokens, as_state, parse_timestamp
from studio_client.usage.local.pricing import PriceTable
from studio_client.usage.local.signals import project_studios, studio_signals

logger = logging.getLogger(__name__)

WINDOW = timedelta(days=30)
MIN_COMPARABLE = 10
"""Other tasks of the same kind and size (D1): under it, no alert."""
COST_RATIO = 2
MIN_AVOIDABLE = Decimal(2)
"""USD a task exceeds its threshold by, or a repeated error wastes in the
window: below, no analysis can pay for itself."""
FACTOR_MIN = 0.5
MIN_ERROR_SESSIONS = 3
# The number of files says nothing about the work of writing or of an audit.
_UNSIZED_KINDS = frozenset({TaskKind.UNKNOWN, TaskKind.DOCUMENTATION, TaskKind.AUDIT})
# A failed test or an unrecognised text is not a cause one can act on.
_IGNORED_CAUSES = frozenset({"command_failed", "other"})
MAX_PROFILE_REQUESTS = 30
"""Of the 50 requests a workstation may add per day (contract, section 9)."""

_STATE_KEY = "improvement.detection"
_ANOMALIES_PREFIX = "improvement.anomalies"
_PROFILES_PREFIX = "improvement.profiles"
_INTERVAL = timedelta(hours=24)

Profiles = Mapping[str, tuple[str, str]]


@dataclass
class _Task:
    cost: Decimal | None = Decimal(0)
    last: str = ""
    calls: int = 0
    context: int = 0
    subagent_calls: int = 0
    projects: set[str] = field(default_factory=set)
    sessions: set[str] = field(default_factory=set)

    def mean_context(self) -> float:
        return self.context / self.calls if self.calls else 0


@dataclass
class _Found:
    tasks: set[str] = field(default_factory=set)
    sessions: set[str] = field(default_factory=set)
    projects: set[str] = field(default_factory=set)
    occurrences: int = 0
    avoidable: Decimal = Decimal(0)


def _cost(usage: Iterable[Mapping[str, Any]], prices: PriceTable) -> Decimal | None:
    """None as soon as one part has no price: an unknown cost is never zero."""
    total = Decimal(0)
    for bucket in usage:
        tokens = BilledTokens(
            input=bucket.get("normal"),
            output=bucket.get("out"),
            cache_read=bucket.get("read"),
            cache_write=bucket.get("write"),
            cache_write_1h=bucket.get("write_1h"),
        )
        if not tokens.total():
            continue
        value = prices.estimate(bucket.get("model"), tokens)
        if value is None:
            return None
        total += value
    return total


def _tasks(sessions: Iterable[Mapping[str, Any]], prices: PriceTable) -> dict[str, _Task]:
    tasks: dict[str, _Task] = defaultdict(_Task)
    for session in sessions:
        for bucket in session["usage"]:
            if bucket["task_id"] is None:
                continue
            task = tasks[bucket["task_id"]]
            cost = _cost([bucket], prices)
            task.cost = None if cost is None or task.cost is None else task.cost + cost
            task.last = max(task.last, bucket["last"][:10])
            task.projects.add(bucket["project_id"])
            task.sessions.add(session["native_id"])
        for bucket in session["buckets"]:
            if bucket["task_id"] is not None:
                task = tasks[bucket["task_id"]]
                task.calls += bucket["calls"]
                task.context += bucket["context_sum"] or 0
                task.subagent_calls += bucket["subagent_calls"] or 0
    return tasks


def _factor(task: _Task, peers: list[_Task]) -> str:
    """What sets the task apart the most, relative to comparable ones."""
    calls = median(peer.calls for peer in peers)
    subagents = median(peer.subagent_calls for peer in peers)
    context = median(peer.mean_context() for peer in peers)
    extra = {
        "many_calls": (task.calls - calls) / max(1, calls + subagents),
        "subagents": (task.subagent_calls - subagents) / max(1, calls + subagents),
        "long_context": task.mean_context() / max(1, context) - 1,
    }
    name = max(extra, key=lambda factor: extra[factor])
    return name if extra[name] >= FACTOR_MIN else "unexplained"


def _costly_tasks(
    tasks: Mapping[str, _Task], profiles: Profiles, since: str, found: dict[str, _Found]
) -> None:
    groups: dict[tuple[str, str], dict[str, _Task]] = defaultdict(dict)
    for task_id, task in tasks.items():
        kind, size = profiles.get(task_id, (TaskKind.UNKNOWN, TaskSize.UNKNOWN))
        if task.cost is not None and kind not in _UNSIZED_KINDS and size != TaskSize.UNKNOWN:
            groups[kind, size][task_id] = task
    for group in groups.values():
        for task_id, task in group.items():
            peers = [other for other_id, other in group.items() if other_id != task_id]
            if len(peers) < MIN_COMPARABLE or task.last < since or task.cost is None:
                continue
            excess = task.cost - COST_RATIO * median(peer.cost or Decimal(0) for peer in peers)
            if excess < MIN_AVOIDABLE:
                continue
            anomaly = found[f"cost:{_factor(task, peers)}"]
            anomaly.tasks.add(task_id)
            anomaly.sessions |= task.sessions
            anomaly.projects |= task.projects
            anomaly.occurrences += 1
            anomaly.avoidable += excess


def _repeated_errors(
    sessions: Iterable[Mapping[str, Any]], prices: PriceTable, since: str, found: dict[str, _Found]
) -> None:
    """One wasted call per error, at the mean price of a call of its session:
    a low estimate, since the retry also costs."""
    for session in sessions:
        cost = _cost(session["usage"], prices)
        calls = sum(sum(bucket["models"].values()) for bucket in session["buckets"])
        per_call = cost / calls if cost is not None and calls else Decimal(0)
        for bucket in session["buckets"]:
            if bucket["day"] < since:
                continue
            for label, count in (bucket["errors"] or {}).items():
                if label.rpartition("|")[2] in _IGNORED_CAUSES:
                    continue
                anomaly = found[f"error:{label}"]
                anomaly.sessions.add(session["native_id"])
                anomaly.projects.add(bucket["project_id"])
                if bucket["task_id"] is not None:
                    anomaly.tasks.add(bucket["task_id"])
                anomaly.occurrences += count
                anomaly.avoidable += count * per_call


def detect(
    sessions: list[dict[str, Any]], profiles: Profiles, prices: PriceTable, today: date
) -> list[dict[str, Any]]:
    """Anomalies of one studio over the last 30 days, the costliest first. A
    cause is one anomaly, however many sessions, tasks or projects it touches."""
    since = (today - WINDOW).isoformat()
    costly: dict[str, _Found] = defaultdict(_Found)
    errors: dict[str, _Found] = defaultdict(_Found)
    _costly_tasks(_tasks(sessions, prices), profiles, since, costly)
    _repeated_errors(sessions, prices, since, errors)
    kept = costly | {
        cause: anomaly
        for cause, anomaly in errors.items()
        if len(anomaly.sessions) >= MIN_ERROR_SESSIONS and anomaly.avoidable >= MIN_AVOIDABLE
    }
    return [
        {
            "cause": cause,
            "avoidable_usd_30d": str(anomaly.avoidable.quantize(Decimal("0.01"))),
            "occurrences": anomaly.occurrences,
            "projects": sorted(anomaly.projects),
            "tasks": sorted(anomaly.tasks),
            "sessions": sorted(anomaly.sessions),
        }
        for cause, anomaly in sorted(kept.items(), key=lambda item: -item[1].avoidable)
    ]


async def _refresh_profiles(
    store: OutboxStore, client: StudioApiClient, studio_id: UUID, projects: set[str], budget: int
) -> int:
    """Read the latest profiles of each project, the least recently read first,
    and keep the older ones. Returns the requests left."""
    # shortcut: the 100 latest completed tasks per day; page on if a project completes more.
    known = {
        project: as_state(store.get_sync_state(f"{_PROFILES_PREFIX}.{project}"))
        for project in projects
    }
    for project in sorted(projects, key=lambda item: str(known[item].get("asked_at") or "")):
        if budget <= 0:
            break
        budget -= 1
        page = await client.list_task_profiles(UUID(project), studio_id=studio_id)
        tasks = as_state(known[project].get("tasks"))
        tasks |= {str(profile.task_id): [profile.kind, profile.size] for profile in page}
        store.set_sync_state(
            f"{_PROFILES_PREFIX}.{project}",
            {"asked_at": datetime.now(UTC).isoformat(), "tasks": tasks},
        )
    return budget


async def run_daily_detection(
    store: OutboxStore,
    client: StudioApiClient,
    prices: PriceTable,
    is_busy: Callable[[], bool],
    clock: Callable[[], datetime] | None = None,
) -> None:
    """Once a day at most, and only while no session is running. A server
    error keeps the known profiles and waits for the next day."""
    now = (clock or (lambda: datetime.now(UTC)))()
    ran = parse_timestamp(as_state(store.get_sync_state(_STATE_KEY)).get("ran_at"))
    if (ran is not None and now - ran < _INTERVAL) or is_busy():
        return
    store.set_sync_state(_STATE_KEY, {"ran_at": now.isoformat()})
    budget = MAX_PROFILE_REQUESTS
    for studio_id in sorted(set(project_studios(store).values())):
        sessions = studio_signals(store, UUID(studio_id))
        projects = {
            bucket["project_id"]
            for session in sessions
            for bucket in session["usage"]
            if bucket["task_id"] is not None
        }
        try:
            budget = await _refresh_profiles(store, client, UUID(studio_id), projects, budget)
        except (StudioApiError, ValueError) as exc:  # ValueError: a newer server answer
            logger.info("task profiles unavailable (%s); keeping the known ones", exc)
            budget = 0
        profiles = {
            task: (kind, size)
            for project in projects
            for task, (kind, size) in as_state(
                as_state(store.get_sync_state(f"{_PROFILES_PREFIX}.{project}")).get("tasks")
            ).items()
        }
        anomalies = detect(sessions, profiles, prices, now.date())
        store.set_sync_state(
            f"{_ANOMALIES_PREFIX}.{studio_id}",
            {"detected_at": now.isoformat(), "anomalies": anomalies},
        )
        logger.info("improvement detection: %d anomal(y/ies) in a studio", len(anomalies))
