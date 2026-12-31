"""Isolation of a session's context, section by section.

For every section `studio_prepare_context`, `studio_start_work` and
`studio_sync` can return, two proofs: nothing of another studio, nothing of a
project the caller is not a member of. Each case seeds the same relevant data
in the caller's project and in the intruding one, then checks three things: the
caller gets its own element, never the intruder's, and the intruder's was
really returnable (its own studio owner does get it).

Adding a section to `PreparedContext` without a case here fails
`test_every_section_has_its_isolation_cases`."""

from __future__ import annotations

import json
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import pytest
from pydantic import BaseModel
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.decision import DecisionModel
from studio_api.db.models.event import EventModel
from studio_api.db.models.project import ProjectModel
from studio_api.db.models.project_membership import ProjectMembershipModel
from studio_api.db.models.roadmap import RoadmapStepTaskLinkModel
from studio_api.db.models.studio import StudioMembershipModel
from studio_api.db.models.vault import VaultNoteModel
from studio_api.services import ai_work as ai_work_service
from studio_api.services import claims as claims_service
from studio_api.services import decisions as decisions_service
from studio_api.services import library as library_service
from studio_api.services import projects as projects_service
from studio_api.services import task_links as task_links_service
from studio_api.services import tasks as tasks_service
from studio_api.services import vault as vault_service
from studio_api.services.authz import Principal, load_principal
from studio_contracts.ai_work import AIWorkLogCreate
from studio_contracts.claims import ResourceClaimCreate, ResourceType
from studio_contracts.decisions import DecisionCreate
from studio_contracts.library import LibraryKind, LibraryResourceCreate, LibraryScope
from studio_contracts.project_context import PreparedContext
from studio_contracts.roadmaps import RoadmapStatus
from studio_contracts.start_work import StartWorkResult
from studio_contracts.task_links import TaskLinkCreate, TaskLinkKind
from studio_contracts.tasks import TaskCreate
from studio_contracts.vault import VaultNoteCreate
from studio_mcp.tools.context import studio_prepare_context
from studio_mcp.tools.start_work import studio_start_work
from studio_mcp.tools.sync import studio_sync

from tests.api.test_studio_isolation_projects import Actor, _actor
from tests.mcp.conftest import FakeContext
from tests.mcp.test_prepare_context_roadmap import _doc, _import, _step

pytestmark = pytest.mark.isolation

OBJECTIVE = "zephyr pipeline migration"
FILE = "src/zephyr.py"
FORBIDDEN = {"error_code": "forbidden", "resource": "project", "action": "read"}


@dataclass
class Side:
    """One project with the people who fill it. `markers` are the strings that
    betray its data: free-text labels and element ids."""

    label: str
    owner: Principal
    agent: AgentModel
    project: ProjectModel
    task_id: uuid.UUID
    markers: list[str] = field(default_factory=list)
    # Studio-scoped notes, rules and skills are shared by every project of the
    # studio: they only intrude across studios.
    seeds_studio_scope: bool = True
    # The caller's task, which the intruder's signals point at.
    targets: uuid.UUID | None = None


async def _side(session: AsyncSession, actor: Actor, label: str) -> Side:
    owner = await load_principal(session, actor.machine, actor.studio.id)
    agent = AgentModel(
        studio_id=actor.studio.id,
        machine_id=actor.machine.id,
        display_name="seed",
        agent_kind="other",
    )
    session.add(agent)
    await session.flush()
    project = await projects_service.create_project(
        session,
        f"iso-{uuid.uuid4().hex[:8]}",
        f"{label} project",
        f"{label} description",
        creator=owner.user,
        studio_id=actor.studio.id,
    )
    task = await _task(session, owner, project, f"{label} zephyr pipeline work")
    side = Side(label, owner, agent, project, task)
    side.markers += [label, str(project.id), str(task)]
    return side


async def _task(
    session: AsyncSession, principal: Principal, project: ProjectModel, title: str
) -> uuid.UUID:
    task = await tasks_service.create_task(
        session, principal, TaskCreate(project_id=project.id, title=title)
    )
    return task.id


