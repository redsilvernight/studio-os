"""A `user`-scope version only ever reaches its owner's machine, even when the
caller is an admin whose listing also contains other users' rows."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import ASGITransport
from sqlalchemy.ext.asyncio import AsyncSession
from studio_client import publish
from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryContextProvider
from studio_client.daemon import skills_bridge
from studio_client.errors import StudioApiError
from studio_client.skill_sync import SkillSyncError
from studio_contracts.library import LibraryKind, LibraryScope

from tests.client.test_p80_library_canonical_e2e import KEY, _call, _machine, _projections
from tests.client.test_p80_library_canonical_e2e import _publish as _seed

ADMIN, OTHER = uuid4(), uuid4()


@dataclass
class _Row:
    scope: str
    owner_user_id: UUID | None = None
    kind: str = "rule"
    stable_key: str = "shared"
    status: str = "active"
    active_version: int = 1
    version: int = 1
    project_id: UUID | None = None
    id: UUID = field(default_factory=uuid4)


class _Api:
    """An older server: an admin's listing still returns every user row."""

    def __init__(self, rows: list[_Row], *, identity_error: int | None = None) -> None:
        self.rows, self.identity_error = rows, identity_error
        self.identity_calls = 0
        self.deprecated: list[UUID] = []

    async def get_own_machine(self) -> Any:
        self.identity_calls += 1
        if self.identity_error is not None:
            raise StudioApiError(self.identity_error, None, "no identity")
        return SimpleNamespace(owner_user_id=ADMIN)

    async def list_library_resources(
        self, *, kind: str | None = None, scope: str | None = None, **_: Any
    ) -> list[_Row]:
        return [
            r for r in self.rows if kind in (None, r.kind) and (scope is None or r.scope == scope)
        ]

    async def batch_library_versions(self, refs: list[tuple[UUID, int]]) -> Any:
        by_id = {r.id: r for r in self.rows}
        return SimpleNamespace(
            items=[
                SimpleNamespace(
                    resource_id=rid,
                    version=version,
                    detail=SimpleNamespace(
                        title="t",
                        description=None,
                        content={
                            "content_schema": f"studio.library.{by_id[rid].kind}/v1",
                            "text": str(by_id[rid].owner_user_id),
                        },
                    ),
                )
                for rid, version in refs
            ]
        )

    async def deprecate_library_resource(self, resource_id: UUID, *_: Any, **__: Any) -> None:
        self.deprecated.append(resource_id)


async def _effective(api: _Api, kind: str) -> list[UUID]:
    rows = await LibraryContextProvider(api).fetch_effective_versions(None, kind=kind)
    return [row.resource.id for row in rows]


@pytest.mark.parametrize("kind", ["rule", "skill", "agent_definition", "hook"])
async def test_projection_ignores_another_users_row(kind: str) -> None:
    common, foreign = _Row("studio", kind=kind), _Row("user", OTHER, kind=kind)
    lonely = _Row("user", OTHER, kind=kind, stable_key="lonely")
    assert await _effective(_Api([foreign, common, lonely]), kind) == [common.id]

    own = _Row("user", ADMIN, kind=kind)
    assert await _effective(_Api([foreign, common, own]), kind) == [own.id]
    own.status = "deprecated"
    assert await _effective(_Api([foreign, own, common]), kind) == [common.id]


async def test_text_projection_ignores_another_users_row() -> None:
    api = _Api([_Row("user", OTHER), _Row("studio"), _Row("user", OTHER, stable_key="lonely")])
    result = await LibraryContextProvider(api).fetch(None)
    assert [(i.stable_key, i.scope) for i in result.items] == [("shared", "studio")]


@pytest.mark.parametrize("status_code", [404, 405, 503])
async def test_unknown_identity_never_falls_back_to_the_studio_version(status_code: int) -> None:
    api = _Api([_Row("user", ADMIN), _Row("studio")], identity_error=status_code)
    with pytest.raises(StudioApiError):
        await LibraryContextProvider(api).fetch_effective_versions(None, kind="rule")


