"""The real daemon keeps a throwaway home up to date from an in-memory server (step l2)."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
import studio_client.daemon.runtime as runtime_module
from studio_client import linked_files
from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.daemon import skills_bridge
from studio_client.hook_sync import (
    HookSyncConflictError,
    apply_hook_sync,
    fetch_hook_projections,
    plan_hook_sync,
)
from studio_client.tokens import MemoryTokenStore
from studio_contracts.local.skills import SkillsSyncStatus, SkillSyncStatusState

from tests.client.test_daemon_library_sync import ORIGIN

NOW = "2026-09-17T12:00:00+00:00"
OWNER = str(uuid4())
LIBRARY = "/api/v1/library"


class Server:
    def __init__(self) -> None:
        self.resources: dict[tuple[str, str, str], dict[str, Any]] = {}
        self.versions: dict[tuple[str, int], dict[str, Any]] = {}
        self.events: list[dict[str, Any]] = []
        self.requests: list[httpx.Request] = []

    def publish(
        self, kind: str, key: str, body: str, *, scope: str = "studio", project: str | None = None
    ) -> None:
        row = self.resources.setdefault(
            (project or scope, kind, key),
            {
                "id": str(uuid4()),
                "kind": kind,
                "stable_key": key,
                "scope": scope,
                "project_id": project,
                "owner_user_id": OWNER if scope == "user" else None,
                "active_version": 0,
                "version": 1,
                "created_at": NOW,
                "updated_at": NOW,
            },
        )
        number = row["active_version"] + 1
        content: dict[str, Any] = {"content_schema": f"studio.library.{kind}/v1"}
        if kind == "agent_definition":
            content.update(summary=body, intended_use="u")
        elif kind == "hook":
            script = {"os": "any", "shell": "bash", "body": body}
            content.update(event="pre_tool", matcher="Bash", scripts=[script])
        else:
            content["text"] = body
        self.versions[(row["id"], number)] = {
            "id": str(uuid4()),
            "resource_id": row["id"],
            "version": number,
            "title": key,
            "content": content,
            "created_at": NOW,
        }
        row.update(status="active", active_version=number)
        self._emit("library.version.activated", scope, project)

    def retire(self, kind: str, key: str, *, scope: str = "studio") -> None:
        self.resources[(scope, kind, key)]["status"] = "deprecated"
        self._emit("library.resource.deprecated", scope, None)

    def _emit(self, event_type: str, scope: str, project: str | None) -> None:
        if scope not in ("studio", "project"):
            return  # The real server announces neither user nor platform changes.
        at = datetime.now(UTC).isoformat()
        self.events.append(
            {
                "event_id": str(uuid4()),
                "event_type": event_type,
                "project_id": project,
                "actor_type": "user",
                "actor_id": OWNER,
                "client_timestamp": at,
                "server_timestamp": at,
            }
        )

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path, params = request.url.path, request.url.params
        if path == LIBRARY:
            rows = [r for r in self.resources.values() if params.get("kind") in (None, r["kind"])]
            offset, limit = int(params.get("offset", 0)), int(params.get("limit", 100))
            return httpx.Response(200, json=rows[offset : offset + limit])
        if path == f"{LIBRARY}/versions/batch-get":
            items = [
                {**ref, "status": "ok", "detail": self.versions[ref["resource_id"], ref["version"]]}
                for ref in json.loads(request.content)["items"]
            ]
            return httpx.Response(200, json={"items": items})
        if path == "/api/v1/events":
            return httpx.Response(200, json=self.events[::-1])
        if path == "/api/v1/machines/me":
            machine = {"id": str(uuid4()), "owner_user_id": OWNER, "display_name": "pc"}
            return httpx.Response(
                200, json={**machine, "version": 1, "created_at": NOW, "updated_at": NOW}
            )
        return httpx.Response(404, json={"detail": "not found"})


class Daemon:
    """A running `DaemonRuntime`; only its heartbeat is replaced."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, server: Server) -> None:
        self.home, self.data_root, self.server = tmp_path / "home", tmp_path / "data", server
        self.home.mkdir()
        for name in ("HOME", "USERPROFILE"):
            monkeypatch.setenv(name, str(self.home))
        self.store = MemoryTokenStore()
        self.store.set_token(ORIGIN, "tok")
        self.config = ClientConfig(
            api_base_url=ORIGIN, profile_id="main", machine_id=uuid4(), usage_scan_enabled=False
        )

        class Heartbeat:
            last_attempt_at = last_success_at = last_error = last_replay = None

            def __init__(self, *_: Any, **__: Any) -> None:
                self.stop = asyncio.Event()

            def request_stop(self) -> None:
                self.stop.set()

            async def run(self) -> None:
                await self.stop.wait()

        monkeypatch.setattr(runtime_module, "HeartbeatDaemon", Heartbeat)
        # A pass may be postponed by the previous one or by the test itself.
        monkeypatch.setattr(skills_bridge, "_RETRY_SECONDS", 0.1)
        monkeypatch.setattr(runtime_module, "build_godot_watchers", lambda *_: [])
        monkeypatch.setattr(runtime_module, "StudioApiClient", self.client)
        monkeypatch.setattr(skills_bridge, "StudioApiClient", self.client)
        watcher = partial(runtime_module.LibraryEventWatcher, interval_seconds=0.05)
        monkeypatch.setattr(runtime_module, "LibraryEventWatcher", watcher)
        self.runtime = runtime_module.DaemonRuntime(
            self.config,
            data_root=self.data_root,
            token_store=self.store,
            skills_home=lambda: self.home,
        )
        self.runtime._legacy_outbox_path = tmp_path / "legacy.sqlite3"
        self.thread = threading.Thread(target=lambda: asyncio.run(self.runtime.run()), daemon=True)

    def client(self, config: ClientConfig, _store: Any = None) -> StudioApiClient:
        return StudioApiClient(config, self.store, transport=httpx.MockTransport(self.server))

    def __enter__(self) -> Daemon:
        self.thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self.runtime.request_stop()
        self.thread.join(10)
        assert not self.thread.is_alive()
        runner = self.runtime._auto_sync_runner
        assert runner is not None and runner._thread is not None
        runner._thread.join(10)
        assert not runner._thread.is_alive()

    def status(self) -> SkillsSyncStatus | None:
        return skills_bridge._load_status(self.data_root)

    def settled(self) -> None:
        until(lambda: (s := self.status()) is not None and s.state.value != "in_progress")

    def text(self, relative: str) -> str:
        try:
            return (self.home / relative).read_text(encoding="utf-8")
        except OSError:
            return ""

    def removed(self, relative: str) -> bool:
        """Delete as a user would; Windows refuses while a pass is reading the file."""
        try:
            (self.home / relative).unlink()
        except PermissionError:
            return False
        return True

    def approve_hooks(self) -> None:
        async def fetch() -> Any:
            async with self.client(self.config) as api:
                return await fetch_hook_projections(api, None)

        hooks = asyncio.run(fetch())

        def applied() -> bool:
            keys = [hook.stable_key for hook in hooks]
            try:
                apply_hook_sync(plan_hook_sync(self.home, hooks, consent=keys))
            except (HookSyncConflictError, PermissionError):  # The daemon is at work: try again.
                return False
            return True

        until(applied)