# --- one seeder per section: the same relevant element on both sides -----------------


async def _seed_nothing(session: AsyncSession, side: Side) -> None:
    """The project and its task, seeded by `_side`, are the element."""


async def _seed_related(session: AsyncSession, side: Side) -> None:
    await _task(session, side.owner, side.project, f"{side.label} zephyr pipeline neighbour")


async def _seed_links(session: AsyncSession, side: Side) -> None:
    other = await _task(session, side.owner, side.project, f"{side.label} linked chore")
    await task_links_service.create_link(
        session,
        side.owner,
        side.task_id,
        TaskLinkCreate(to_task_id=other, kind=TaskLinkKind.RELATED),
    )
    side.markers.append(str(other))


async def _seed_decisions(session: AsyncSession, side: Side) -> None:
    # The second one belongs to the whole studio, not to one project.
    for project_id in (side.project.id, None):
        await decisions_service.create_decision(
            session,
            side.owner,
            DecisionCreate(
                project_id=project_id,
                title=f"{side.label} zephyr pipeline",
                body="zephyr pipeline migration",
                proposed_by_type="user",
                proposed_by_id=side.owner.user.id,
            ),
        )


async def _seed_foundational(session: AsyncSession, side: Side) -> None:
    # Unrelated to the objective: the section never depends on it.
    for project_id in (side.project.id, None):
        if project_id is None and not side.seeds_studio_scope:
            continue
        decision = await decisions_service.create_decision(
            session,
            side.owner,
            DecisionCreate(
                project_id=project_id,
                title=f"{side.label} foundation",
                body="corps",
                proposed_by_type="user",
                proposed_by_id=side.owner.user.id,
            ),
        )
        decision.status = "accepted"
        decision.foundational_status = "validated"
        decision.foundational_summary = f"{side.label} principle"
        decision.foundational_validated_at = datetime.now(UTC)
        side.markers.append(str(decision.id))


async def _seed_notes(session: AsyncSession, side: Side) -> None:
    for scope, project_id in (("project", side.project.id), ("studio", None)):
        if scope == "studio" and not side.seeds_studio_scope:
            continue
        await vault_service.create_note(
            session,
            side.owner,
            VaultNoteCreate.model_validate(
                {
                    "scope": scope,
                    "project_id": project_id,
                    "slug": f"n-{uuid.uuid4().hex[:10]}",
                    "title": f"{side.label} zephyr pipeline",
                    "summary": f"{side.label} zephyr pipeline migration",
                    "body": "corps",
                    "status": "proposed",
                    "anchors": [f"path:{FILE}"],
                }
            ),
        )


def _seed_library(kind: LibraryKind) -> Callable[[AsyncSession, Side], Awaitable[None]]:
    async def seed(session: AsyncSession, side: Side) -> None:
        for scope in (LibraryScope.PROJECT, LibraryScope.STUDIO, LibraryScope.USER):
            if scope is LibraryScope.STUDIO and not side.seeds_studio_scope:
                continue
            resource, _ = await library_service.create_resource(
                session,
                side.owner,
                LibraryResourceCreate(
                    kind=kind,
                    stable_key=f"zephyr-{side.label.lower()}-{scope.value}",
                    scope=scope,
                    project_id=side.project.id if scope is LibraryScope.PROJECT else None,
                    title=f"{side.label} zephyr pipeline",
                    content={
                        "content_schema": f"studio.library.{kind.value}/v1",
                        "text": f"{side.label} zephyr pipeline migration",
                    },
                ),
            )
            await session.refresh(resource)
            await library_service.activate_resource_version(
                session, side.owner, resource, 1, resource.version
            )

    return seed


async def _seed_ai_work(session: AsyncSession, side: Side) -> None:
    await ai_work_service.create_ai_work(
        session,
        side.owner,
        AIWorkLogCreate(
            project_id=side.project.id,
            agent_id=side.agent.id,
            task_id=side.task_id,
            summary=f"{side.label} zephyr pipeline migration",
        ),
    )


