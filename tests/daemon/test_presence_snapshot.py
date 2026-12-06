from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from studio_client.daemon.presence import (
    DEFAULT_INTERVAL_SECONDS,
    MAX_ITEMS,
    MAX_TITLE_CHARS,
    SNAPSHOT_SCHEMA,
    ReviewQueueWatcher,
    snapshot_path,
)
from studio_contracts.review_queue import (
    ReviewQueue,
    ReviewQueueAIWorkItem,
    ReviewQueueDecisionItem,
)

NOW = datetime(2026, 12, 6, 10, 0, tzinfo=UTC)
PROJECT = uuid4()


def _ai_work(title: str = "Revue du plan") -> ReviewQueueAIWorkItem:
    return ReviewQueueAIWorkItem(
        id=uuid4(),
        project_id=PROJECT,
        title=title,
        agent_id=uuid4(),
        requested_at=NOW,
    )


class FakeClient:
    def __init__(self, items: list[Any], *, fail: bool = False) -> None:
        self.items = items
        self.fail = fail

    async def get_review_queue(self) -> ReviewQueue:
        if self.fail:
            raise ConnectionError("network down")
        return ReviewQueue(items=self.items, generated_at=NOW)


@pytest.mark.asyncio
async def test_poll_writes_the_bounded_review_queue_projection(tmp_path: Path) -> None:
    items = [
        _ai_work("x" * (MAX_TITLE_CHARS + 20)),
        ReviewQueueDecisionItem(
            id=uuid4(),
            readable_id="DEC-1",
            title="Décider",
            proposed_by_type="agent",
            requested_at=NOW,
        ),
    ]
    watcher = ReviewQueueWatcher(FakeClient(items), path=snapshot_path(tmp_path))
    await watcher.poll_once()

    raw = json.loads(snapshot_path(tmp_path).read_text(encoding="utf-8"))
    assert raw["schema"] == 1
    assert raw["generated_at"] == NOW.isoformat()
    assert [row["kind"] for row in raw["items"]] == ["ai_work_review", "decision_proposal"]
    assert raw["items"][0]["title"] == "x" * MAX_TITLE_CHARS
    assert raw["items"][1]["id"] == str(items[1].id)
    assert not snapshot_path(tmp_path).with_suffix(".json.tmp").exists()


@pytest.mark.asyncio
async def test_poll_is_bounded_and_a_failed_poll_keeps_the_previous_snapshot(
    tmp_path: Path,
) -> None:
    client = FakeClient([_ai_work(f"item-{index}") for index in range(MAX_ITEMS + 5)])
    watcher = ReviewQueueWatcher(client, path=snapshot_path(tmp_path))
    await watcher.poll_once()
    first = snapshot_path(tmp_path).read_text(encoding="utf-8")
    assert len(json.loads(first)["items"]) == MAX_ITEMS

    client.fail = True
    with pytest.raises(ConnectionError):
        await watcher.poll_once()
    assert snapshot_path(tmp_path).read_text(encoding="utf-8") == first


def test_snapshot_contract_for_the_desktop_shell(tmp_path: Path) -> None:
    """The shell reads this path with its own parser: location, schema and
    poll cadence are a cross-language contract, not an implementation detail."""

    assert snapshot_path(tmp_path).as_posix().endswith("presence/review-queue.json")
    assert SNAPSHOT_SCHEMA == 1
    assert DEFAULT_INTERVAL_SECONDS == 60.0
