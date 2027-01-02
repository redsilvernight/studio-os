"""One sync pass reads the Library once, however many projects it covers."""

from __future__ import annotations

import asyncio
from collections import Counter
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import httpx
import pytest
from studio_client import repo_git
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryReads
from studio_client.daemon import hooks_bridge, setup_bridge, sync_bridge
from studio_client.daemon import project_projections as pp
from studio_client.daemon.hooks_bridge import LibraryHooksBridge
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.runtime import DaemonRuntime
from studio_client.errors import StudioApiError
from studio_client.migration import prepare_migration
from studio_client.projection_source import ProjectionBundle, fetch_projection_bundle
from studio_client.tokens import MemoryTokenStore
from studio_contracts.local.library_hooks import LibraryHookGetRequest

from tests.client.project_server import ProjectServer
from tests.client.test_daemon_library_sync import ORIGIN

_KINDS = ("rule", "skill", "hook")
_ONCE = ("/api/v1/library", "/api/v1/machines/me")


@pytest.fixture(autouse=True, scope="module")
def _cleanup_transfer_storage() -> None:
    """A mock transport here: the shared fixture would connect to PostgreSQL and MinIO."""


class _CountingServer(ProjectServer):
    def __init__(self) -> None:
        super().__init__()
        self.calls: Counter[str] = Counter()
        self.refused: set[str] = set()
        self.lost_midway: str | None = None
        """Lost right after the first answer to the grouped reads."""

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls[request.url.path] += 1
        if request.url.path.endswith("batch-get") and any(
            row in request.content.decode() for row in self.refused
        ):
            return httpx.Response(403, json={"detail": "forbidden"})
        response = super().__call__(request)
        grouped = ("/api/v1/projects", "/api/v1/library-locks")
        if self.lost_midway and request.url.path in grouped:
            self.lost.add(self.lost_midway)
        return response


def _tokens() -> MemoryTokenStore:
    store = MemoryTokenStore()
    store.set_token(ORIGIN, "tok")
    return store


def _server(projects: list[UUID]) -> _CountingServer:
    server = _CountingServer()
    for kind in _KINDS:
        server.publish(kind, f"shared-{kind}", "studio", scope="studio")
        server.publish(kind, f"mine-{kind}", "user", scope="user")
        for index, project in enumerate(projects):
            server.publish(
                kind, f"own-{kind}-{index}", str(index), scope="project", project=str(project)
            )
    return server


def _pass(
    server: _CountingServer, projects: list[UUID], root: Path, monkeypatch: pytest.MonkeyPatch
) -> dict[UUID, ProjectionBundle]:
    found: dict[UUID, ProjectionBundle] = {}

    def keep(checkouts: list[pp.RepoTarget], bundle: ProjectionBundle, **_: Any) -> Any:
        found[checkouts[0].project_id] = bundle
        return SimpleNamespace(settled=True, files=[], notices=[])

    monkeypatch.setattr(pp, "StudioApiClient", lambda *_: server.api())
    monkeypatch.setattr(pp, "_sync_workspace", keep)
    targets = [pp.RepoTarget(uuid4(), project, root / str(project)) for project in projects]
    server.calls.clear()
    assert pp.sync_projects(
        ClientConfig(api_base_url=ORIGIN),
        MemoryTokenStore(),
        targets,
        root / "data",
        home=root,
        write=False,
    )
    return found


def test_more_projects_never_read_the_library_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    projects = [uuid4() for _ in range(7)]
    server = _server(projects)
    _pass(server, projects[:1], tmp_path, monkeypatch)
    one = server.calls.copy()
    _pass(server, projects, tmp_path, monkeypatch)
    seven = server.calls.copy()

    assert [seven[path] for path in _ONCE] == [1, 1]
    assert seven["/api/v1/library-locks"] == 1
    assert seven.total() <= one.total() + 1, seven  # The list of the projects.