async def _seed_claim(session: AsyncSession, side: Side) -> None:
    # Same path on both sides: only the project tells the claims apart.
    claim = await claims_service.create_claim(
        session,
        side.owner,
        ResourceClaimCreate(
            project_id=side.project.id,
            task_id=None,
            resource_path=FILE,
            resource_type=ResourceType.FILE,
            ttl_seconds=3600,
        ),
        side.owner.machine.id,
        None,
    )
    side.markers.append(str(claim.id))


async def _seed_sync(session: AsyncSession, side: Side) -> None:
    await _seed_claim(session, side)
    # Written straight to the table: the service refuses a signal aimed at the
    # task of another project, only the read filters stand in its way here.
    session.add_all(
        EventModel(
            event_type="coordination.question",
            project_id=side.project.id,
            actor_type="user",
            actor_id=side.owner.user.id,
            client_timestamp=datetime.now(UTC),
            server_timestamp=datetime.now(UTC),
            payload={"task_id": str(task_id), "text": f"{side.label} zephyr question"},
        )
        for task_id in {side.task_id, side.targets or side.task_id}
    )


async def _seed_roadmaps(session: AsyncSession, side: Side) -> None:
    for title, status in (
        ("zephyr pipeline one", RoadmapStatus.ACTIVE),
        ("zephyr pipeline two", RoadmapStatus.ACTIVE),
        ("draft", RoadmapStatus.DRAFT),
    ):
        await _import(
            session,
            side.owner,
            side.project,
            _doc(("P", [_step("a", title=f"{side.label} step")]), title=f"{side.label} {title}"),
            to=status,
        )


# --- the three entry points -----------------------------------------------------------


def _dump(result: Any) -> dict[str, Any]:
    return result.model_dump(mode="json") if isinstance(result, BaseModel) else dict(result)


Reader = tuple[FakeContext, AgentModel]


async def _read_context(reader: Reader, side: Side) -> dict[str, Any]:
    return _dump(
        await studio_prepare_context(
            str(side.project.id),
            reader[0],
            objective=OBJECTIVE,
            task_id=str(side.task_id),
            files=[FILE],
            limit=20,
        )
    )


async def _read_context_without_task(reader: Reader, side: Side) -> dict[str, Any]:
    return _dump(
        await studio_prepare_context(
            str(side.project.id), reader[0], objective=OBJECTIVE, files=[FILE], limit=20
        )
    )


async def _read_candidates(reader: Reader, side: Side) -> dict[str, Any]:
    return await studio_start_work(
        str(side.project.id), str(reader[1].id), reader[0], objective=OBJECTIVE, limit=20
    )


async def _read_sync(reader: Reader, side: Side) -> dict[str, Any]:
    return _dump(
        await studio_sync(
            reader[0], agent_id=str(reader[1].id), task_id=str(side.task_id), files=[FILE]
        )
    )


Seeder = Callable[[AsyncSession, Side], Awaitable[None]]
Entry = Callable[[Reader, Side], Awaitable[dict[str, Any]]]

# section -> (seeder, entry point, where the section sits in the answer)
CASES: dict[str, tuple[Seeder, Entry, tuple[str, ...]]] = {
    "project": (_seed_nothing, _read_context, ("project",)),
    "task": (_seed_nothing, _read_context, ("task",)),
    "task_links": (_seed_links, _read_context, ("task", "links")),
    "related_tasks": (_seed_related, _read_context, ("related_tasks",)),
    "foundational": (_seed_foundational, _read_context, ("foundational",)),
    "decisions": (_seed_decisions, _read_context, ("decisions",)),
    "notes": (_seed_notes, _read_context, ("notes",)),
    "rules": (_seed_library(LibraryKind.RULE), _read_context, ("rules",)),
    "skills": (_seed_library(LibraryKind.SKILL), _read_context, ("skills",)),
    "ai_work": (_seed_ai_work, _read_context, ("ai_work",)),
    "active_work": (_seed_claim, _read_context, ("active_work", "claims")),
    "roadmap": (_seed_roadmaps, _read_context_without_task, ("roadmap",)),
    "other_active_roadmaps": (
        _seed_roadmaps,
        _read_context_without_task,
        ("other_active_roadmaps",),
    ),
    "roadmap_overview": (_seed_roadmaps, _read_context_without_task, ("roadmap_overview",)),
    "candidates": (_seed_nothing, _read_candidates, ("candidates",)),
    "sync": (_seed_sync, _read_sync, ("items",)),
}


