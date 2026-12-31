"""Structured brief of a task over HTTP: write, clear, rights, hydration from a
step, and the readers built before it existed."""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from httpx import AsyncClient
from pydantic import create_model
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.project import ProjectModel
from studio_api.services import provisioning as provisioning_service
from studio_contracts.common import ContractModel
from studio_contracts.roadmaps import TaskBrief
from studio_contracts.tasks import Task
from studio_contracts.version import CLIENT_HEADER, FEATURE_TASK_BRIEF, FEATURES_HEADER

from tests.api.test_handoff import _claim_task, _session, _task_version
from tests.contracts.test_task_brief import BRIEF, TOO_BIG

Headers = dict[str, str]
BRIEF_FIELDS = set(TaskBrief.model_fields)

# `Task` as a client released before the brief knows it: unknown keys refused.
OldTask = create_model(
    "OldTask",
    __base__=ContractModel,
    **{
        name: (field.annotation, field)
        for name, field in Task.model_fields.items()
        if name not in {*BRIEF_FIELDS, "missing_launch_fields"}
    },
)


async def _create(
    client: AsyncClient, headers: Headers, project: ProjectModel, **fields: Any
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/tasks",
        headers={**headers, "Idempotency-Key": str(uuid.uuid4())},
        json={"project_id": str(project.id), "title": "Brief", **fields},
    )
    assert response.status_code == 201, response.text
    return response.json()  # type: ignore[no-any-return]


async def _patch(client: AsyncClient, headers: Headers, task: dict[str, Any], body: Any) -> Any:
    return await client.patch(
        f"/api/v1/tasks/{task['id']}",
        headers={**headers, "If-Match-Version": str(task["version"])},
        json=body,
    )


async def test_a_brief_is_written_read_changed_and_cleared(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel
) -> None:
    task = await _create(client, auth_headers, project, **BRIEF)
    assert {name: task[name] for name in BRIEF} == BRIEF
    read = (await client.get(f"/api/v1/tasks/{task['id']}", headers=auth_headers)).json()
    assert {name: read[name] for name in BRIEF} == BRIEF

    changed = await _patch(client, auth_headers, task, {"objective": "", "files": ["a", "b"]})
    assert changed.status_code == 200, changed.text
    body = changed.json()
    assert "objective" not in body
    assert body["files"] == ["a", "b"]
    assert body["acceptance_criteria"] == BRIEF["acceptance_criteria"]


async def test_a_task_without_a_brief_answers_an_old_daemon_as_before(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel
) -> None:
    old = {**auth_headers, CLIENT_HEADER: "daemon"}
    OldTask.model_validate(await _create(client, old, project))


@pytest.mark.parametrize(("field", "value"), TOO_BIG)
async def test_the_server_refuses_an_oversized_field(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, field: str, value: object
) -> None:
    task = await _create(client, auth_headers, project)
    assert (await _patch(client, auth_headers, task, {field: value})).status_code == 422


async def test_a_read_only_account_cannot_change_a_brief(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, db_session: AsyncSession
) -> None:
    task = await _create(client, auth_headers, project, **BRIEF)
    user = await provisioning_service.create_user(
        db_session, "Reader", f"{uuid.uuid4()}@example.test", "readonly"
    )
    _, token = await provisioning_service.create_machine(db_session, user.id, "reader")
    refused = await _patch(
        client, {"Authorization": f"Bearer {token}"}, task, {"objective": "Other"}
    )
    assert refused.status_code == 403


async def test_a_daemon_built_before_the_brief_still_reads_tasks(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, agent: AgentModel
) -> None:
    task = await _create(client, auth_headers, project, **BRIEF)
    path = f"/api/v1/tasks/{task['id']}"
    old = {**auth_headers, CLIENT_HEADER: "daemon"}

    async def answers(headers: Headers) -> list[dict[str, Any]]:
        patched = await client.patch(
            path,
            headers={
                **headers,
                "If-Match-Version": str(await _task_version(client, auth_headers, task["id"])),
            },
            json={"title": "Renamed"},
        )
        started = await client.post(
            "/api/v1/start-work",
            headers=headers,
            json={
                "project_id": str(project.id),
                "agent_id": str(agent.id),
                "task_id": task["id"],
            },
        )
        state = await client.get(f"/api/v1/projects/{project.id}/state", headers=headers)
        listed = await client.get(f"/api/v1/tasks?project_id={project.id}", headers=headers)
        return [
            patched.json(),
            started.json()["task"],
            state.json()["active_tasks"][0],
            listed.json()[0],
            (await client.get(path, headers=headers)).json(),
            (await client.post(f"{path}/release", headers=headers)).json(),
            (await client.post(f"{path}/claim", headers=headers)).json(),
            (await client.post(f"{path}/release", headers=headers)).json(),
        ]

    for body in await answers(old):
        OldTask.model_validate(body)
    for body in await answers({**old, FEATURES_HEADER: f"other, {FEATURE_TASK_BRIEF}"}):
        assert {name: body[name] for name in BRIEF} == BRIEF