def _overview(server: _CountingServer, targets: list[pp.RepoTarget], root: Path) -> None:
    bridge = sync_bridge.SyncBridge(
        ClientConfig(api_base_url=ORIGIN),
        _tokens(),
        home=lambda: root,
        data_root=root / "data",
        targets=lambda: targets,
        runtime=lambda: None,
        hooks=SimpleNamespace(),  # type: ignore[arg-type]
    )
    bridge.overview()


def _migrate(server: _CountingServer, targets: list[pp.RepoTarget], root: Path) -> None:
    async def prepare() -> None:
        async with server.api() as api:
            await prepare_migration(api, root, targets)

    asyncio.run(prepare())


def _check_adapters(server: _CountingServer, targets: list[pp.RepoTarget], root: Path) -> None:
    config = ClientConfig(api_base_url=ORIGIN)
    bridge = setup_bridge.SetupBridge(config, _tokens(), targets=lambda: targets)
    assert bridge._check_adapters().workspaces == len(targets)


def _list_hooks(server: _CountingServer, targets: list[pp.RepoTarget], root: Path) -> None:
    config = ClientConfig(api_base_url=ORIGIN)
    bridge = LibraryHooksBridge(config, _tokens(), home=lambda: root, targets=lambda: targets)
    found = bridge.list()
    assert not found.errors
    own = {hook.workspace_id: hook.stable_key for hook in found.hooks if hook.workspace_id}
    assert own == {target.workspace_id: f"own-hook-{index}" for index, target in enumerate(targets)}


def _heartbeat(server: _CountingServer, targets: list[pp.RepoTarget], root: Path) -> None:
    runtime = DaemonRuntime(
        ClientConfig(api_base_url=ORIGIN, machine_id=uuid4()),
        token_store=_tokens(),
        data_root=root / "data",
    )
    runtime._workspace_project_ids = lambda: tuple(  # type: ignore[method-assign]
        target.project_id for target in targets
    )
    bundle_for = runtime._bundle_reader()
    before = datetime.now(UTC)
    bundles = [bundle_for(target.project_id) for target in targets]
    # Kept for later: the report tells when the library was read, not when it is sent.
    again = [runtime._cached_bundle(target.project_id) for target in targets]
    for first, kept in zip(bundles, again, strict=True):
        assert first is not None and kept is first
        assert first.read_at is not None and before <= first.read_at <= datetime.now(UTC)


@pytest.mark.parametrize("caller", [_overview, _migrate, _check_adapters, _list_hooks, _heartbeat])
def test_every_caller_shares_its_reads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caller: Callable[[_CountingServer, list[pp.RepoTarget], Path], None],
) -> None:
    projects = [uuid4() for _ in range(7)]
    server = _server(projects)
    monkeypatch.setattr(pp, "StudioApiClient", lambda *_: server.api())
    monkeypatch.setattr(sync_bridge, "StudioApiClient", lambda *_: server.api())
    monkeypatch.setattr(hooks_bridge, "StudioApiClient", lambda *_: server.api())
    targets = []
    for project in projects:
        repo = tmp_path / str(project)
        repo.mkdir()
        targets.append(pp.RepoTarget(uuid4(), project, repo))

    server.calls.clear()
    caller(server, targets[:1], tmp_path)
    one = server.calls.copy()
    server.calls.clear()
    caller(server, targets, tmp_path)
    seven = server.calls.copy()

    assert [seven[path] for path in _ONCE] == [1, 1]
    assert seven["/api/v1/library-locks"] == 1
    assert sum(seven[path] for path in seven if path.endswith("batch-get")) == 1
    assert seven.total() <= one.total() + 1, seven  # The list of the projects.