async def _reader(session: AsyncSession, actor: Actor) -> Reader:
    agent = AgentModel(
        studio_id=actor.studio.id,
        machine_id=actor.machine.id,
        display_name="reader",
        agent_kind="other",
    )
    session.add(agent)
    await session.commit()
    headers = {
        "authorization": actor.headers["Authorization"],
        "x-studio-id": str(actor.studio.id),
    }
    return FakeContext(headers=headers), agent


async def _join(session: AsyncSession, actor: Actor, user_id: uuid.UUID, role: str) -> None:
    session.add(StudioMembershipModel(studio_id=actor.studio.id, user_id=user_id, role=role))
    await session.flush()


@dataclass
class World:
    mine: Side
    intruder: Side
    reader: Reader
    intruder_owner: Reader


async def _world(session: AsyncSession, boundary: str) -> World:
    """`studio`: the caller owns BOTH studios and works in the first, so only the
    active studio separates them. `project`: a plain member of the studio, with
    a membership on one of its two projects."""
    owner = await _actor(session, "owner")
    # A second machine of the studio: a claim of one's own never shows.
    if boundary == "studio":
        other = await _actor(session, "owner")
        reader = await _actor(session, "owner")
        await _join(session, owner, reader.user_id, "owner")
        await _join(session, other, reader.user_id, "owner")
    else:
        other = owner
        reader = await _actor(session, "member")
        await _join(session, owner, reader.user_id, "member")
    reader = Actor(owner.studio, reader.user_id, reader.machine, reader.headers)
    mine = await _side(session, owner, "MINE")
    intruder = await _side(session, other, "INTRUDER")
    intruder.targets = mine.task_id
    if boundary == "project":
        intruder.seeds_studio_scope = False
        session.add(
            ProjectMembershipModel(
                project_id=mine.project.id, user_id=reader.user_id, granted_by_user_id=None
            )
        )
        await session.flush()
    # The intruder's data is read back by another machine of its owner's studio.
    witness = await _actor(session, "owner")
    await _join(session, other, witness.user_id, "owner")
    witness = Actor(other.studio, witness.user_id, witness.machine, witness.headers)
    return World(mine, intruder, await _reader(session, reader), await _reader(session, witness))


def _at(answer: dict[str, Any], path: tuple[str, ...]) -> str:
    value: Any = answer
    for name in path:
        value = value[name]
    return json.dumps(value)


async def _check(session: AsyncSession, boundary: str, section: str) -> None:
    seed, read, path = CASES[section]
    world = await _world(session, boundary)
    await seed(session, world.mine)
    await seed(session, world.intruder)
    await session.commit()

    answer = await read(world.reader, world.mine)
    assert "error_code" not in answer, answer
    # An id-only section is identified by the last marker its seeder left.
    mine, intruder = world.mine.markers[-1], world.intruder.markers[-1]
    shown = _at(answer, path)
    assert mine in shown or "MINE" in shown
    whole = json.dumps(answer)
    assert [m for m in world.intruder.markers if m in whole] == []

    control = _at(await read(world.intruder_owner, world.intruder), path)
    assert intruder in control or "INTRUDER" in control


@pytest.mark.parametrize("section", CASES)
async def test_section_carries_nothing_from_another_studio(
    db_session: AsyncSession, section: str
) -> None:
    await _check(db_session, "studio", section)


@pytest.mark.parametrize("section", CASES)
async def test_section_carries_nothing_from_an_unauthorized_project(
    db_session: AsyncSession, section: str
) -> None:
    await _check(db_session, "project", section)