def until(condition: Callable[[], bool], seconds: float = 15) -> None:
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "the home never reached the expected state"
        time.sleep(0.02)


FILES = {
    "skill": (".agents/skills/s/SKILL.md", ".claude/skills/s/SKILL.md"),
    "rule": (".agents/rules/r.md", ".claude/rules/r.md"),
    "agent_definition": (".agents/definitions/a.md", ".claude/agents/a.md"),
}
KEYS = {"skill": "s", "rule": "r", "agent_definition": "a"}


def test_publication_update_and_retirement_reach_the_home_unasked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = Server()
    paths = [path for pair in FILES.values() for path in pair]
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        (daemon.home / ".codex").mkdir()
        daemon.settled()
        until(lambda: (daemon.data_root / "library-events-cursor.json").is_file())
        for body in ("first body", "second body"):
            for kind, key in KEYS.items():
                server.publish(kind, key, body)
            until(lambda b=body: all(b in daemon.text(path) for path in paths))
            until(lambda b=body: b in daemon.text(".codex/agents/a.toml"))
            for source, link in FILES.values():
                assert os.path.samefile(daemon.home / source, daemon.home / link)
        for kind, key in KEYS.items():
            server.retire(kind, key)
        until(lambda: not any((daemon.home / p).exists() for p in (*paths, ".codex/agents/a.toml")))
        until(lambda: (s := daemon.status()) is not None and s.error_message is None)
    assert not any("project_id" in request.url.params for request in server.requests)


