from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import pytest
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryContextItem
from studio_client.daemon import skills_bridge
from studio_client.daemon.library_events import (
    CURSOR_FILE_NAME,
    EVENTS_PAGE_LIMIT,
    LibraryEventWatcher,
)
from studio_client.tokens import MemoryTokenStore
from studio_contracts.events import EventEnvelope, EventType
from studio_contracts.local.skills import SkillSyncStatusState

ORIGIN = "https://studio.example"
PROJECT = uuid4()
T0 = datetime(2026, 11, 9, 10, 0, tzinfo=UTC)


def _event(event_type: EventType, at: datetime, project_id: UUID | None = PROJECT) -> EventEnvelope:
    return EventEnvelope(
        event_id=uuid4(),
        event_type=event_type,
        project_id=project_id,
        actor_type="user",
        actor_id=uuid4(),
        client_timestamp=at,
        server_timestamp=at,
    )


def _global_event(event_type: EventType, at: datetime) -> EventEnvelope:
    return _event(event_type, at, None)


class FakeClient:
    def __init__(self) -> None:
        self.events: list[EventEnvelope] = []
        self.offline = False
        self.requests = 0
        self.hidden: set[UUID] = set()
        """Rows of another studio: they count in `limit`, then are dropped."""

    async def list_events(
        self,
        *,
        project_id: UUID | None = None,
        since: datetime | None = None,
        limit: int = 100,
        **_: Any,
    ) -> list[EventEnvelope]:
        self.requests += 1
        if self.offline:
            raise ConnectionError("network down")
        rows = [
            e
            for e in self.events
            if (since is None or e.server_timestamp >= since)
            and (project_id is None or e.project_id == project_id)
        ]
        page = sorted(rows, key=lambda e: e.server_timestamp, reverse=True)[:limit]
        return [e for e in page if e.event_id not in self.hidden]


def _watcher(
    client: FakeClient, tmp_path: Path, calls: list[int], *, fail: list[bool] | None = None
) -> LibraryEventWatcher:
    def on_change() -> None:
        calls.append(1)
        if fail and fail[0]:
            raise RuntimeError("fetch failed")

    return LibraryEventWatcher(
        client,  # type: ignore[arg-type]
        project_ids=lambda: [PROJECT],
        cursor_path=tmp_path / CURSOR_FILE_NAME,
        on_library_change=on_change,
    )


