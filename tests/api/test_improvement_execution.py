"""Follow-up, by a workstation, of an approved local setting or repository change
(docs/IMPROVEMENT_CONTRACT.md, sections 2 to 4)."""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

import pytest
from httpx import AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.improvement import ImprovementModel

from tests.api.test_foundational_decisions import _human
from tests.api.test_improvements import URL, _act, _body, _deposit, _error, _member
from tests.api.test_studio_isolation_projects import Actor, _actor, _create_project

pytestmark = pytest.mark.isolation

HOOK = {
    "content_schema": "studio.library.hook/v1",
    "event": "stop",
    "mode": "advisory",
    "timeout_seconds": 5,
    "scripts": [{"os": "any", "shell": "bash", "body": "echo ok\n"}],
}
DIFF = "diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-a\n+b\n"
PULL_REQUEST = "https://github.com/studio/game/pull/3"


async def _hook(client: AsyncClient, headers: dict[str, str], key: str, **content: Any) -> str:
    created = await client.post(
        "/api/v1/library",
        json={
            "kind": "hook",
            "stable_key": key,
            "scope": "user",
            "title": key,
            "content": {**HOOK, **content},
        },
        headers=headers,
    )
    assert created.status_code == 201, created.text
    resource = created.json()
    activated = await client.post(
        f"/api/v1/library/{resource['id']}/activate",
        json={"version": 1, "expected_resource_version": resource["version"]},
        headers=headers,
    )
    assert activated.status_code == 200, activated.text
    return str(resource["id"])


def _setting(actor: Actor, key: str = "notice", setting: str = "disable") -> dict[str, Any]:
    return {
        "action": "local_setting",
        "hook_key": key,
        "setting": setting,
        "machine_id": str(actor.machine.id),
    }


PATCH = {
    "action": "repository_pr",
    "branch": "task/a",
    "base_commit": "0" * 40,
    "diff": DIFF,
}


async def _tell(
    client: AsyncClient, actor: Actor, row: dict[str, Any], status: str, **fields: Any
) -> Response:
    return await client.post(
        f"{URL}/{row['id']}/execution",
        json={"expected_version": row["version"], "status": status, **fields},
        headers=actor.headers,
    )


async def _approved(
    client: AsyncClient, session: AsyncSession, actor: Actor, body: dict[str, Any]
) -> dict[str, Any]:
    row = await _deposit(client, actor.headers, body)
    approved = await _act(client, await _human(session, actor), row, "approve")
    assert approved.json()["state"] == "approved", approved.text
    return dict(approved.json())


async def test_a_setting_is_applied_by_the_named_workstation_only(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    other = await _member(db_session, owner.studio, "member")
    await _hook(client, owner.headers, "notice")
    row = await _approved(client, db_session, owner, _body(change=_setting(owner)))
    assert (await _tell(client, other, row, "started")).status_code == 404
    # Nobody skips the reservation.
    assert _error(await _tell(client, owner, row, "applied"))[0] == 409
    started = (await _tell(client, owner, row, "started")).json()
    assert started["state"] == "approved"
    assert _error(await _tell(client, owner, row, "applied")) == (409, "version_conflict")
    applied = await _tell(client, owner, started, "applied")
    assert applied.json()["state"] == "applied", applied.text
    assert _error(await _tell(client, owner, applied.json(), "failed", reason="x"))[0] == 409


async def test_a_hook_that_became_blocking_is_refused_at_the_application(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    resource = await _hook(client, owner.headers, "notice")
    row = await _approved(client, db_session, owner, _body(change=_setting(owner)))
    created = await client.post(
        f"/api/v1/library/{resource}/versions",
        json={"title": "notice", "content": {**HOOK, "mode": "blocking"}},
        headers=owner.headers,
    )
    assert created.status_code == 201, created.text
    current = (await client.get(f"/api/v1/library/{resource}", headers=owner.headers)).json()
    await client.post(
        f"/api/v1/library/{resource}/activate",
        json={"version": 2, "expected_resource_version": current["version"]},
        headers=owner.headers,
    )
    refused = (await _tell(client, owner, row, "started")).json()
    assert (refused["state"], refused["state_reason"]) == ("failed", "blocking_hook")


async def test_a_setting_nobody_can_apply_is_refused(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    await _hook(client, owner.headers, "notice")
    body = _body(change=_setting(owner, setting="restrict"))
    response = await client.post(URL, json=body, headers=owner.headers)
    assert response.status_code == 422
    assert response.json()["detail"]["reason"] == "unsupported_setting"


async def test_a_repository_change_is_applied_once_its_request_is_merged(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    other = await _member(db_session, owner.studio, "admin")
    project = await _create_project(client, owner)
    row = await _approved(client, db_session, owner, _body("project", project, change=PATCH))
    # It pushes with the access of the person who approved last.
    assert (await _tell(client, other, row, "started")).status_code == 403
    row = (await _tell(client, owner, row, "started")).json()
    assert _error(await _tell(client, owner, row, "applied"))[0] == 409  # no request yet
    bad = await _tell(client, owner, row, "pull_request", pull_request_url="https://evil.test/1")
    assert bad.status_code == 422
    opened = await _tell(client, owner, row, "pull_request", pull_request_url=PULL_REQUEST)
    row = opened.json()
    assert (row["state"], row["pull_request_url"]) == ("approved", PULL_REQUEST)
    row = (await _tell(client, owner, row, "applied")).json()
    assert row["state"] == "applied"


async def test_without_an_answer_for_seven_days_it_fails_and_can_be_reopened(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    row = await _approved(client, db_session, owner, _body("project", project, change=PATCH))
    row = (await _tell(client, owner, row, "started")).json()
    stored = await db_session.get(ImprovementModel, uuid.UUID(row["id"]))
    assert stored is not None
    stored.state_changed_at -= timedelta(days=7)
    await db_session.flush()

    async def listed(state: str) -> list[str]:
        page = await client.get(f"{URL}?state={state}", headers=owner.headers)
        return [item["state_reason"] for item in page.json()["items"]]

    assert await listed("approved") == [] and await listed("failed") == ["no_answer"]
    assert _error(await _tell(client, owner, row, "started"))[0] == 409
    reopened = await client.post(
        f"{URL}/{row['id']}/reopen", json={"expected_version": row["version"]}, headers=human
    )
    assert reopened.json()["state"] == "proposed", reopened.text
    await db_session.refresh(stored)
    assert stored.executor_machine_id is None

    # An open request waits for a person as long as needed.
    row = (await _act(client, human, reopened.json(), "approve")).json()
    row = (await _tell(client, owner, row, "started")).json()
    told = await _tell(client, owner, row, "pull_request", pull_request_url=PULL_REQUEST)
    assert told.status_code == 200, told.text
    await db_session.refresh(stored)
    stored.state_changed_at -= timedelta(days=30)
    await db_session.flush()
    assert await listed("approved") == [None]


async def test_a_person_may_give_up_an_open_request(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    row = await _approved(client, db_session, owner, _body("project", project, change=PATCH))

    async def refuse(version: int) -> Response:
        body = {"expected_version": version, "reason": "Poste perdu"}
        return await client.post(f"{URL}/{row['id']}/refuse", json=body, headers=human)

    assert _error(await refuse(row["version"]))[0] == 409  # its workstation still acts
    started = (await _tell(client, owner, row, "started")).json()
    opened = await _tell(client, owner, started, "pull_request", pull_request_url=PULL_REQUEST)
    refused = await refuse(opened.json()["version"])
    assert refused.json()["state"] == "refused", refused.text
    assert _error(await _tell(client, owner, refused.json(), "applied"))[0] == 409
