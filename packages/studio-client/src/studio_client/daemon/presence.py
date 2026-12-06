from __future__ import annotations

import json
import logging
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from studio_client.watchers.base import PollingWatcher

_LOGGER = logging.getLogger("studio_client.daemon.presence")

PRESENCE_DIR = "presence"
SNAPSHOT_FILE = "review-queue.json"
SNAPSHOT_SCHEMA = 1
DEFAULT_INTERVAL_SECONDS = 60.0
MAX_ITEMS = 100
MAX_TITLE_CHARS = 200


def snapshot_path(data_root: Path) -> Path:
    """The local projection the Desktop shell watches for native presence.

    It is derived data: deleting it only loses the current notification
    baseline, never a server-side review item (DEC-0051). The path is private
    to this installation and is not part of the ``studio.local/v1`` contract.
    """

    return data_root / PRESENCE_DIR / SNAPSHOT_FILE


class ReviewQueueSource(Protocol):
    async def get_review_queue(self) -> Any: ...


def _title(value: object) -> str:
    text = value if isinstance(value, str) else ""
    return text[:MAX_TITLE_CHARS]


def _iso(value: object) -> str:
    if isinstance(value, datetime):
        return value.astimezone(UTC).isoformat()
    return ""


def projection(items: Sequence[Any], generated_at: object) -> dict[str, object]:
    """Bound the review queue to what a desktop notification needs."""

    rows: list[dict[str, str]] = []
    for item in list(items)[:MAX_ITEMS]:
        kind = getattr(item, "kind", "")
        identifier = getattr(item, "id", "")
        rows.append(
            {
                "kind": str(getattr(kind, "value", kind)),
                "id": str(identifier),
                "title": _title(getattr(item, "title", "")),
                "requested_at": _iso(getattr(item, "requested_at", None)),
            }
        )
    return {
        "schema": SNAPSHOT_SCHEMA,
        "generated_at": _iso(generated_at),
        "items": rows,
    }


class ReviewQueueWatcher(PollingWatcher):
    """Poll ``GET /review-queue`` and expose a small local projection.

    DEC-0051 defines notifications as a view over the review queue, never a
    persisted server entity. The Desktop shell must be able to show them while
    its window is hidden, so the daemon — which already owns the machine token
    and server client — writes this derived snapshot atomically. A failed poll
    leaves the previous snapshot untouched: the next successful pass replaces
    it, and an offline period never erases the items already shown.
    """

    def __init__(
        self,
        client: ReviewQueueSource,
        *,
        path: Path,
        interval_seconds: float = DEFAULT_INTERVAL_SECONDS,
    ) -> None:
        super().__init__(interval_seconds=interval_seconds)
        self._client = client
        self._path = path

    async def poll_once(self) -> None:
        queue = await self._client.get_review_queue()
        payload = projection(queue.items, queue.generated_at)
        self._write(payload)

    def _write(self, payload: dict[str, object]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self._path.with_suffix(".json.tmp")
        temporary.write_text(
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        temporary.replace(self._path)
