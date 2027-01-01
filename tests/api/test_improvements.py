"""Suggestions: who reads, who decides, what a repeated deposit does
(docs/IMPROVEMENT_CONTRACT.md, sections 1, 2, 8 and 9)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.improvement import ImprovementApprovalModel, ImprovementModel
from studio_api.db.models.studio import StudioMembershipModel, StudioModel
from studio_api.services import improvements as service
from studio_api.services import provisioning as provisioning_service
from studio_api.services.studio_deletion import _delete_studio_rows
from studio_api.services.studio_export import _collect_export_data

from tests.api.test_foundational_decisions import _human
from tests.api.test_studio_isolation_projects import Actor, _actor, _create_project

pytestmark = pytest.mark.isolation

URL = "/api/v1/improvements"
RULE = {"content_schema": "studio.library.rule/v1", "text": "Lire le fichier avant."}


async def _member(session: AsyncSession, studio: StudioModel, role: str) -> Actor:
    """Another person of an existing studio."""
    user = await provisioning_service.create_user(
        session, "Member", f"{uuid.uuid4()}@example.test", "developer"
    )
    return await _join(session, studio, user.id, role)


async def _join(session: AsyncSession, studio: StudioModel, user_id: uuid.UUID, role: str) -> Actor:
    session.add(StudioMembershipModel(studio_id=studio.id, user_id=user_id, role=role))
    await session.flush()
    machine, token = await provisioning_service.create_machine(
        session, user_id, f"m-{uuid.uuid4().hex[:8]}"
    )
    headers = {"Authorization": f"Bearer {token}", "X-Studio-Id": str(studio.id)}
    return Actor(studio, user_id, machine, headers)


def _body(scope: str = "user", project_id: str | None = None, **fields: Any) -> dict[str, Any]:
    return {
        "scope": scope,
        **({"project_id": project_id} if project_id else {}),
        "cause": "error:Edit|file_not_read_first",
        "title": "Lire avant de modifier",
        "summary": "16 sessions ont rejoué la même erreur.",
        "risk": "low",
        "change": {
            "action": "create_definition",
            "kind": "rule",
            "stable_key": "read-first",
            "title": "Lire d'abord",
            "content": RULE,
        },
        "evidence": {"window_days": 30, "occurrences": 37, "sessions": 16},
        "expected_gain_usd_30d": "4.99",
        **fields,
    }


async def _deposit(
    client: AsyncClient, headers: dict[str, str], body: dict[str, Any], expected: int = 201
) -> dict[str, Any]:
    response = await client.post(URL, json=body, headers=headers)
    assert response.status_code == expected, response.text
    return dict(response.json())


async def _act(
    client: AsyncClient, headers: dict[str, str], row: dict[str, Any], action: str, **body: Any
) -> Response:
    payload = {"expected_version": row["version"], **body}
    return await client.post(f"{URL}/{row['id']}/{action}", json=payload, headers=headers)


def _error(response: Response) -> tuple[int, str]:
    return response.status_code, response.json()["detail"]["error_code"]


async def _listed(client: AsyncClient, headers: dict[str, str], query: str = "") -> set[str]:
    response = await client.get(f"{URL}{query}", headers=headers)
    assert response.status_code == 200, response.text
    page = response.json()
    assert page["total"] == len(page["items"])
    return {item["id"] for item in page["items"]}


async def _everything_is_hidden(
    client: AsyncClient, headers: dict[str, str], row: dict[str, Any]
) -> None:
    unknown = {**row, "id": str(uuid.uuid4())}
    assert row["id"] not in await _listed(client, headers)
    for target in (row, unknown):
        calls = [
            await client.get(f"{URL}/{target['id']}", headers=headers),
            await client.patch(
                f"{URL}/{target['id']}", json={"expected_version": 1}, headers=headers
            ),
            await _act(client, headers, target, "approve"),
            await _act(client, headers, target, "refuse", reason="non"),
            await _act(client, headers, target, "defer", until="2099-01-01T00:00:00Z"),
            await _act(client, headers, target, "reopen"),
            await client.post(f"{URL}/{target['id']}/share", json=_body("studio"), headers=headers),
        ]
        assert {_error(call) for call in calls} == {(404, "improvement_not_found")}


# --- Access ---------------------------------------------------------------------


async def test_a_personal_suggestion_is_invisible_to_everyone_else(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    member = await _member(db_session, owner.studio, "member")
    row = await _deposit(client, member.headers, _body())
    assert await _listed(client, member.headers) == {row["id"]}

    operator = await _member(db_session, owner.studio, "admin")
    from studio_api.db.models.user import UserModel

    user = await db_session.get(UserModel, operator.user_id)
    assert user is not None
    user.is_operator = True
    await db_session.flush()
    for stranger in (owner, operator):
        await _everything_is_hidden(client, stranger.headers, row)
        await _everything_is_hidden(client, await _human(db_session, stranger), row)


async def test_two_people_deposit_the_same_personal_suggestion(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    member = await _member(db_session, owner.studio, "member")
    first = await _deposit(client, member.headers, _body())
    second = await _deposit(client, owner.headers, _body())
    assert first["id"] != second["id"]
    assert first["id"] not in str(second)
    volatile = {"id", "created_at", "updated_at", "state_changed_at"}
    assert {k: v for k, v in first.items() if k not in volatile} == {
        k: v for k, v in second.items() if k not in volatile
    }


async def test_another_studio_sees_nothing_even_through_a_common_member(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    here, there = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    both = await _join(db_session, there.studio, here.user_id, "owner")
    project = await _create_project(client, here)
    rows = [
        await _deposit(client, here.headers, _body()),
        await _deposit(client, here.headers, _body("project", project)),
        await _deposit(client, here.headers, _body("studio")),
    ]
    assert await _listed(client, here.headers) == {row["id"] for row in rows}
    for outsider in (there.headers, both.headers, await _human(db_session, both)):
        for row in rows:
            await _everything_is_hidden(client, outsider, row)
    # The same cause in the other studio is another suggestion, unrelated.
    again = await _deposit(client, both.headers, _body())
    assert again["id"] != rows[0]["id"]
    refused = await client.post(URL, json=_body("project", project), headers=there.headers)
    assert refused.status_code == 404


async def test_project_and_studio_suggestions_follow_their_readers(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    outsider = await _member(db_session, owner.studio, "member")
    project = await _create_project(client, owner)
    shared = [
        await _deposit(client, owner.headers, _body("project", project)),
        await _deposit(client, owner.headers, _body("studio")),
    ]
    for row in shared:  # no project at all: not even the studio's
        await _everything_is_hidden(client, await _human(db_session, outsider), row)
    refused = await client.post(URL, json=_body("studio"), headers=outsider.headers)
    assert _error(refused) == (403, "forbidden")

    await client.put(
        f"/api/v1/projects/{project}/members/{outsider.user_id}", headers=owner.headers
    )
    assert await _listed(client, outsider.headers) == {row["id"] for row in shared}
    human = await _human(db_session, outsider)
    assert _error(await _act(client, human, shared[1], "approve")) == (403, "forbidden")
    approved = await _act(client, human, shared[0], "approve")
    assert approved.status_code == 200, approved.text
    assert approved.json()["state"] == "approved"


# --- Decisions --------------------------------------------------------------------


async def test_an_agent_never_decides(client: AsyncClient, db_session: AsyncSession) -> None:
    owner = await _actor(db_session, "owner")
    row = await _deposit(client, owner.headers, _body())
    edited = await client.patch(
        f"{URL}/{row['id']}", json={"expected_version": 1, "title": "x"}, headers=owner.headers
    )
    for response in (
        edited,
        await _act(client, owner.headers, row, "approve"),
        await _act(client, owner.headers, row, "refuse", reason="non"),
        await _act(client, owner.headers, row, "defer", until="2027-06-01T00:00:00Z"),
        await _act(client, owner.headers, row, "reopen"),
        await client.post(f"{URL}/{row['id']}/share", json=_body("studio"), headers=owner.headers),
    ):
        assert _error(response) == (403, "improvement_requires_user_session")
    human = await _human(db_session, owner)
    assert (await _act(client, human, row, "approve")).json()["state"] == "approved"


async def test_a_studio_suggestion_needs_two_managers_and_an_edit_resets_them(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    admin = await _member(db_session, owner.studio, "admin")
    first, second = await _human(db_session, owner), await _human(db_session, admin)
    row = await _deposit(client, owner.headers, _body("studio"))
    assert row["approvals_required"] == 2

    once = (await _act(client, first, row, "approve")).json()
    assert (once["state"], len(once["approvals"])) == ("proposed", 1)
    assert _error(await _act(client, first, once, "approve")) == (
        409,
        "improvement_already_approved",
    )
    stale = await _act(client, second, row, "approve")
    assert _error(stale) == (409, "version_conflict")
    assert stale.json()["detail"]["server_version"] == once["version"]

    # A repeated deposit changes neither the approvals nor the change.
    again = await _deposit(
        client,
        owner.headers,
        _body("studio", title="Autre", evidence={**row["evidence"], "sessions": 20}),
        expected=200,
    )
    assert again["evidence"]["sessions"] == 20
    for name in ("id", "version", "title", "change", "approvals"):
        assert again[name] == once[name]

    change = {**row["change"], "content": {**RULE, "text": "Lire tout."}}
    edited = await client.patch(
        f"{URL}/{row['id']}",
        json={"expected_version": once["version"], "change": change},
        headers=second,
    )
    assert edited.status_code == 200, edited.text
    assert (edited.json()["approvals"], edited.json()["state"]) == ([], "proposed")
    assert edited.json()["change"]["content"]["text"] == "Lire tout."
    # The depositor only knows its own version: it still completes this one.
    again = await _deposit(client, owner.headers, _body("studio"), expected=200)
    assert again["change"]["content"]["text"] == "Lire tout."

    once = (await _act(client, first, edited.json(), "approve")).json()
    twice = (await _act(client, second, once, "approve")).json()
    assert (twice["state"], len(twice["approvals"])) == ("approved", 2)


async def test_managers_who_change_do_not_lower_the_guarantee(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    other = await _member(db_session, owner.studio, "member")
    first, second = await _human(db_session, owner), await _human(db_session, other)
    members = f"/api/v1/studios/{owner.studio.id}/members/{other.user_id}"
    row = await _deposit(client, owner.headers, _body("studio"))
    assert row["approvals_required"] == 1

    async def role(name: str) -> None:
        response = await client.patch(members, json={"role": name}, headers=first)
        assert response.status_code == 200, response.text

    await role("admin")
    once = (await _act(client, second, row, "approve")).json()
    await role("member")  # their approval no longer counts, two are still needed
    still = (await _act(client, first, once, "approve")).json()
    assert (still["state"], still["approvals_required"]) == ("proposed", 2)

    await db_session.delete(
        await db_session.get(ImprovementApprovalModel, (uuid.UUID(row["id"]), owner.user_id))
    )
    removed = await client.delete(members, headers=first)
    assert removed.status_code in (200, 204), removed.text
    gone = (await client.get(f"{URL}/{row['id']}", headers=first)).json()
    assert (gone["state"], gone["state_reason"]) == ("refused", service.SECOND_MANAGER_LEFT)
    # Nobody refused the idea itself: it can come back.
    assert (await _deposit(client, owner.headers, _body("studio")))["approvals_required"] == 1


async def test_a_member_who_leaves_loses_their_personal_suggestions(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    member = await _member(db_session, owner.studio, "member")
    row = await _deposit(client, member.headers, _body())
    mine = await _deposit(client, owner.headers, _body())
    await client.delete(
        f"/api/v1/studios/{owner.studio.id}/members/{member.user_id}",
        headers=await _human(db_session, owner),
    )
    left = set(await db_session.scalars(select(ImprovementModel.id)))
    assert uuid.UUID(row["id"]) not in left
    assert uuid.UUID(mine["id"]) in left


async def test_a_refused_change_does_not_come_back_but_another_one_may(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    row = await _deposit(client, owner.headers, _body())
    assert (await _act(client, human, row, "refuse", reason="  ")).status_code == 422
    secret = await _act(client, human, row, "refuse", reason="see C:/Users/me/notes")
    assert _error(secret) == (422, "improvement_change_forbidden")
    refused = (await _act(client, human, row, "refuse", reason="Inutile.")).json()
    assert (refused["state"], refused["state_reason"]) == ("refused", "Inutile.")
    assert _error(await _act(client, human, refused, "approve")) == (
        409,
        "invalid_improvement_transition",
    )
    again = await client.post(URL, json=_body(), headers=owner.headers)
    assert _error(again) == (409, "improvement_already_refused")
    other = _body()
    other["change"]["content"] = {**RULE, "text": "Autre idée."}
    created = await _deposit(client, owner.headers, other)
    conflict = await client.post(
        URL, json=_body(change={**other["change"], "title": "Encore"}), headers=owner.headers
    )
    assert _error(conflict) == (409, "improvement_open")
    assert conflict.json()["detail"]["improvement_id"] == created["id"]


async def test_an_edited_then_refused_change_does_not_come_back_as_deposited(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    row = await _deposit(client, owner.headers, _body())
    change = {**row["change"], "content": {**RULE, "text": "Mieux dit."}}
    edited = await client.patch(
        f"{URL}/{row['id']}", json={"expected_version": 1, "change": change}, headers=human
    )
    assert (await _act(client, human, edited.json(), "refuse", reason="Non.")).status_code == 200
    for body in (_body(), _body(change=change)):
        again = await client.post(URL, json=body, headers=owner.headers)
        assert _error(again) == (409, "improvement_already_refused")


async def test_a_deferral_ends_by_itself(client: AsyncClient, db_session: AsyncSession) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    row = await _deposit(client, owner.headers, _body())
    past = await _act(client, human, row, "defer", until="2020-01-01T00:00:00Z")
    assert _error(past) == (422, "invalid_deferral")
    until = (datetime.now(UTC) + timedelta(days=7)).isoformat()
    later = (await _act(client, human, row, "defer", until=until)).json()
    assert later["state"] == "deferred"
    assert await _listed(client, human, "?state=deferred") == {row["id"]}
    assert await _listed(client, human, "?state=proposed") == set()
    early = (await _act(client, human, later, "reopen")).json()
    assert (early["state"], "deferred_until" in early and early["deferred_until"]) in (
        ("proposed", None),
        ("proposed", False),
    )
    later = (await _act(client, human, early, "defer", until=until)).json()

    stored = await db_session.get(ImprovementModel, uuid.UUID(row["id"]))
    assert stored is not None
    stored.deferred_until = datetime.now(UTC) - timedelta(seconds=1)
    await db_session.flush()
    assert await _listed(client, human, "?state=deferred") == set()
    assert await _listed(client, human, "?state=proposed") == {row["id"]}
    assert (await _act(client, human, later, "approve")).json()["state"] == "approved"


async def test_sharing_creates_an_unrelated_suggestion(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    row = await _deposit(client, owner.headers, _body())
    url = f"{URL}/{row['id']}/share"
    same = await client.post(url, json=_body(), headers=human)
    assert _error(same) == (409, "improvement_not_shareable")
    shared = await client.post(url, json=_body("studio", title="Relu"), headers=human)
    assert shared.status_code == 201, shared.text
    assert (shared.json()["scope"], shared.json()["title"]) == ("studio", "Relu")
    assert row["id"] not in shared.text
    assert str(owner.user_id) not in shared.text
    source = (await client.get(f"{URL}/{row['id']}", headers=human)).json()
    assert (source["scope"], source["version"]) == ("user", row["version"])


# --- Content ------------------------------------------------------------------------


async def _rule(
    client: AsyncClient, headers: dict[str, str], scope: str, key: str, text: str, **extra: Any
) -> dict[str, Any]:
    created = await client.post(
        "/api/v1/library",
        json={
            "kind": "rule",
            "stable_key": key,
            "scope": scope,
            "title": key,
            "content": {**RULE, "text": text},
            **extra,
        },
        headers=headers,
    )
    assert created.status_code == 201, created.text
    resource = created.json().get("resource", created.json())
    active = await client.post(
        f"/api/v1/library/{resource['id']}/activate",
        json={"version": 1, "expected_resource_version": resource["version"]},
        headers=headers,
    )
    assert active.status_code == 200, active.text
    return dict(resource)


async def test_the_review_names_what_is_hidden_and_the_warning_is_confirmed_apart(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    await _rule(client, human, "studio", "read-first", "Ne jamais écrire sans accord.")
    row = await _deposit(client, owner.headers, _body())
    review = row["review"]
    hidden = {"scope": "studio", "kind": "rule", "stable_key": "read-first"}
    assert review["warning_terms"] == ["accord", "jamais"]
    assert review["affected_definitions"] == [hidden]
    assert (review["base_changed"], review["refusal"]) == (False, None)
    unconfirmed = await _act(client, human, row, "approve")
    assert _error(unconfirmed) == (409, "improvement_warning_unconfirmed")
    assert unconfirmed.json()["detail"]["warning_terms"] == ["accord", "jamais"]
    stored = await db_session.get(ImprovementModel, uuid.UUID(row["id"]))
    assert stored is not None
    change = stored.change
    stored.change = {**row["change"], "stable_key": "core"}  # protected since the deposit
    await db_session.flush()
    read = (await client.get(f"{URL}/{row['id']}", headers=human)).json()
    assert read["review"]["refusal"] == "protected_key"
    stored.change = change
    await db_session.flush()
    approved = await _act(client, human, row, "approve", confirm_warning=True)
    assert approved.json()["state"] == "approved"


async def test_a_base_that_moved_blocks_the_approval(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    resource = await _rule(client, human, "studio", "slow-rule", "Un.")
    change = {
        "action": "new_definition_version",
        "kind": "rule",
        "stable_key": "slow-rule",
        "base_version": 1,
        "title": "slow-rule",
        "content": {**RULE, "text": "Deux."},
    }
    taken = {k: v for k, v in change.items() if k != "base_version"}
    taken["action"] = "create_definition"
    response = await client.post(URL, json=_body("studio", change=taken), headers=owner.headers)
    assert _error(response) == (409, "improvement_base_changed")
    missing = {**change, "base_version": 2}
    response = await client.post(URL, json=_body("studio", change=missing), headers=owner.headers)
    assert _error(response) == (409, "improvement_base_changed")
    row = await _deposit(client, owner.headers, _body("studio", change=change))

    version = await client.post(
        f"/api/v1/library/{resource['id']}/versions",
        json={"title": "slow-rule", "content": {**RULE, "text": "Trois."}},
        headers=human,
    )
    assert version.status_code == 201, version.text
    current = (await client.get(f"/api/v1/library/{resource['id']}", headers=human)).json()
    await client.post(
        f"/api/v1/library/{resource['id']}/activate",
        json={"version": 2, "expected_resource_version": current["version"]},
        headers=human,
    )
    read = (await client.get(f"{URL}/{row['id']}", headers=human)).json()
    assert read["review"]["base_changed"] is True
    assert _error(await _act(client, human, row, "approve")) == (409, "improvement_base_changed")
    rebased = await client.patch(
        f"{URL}/{row['id']}",
        json={"expected_version": row["version"], "change": {**change, "base_version": 2}},
        headers=human,
    )
    assert rebased.status_code == 200, rebased.text
    assert (await _act(client, human, rebased.json(), "approve")).json()["state"] == "approved"


async def test_forbidden_changes_are_refused_without_an_echo(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    project = await _create_project(client, owner)
    base = _body()["change"]
    token = "ghp_" + "a1b2c3d4e5f6"
    diff = "diff --git a/{0} b/{0}\n--- a/{0}\n+++ b/{0}\n@@ -1 +1 @@\n-a\n+{1}\n"

    def repository(path: str, line: str = "b") -> dict[str, Any]:
        change = {
            "action": "repository_pr",
            "branch": "task/x",
            "base_commit": "0" * 40,
            "diff": diff.format(path, line),
        }
        return _body("project", project, change=change)

    def setting(key: str, machine: uuid.UUID) -> dict[str, Any]:
        change = {
            "action": "local_setting",
            "hook_key": key,
            "setting": "disable",
            "machine_id": str(machine),
        }
        return _body(change=change)

    cases = [
        (_body(change={**base, "stable_key": "core"}), "protected_key"),
        (_body(change={**base, "content": {**RULE, "text": f"use {token}"}}), "secret"),
        (_body(change={**base, "content": {**RULE, "text": "cd /home/me/x"}}), "private_path"),
        (_body(summary=f"Jeton {token}"), "secret"),
        (repository("CLAUDE.md"), "forbidden_path"),
        (repository("src/a.py", "C:/Users/me"), "private_path"),
        (repository("src/a.py", token), "secret"),
        (setting("git-guard", owner.machine.id), "protected_key"),
        (setting("my-hook", uuid.uuid4()), "unknown_machine"),
        (setting("my-hook", owner.machine.id), "unknown_hook"),
    ]
    for body, reason in cases:
        response = await client.post(URL, json=body, headers=owner.headers)
        assert response.status_code == 422, response.text
        assert response.json()["detail"] == {
            "error_code": "improvement_change_forbidden",
            "reason": reason,
        }
    shapes = [
        _body("studio", change=repository("src/a.py")["change"]),
        _body("studio", change=setting("my-hook", owner.machine.id)["change"]),
        _body("project"),
        _body("platform"),
        _body(evidence={"window_days": 30, "occurrences": 1, "sessions": 1, "people": 2}),
        _body(change={**base, "stable_key": "cоre"}),  # a Cyrillic letter
        _body(change={**base, "content": {"text": "no schema"}}),
    ]
    for body in shapes:
        response = await client.post(URL, json=body, headers=owner.headers)
        assert response.status_code == 422, response.text
    assert (await _deposit(client, owner.headers, repository("src/a.py")))["state"] == "proposed"


# --- Load and retention -----------------------------------------------------------------


async def test_size_and_page_limits(client: AsyncClient, db_session: AsyncSession) -> None:
    owner = await _actor(db_session, "owner")
    big = _body()
    big["change"]["content"] = {**RULE, "text": "é" * 33_000}  # 66 000 bytes
    refused = await client.post(URL, json=big, headers=owner.headers)
    assert _error(refused) == (413, "improvement_too_large")
    assert await _listed(client, owner.headers) == set()

    for index in range(3):
        await _deposit(client, owner.headers, _body(cause=f"error:Bash|c{index}"))
    page = (await client.get(f"{URL}?limit=2&offset=1", headers=owner.headers)).json()
    assert (len(page["items"]), page["total"]) == (2, 3)
    assert "change" not in page["items"][0]
    over = await client.get(f"{URL}?limit=101", headers=owner.headers)
    assert over.status_code == 422


async def test_finished_suggestions_are_reduced_by_batches(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    rows = [
        await _deposit(client, owner.headers, _body(cause=f"error:Bash|c{index}"))
        for index in range(4)
    ]
    for row in rows[:3]:
        assert (await _act(client, human, row, "refuse", reason="Non.")).status_code == 200
    for row in (rows[0], rows[1], rows[3]):  # the last one is old but still open
        stored = await db_session.get(ImprovementModel, uuid.UUID(row["id"]))
        assert stored is not None
        stored.state_changed_at = datetime.now(UTC) - timedelta(days=366)
    await db_session.flush()
    assert [await service.purge_details(db_session, limit=1) for _ in range(3)] == [1, 1, 0]
    db_session.expire_all()
    read = (await client.get(f"{URL}/{rows[0]['id']}", headers=human)).json()
    assert (read["change"], read["evidence"], read["summary"]) == (None, None, rows[0]["summary"])
    for row in rows[2:]:
        kept = (await client.get(f"{URL}/{row['id']}", headers=human)).json()
        assert kept["change"] and kept["evidence"]
    again = await client.post(URL, json=_body(cause="error:Bash|c0"), headers=owner.headers)
    assert _error(again) == (409, "improvement_already_refused")


async def test_export_and_deletion_of_a_studio(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner, other = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    project = await _create_project(client, owner)
    personal = await _deposit(client, owner.headers, _body())
    shared = {
        (await _deposit(client, owner.headers, _body("project", project)))["id"],
        (await _deposit(client, owner.headers, _body("studio")))["id"],
    }
    await _act(client, human, personal, "approve")
    kept = await _deposit(client, other.headers, _body())

    data = await _collect_export_data(db_session, owner.studio, [])
    assert {row["id"] for row in data["improvements"]} == shared
    assert personal["id"] not in str(data)

    await _delete_studio_rows(db_session, owner.studio.id)
    left = await db_session.scalar(
        select(func.count())
        .select_from(ImprovementModel)
        .where(ImprovementModel.studio_id == owner.studio.id)
    )
    assert left == 0
    orphans = await db_session.scalar(
        select(func.count())
        .select_from(ImprovementApprovalModel)
        .where(ImprovementApprovalModel.improvement_id == uuid.UUID(personal["id"]))
    )
    assert orphans == 0
    assert await _listed(client, other.headers) == {kept["id"]}


async def test_totals_hold_shared_suggestions_only(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner, other = await _actor(db_session, "owner"), await _actor(db_session, "owner")
    member = await _member(db_session, owner.studio, "member")
    project, hidden = await _create_project(client, owner), await _create_project(client, owner)
    human = await _human(db_session, owner)
    await client.put(f"/api/v1/projects/{project}/members/{member.user_id}", headers=owner.headers)
    cost = {"spent_usd": "8.45", "expected_gain_usd_30d": "25.35"}
    first = await _deposit(client, owner.headers, _body("project", project, **cost))
    assert first["repayment_days"] == 10
    await _deposit(client, owner.headers, _body("studio", expected_gain_usd_30d="30"))
    abandoned = await _deposit(client, owner.headers, _body("studio", cause="error:x|y", **cost))
    await _act(client, human, abandoned, "refuse", reason="Non.")
    await _deposit(client, owner.headers, _body(cause="error:p|q", **cost))  # personal
    await _deposit(client, owner.headers, _body("project", hidden, cause="error:h|h", **cost))
    await _deposit(client, other.headers, _body("studio", **cost))

    async def totals(headers: dict[str, str]) -> dict[str, Any]:
        response = await client.get(f"{URL}/totals", headers=headers)
        assert response.status_code == 200, response.text
        return dict(response.json())

    found = await totals(member.headers)
    assert (found["suggestions"], found["unknown_costs"]) == (3, 1)
    assert found["unknown_gains"] == 0
    assert float(found["spent_usd"]) == 16.9
    assert float(found["expected_gain_usd_30d"]) == 25.35  # one cause, the lowest estimate
    assert float((await totals(human))["spent_usd"]) == 25.35
    assert (await totals(other.headers))["suggestions"] == 1


async def test_the_review_tells_who_is_concerned_and_who_may_still_approve(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    admin = await _member(db_session, owner.studio, "admin")
    member = await _member(db_session, owner.studio, "member")
    await _member(db_session, owner.studio, "member")  # no project: receives nothing
    project = await _create_project(client, owner)
    await client.put(f"/api/v1/projects/{project}/members/{member.user_id}", headers=owner.headers)
    other = await _actor(db_session, "owner")
    now = datetime.now(UTC)
    for actor in (owner, admin, member, other):
        actor.machine.last_seen_at = now
    member.machine.studio_id = other.studio.id  # works for another studio: not told
    await db_session.flush()

    human = await _human(db_session, owner)
    row = await _deposit(client, owner.headers, _body("studio"))
    once = (await _act(client, human, row, "approve")).json()
    review = once["review"]
    assert (review["affected_members"], review["affected_machines"]) == (3, 2)
    assert (review["missing_approvals"], review["possible_approvers"]) == (1, ["Member"])
    assert [approval["user_id"] for approval in once["approvals"]] == [str(owner.user_id)]
    assert once["approvals"][0]["name"]
    assert review["comparisons"] == [
        {
            "before": None,
            "after": {
                "title": "Lire d'abord",
                "description": None,
                "content": RULE,
                "dependencies": [],
            },
        }
    ]

    personal = (await _deposit(client, member.headers, _body()))["review"]
    assert (personal["affected_members"], personal["possible_approvers"]) == (1, [])
    shared = _body("project", project, cause="error:a|b")
    in_project = (await _deposit(client, member.headers, shared))["review"]
    assert in_project["affected_members"] == 3


async def test_the_review_shows_the_definition_before_the_change(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    await _rule(client, human, "studio", "read-first", "Ancien texte.")
    change = {
        "action": "disable_definition",
        "kind": "rule",
        "stable_key": "read-first",
        "base_version": 1,
    }
    review = (await _deposit(client, owner.headers, _body("studio", change=change)))["review"]
    before = review["comparisons"][0]
    assert (before["before"]["content"]["text"], before["after"]) == ("Ancien texte.", None)


async def test_the_review_shows_pinned_versions_and_reads_through_invisible_characters(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    owner = await _actor(db_session, "owner")
    human = await _human(db_session, owner)
    await _rule(client, human, "studio", "base", "Base.")
    change = {
        "action": "create_definition",
        "kind": "skill",
        "stable_key": "read-first",
        "title": "Lire",
        "content": {
            "content_schema": "studio.library.skill/v1",
            "text": "Ne ja\u200bmais lire.",
        },
        "dependencies": [{"kind": "rule", "stable_key": "base", "version": 1}],
    }
    review = (await _deposit(client, owner.headers, _body("studio", change=change)))["review"]
    assert review["comparisons"][0]["after"]["dependencies"] == ["rule:base v1"]
    assert "jamais" in review["warning_terms"]