async def _hydrated(
    client: AsyncClient, headers: Headers, project: ProjectModel, step: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    imported = await client.post(
        "/api/v1/roadmaps/import",
        headers=headers,
        json={
            "project_id": str(project.id),
            "document": {
                "format": "studio.roadmap/v1",
                "title": "Plan",
                "phases": [
                    {"key": "P1", "title": "P", "steps": [{"key": "S1", "title": "S", **step}]}
                ],
            },
        },
    )
    assert imported.status_code == 201, imported.text
    activated = await client.post(
        f"/api/v1/roadmaps/{imported.json()['id']}/transitions",
        headers=headers,
        json={
            "transition": "activate",
            "expected_version": imported.json()["version"],
            "hydrate": True,
        },
    )
    assert activated.status_code == 200, activated.text
    listed = await client.get(f"/api/v1/tasks?project_id={project.id}", headers=headers)
    return {task["title"]: task for task in listed.json()}


async def test_hydration_takes_the_plan_then_the_step(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel
) -> None:
    tasks = await _hydrated(
        client,
        auth_headers,
        project,
        {
            "objective": "Step goal",
            "context": "Step context",
            "acceptance_criteria": ["Step\ncriterion", " "],
            "tasks": [
                {"hydration_key": "a", "title": "Bare"},
                {"hydration_key": "b", "title": "Full", "description": "Own text", **BRIEF},
            ],
        },
    )
    bare, full = tasks["Bare"], tasks["Full"]
    assert bare["description"] == "Step context"
    assert bare["objective"] == "Step goal"
    assert bare["acceptance_criteria"] == ["Step criterion"]
    assert not {"files", "source_references", "out_of_scope"} & set(bare)
    assert full["description"] == "Own text\n\nContexte de l'étape :\nStep context"
    assert {name: full[name] for name in BRIEF} == BRIEF


async def test_hydration_of_a_step_without_text_adds_nothing(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel
) -> None:
    tasks = await _hydrated(
        client, auth_headers, project, {"tasks": [{"hydration_key": "a", "title": "Bare"}]}
    )
    assert tasks["Bare"]["description"] is None
    assert not BRIEF_FIELDS & set(tasks["Bare"])


async def test_a_handoff_retry_converges_only_on_the_same_brief(
    client: AsyncClient,
    auth_headers: Headers,
    machine: tuple[MachineModel, str],
    agent: AgentModel,
    project: ProjectModel,
) -> None:
    task = await _create(client, auth_headers, project, objective="Old")
    await _claim_task(client, auth_headers, task["id"])
    body = {
        "project_id": str(project.id),
        "session_id": await _session(client, auth_headers, machine, agent, task["id"]),
        "expected_version": await _task_version(client, auth_headers, task["id"]),
        "task_status": {"status": "blocked", "objective": "", "files": ["a"]},
    }
    first = await client.post("/api/v1/handoff", headers=auth_headers, json=body)
    assert first.status_code == 200, first.text
    assert (
        await client.post("/api/v1/handoff", headers=auth_headers, json=body)
    ).status_code == 200
    other = {**body, "task_status": {"status": "blocked", "files": ["b"]}}
    refused = await client.post("/api/v1/handoff", headers=auth_headers, json=other)
    assert refused.status_code == 409


async def test_a_proposal_that_only_changes_a_brief_shows_in_the_diff() -> None:
    from studio_api.services.roadmap_support import compute_diff
    from studio_contracts.roadmaps import RoadmapDocument

    def document(**brief: Any) -> RoadmapDocument:
        item = {"hydration_key": "a", "title": "A", **brief}
        step = {"key": "S1", "title": "S", "tasks": [item]}
        phase = {"key": "P1", "title": "P", "steps": [step]}
        return RoadmapDocument.model_validate(
            {"format": "studio.roadmap/v1", "title": "Plan", "phases": [phase]}
        )

    assert compute_diff(document(), document()) == []
    assert compute_diff(document(), document(objective=" ", files=[])) == []
    (entry,) = compute_diff(document(), document(files=["src/app.py"]))
    assert (entry.scope, entry.fields) == ("task_plan", ["~a"])
