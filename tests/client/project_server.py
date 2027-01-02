"""The in-memory server of the home e2e tests, plus what a project adds: locks and resolution."""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID, uuid4

import httpx
from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.tokens import MemoryTokenStore

from tests.client.test_daemon_library_sync import ORIGIN
from tests.client.test_home_sync_e2e import NOW, Server
from tests.library_bundle import make_agent


class ProjectServer(Server):
    def __init__(self) -> None:
        super().__init__()
        self.locks: dict[tuple[str, str], int] = {}
        self.lost: set[str] = set()
        """Projects this machine may no longer read."""

    def lock(self, project: UUID, kind: str, key: str, version: int, scope: str = "studio") -> None:
        self.locks[str(project), self.resources[scope, kind, key]["id"]] = version

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/projects":
            known = {row["project_id"] for row in self.resources.values()} - {None} - self.lost
            row = {"version": 1, "created_at": NOW, "updated_at": NOW}
            return httpx.Response(200, json=[row | {"id": p, "slug": p, "name": p} for p in known])
        if request.url.path == "/api/v1/library-locks":
            if request.url.params.get("project_id") in self.lost:
                return httpx.Response(403, json={"detail": {"error_code": "forbidden"}})
            rows = [
                {
                    "id": str(uuid4()),
                    "project_id": project,
                    "resource_id": resource,
                    "locked_version": version,
                    "created_at": NOW,
                }
                for (project, resource), version in self.locks.items()
                if request.url.params.get("project_id") in (None, project)
                and project not in self.lost
            ]
            return httpx.Response(200, json=rows)
        if request.url.path == "/api/v1/resolutions":
            wanted: dict[str, Any] = json.loads(request.content)
            row = next(
                (
                    row
                    for (scope, kind, key), row in self.resources.items()
                    if kind == "agent_definition"
                    and key == wanted["stable_key"]
                    and scope != "user"
                    and row["project_id"] in (None, wanted["project_id"])
                    and row["active_version"]
                ),
                None,
            )
            if row is None:
                return httpx.Response(
                    404,
                    json={"detail": {"error_code": "definition_not_found", "message": "absent"}},
                )
            number = self.locks.get((wanted["project_id"], row["id"]), row["active_version"])
            body = self.versions[row["id"], number]["content"]["summary"]
            agent = make_agent(wanted["stable_key"], instructions=body)
            return httpx.Response(200, json=agent.model_dump(mode="json"))
        return super().__call__(request)

    def api(self) -> StudioApiClient:
        store = MemoryTokenStore()
        store.set_token(ORIGIN, "tok")
        return StudioApiClient(
            ClientConfig(api_base_url=ORIGIN), store, transport=httpx.MockTransport(self)
        )
