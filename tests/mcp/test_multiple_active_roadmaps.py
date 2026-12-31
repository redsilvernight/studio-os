"""Several active roadmaps per project: every reader handles all of them.
Real MCP tools, real services, real Postgres."""

from __future__ import annotations

import uuid

from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.services import project_context_roadmap as roadmap_section
from studio_api.services import roadmaps
from studio_api.services import sync as sync_service
from studio_mcp.tools.roadmaps import studio_get_roadmap

from tests.mcp.conftest import FakeContext
from tests.mcp.test_prepare_context import Machine, _principal, _project, _task
from tests.mcp.test_prepare_context_roadmap import _doc, _import, _prepare, _step


async def _plan(db_session: AsyncSession, principal, project, name: str, task_ids=()):
    """An active roadmap `a -> b`; `task_ids` are linked to `a` then `b`."""
    roadmap = await _import(
        db_session,
        principal,
        project,
        _doc(("P", [_step("a"), _step("b", depends_on=["a"])]), title=name),
    )
    for key, task_id in zip(("a", "b"), task_ids, strict=False):
        await roadmaps.link_task_by_step_key(db_session, principal, roadmap.id, key, task_id)
    return roadmap


async def test_context_details_three_active_roadmaps_and_references_the_rest(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    plans = {str((await _plan(db_session, principal, project, f"Plan {n}")).id) for n in range(4)}

    payload = await _prepare(auth_ctx, project, "work on the plan")

    detailed = [payload["roadmap"], *payload["other_active_roadmaps"]]
    referenced = payload["roadmap_overview"]["others"]
    assert len(detailed) == 3
    assert [r["status"] for r in referenced] == ["active"]
    assert {r["roadmap_id"] for r in detailed} | {r["id"] for r in referenced} == plans
    assert payload["roadmap_overview"]["counts"] == {"active": 4}
    assert payload["returned"]["other_active_roadmaps"] == 2


async def test_the_roadmap_of_the_requested_task_is_primary(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, "Mine")
    mine = await _plan(db_session, principal, project, "Oldest", [task.id])
    for n in range(3):
        await _plan(db_session, principal, project, f"Newer {n}")

    payload = await _prepare(auth_ctx, project, "work", task_id=str(task.id))

    assert payload["roadmap"]["roadmap_id"] == str(mine.id)
    assert payload["roadmap"]["why"] == {"reason": "linked_to_task", "matched_terms": []}
    assert "other_active_roadmaps" not in payload  # unrelated to the objective
    # Counted, never named.
    assert payload["roadmap_overview"]["others"] == []
    assert payload["roadmap_overview"]["counts"] == {"active": 4}
    assert payload["additional_available"]["roadmaps"] == 3


async def test_only_the_relevant_roadmap_is_detailed(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    """P05: two active roadmaps, the unrelated one is only referenced."""
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    task = await _task(db_session, principal, project, "Isoler la library")
    library = await _plan(db_session, principal, project, "Library isolée", [task.id])
    atelier = await _plan(db_session, principal, project, "Refonte Atelier")

    def detailed(payload) -> list[str]:
        items = [payload.get("roadmap"), *payload.get("other_active_roadmaps", [])]
        return [item["roadmap_id"] for item in items if item]

    def referenced(payload) -> set[str]:
        return {ref["id"] for ref in payload["roadmap_overview"]["others"]}

    held = await _prepare(auth_ctx, project, "Corriger le cache", task_id=str(task.id))
    assert detailed(held) == [str(library.id)]
    assert str(atelier.id) not in str(held) and "Refonte Atelier" not in str(held)

    by_terms = await _prepare(auth_ctx, project, "écrans de l'atelier")
    assert detailed(by_terms) == [str(atelier.id)]
    assert by_terms["roadmap"]["why"] == {"reason": "lexical", "matched_terms": ["atelier"]}
    assert referenced(by_terms) == {str(library.id)}

    both = await _prepare(auth_ctx, project, "atelier", task_id=str(task.id))
    assert detailed(both) == [str(library.id)]  # a shared word is not a link

    unrelated = await _prepare(auth_ctx, project, "sujet sans rapport")
    assert "roadmap" not in unrelated
    assert unrelated["roadmap_overview"]["counts"] == {"active": 2}
    assert referenced(unrelated) == {str(library.id), str(atelier.id)}


async def test_a_term_shared_by_most_roadmaps_does_not_detail_them_all(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    """« studio » is in every title: only the discriminating « atelier » counts."""
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    for n in range(4):
        await _plan(db_session, principal, project, f"Studio plan {n}")
    atelier = await _plan(db_session, principal, project, "Studio Atelier")

    payload = await _prepare(auth_ctx, project, "studio atelier")

    assert payload["roadmap"]["roadmap_id"] == str(atelier.id)
    assert payload["roadmap"]["why"] == {"reason": "lexical", "matched_terms": ["atelier"]}
    assert "other_active_roadmaps" not in payload
    assert len(payload["roadmap_overview"]["others"]) == 4


async def test_candidates_sync_and_get_roadmap_cover_every_active_roadmap(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    tasks = [await _task(db_session, principal, project, f"T{n}") for n in range(4)]
    ids: list[uuid.UUID] = [task.id for task in tasks]
    first = await _plan(db_session, principal, project, "First", ids[:2])
    second = await _plan(db_session, principal, project, "Second", ids[2:])

    current = await roadmap_section.current_step_linked_task_ids(db_session, principal, project.id)
    assert set(current) == {ids[0], ids[2]}

    for mine, neighbour in ((ids[0], ids[1]), (ids[2], ids[3])):
        related = await sync_service._related_task_ids(db_session, principal, project.id, mine)
        assert related == {neighbour}

    answer = await studio_get_roadmap(str(project.id), auth_ctx, max_chars=20000)
    positions = [answer["active"], *answer["other_active"]]
    assert answer["active_count"] == 2
    assert {p["roadmap_id"] for p in positions} == {str(first.id), str(second.id)}


async def test_get_roadmap_keeps_every_active_roadmap_at_the_default_budget(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    criteria = [f"Critère {n} " + "mesurable " * 8 for n in range(4)]
    plans = set()
    for n in range(3):
        steps = [_step(k, objective="objectif " * 40, acceptance_criteria=criteria) for k in "abcd"]
        doc = _doc(("P", steps), title=f"Plan {n} " + "long " * 10)
        plans.add(str((await _import(db_session, principal, project, doc)).id))

    answer = await studio_get_roadmap(str(project.id), auth_ctx)

    positions = [answer["active"], *answer["other_active"]]
    assert {p["roadmap_id"] for p in positions} == plans
    assert all(p["title"] for p in answer["other_active"])
    smallest = await studio_get_roadmap(str(project.id), auth_ctx, max_chars=500)
    assert len(smallest["other_active"]) == 2


async def test_an_old_active_roadmap_is_not_lost_behind_a_full_page(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    old = await _plan(db_session, principal, project, "Old")
    for n in range(51):
        await _plan(db_session, principal, project, f"Newer {n}")

    answer = await studio_get_roadmap(str(project.id), auth_ctx, status="active", limit=100)

    assert answer["active_count"] == 52
    summaries = await roadmaps.list_roadmaps(db_session, principal, project.id, limit=100)
    assert old.id in {summary.id for summary in summaries}
    payload = await _prepare(auth_ctx, project, "work on the plan")
    assert payload["roadmap_overview"]["counts"] == {"active": 52}


async def test_a_single_active_roadmap_answers_as_before(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    await _plan(db_session, principal, project, "Only")

    payload = await _prepare(auth_ctx, project, "work on the plan")
    assert "other_active_roadmaps" not in payload
    answer = await studio_get_roadmap(str(project.id), auth_ctx)
    assert "other_active" not in answer and "active_count" not in answer
