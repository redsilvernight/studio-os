"""Profiles of completed tasks: kind, size, quality, and the human correction."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from httpx import AsyncClient
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.ai_work import AIWorkLogModel
from studio_api.db.models.event import EventModel
from studio_api.db.models.task import TaskModel

from tests.api.test_foundational_decisions import _human
from tests.api.test_studio_isolation_projects import Actor, _actor, _create_project


async def _task(client: AsyncClient, actor: Actor, project: str, title: str) -> str:
    created = await client.post(
        "/api/v1/tasks", headers=actor.headers, json={"project_id": project, "title": title}
    )
    assert created.status_code == 201, created.text
    return str(created.json()["id"])


async def _status(client: AsyncClient, actor: Actor, task: str, value: str) -> None:
    current = await client.get(f"/api/v1/tasks/{task}", headers=actor.headers)
    headers = {**actor.headers, "If-Match-Version": str(current.json()["version"])}
    changed = await client.patch(f"/api/v1/tasks/{task}", headers=headers, json={"status": value})
    assert changed.status_code == 200, changed.text


async def _log(
    session: AsyncSession, actor: Actor, project: str, task: str, files: list[str], checks: Any
) -> None:
    agent = AgentModel(
        studio_id=actor.studio.id,
        machine_id=actor.machine.id,
        display_name="a",
        agent_kind="claude_code",
    )
    session.add(agent)
    await session.flush()
    evidence = json.dumps({"kind": "code", "artifacts": ["x"], "checks": checks})
    session.add(
        AIWorkLogModel(
            task_id=uuid.UUID(task),
            project_id=uuid.UUID(project),
            agent_id=agent.id,
            summary=f"COMPLETION kind=code ready=true\ndone\nCOMPLETION_EVIDENCE {evidence}",
            status="completed",
            changed_files=files,
            tests_run=[],
            started_at=datetime.now(UTC),
        )
    )
    await session.commit()


async def _profiles(client: AsyncClient, actor: Actor, project: str) -> dict[str, Any]:
    response = await client.get(
        f"/api/v1/tasks/profiles?project_id={project}", headers=actor.headers
    )
    assert response.status_code == 200, response.text
    return {item["task_id"]: item for item in response.json()}


async def test_profile_separates_quality_from_cost_and_keeps_unknown(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    project = await _create_project(client, owner)
    early = await _task(client, owner, project, "Tutoriel")
    task = await _task(client, owner, project, "Réserves")
    fix = await _task(client, owner, project, "Corriger les réserves")
    await _log(
        db_session,
        owner,
        project,
        task,
        ["game/a.gd", "game/b.gd"],
        [
            {"name": "review", "kind": "review", "status": "failed"},
            {"name": "review", "kind": "review", "status": "passed"},
            {"name": "pytest", "status": "failed", "exit_code": 1},
            {"name": "bug", "purpose": "finding", "status": "failed", "exit_code": 1},
        ],
    )
    for kind in ("related", "follows"):
        link = {"to_task_id": task, "kind": kind}
        linked = await client.post(f"/api/v1/tasks/{fix}/links", headers=owner.headers, json=link)
        assert linked.status_code == 201, linked.text
    # Tests share one transaction, so every row has the same creation time.
    correction = await db_session.get(TaskModel, uuid.UUID(fix))
    assert correction is not None
    correction.created_at += timedelta(days=1)
    await db_session.commit()
    for value in ("completed", "in_progress", "completed"):
        await _status(client, owner, task, value)
    await _status(client, owner, early, "completed")

    found = await _profiles(client, owner, project)
    assert set(found) == {task, early}  # the open correction has no profile yet
    assert found[task] == {
        "task_id": task,
        "kind": "game",
        "kind_is_human": False,
        "fixed_area": None,
        "size": "small",
        "quality": {
            "reviews": 2,
            "changes_requested": 1,
            "failed_checks": 2,
            "reopenings": 1,
            "linked_fixes": 1,
        },
    }
    assert (found[early]["kind"], found[early]["size"]) == ("unknown", "unknown")
    quality = found[early]["quality"]
    assert [quality[key] for key in ("reviews", "changes_requested", "failed_checks")] == [None] * 3


async def test_purged_events_make_reopenings_unknown(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    project = await _create_project(client, owner)
    task = await _task(client, owner, project, "Tutoriel")
    await _status(client, owner, task, "completed")
    row = await db_session.get(TaskModel, uuid.UUID(task))
    assert row is not None
    row.created_at -= timedelta(days=90)
    await db_session.execute(delete(EventModel).where(EventModel.event_type == "task.created"))
    await db_session.commit()
    assert (await _profiles(client, owner, project))[task]["quality"]["reopenings"] is None


async def test_only_a_person_corrects_the_kind_and_it_lasts(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    task = await _task(client, owner, project, "Corriger le menu")
    await _status(client, owner, task, "completed")
    url = f"/api/v1/tasks/{task}/kind"

    machine = await client.put(url, headers=owner.headers, json={"kind": "screen"})
    assert machine.status_code == 403
    assert machine.json()["detail"]["error_code"] == "task_kind_requires_user_session"

    # Tests share one transaction, where now() never moves.
    row = await db_session.get(TaskModel, uuid.UUID(task))
    assert row is not None
    row.updated_at -= timedelta(days=1)
    await db_session.commit()
    before = (await client.get(f"/api/v1/tasks/{task}", headers=owner.headers)).json()
    changed = await client.put(url, headers=human, json={"kind": "screen"})
    assert changed.status_code == 200, changed.text
    after = (await client.get(f"/api/v1/tasks/{task}", headers=owner.headers)).json()
    assert after["updated_at"] == before["updated_at"]
    await _log(db_session, owner, project, task, ["docs/a.md"], [])
    later = (await _profiles(client, owner, project))[task]
    assert (later["kind"], later["kind_is_human"]) == ("screen", True)

    assert later["fixed_area"] is None

    back = await client.put(url, headers=human, json={"kind": None})
    assert (back.json()["kind"], back.json()["kind_is_human"]) == ("fix", False)
    assert back.json()["fixed_area"] == "documentation"
    assert (await client.put(url, headers=human, json={"kind": "magic"})).status_code == 422


async def test_another_studio_sees_nothing(client: AsyncClient, db_session: AsyncSession) -> None:
    owner = await _actor(db_session, "owner")
    stranger = await _actor(db_session, "owner")
    human = await _human(db_session, stranger)
    project = await _create_project(client, owner)
    task = await _task(client, owner, project, "Menu")
    listed = await client.get(
        f"/api/v1/tasks/profiles?project_id={project}", headers=stranger.headers
    )
    assert (listed.status_code, listed.json()) == (200, [])
    read = await client.get(f"/api/v1/tasks/{task}/profile", headers=stranger.headers)
    write = await client.put(f"/api/v1/tasks/{task}/kind", headers=human, json={"kind": "fix"})
    assert (read.status_code, write.status_code) == (404, 404)


async def test_a_log_of_another_project_never_counts(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """A log may name the task of a project its author cannot write to."""
    owner = await _actor(db_session, "owner")
    stranger = await _actor(db_session, "owner")
    project = await _create_project(client, owner)
    foreign = await _create_project(client, stranger)
    task = await _task(client, owner, project, "Menu")
    await _status(client, owner, task, "completed")
    review = {"name": "review", "kind": "review", "status": "failed"}
    await _log(db_session, stranger, foreign, task, ["a.py"], [review])
    found = (await _profiles(client, owner, project))[task]
    assert (found["kind"], found["size"]) == ("unknown", "unknown")
    assert found["quality"]["reviews"] is None
