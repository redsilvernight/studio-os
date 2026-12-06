"""`studio_link_tasks`: idempotent link and unlink, in-band refusals."""

from __future__ import annotations

from studio_api.db.models.project import ProjectModel
from studio_mcp.tools.tasks import studio_create_task, studio_link_tasks

from tests.mcp.conftest import FakeContext


async def test_link_and_unlink(auth_ctx: FakeContext, project: ProjectModel) -> None:
    ctx = auth_ctx
    first = await studio_create_task(str(project.id), "first", ctx)
    second = await studio_create_task(str(project.id), "second", ctx)

    created = await studio_link_tasks(second["id"], first["id"], ctx)
    assert created["created"] is True, created
    assert created["link"]["kind"] == "follows"
    assert (await studio_link_tasks(second["id"], first["id"], ctx))["created"] is False

    cycle = await studio_link_tasks(first["id"], second["id"], ctx)
    assert cycle["error_code"] == "dependency_cycle"

    assert await studio_link_tasks(second["id"], first["id"], ctx, remove=True) == {"removed": True}
    assert await studio_link_tasks(second["id"], first["id"], ctx, remove=True) == {
        "removed": False
    }