async def test_identity_is_not_requested_without_a_user_row() -> None:
    api = _Api([_Row("studio")])
    await LibraryContextProvider(api).fetch(None)
    assert api.identity_calls == 0


async def test_lookups_before_writing_ignore_another_users_row() -> None:
    foreign, own = _Row("user", OTHER), _Row("user", ADMIN)

    async def found(api: _Api) -> list[Any]:
        return [
            await skills_bridge._find_library_resource(
                api, LibraryKind.RULE, "shared", LibraryScope.USER
            ),
            await publish._find_resource(api, LibraryKind.RULE, "shared", LibraryScope.USER, None),
        ]

    assert await found(_Api([foreign])) == [None, None]
    assert await found(_Api([foreign, own])) == [own, own]


async def test_revert_never_deprecates_another_users_row(tmp_path: Path) -> None:
    api = _Api([_Row("user", OTHER), _Row("studio")])
    with pytest.raises(SkillSyncError, match="no active user override"):
        await skills_bridge.revert_override(api, tmp_path, "rule", "shared")
    assert api.deprecated == []


async def test_admin_projects_and_publishes_only_their_own_version(
    db_session: AsyncSession,
    app_transport: ASGITransport,
    client_config: ClientConfig,
    tmp_path: Path,
) -> None:
    admin = await _machine(db_session, tmp_path, "admin", "admin")
    alice = await _machine(db_session, tmp_path, "alice", "developer")
    await _seed(app_transport, admin, "Commun\n")
    private = await _seed(app_transport, alice, "Privé d'Alice\n", scope="user")

    (seen,) = await _projections(app_transport, client_config, admin)
    assert (seen.scope, seen.text) == ("studio", "Commun\n")

    draft = skills_bridge.OverrideDraft(
        kind="rule",
        stable_key=KEY,
        title="Version admin",
        description=None,
        text="Privé de l'admin\n",
        projection=seen,
    )
    async with StudioApiClient(client_config, admin.store, transport=app_transport) as api:
        await skills_bridge._publish_override(api, draft)

    unchanged = (await _call(app_transport, alice, "GET", f"/{private['id']}/versions")).json()
    assert [v["version"] for v in unchanged] == [1]
    (hers,) = await _projections(app_transport, client_config, alice)
    (his,) = await _projections(app_transport, client_config, admin)
    assert (hers.text, his.text) == ("Privé d'Alice\n", "Privé de l'admin\n")

    listed = (await _call(app_transport, admin, "GET", "", params={"scope": "user"})).json()
    assert private["id"] in {row["id"] for row in listed}
    assert (await _call(app_transport, admin, "GET", f"/{private['id']}")).status_code == 200


async def test_never_activated_draft_does_not_hide_the_platform_row() -> None:
    platform, draft = _Row("platform"), _Row("studio", active_version=0)
    assert await _effective(_Api([draft, platform]), "rule") == [platform.id]
    draft.active_version = 1
    assert await _effective(_Api([draft, platform]), "rule") == [draft.id]

    draft.active_version = 0
    assert LibraryContextProvider._apply_shadowing([draft, platform], {draft.id: 1}) == [draft]


@pytest.mark.parametrize(("active", "expected"), [(0, "platform"), (1, "studio")])
async def test_override_base_skips_a_never_activated_studio_draft(
    monkeypatch: pytest.MonkeyPatch, active: int, expected: str
) -> None:
    api = _Api([_Row("studio", active_version=active), _Row("platform")])
    used: list[Any] = []

    async def base(client: Any, common: Any) -> None:
        used.append(common)
        raise StudioApiError(0, None, "stop")

    monkeypatch.setattr(skills_bridge, "_base_version_content", base)
    draft = skills_bridge.OverrideDraft("rule", "shared", "t", None, "body", SimpleNamespace())  # type: ignore[arg-type]
    with pytest.raises(StudioApiError):
        await skills_bridge._publish_override(api, draft)  # type: ignore[arg-type]
    assert [row.scope for row in used] == [expected]