def test_a_refused_project_does_not_stop_the_others() -> None:
    """The server refuses a whole batch for one unreadable project."""
    projects = [uuid4() for _ in range(3)]
    server = _server(projects)
    server.refused = {
        row["id"] for row in server.resources.values() if row["project_id"] == str(projects[1])
    }

    async def read(project: UUID, reads: LibraryReads | None) -> ProjectionBundle:
        async with server.api() as api:
            return await fetch_projection_bundle(api, project, reads)

    reads = LibraryReads(frozenset(projects))
    for project in (projects[0], projects[2]):
        assert asyncio.run(read(project, reads)) == asyncio.run(read(project, None))
    with pytest.raises(StudioApiError):
        asyncio.run(read(projects[1], reads))


def test_a_refused_project_keeps_the_protections_of_the_others(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    targets = []
    for name in "abc":
        (tmp_path / name).mkdir()
        targets.append(pp.RepoTarget(uuid4(), uuid4(), tmp_path / name))
    server = _server([target.project_id for target in targets])
    lost = targets[1]
    server.refused = {
        row["id"] for row in server.resources.values() if row["project_id"] == str(lost.project_id)
    }
    monkeypatch.setattr(hooks_bridge, "StudioApiClient", lambda *_: server.api())
    bridge = LibraryHooksBridge(
        ClientConfig(api_base_url=ORIGIN), _tokens(), home=lambda: tmp_path, targets=lambda: targets
    )

    found = bridge.list()

    assert [error.workspace_id for error in found.errors] == [lost.workspace_id]
    assert {hook.workspace_id for hook in found.hooks if hook.workspace_id} == {
        targets[0].workspace_id,
        targets[2].workspace_id,
    }
    # A decision on the refused project still fails: nothing is guessed about it.
    with pytest.raises(LocalFeatureError):
        bridge.get(LibraryHookGetRequest(stable_key="own-hook-1", workspace_id=lost.workspace_id))


def test_one_reading_asks_git_once_and_forgets_after(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked: list[tuple[str, ...]] = []
    monkeypatch.setattr(repo_git, "_ask", lambda _root, *args: asked.append(args))
    with repo_git.one_reading():
        repo_git.tracked_files(tmp_path)
        repo_git.tracked_files(tmp_path)
        assert len(asked) == 1
    repo_git.tracked_files(tmp_path)
    assert len(asked) == 2


@pytest.mark.parametrize("midway", [False, True])
def test_a_lost_project_is_refused_never_emptied(midway: bool) -> None:
    """An empty bundle would retire the files of the project from its checkout."""
    projects = [uuid4() for _ in range(3)]
    server = _server(projects)
    if midway:
        server.lost_midway = str(projects[1])
    else:
        server.lost.add(str(projects[1]))

    async def read() -> list[Any]:
        reads = LibraryReads(frozenset(projects))
        async with server.api() as api:
            return await asyncio.gather(
                *(fetch_projection_bundle(api, project, reads) for project in projects),
                return_exceptions=True,
            )

    first, lost, last = asyncio.run(read())
    assert isinstance(lost, StudioApiError) and lost.status_code == 403
    assert set(first.rules) == {"own-rule-0"} and set(last.rules) == {"own-rule-2"}


def test_sharing_the_reads_changes_no_bundle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    projects = [uuid4() for _ in range(3)]
    server = _server(projects)
    server.publish("rule", "shared-rule", "studio v2", scope="studio")
    server.lock(projects[1], "rule", "shared-rule", 1)

    async def alone(project: UUID) -> ProjectionBundle:
        async with server.api() as api:
            return await fetch_projection_bundle(api, project)

    found = _pass(server, projects, tmp_path, monkeypatch)
    assert found == {project: asyncio.run(alone(project)) for project in projects}
    assert [set(found[project].rules) for project in projects] == [
        {"own-rule-0"},
        {"own-rule-1", "shared-rule"},
        {"own-rule-2"},
    ]


def test_the_next_pass_reads_a_fresh_library(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = uuid4()
    server = _server([project])
    _pass(server, [project], tmp_path, monkeypatch)
    server.publish("rule", "late", "new", scope="project", project=str(project))
    assert "late" in _pass(server, [project], tmp_path, monkeypatch)[project].rules
