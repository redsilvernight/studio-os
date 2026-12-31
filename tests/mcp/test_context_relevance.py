from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.agent import AgentModel
from studio_api.db.models.task import TaskModel
from studio_api.services import project_context as context_service
from studio_contracts.library import applies_to_match
from studio_mcp.server import create_server

from tests.mcp.conftest import FakeContext
from tests.mcp.test_prepare_context import (
    RULE,
    Machine,
    _decision,
    _library,
    _prepare,
    _principal,
    _project,
    _task,
)
from tests.mcp.test_prepare_context_aiwork import HANDOFF_SUMMARY, _log


def applies_to_matches(applies_to: list[str], paths: list[str]) -> bool:
    return applies_to_match(applies_to, paths) is not None


def test_generic_terms_are_removed_only_when_a_supported_specific_term_exists() -> None:
    corpus = ["studio shared"] * 6 + ["studio multipart"]
    assert context_service.focused_terms(["studio", "multipart"], corpus) == ["multipart"]
    assert context_service.focused_terms(["studio"], corpus) == ["studio"]
    assert context_service.focused_terms(["studio", "unknown"], corpus) == ["studio", "unknown"]
    assert context_service.query_terms("non multipart") == ["multipart"]


def test_term_variants_meet_through_stem() -> None:
    assert context_service.stem("Roadmaps".lower()) == context_service.stem("roadmap")
    assert context_service.stem("décisions") == context_service.stem("decision")
    assert context_service.stem("contexte") == context_service.stem("context")
    assert context_service.stem("process") == "process"
    assert context_service.stem("bus") == "bus"
    assert context_service.score(["roadmaps"], "Roadmap review", "")[0] == 3
    assert context_service.score(["tâches"], "", "une tache")[1] == ["tâches"]
    assert context_service.query_terms("roadmap roadmaps Roadmap") == ["roadmap"]


def test_a_decision_body_matches_through_stem_like_its_title() -> None:
    weights = {"roadmap": 1.0, "context": 1.0}
    assert context_service._decision_score(
        ["roadmaps", "contexte"], weights, "Budget", "une roadmap, un context"
    ) == (2.0, ["roadmaps", "contexte"], 0)


def test_accented_stop_words_are_dropped() -> None:
    assert context_service.query_terms("être très déjà été rapide après") == ["rapide"]
    assert context_service.query_terms("Être Très lent") == ["lent"]


def test_a_tight_brief_keeps_what_is_out_of_scope_before_the_lists() -> None:
    task = TaskModel(
        objective="Goal",
        out_of_scope="Never touch billing",
        acceptance_criteria=["c" * 100] * 10,
        files=["src/app.py"],
    )
    fields, truncated = context_service._take_brief(task, context_service._Budget(400))
    assert fields["out_of_scope"] == "Never touch billing"
    assert 0 < len(fields["acceptance_criteria"]) < 10
    assert truncated


def test_majority_term_is_dropped_minority_term_kept() -> None:
    corpus = ["studio shared"] * 3 + ["studio multipart", "other", "plain", "misc"]
    assert context_service.focused_terms(["studio", "multipart"], corpus) == ["multipart"]
    corpus = ["studio shared"] * 3 + ["multipart", "other", "plain", "misc", "x"]
    assert context_service.focused_terms(["studio", "multipart"], corpus) == [
        "studio",
        "multipart",
    ]


