"""Optional links between tasks: idempotent create/delete, `follows` cycle and
cross-project refusals, context exposure and follow-up candidates. Real
Postgres."""

from __future__ import annotations

from typing import Any

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.project import ProjectModel
from studio_api.services.candidates import list_candidate_tasks

from tests.api.test_candidates import _principal, _task

Headers = dict[str, str]


async def _link(
    client: AsyncClient, headers: Headers, source: str, target: str, kind: str = "follows"
) -> Any:
    return await client.post(
        f"/api/v1/tasks/{source}/links",
        headers=headers,
        json={"to_task_id": target, "kind": kind},
    )


async def _events(client: AsyncClient, headers: Headers, project: ProjectModel) -> list[str]:
    response = await client.get(f"/api/v1/events?project_id={project.id}", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    items = body if isinstance(body, list) else body["items"]
    return [e["event_type"] for e in items if e["event_type"] in ("task.linked", "task.unlinked")]


async def test_create_and_delete_are_idempotent_and_emit_once(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel
) -> None:
    first = await _task(client, auth_headers, project, "first")
    second = await _task(client, auth_headers, project, "second")

    created = await _link(client, auth_headers, second["id"], first["id"])
    assert created.status_code == 201, created.text
    replay = await _link(client, auth_headers, second["id"], first["id"])
    assert replay.status_code == 200
    assert replay.json()["id"] == created.json()["id"]

    for task_id in (first["id"], second["id"]):
        listed = await client.get(f"/api/v1/tasks/{task_id}/links", headers=auth_headers)
        assert [link["id"] for link in listed.json()] == [created.json()["id"]]

    url = f"/api/v1/tasks/{second['id']}/links/{first['id']}?kind=follows"
    for _ in range(2):
        assert (await client.delete(url, headers=auth_headers)).status_code == 204
    listed = await client.get(f"/api/v1/tasks/{first['id']}/links", headers=auth_headers)
    assert listed.json() == []
    reverse = f"/api/v1/tasks/{first['id']}/links/{second['id']}?kind=follows"
    assert (await client.delete(reverse, headers=auth_headers)).status_code == 204

    events = await _events(client, auth_headers, project)
    assert sorted(events) == ["task.linked", "task.unlinked"]


async def test_related_is_undirected(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel
) -> None:
    a = await _task(client, auth_headers, project, "a")
    b = await _task(client, auth_headers, project, "b")
    created = await _link(client, auth_headers, a["id"], b["id"], "related")
    assert created.status_code == 201, created.text
    reverse = await _link(client, auth_headers, b["id"], a["id"], "related")
    assert reverse.status_code == 200
    assert reverse.json()["id"] == created.json()["id"]
    url = f"/api/v1/tasks/{b['id']}/links/{a['id']}?kind=related"
    assert (await client.delete(url, headers=auth_headers)).status_code == 204
    assert (await client.get(f"/api/v1/tasks/{a['id']}/links", headers=auth_headers)).json() == []


async def test_refusals(
    client: AsyncClient,
    auth_headers: Headers,
    project: ProjectModel,
    db_session: AsyncSession,
) -> None:
    a = await _task(client, auth_headers, project, "a")
    b = await _task(client, auth_headers, project, "b")
    c = await _task(client, auth_headers, project, "c")
    assert (await _link(client, auth_headers, b["id"], a["id"])).status_code == 201
    assert (await _link(client, auth_headers, c["id"], b["id"])).status_code == 201

    cycle = await _link(client, auth_headers, a["id"], c["id"])
    assert cycle.status_code == 409, cycle.text
    assert cycle.json()["detail"]["error_code"] == "dependency_cycle"
    # `related` carries no order: closing the same triangle is fine.
    assert (await _link(client, auth_headers, a["id"], c["id"], "related")).status_code == 201

    itself = await _link(client, auth_headers, a["id"], a["id"])
    assert itself.status_code == 422
    assert itself.json()["detail"]["error_code"] == "self_link"

    other = ProjectModel(slug="links-other", name="Other", studio_id=project.studio_id)
    db_session.add(other)
    await db_session.commit()
    foreign = await _task(client, auth_headers, other, "elsewhere")
    crossed = await _link(client, auth_headers, a["id"], foreign["id"])
    assert crossed.status_code == 422, crossed.text
    assert crossed.json()["detail"]["error_code"] == "cross_project_link"


async def _context(
    client: AsyncClient,
    headers: Headers,
    project: ProjectModel,
    agent: AgentModel,
    task_id: str,
    **options: Any,
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/start-work",
        headers=headers,
        json={
            "project_id": str(project.id),
            "task_id": task_id,
            "agent_id": str(agent.id),
            **options,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["prepared_context"]  # type: ignore[no-any-return]


async def test_context_carries_links_only_when_present(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, agent: AgentModel
) -> None:
    done = await _task(client, auth_headers, project, "zebra groundwork")
    following = await _task(client, auth_headers, project, "unrelated wording")

    bare = await _context(client, auth_headers, project, agent, done["id"])
    assert "links" not in bare["task"]
    assert "task_links" not in bare["returned"]

    assert (await _link(client, auth_headers, following["id"], done["id"])).status_code == 201
    linked = await _context(client, auth_headers, project, agent, done["id"])
    assert linked["task"]["links"] == [
        {
            "relation": "followed_by",
            "id": following["id"],
            "title": "unrelated wording",
            "status": "created",
        }
    ]
    assert linked["returned"]["task_links"] == 1


async def test_follow_up_of_a_completed_task_is_proposed_first(
    client: AsyncClient,
    auth_headers: Headers,
    machine: tuple[MachineModel, str],
    project: ProjectModel,
    db_session: AsyncSession,
) -> None:
    principal = await _principal(db_session, machine, project)
    done = await _task(client, auth_headers, project, "done")
    following = await _task(client, auth_headers, project, "follow-up")
    await _task(client, auth_headers, project, "newer")
    assert (await _link(client, auth_headers, following["id"], done["id"])).status_code == 201

    before = await list_candidate_tasks(db_session, principal, project.id)
    assert all(c.why.reason == "project_scope" for c in before)

    completed = await client.patch(
        f"/api/v1/tasks/{done['id']}",
        headers={**auth_headers, "If-Match-Version": str(done["version"])},
        json={"status": "completed"},
    )
    assert completed.status_code == 200
    after = await list_candidate_tasks(db_session, principal, project.id)
    assert [(c.task.title, c.why.reason) for c in after] == [
        ("follow-up", "linked_to_task"),
        ("newer", "project_scope"),
    ]


async def test_context_links_are_capped_budgeted_and_referenced(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, agent: AgentModel
) -> None:
    root = await _task(client, auth_headers, project, "zebra groundwork")
    twin = await _task(client, auth_headers, project, "zebra groundwork followup")
    assert (await _link(client, auth_headers, twin["id"], root["id"])).status_code == 201

    close = await _context(client, auth_headers, project, agent, root["id"])
    assert close["task"]["links"] == [
        {
            "relation": "followed_by",
            "id": twin["id"],
            "in_context": "related_tasks",
        }
    ]

    for index in range(11):
        other = await _task(client, auth_headers, project, f"w{index}")
        assert (await _link(client, auth_headers, other["id"], root["id"])).status_code == 201

    capped = await _context(client, auth_headers, project, agent, root["id"])
    assert len(capped["task"]["links"]) == 10
    assert capped["additional_available"]["task_links"] == 2

    heavy = await _task(client, auth_headers, project, "okapi")
    for index in range(10):
        other = await _task(client, auth_headers, project, f"{index} " + "wording " * 20)
        assert (await _link(client, auth_headers, other["id"], heavy["id"])).status_code == 201

    starved = await _context(client, auth_headers, project, agent, heavy["id"], max_chars=12_000)
    omitted = starved["omitted_for_budget"]["task_links"]
    assert omitted >= 1
    assert len(starved["task"].get("links", [])) == 10 - omitted


async def test_references_between_returned_tasks_are_budgeted(
    client: AsyncClient, auth_headers: Headers, project: ProjectModel, agent: AgentModel
) -> None:
    ids = [
        (await _task(client, auth_headers, project, f"zebra groundwork {index}"))["id"]
        for index in range(6)
    ]
    for position, source in enumerate(ids):
        for target in ids[position + 1 :]:
            assert (await _link(client, auth_headers, source, target, "related")).status_code == 201

    response = await client.post(
        "/api/v1/start-work",
        headers=auth_headers,
        json={
            "project_id": str(project.id),
            "task_id": ids[0],
            "agent_id": str(agent.id),
            "limit": 5,
            "max_chars": 1000,
        },
    )
    assert response.status_code == 200, response.text
    context = response.json()["prepared_context"]
    packaged = [context["task"], *context.get("related_tasks", [])]
    kept = sum(len(item.get("links", [])) for item in packaged)
    assert context["returned"]["task_links"] == kept <= 100 // 36
    assert context["omitted_for_budget"]["task_links"] >= 1