async def test_activation_triggers_once_and_is_not_replayed(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    client.events = [_event(EventType.TASK_CREATED, T0)]
    watcher = _watcher(client, tmp_path, calls)
    await watcher.poll_once()
    assert calls == []

    client.events.append(_event(EventType.LIBRARY_VERSION_ACTIVATED, T0 + timedelta(seconds=5)))
    await watcher.poll_once()
    assert calls == [1]

    await watcher.poll_once()
    assert calls == [1]


async def test_unrelated_events_do_not_trigger(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    client.events = [_event(EventType.TASK_CREATED, T0)]
    watcher = _watcher(client, tmp_path, calls)
    await watcher.poll_once()
    later = T0 + timedelta(minutes=5)
    client.events += [
        _event(EventType.TASK_CREATED, later),
        _event(EventType.LIBRARY_VERSION_ACTIVATED, later, uuid4()),
    ]
    await watcher.poll_once()
    assert calls == []


async def test_one_request_per_cycle_whatever_the_number_of_projects(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    projects = [uuid4() for _ in range(8)]
    client.events = [_event(EventType.TASK_CREATED, T0, project) for project in projects]
    watcher = LibraryEventWatcher(
        client,  # type: ignore[arg-type]
        project_ids=lambda: projects,
        cursor_path=tmp_path / CURSOR_FILE_NAME,
        on_library_change=lambda: calls.append(1),
    )
    await watcher.poll_once()
    assert client.requests == 1

    for cycle, project in enumerate(projects, start=1):
        at = T0 + timedelta(minutes=5 * cycle)
        client.events.append(_event(EventType.LIBRARY_VERSION_ACTIVATED, at, project))
        await watcher.poll_once()
        assert client.requests == 1 + cycle
        assert len(calls) == cycle


async def test_truncated_page_triggers_once_as_a_precaution(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    client.events = [_event(EventType.TASK_CREATED, T0)]
    watcher = _watcher(client, tmp_path, calls)
    await watcher.poll_once()

    client.events.append(_event(EventType.LIBRARY_VERSION_ACTIVATED, T0 + timedelta(minutes=2)))
    client.events += [
        _event(EventType.TASK_CREATED, T0 + timedelta(minutes=3, seconds=index))
        for index in range(EVENTS_PAGE_LIMIT)
    ]
    # The server drops these after `limit`: the page looks far from full.
    client.hidden = {event.event_id for event in client.events[-400:-1]}
    await watcher.poll_once()
    assert calls == [1]
    await watcher.poll_once()
    assert calls == [1]


async def test_first_events_after_an_empty_listing_trigger_as_a_precaution(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    watcher = _watcher(client, tmp_path, calls)
    await watcher.poll_once()
    await watcher.poll_once()
    assert calls == []
    client.events.append(_event(EventType.TASK_CREATED, T0))
    await watcher.poll_once()
    await watcher.poll_once()
    assert calls == [1]


async def test_activation_committed_after_a_more_recent_event_is_not_lost(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    client.events = [_event(EventType.TASK_CREATED, T0)]
    watcher = _watcher(client, tmp_path, calls)
    await watcher.poll_once()
    client.events.append(
        _global_event(EventType.LIBRARY_VERSION_ACTIVATED, T0 - timedelta(seconds=5))
    )
    await watcher.poll_once()
    await watcher.poll_once()
    assert calls == [1]


async def test_per_project_cursor_file_resumes_from_its_oldest_cursor(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    old = _event(EventType.TASK_CREATED, T0)
    recent = _event(EventType.TASK_CREATED, T0 + timedelta(hours=1), uuid4())
    missed = _event(EventType.LIBRARY_VERSION_ACTIVATED, T0 + timedelta(minutes=30))
    client.events = [old, missed, recent]
    cursor_path = tmp_path / CURSOR_FILE_NAME
    cursor_path.write_text(
        json.dumps(
            {
                str(event.project_id) if key is None else key: {
                    "since": event.server_timestamp.isoformat(),
                    "seen": [str(event.event_id)],
                }
                for key, event in ((None, old), (None, recent), ("studio", recent))
            }
        ),
        encoding="utf-8",
    )
    await _watcher(client, tmp_path, calls).poll_once()
    assert calls == [1]
    assert list(json.loads(cursor_path.read_text(encoding="utf-8"))) == ["studio"]
    await _watcher(client, tmp_path, calls).poll_once()
    assert calls == [1]


async def test_network_cut_resumes_without_losing_the_event(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    watcher = _watcher(client, tmp_path, calls)
    await watcher.poll_once()
    client.events.append(_event(EventType.LIBRARY_VERSION_ACTIVATED, T0))

    client.offline = True
    with pytest.raises(ConnectionError):
        await watcher.poll_once()
    assert calls == []

    client.offline = False
    await watcher.poll_once()
    assert calls == [1]


async def test_failed_handler_keeps_the_cursor_so_the_event_is_retried(tmp_path: Path) -> None:
    client, calls, fail = FakeClient(), [], [True]
    watcher = _watcher(client, tmp_path, calls, fail=fail)
    await watcher.poll_once()
    client.events.append(_event(EventType.LIBRARY_RESOURCE_DEPRECATED, T0))

    with pytest.raises(RuntimeError):
        await watcher.poll_once()
    fail[0] = False
    await watcher.poll_once()
    assert calls == [1, 1]
    await watcher.poll_once()
    assert calls == [1, 1]


async def test_cursor_survives_a_restart(tmp_path: Path) -> None:
    client, calls = FakeClient(), []
    await _watcher(client, tmp_path, calls).poll_once()
    client.events.append(_event(EventType.LIBRARY_VERSION_ACTIVATED, T0))
    await _watcher(client, tmp_path, calls).poll_once()
    assert calls == [1]


def _studio_watcher(client: FakeClient, tmp_path: Path, calls: list[int]) -> LibraryEventWatcher:
    def on_change() -> None:
        calls.append(1)

    return LibraryEventWatcher(
        client,  # type: ignore[arg-type]
        project_ids=lambda: [],
        cursor_path=tmp_path / CURSOR_FILE_NAME,
        on_library_change=on_change,
    )


async def test_studio_activation_detected_once_without_followed_projects(
    tmp_path: Path,
) -> None:
    client, calls = FakeClient(), []
    watcher = _studio_watcher(client, tmp_path, calls)
    await watcher.poll_once()
    assert calls == []

    client.events.append(_global_event(EventType.LIBRARY_VERSION_ACTIVATED, T0))
    await watcher.poll_once()
    assert calls == [1]

    await watcher.poll_once()
    assert calls == [1]


async def test_studio_cursor_ignores_project_events_and_survives_a_restart(
    tmp_path: Path,
) -> None:
    client, calls = FakeClient(), []
    client.events = [_event(EventType.TASK_CREATED, T0 - timedelta(minutes=5))]
    await _studio_watcher(client, tmp_path, calls).poll_once()
    client.events.append(_event(EventType.LIBRARY_VERSION_ACTIVATED, T0))
    await _studio_watcher(client, tmp_path, calls).poll_once()
    assert calls == []

    client.events.append(
        _global_event(EventType.LIBRARY_RESOURCE_DEPRECATED, T0 + timedelta(seconds=5))
    )
    await _studio_watcher(client, tmp_path, calls).poll_once()
    assert calls == [1]
    await _studio_watcher(client, tmp_path, calls).poll_once()
    assert calls == [1]


def _projection(text: str) -> LibraryContextItem:
    return LibraryContextItem(
        library_kind="skill",
        stable_key="standard",
        version=1,
        version_origin="active",
        scope="studio",
        title="skill standard",
        text=text,
        content_schema="studio.library.skill/v1",
    )


def test_mark_update_pending_writes_no_projection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, data_root = tmp_path / "home", tmp_path / "data"
    home.mkdir()
    token_store = MemoryTokenStore()
    token_store.set_token(ORIGIN, "tok")
    config = ClientConfig(api_base_url=f"{ORIGIN}/api/v1", profile_id="main", machine_id=uuid4())

    async def fake(_config: ClientConfig, _token_store: MemoryTokenStore) -> Any:
        return [_projection("Version one")]

    monkeypatch.setattr(skills_bridge, "_fetch", fake)

    assert skills_bridge.mark_update_pending(config, token_store, home, data_root) is True

    status = skills_bridge._load_status(data_root)
    assert status is not None
    assert status.state is SkillSyncStatusState.UPDATE_PENDING
    assert status.added
    assert list(home.rglob("SKILL.md")) == []
