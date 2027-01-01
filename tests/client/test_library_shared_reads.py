"""One sync pass reads the Library once, however many projects it covers."""

from __future__ import annotations

import asyncio
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import httpx
import pytest
from studio_client.config import ClientConfig
from studio_client.daemon import project_projections as pp
from studio_client.projection_source import ProjectionBundle, fetch_projection_bundle
from studio_client.tokens import MemoryTokenStore

from tests.client.project_server import ProjectServer
from tests.client.test_daemon_library_sync import ORIGIN

_KINDS = ("rule", "skill")


@pytest.fixture(autouse=True, scope="module")
def _cleanup_transfer_storage() -> None:
    """A mock transport here: the shared fixture would connect to PostgreSQL and MinIO."""


class _CountingServer(ProjectServer):
    def __init__(self) -> None:
        super().__init__()
        self.calls: Counter[str] = Counter()

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls[request.url.path] += 1
        return super().__call__(request)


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

    assert seven["/api/v1/library"] == one["/api/v1/library"] == 4
    assert seven["/api/v1/library-locks"] == 7
    assert seven.total() <= 60, seven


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
