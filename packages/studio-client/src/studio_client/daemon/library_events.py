from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID

from studio_contracts.events import EventEnvelope, EventType

from studio_client.api_client import StudioApiClient
from studio_client.watchers.base import PollingWatcher, SleepFn

DEFAULT_LIBRARY_EVENT_POLL_SECONDS = 30.0
CURSOR_FILE_NAME = "library-events-cursor.json"
EVENTS_PAGE_LIMIT = 500
CURSOR_KEY = "studio"
"""Key of the single cursor in the cursor file. Files written before the
grouped poll also hold one cursor per project, keyed by `str(UUID)`."""
CURSOR_OVERLAP = timedelta(seconds=60)
"""Window re-read on every poll: `server_timestamp` is set before the commit,
so an event can become visible after a more recent one of another project."""
LIBRARY_TRIGGER_TYPES = frozenset(
    {EventType.LIBRARY_VERSION_ACTIVATED, EventType.LIBRARY_RESOURCE_DEPRECATED}
)

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)

Cursor = tuple[datetime, frozenset[UUID]]


class LibraryEventWatcher(PollingWatcher):
    """Polls `GET /events` once per cycle, whatever the number of followed
    projects, and calls `on_library_change` once per poll when a library
    activation or deprecation was published for a followed project or for the
    whole Studio (`project_id is None`, contract v2).

    The listing without `project` holds every project the machine can read in
    its active studio plus the Studio `library.*` events, so it covers what
    one request per project returned; other projects' rows are ignored here.

    The cursor (`since`, plus the event ids already seen from that instant on)
    only advances after the callback succeeded, so a network cut replays the
    same events on the next poll instead of losing them.

    A page can be truncated without looking full: the server applies `limit`
    before it drops other studios' rows. Rows come newest first, so a complete
    page always ends with the events already seen; when one of them is missing
    an activation may be missing too, and the callback runs as a precaution."""

    def __init__(
        self,
        client: StudioApiClient,
        *,
        project_ids: Callable[[], Sequence[UUID]],
        cursor_path: Path,
        on_library_change: Callable[[], object],
        interval_seconds: float = DEFAULT_LIBRARY_EVENT_POLL_SECONDS,
        sleep: SleepFn | None = None,
    ) -> None:
        super().__init__(interval_seconds=interval_seconds, sleep=sleep)
        self._client = client
        self._project_ids = project_ids
        self._cursor_path = cursor_path
        self._on_library_change = on_library_change

    async def poll_once(self) -> None:
        cursor = self._load_cursor()
        events = await self._client.list_events(
            since=cursor[0] if cursor else None, limit=EVENTS_PAGE_LIMIT
        )
        if cursor is None:
            self._save_cursor(_cursor_after(events))
            return
        _, seen = cursor
        fresh = [event for event in events if event.event_id not in seen]
        # Nothing seen yet: the page has no known event to end with.
        maybe_truncated = not seen <= {event.event_id for event in events} if seen else bool(events)
        if not fresh and not maybe_truncated:
            return
        followed = {None, *self._project_ids()}
        if maybe_truncated or any(
            event.event_type in LIBRARY_TRIGGER_TYPES and event.project_id in followed
            for event in fresh
        ):
            await asyncio.to_thread(self._on_library_change)
        self._save_cursor(_cursor_after(events))

    def _load_cursor(self) -> Cursor | None:
        """The oldest stored cursor: resuming a pre-grouped file from there
        replays some events at worst, and never skips one."""
        try:
            raw = json.loads(self._cursor_path.read_text(encoding="utf-8"))
            cursors = [
                (
                    datetime.fromisoformat(value["since"]),
                    frozenset(UUID(item) for item in value["seen"]),
                )
                for value in raw.values()
            ]
            return min(cursors, key=lambda cursor: cursor[0], default=None)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return None

    def _save_cursor(self, cursor: Cursor) -> None:
        since, seen = cursor
        payload = {
            CURSOR_KEY: {"since": since.isoformat(), "seen": sorted(str(item) for item in seen)}
        }
        self._cursor_path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self._cursor_path.with_suffix(".tmp")
        temporary.write_text(json.dumps(payload), encoding="utf-8")
        temporary.replace(self._cursor_path)


def _cursor_after(events: Sequence[EventEnvelope]) -> Cursor:
    if not events:
        return _EPOCH, frozenset()
    since = max(event.server_timestamp for event in events) - CURSOR_OVERLAP
    return since, frozenset(event.event_id for event in events if event.server_timestamp >= since)
