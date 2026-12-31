"""A project of an empty studio copies nothing of the platform catalog in its repository:
the home provides it (DEC-0528)."""

from __future__ import annotations

import sys
import uuid
from pathlib import Path

from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.machine import MachineModel
from studio_api.main import app
from studio_client.api_client import StudioApiClient
from studio_client.bootstrap import plan_files
from studio_client.config import ClientConfig
from studio_client.projection_source import fetch_projection_bundle
from studio_client.tokens import MemoryTokenStore

from tests.protocol.test_p40_projection_source import _by_path, _manifest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import library_import as li  # noqa: E402


async def test_the_platform_catalog_stays_in_the_home(
    client: AsyncClient,
    db_session: AsyncSession,
    admin_machine: tuple[MachineModel, str],
    tmp_path: Path,
) -> None:
    plan = li.load_plan("core")
    await li.publish_platform(db_session, plan)
    token = admin_machine[1]
    created = await client.post(
        "/api/v1/projects",
        headers={"Authorization": f"Bearer {token}"},
        json={"slug": f"proj-{uuid.uuid4().hex[:8]}", "name": "Projection"},
    )
    assert created.status_code == 201, created.text

    store = MemoryTokenStore()
    store.set_token("http://test", token)
    api = StudioApiClient(
        ClientConfig(api_base_url="http://test"), store, transport=ASGITransport(app=app)
    )
    bundle = await fetch_projection_bundle(api, uuid.UUID(created.json()["id"]))

    keys = {
        kind: {item.stable_key for item in plan.items if item.kind == kind}
        for kind in ("agent", "rule")
    }
    assert keys["agent"] and keys["rule"]
    shared = {(kind.removesuffix("_definition"), key) for kind, key in bundle.shared}
    assert {(kind, key) for kind, names in keys.items() for key in names} <= shared
    assert not (bundle.agents or bundle.rules or bundle.skills)
    assert not _by_path(plan_files(tmp_path, _manifest(), bundle))
