"""A task that does not say what is expected cannot be launched unattended: the
server names the missing fields, on every launch path, and nothing else changes."""

from __future__ import annotations

from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.machine import MachineModel
from studio_contracts.version import CLIENT_HEADER, FEATURE_TASK_BRIEF, FEATURES_HEADER

from tests.api import test_admission_batch as batch
from tests.api.test_execution_snapshot_routes import _body
from tests.api.test_handoff import _task_version
from tests.api.test_task_launch_recovery import _failed_launch, _retry
from tests.api.test_task_launch_replay import _launch_count, _preview, _replay, _snapshot
from tests.api.test_task_launches import _events, _launch, _ready_target
from tests.ready_task import READY_BRIEF

Headers = dict[str, str]
Machine = tuple[MachineModel, str]
EMPTY = {"objective": "", "acceptance_criteria": []}
BOTH = ["objective", "acceptance_criteria"]


async def _edit(client: AsyncClient, headers: Headers, task_id: str, body: Any) -> dict[str, Any]:
    version = await _task_version(client, headers, task_id)
    response = await client.patch(
        f"/api/v1/tasks/{task_id}", headers={**headers, "If-Match-Version": str(version)}, json=body
    )
    assert response.status_code == 200, response.text
    return response.json()  # type: ignore[no-any-return]


@pytest.mark.parametrize(
    ("cleared", "missing"),
    [
        (EMPTY, BOTH),
        ({"objective": "  "}, ["objective"]),
        ({"acceptance_criteria": [" "]}, ["acceptance_criteria"]),
    ],
)
async def test_an_incomplete_task_is_refused_with_its_missing_fields(
    client: AsyncClient,
    auth_headers: Headers,
    machine: Machine,
    db_session: AsyncSession,
    cleared: dict[str, Any],
    missing: list[str],
) -> None:
    project_id, task_id, machine_id = await _ready_target(client, auth_headers, machine)
    # A description, files or limits do not say when the work is done.
    edited = await _edit(
        client, auth_headers, task_id, {**cleared, "description": "Text", "files": ["a"]}
    )
    assert edited["missing_launch_fields"] == missing

    refused = await _launch(client, auth_headers, project_id, task_id, machine_id, key="k")
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == {"error_code": "task_incomplete", "missing_fields": missing}
    assert await _launch_count(db_session) == 0
    assert await _events(client, auth_headers, task_id) == []

    completed = await _edit(client, auth_headers, task_id, READY_BRIEF)
    assert completed["missing_launch_fields"] == []
    accepted = await _launch(client, auth_headers, project_id, task_id, machine_id, key="k")
    assert accepted.status_code == 201, accepted.text


async def test_a_launch_already_admitted_survives_an_emptied_task(
    client: AsyncClient, auth_headers: Headers, machine: Machine
) -> None:
    project_id, task_id, machine_id = await _ready_target(client, auth_headers, machine)
    launch = await _launch(client, auth_headers, project_id, task_id, machine_id, key="k")
    await _edit(client, auth_headers, task_id, EMPTY)

    pending = await client.get(
        f"/api/v1/machines/{machine_id}/task-launches/pending", headers=auth_headers
    )
    assert [item["id"] for item in pending.json()["items"]] == [launch.json()["id"]]
    replay = await _launch(client, auth_headers, project_id, task_id, machine_id, key="k")
    assert (replay.status_code, replay.json()["id"]) == (201, launch.json()["id"])
    again = await _launch(client, auth_headers, project_id, task_id, machine_id)
    assert again.json()["detail"]["error_code"] == "task_incomplete"


async def test_a_retry_and_its_preview_refuse_an_emptied_task(
    client: AsyncClient, auth_headers: Headers, machine: Machine, db_session: AsyncSession
) -> None:
    _, launch = await _failed_launch(client, auth_headers, machine)
    await _snapshot(client, auth_headers, launch["id"], _body())
    accepted = (await _preview(client, auth_headers, launch["id"])).json()
    await _edit(client, auth_headers, launch["task_id"], EMPTY)

    preview = (await _preview(client, auth_headers, launch["id"])).json()
    assert preview["verdict"] == "refused"
    assert {
        "code": "target_not_admissible",
        "severity": "refusal",
        "subject": "task_incomplete",
    } in (preview["limitations"])
    refused = await _retry(client, auth_headers, launch["id"])
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == {"error_code": "task_incomplete", "missing_fields": BOTH}
    replayed = await _replay(client, auth_headers, launch["id"], accepted)
    assert replayed.status_code == 409, replayed.text
    assert replayed.json()["detail"]["error_code"] == "replay_refused"
    assert "target_not_admissible" in replayed.json()["detail"]["codes"]
    await _edit(client, auth_headers, launch["task_id"], READY_BRIEF)
    stale = await _replay(client, auth_headers, launch["id"], preview)
    assert stale.json()["detail"]["error_code"] == "replay_preview_stale"
    assert await _launch_count(db_session) == 1


async def test_a_batch_excludes_and_refuses_an_incomplete_task(
    client: AsyncClient, auth_headers: Headers, machine: Machine, db_session: AsyncSession
) -> None:
    project_id = await batch._project(client, auth_headers)
    roadmap = await batch._active_roadmap(client, auth_headers, project_id)
    task_id = await batch._task(client, auth_headers, project_id)
    await batch._link(client, auth_headers, roadmap["id"], "S1", task_id)
    await batch._heartbeat(client, auth_headers, machine[0].id, project_id)
    await _edit(client, auth_headers, task_id, EMPTY)

    plan = await batch._dry_run(client, auth_headers, roadmap["id"], "?harness_id=claude-code")
    assert plan["launchable"] == []
    excluded = plan["excluded"][0]
    assert (excluded["reasons"], excluded["missing_fields"]) == (["task_incomplete"], BOTH)

    response = await batch._admit(
        client,
        auth_headers,
        roadmap["id"],
        batch._batch(plan["plan_digest"], [(task_id, str(machine[0].id))]),
    )
    assert response.status_code == 409, response.text
    refusal = batch._reason(response.json()["detail"], "not_launchable")
    assert refusal["exclusion_reasons"] == ["task_incomplete"]
    assert refusal["missing_fields"] == BOTH
    assert await _launch_count(db_session) == 0


async def test_manual_work_on_an_incomplete_task_is_unchanged(
    client: AsyncClient, auth_headers: Headers, machine: Machine, agent: AgentModel
) -> None:
    project_id = await batch._project(client, auth_headers)
    created = await client.post(
        "/api/v1/tasks", headers=auth_headers, json={"project_id": project_id, "title": "T"}
    )
    assert created.status_code == 201, created.text
    task = created.json()
    assert task["missing_launch_fields"] == BOTH
    path = f"/api/v1/tasks/{task['id']}"
    assert (await client.post(f"{path}/claim", headers=auth_headers)).status_code == 200
    assert (await client.post(f"{path}/release", headers=auth_headers)).status_code == 200

    body = {"project_id": project_id, "agent_id": str(agent.id), "task_id": task["id"]}
    started = await client.post("/api/v1/start-work", headers=auth_headers, json=body)
    assert started.status_code in (200, 201), started.text
    assert started.json()["task"]["missing_launch_fields"] == BOTH

    # A daemon that predates the brief refuses unknown keys; an updated one is told.
    old = {**auth_headers, CLIENT_HEADER: "daemon"}
    assert "missing_launch_fields" not in (await client.get(path, headers=old)).json()
    updated = await client.get(path, headers={**old, FEATURES_HEADER: FEATURE_TASK_BRIEF})
    assert updated.json()["missing_launch_fields"] == BOTH