def test_user_and_platform_changes_arrive_without_any_event(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(skills_bridge, "_AUTO_SYNC_SECONDS", 0.1)
    server = Server()
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        daemon.settled()
        rule = FILES["rule"][1]
        # The closest common scope wins; a project version belongs to its repository
        # and neither replaces nor removes the one of the home.
        for body, scope in (("from platform", "platform"), ("from studio", "studio")):
            server.publish("rule", "r", body, scope=scope)
            until(lambda b=body: b in daemon.text(rule))
        server.publish("rule", "r", "from project", scope="project", project=str(uuid4()))
        server.publish("rule", "r", "from user", scope="user")
        until(lambda: "from user" in daemon.text(rule))
        server.publish("rule", "other", "x")
        until(lambda: "x" in daemon.text(".claude/rules/other.md"))
        assert "from user" in daemon.text(rule)
    assert server.events and not any("project_id" in r.url.params for r in server.requests)


def test_a_conflict_is_reported_and_the_rest_goes_on(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = Server()
    server.publish("rule", "r", "first body")
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        until(lambda: "first body" in daemon.text(FILES["rule"][1]))
        daemon.settled()
        until(lambda: (daemon.data_root / "library-events-cursor.json").is_file())
        (daemon.home / FILES["rule"][0]).write_text("mine\n", encoding="utf-8")
        server.publish("rule", "r", "second body")
        server.publish("skill", "s", "body")
        until(lambda: "body" in daemon.text(FILES["skill"][1]))
        until(
            lambda: (s := daemon.status()) is not None and s.state is SkillSyncStatusState.CONFLICTS
        )
        status = daemon.status()
        assert status is not None and set(status.conflicts) == set(FILES["rule"])
        assert daemon.text(FILES["rule"][0]) == "mine\n"


def test_a_faulty_item_is_set_aside_and_the_others_arrive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = Server()
    for kind in (*KEYS, "hook"):
        server.publish(kind, "../../evil", "body")
        server.publish(kind, "con", "body")
    for kind, key in KEYS.items():
        server.publish(kind, key, "body")
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        daemon.settled()
        until(lambda: all("body" in daemon.text(p) for pair in FILES.values() for p in pair))
        daemon.settled()
        status = daemon.status()
        assert status is not None and status.error_message == skills_bridge._INVALID_ITEMS
        assert status.state is SkillSyncStatusState.UPDATED
    assert not [p for p in tmp_path.rglob("*") if "evil" in p.name or p.stem == "con"]


@pytest.mark.parametrize("absent", [True, False])
def test_a_hook_missing_or_edited_then_retired_is_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, absent: bool
) -> None:
    monkeypatch.setattr(skills_bridge, "_AUTO_SYNC_SECONDS", 0.1)
    script = ".claude/studio-hooks/h.sh"
    server = Server()
    server.publish("hook", "h", "echo one\n")
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        daemon.settled()
        daemon.approve_hooks()
        if absent:
            del server.resources[("studio", "hook", "h")]
            until(
                lambda: (
                    (s := daemon.status()) is not None
                    and s.error_message == skills_bridge._ABSENT_HOOKS
                )
            )
            assert "echo one" in daemon.text(script)
        else:
            (daemon.home / script).write_text("mine\n", encoding="utf-8")
            server.retire("hook", "h")
            until(lambda: (s := daemon.status()) is not None and script in s.conflicts)
            assert daemon.text(script) == "mine\n"
            assert "h.sh" not in daemon.text(".claude/settings.json")


def test_a_file_in_use_is_retried_while_the_application_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    busy = threading.Event()
    real = os.replace

    def replace(source: Any, target: Any) -> None:
        if busy.is_set() and Path(target).name == "r.md":
            raise PermissionError(13, "in use")
        real(source, target)

    monkeypatch.setattr(linked_files.os, "replace", replace)
    server = Server()
    server.publish("rule", "r", "first body")
    busy.set()
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        until(
            lambda: (
                (s := daemon.status()) is not None
                and s.state is SkillSyncStatusState.UPDATE_PENDING
            )
        )
        assert not daemon.text(FILES["rule"][1])
        busy.clear()
        until(lambda: "first body" in daemon.text(FILES["rule"][1]))
        until(
            lambda: (s := daemon.status()) is not None and s.state is SkillSyncStatusState.UPDATED
        )


def test_the_thread_survives_a_status_that_cannot_be_saved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real, failures = skills_bridge._save_status, [1, 1, 1]

    def save(data_root: Path, status: SkillsSyncStatus) -> None:
        if failures:
            failures.pop()
            raise PermissionError(5, "in use")
        real(data_root, status)

    monkeypatch.setattr(skills_bridge, "_save_status", save)
    server = Server()
    server.publish("rule", "r", "first body")
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        until(lambda: "first body" in daemon.text(FILES["rule"][1]))
        daemon.settled()


def test_a_hook_never_runs_before_its_exact_version_is_approved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(skills_bridge, "_AUTO_SYNC_SECONDS", 0.1)
    script, settings = ".claude/studio-hooks/h.sh", ".claude/settings.json"
    server = Server()
    server.publish("hook", "h", "echo one\n")
    server.publish("rule", "r", "first body")
    with Daemon(tmp_path, monkeypatch, server) as daemon:
        until(lambda: "first body" in daemon.text(FILES["rule"][1]))
        daemon.settled()
        assert not daemon.text(script) and not daemon.text(settings)
        daemon.approve_hooks()
        assert "echo one" in daemon.text(script) and "h.sh" in daemon.text(settings)

        server.publish("hook", "h", "echo two\n")
        server.publish("rule", "r", "second body")
        until(lambda: "second body" in daemon.text(FILES["rule"][1]))
        for name in (script, ".agents/hooks/h.sh"):
            until(partial(daemon.removed, name))
        until(lambda: "echo one" in daemon.text(script))
        assert "echo two" not in daemon.text(script)
        until(lambda: (daemon.home / ".agents/hooks/h.sh").exists())

        daemon.approve_hooks()
        assert "echo two" in daemon.text(script)
        server.retire("hook", "h")
        until(lambda: not (daemon.home / script).exists() and "h.sh" not in daemon.text(settings))


def test_without_automatic_sync_a_publication_is_only_announced(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = Server()
    server.publish("rule", "r", "first body")
    daemon = Daemon(tmp_path, monkeypatch, server)
    daemon.config = daemon.runtime.config = daemon.config.model_copy(
        update={"skills_auto_sync": False}
    )
    runner = skills_bridge.start_auto_sync(
        daemon.config, daemon.store, daemon.home, daemon.data_root
    )
    daemon.runtime._auto_sync_runner = runner
    daemon.runtime._on_library_change()
    status = daemon.status()
    assert status is not None and status.state is SkillSyncStatusState.UPDATE_PENDING
    assert list(daemon.home.iterdir()) == []