async def test_generic_library_term_does_not_rank_rules(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    for index in range(5):
        await _library(db_session, principal, RULE, f"library-rule-{index}", "library studio")
    await _library(db_session, principal, RULE, "uploads", "multipart uploads, library")
    result = await _prepare(auth_ctx, project, "library multipart uploads")
    assert [r["stable_key"] for r in result["rules"]] == ["uploads"]
    assert result["rules"][0]["why"]["matched_terms"] == ["multipart", "uploads"]


async def test_generic_task_term_does_not_fill_related_tasks(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    for index in range(6):
        await _task(db_session, principal, project, f"Studio generic {index}", "studio work")
    await _task(db_session, principal, project, "Multipart uploader", "studio implementation")
    result = await _prepare(auth_ctx, project, "studio multipart")
    assert [row["title"] for row in result["related_tasks"]] == ["Multipart uploader"]
    assert result["related_tasks"][0]["why"]["matched_terms"] == ["multipart"]
    assert result["additional_available"]["related_tasks"] == 6


async def test_accepted_relevant_decision_precedes_unapproved_proposal(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    accepted = await _decision(
        db_session, principal, project, "Multipart handling", "retry", status="accepted"
    )
    await _decision(db_session, principal, project, "Multipart retry proposal", "multipart retry")
    result = await _prepare(auth_ctx, project, "multipart retry")
    assert result["decisions"][0]["id"] == str(accepted.id)


async def test_requested_handoff_is_not_starved_by_large_related_task_descriptions(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext, agent: AgentModel
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    requested = await _task(db_session, principal, project, "Handoff requested", "work " * 1000)
    for index in range(6):
        await _task(db_session, principal, project, f"Handoff neighbor {index}", "neighbor " * 1000)
    await _log(db_session, principal, project, agent, requested.id, HANDOFF_SUMMARY)
    result = await _prepare(auth_ctx, project, "handoff", task_id=str(requested.id), max_chars=3000)
    assert result["task"]["id"] == str(requested.id)
    assert result["ai_work"][0]["why"]["reason"] == "linked_to_task"
    assert "NEXT update" in result["ai_work"][0]["summary"]
    assert sum(len(row["description"] or "") for row in result["related_tasks"]) <= 600
    assert result["limits"]["chars_used"] <= 3000


def test_applies_to_globs_match_repo_relative_paths() -> None:
    match = applies_to_matches
    assert match(["**/*.py"], ["setup.py"])
    assert match(["**/alembic/**/*.py"], ["services/api/alembic/versions/0042_x.py"])
    assert match(["tests/**/*.py"], [".\\tests\\mcp\\test_x.py"])
    assert not match(["tests/**/*.py"], ["services/tests.py"])
    assert not match(["*.py"], ["services/api/x.py"])
    assert not match([], ["any.py"])
    assert match(["dashboard/src/**/*.{ts,tsx}"], ["dashboard/src/app/App.tsx"])
    assert not match(["dashboard/src/**/*.{ts,tsx}"], ["dashboard/src/app/App.css"])
    assert match(["./tests/**"], ["tests/x.py"])
    assert match(["tests\\**"], ["tests/x.py"])
    assert match(["odd{name.py"], ["odd{name.py"])
    assert match(["src/{*.py"], ["src/{x.py"])
    assert match(["{a,{b,c}}.py"], ["c.py"])
    assert not match(["{a,{b,c}}.py"], ["d.py"])
    assert match(["a,b.py"], ["a,b.py"])
    assert not match(["a,b.py"], ["a.py"])
    assert match(["a}.py"], ["a}.py"])
    assert not match(["x.py"], ["x.py\n"])


async def test_published_tool_description_explains_files_and_applies_to() -> None:
    tools = {tool.name: tool for tool in await create_server().list_tools()}
    assert "applies_to" in (tools["studio_prepare_context"].description or "")


def test_absolute_paths_match_through_their_trailing_segments() -> None:
    match = applies_to_matches
    assert match(["**/alembic/**/*.py"], ["/home/me/repo/services/api/alembic/versions/0068_x.py"])
    assert match(["tests/**/*.py"], ["C:\\Users\\me\\repo\\tests\\mcp\\test_x.py"])
    assert match(["services/api/**"], ["c:/repo/services/api/main.py"])
    assert not match(["tests/**/*.py"], ["/home/me/repo/services/tests.py"])
    assert not match(["**/daemon/**"], ["/home/me/repo/services/api/main.py"])
    assert applies_to_match(["**/*.md", "**/alembic/**"], ["/r/alembic/v.py"]) == "**/alembic/**"
    assert applies_to_match(["**/*.md"], ["/r/alembic/v.py"]) is None


async def test_rule_whose_applies_to_matches_files_is_returned_without_lexical_overlap(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    """P03 simulation: « ajouter studio_id aux index de library_resources »
    with the model and migration files given — `database` shares no term with
    the objective but its globs cover the files."""
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    await _library(
        db_session,
        principal,
        RULE,
        "database",
        "Reversible migrations, no data loss.",
        applies_to=["**/alembic/**/*.py", "**/models/**/*.py"],
    )
    await _library(
        db_session, principal, RULE, "offline-sync", "Outbox replay.", applies_to=["**/daemon/**"]
    )
    await _library(db_session, principal, RULE, "naming", "Use snake_case everywhere.")
    files = [
        "services/api/src/studio_api/db/models/library.py",
        "services/api/alembic/versions/0099_library_studio_id.py",
    ]
    result = await _prepare(
        auth_ctx, project, "ajouter studio_id aux index de library_resources", files=files
    )
    assert [r["stable_key"] for r in result["rules"]] == ["database"]
    assert result["rules"][0]["why"]["reason"] == "applies_to"
    assert result["rules"][0]["why"]["matched_terms"][0] == "**/alembic/**/*.py"
    without_files = await _prepare(auth_ctx, project, "ajouter studio_id aux index")
    assert without_files["rules"] == []


async def test_path_matched_rule_ranks_before_lexical_ones(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    for index in range(3):
        await _library(db_session, principal, RULE, f"multipart-{index}", "multipart uploads")
    await _library(
        db_session, principal, RULE, "storage", "Resume transfers.", applies_to=["**/storage/**"]
    )
    result = await _prepare(
        auth_ctx, project, "multipart uploads", files=["services/api/storage/s3.py"], limit=2
    )
    keys = [r["stable_key"] for r in result["rules"]]
    assert keys[0] == "storage"
    assert len(keys) == 2


async def test_related_task_sharing_one_description_term_is_left_out(
    db_session: AsyncSession, machine: Machine, auth_ctx: FakeContext
) -> None:
    principal = await _principal(db_session, machine)
    project = await _project(db_session)
    await _task(db_session, principal, project, "Dashboard header", "zephyr")
    await _task(db_session, principal, project, "Zephyr uploader", "work")
    result = await _prepare(auth_ctx, project, "zephyr multipart")
    assert [row["title"] for row in result["related_tasks"]] == ["Zephyr uploader"]