def test_every_section_has_its_isolation_cases() -> None:
    technical = {
        "query_terms",
        "returned",
        "additional_available",
        "omitted_for_budget",
        "limits",
        "unavailable",
    }
    assert set(PreparedContext.model_fields) - technical <= set(CASES)
    started = {"task", "session", "claimed", "resumed", "prepared_context"}
    assert set(StartWorkResult.model_fields) - started <= set(CASES)


# --- asking for the intruder directly -------------------------------------------------


@pytest.mark.parametrize("boundary", ["studio", "project"])
@pytest.mark.parametrize("read", [_read_context, _read_candidates, _read_sync])
async def test_an_inaccessible_project_is_refused_before_any_read(
    db_session: AsyncSession, boundary: str, read: Entry
) -> None:
    world = await _world(db_session, boundary)
    answer = await read(world.reader, world.intruder)
    assert "INTRUDER" not in json.dumps(answer)
    if boundary == "project":
        assert {key: answer.get(key) for key in FORBIDDEN} == FORBIDDEN | {
            "action": answer["action"]
        }
    else:  # a studio owner is told the project does not exist, never that it is elsewhere
        assert answer["error_code"] == "not_found"


@pytest.mark.parametrize("boundary", ["studio", "project"])
async def test_the_task_of_an_inaccessible_project_never_enters_mine(
    db_session: AsyncSession, boundary: str
) -> None:
    world = await _world(db_session, boundary)
    ctx, agent = world.reader
    project, foreign = str(world.mine.project.id), str(world.intruder.task_id)
    for answer in (
        _dump(await studio_prepare_context(project, ctx, task_id=foreign)),
        await studio_start_work(project, str(agent.id), ctx, task_id=foreign),
    ):
        assert "not found" in answer["message"], answer
        assert "INTRUDER" not in json.dumps(answer)


# --- references that cross the boundary inside my own data ----------------------------


@pytest.mark.parametrize("boundary", ["studio", "project"])
async def test_a_roadmap_step_linked_to_a_foreign_task_shows_nothing_of_it(
    db_session: AsyncSession, boundary: str
) -> None:
    world = await _world(db_session, boundary)
    roadmap = await _import(
        db_session,
        world.mine.owner,
        world.mine.project,
        _doc(("P", [_step("a")]), title="MINE zephyr pipeline"),
    )
    step = roadmap.phases[0].steps[0]
    db_session.add(
        RoadmapStepTaskLinkModel(
            step_id=step.id,
            task_id=world.intruder.task_id,
            actor_id=world.mine.owner.user.id,
        )
    )
    await db_session.commit()

    answer = await _read_context_without_task(world.reader, world.mine)

    assert answer["roadmap"]["current_step"]["key"] == "a"
    assert answer["omitted_for_budget"]["roadmap_linked_tasks"] == 1
    assert [m for m in world.intruder.markers if m in json.dumps(answer)] == []

    answer = await _read_candidates(world.reader, world.mine)

    assert str(world.mine.task_id) in _at(answer, ("candidates",))
    assert [m for m in world.intruder.markers if m in json.dumps(answer)] == []


async def test_a_decision_of_another_studio_never_hides_my_note(
    db_session: AsyncSession,
) -> None:
    world = await _world(db_session, "studio")
    await _seed_notes(db_session, world.mine)
    await _seed_decisions(db_session, world.intruder)
    # A note imported with an id the other studio's sequence also handed out.
    foreign = DecisionModel(
        studio_id=world.intruder.project.studio_id,
        readable_id="DEC-99901",
        project_id=world.intruder.project.id,
        title="INTRUDER",
        body="",
        proposed_by_type="user",
        proposed_by_id=world.intruder.owner.user.id,
    )
    db_session.add(foreign)
    await db_session.execute(
        update(VaultNoteModel)
        .where(VaultNoteModel.project_id == world.mine.project.id)
        .values(note_type="decision", readable_id="DEC-99901")
    )
    await db_session.commit()

    answer = await _read_context(world.reader, world.mine)

    assert "DEC-99901" in {note["readable_id"] for note in answer["notes"]}
