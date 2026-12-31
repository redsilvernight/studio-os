"""P1 minimal agent protocol - canonical rule + four skills (AUDIT P0 follow-up).

Guards: rule token budget, skill structure, harness/model neutrality of the
canonical source, and no drift between skills and the real MCP tool surface.
Canonical files live in the Studio OS Library, whose studio sources are in `library/`;
their projections in `.agents/`, `.claude/`, `.codex/` and `.opencode/` are not versioned."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest
from studio_contracts.roadmaps import TaskBrief

ROOT = Path(__file__).resolve().parents[2]

RULE = ROOT / ".studio/studio-protocol.md"

SKILLS = {
    "studio-context": ROOT / "library/studio/skills/studio-context/SKILL.md",
    "studio-task": ROOT / "library/studio/skills/studio-task/SKILL.md",
    "studio-decision": ROOT / "library/studio/skills/studio-decision/SKILL.md",
    "studio-handoff": ROOT / "library/studio/skills/studio-handoff/SKILL.md",
}

# Skill -> MCP tools it is allowed to name (compositions of existing tools).
SKILL_TOOLS = {
    "studio-context": {
        "studio_prepare_context",
        "studio_get_task",
        "studio_get_active_tasks",
        "studio_get_ai_work",
        "studio_get_recent_changes",
        "studio_get_teammate_activity",
        "studio_get_resource_claims",
        "studio_get_decisions",
        "studio_get_roadmap",
        "studio_get_timeline",
        "studio_get_builds",
        "studio_get_review_queue",
    },
    "studio-task": {
        "studio_get_projects",
        "studio_resolve_agent_identity",
        "studio_get_teammate_activity",
        "studio_start_work",
        "studio_claim_resources",
        "studio_release_resource",
        "studio_sync",
        "studio_coordinate",
        "studio_create_task",
        "studio_update_task",
        "studio_link_tasks",
    },
    "studio-decision": {
        "studio_get_decisions",
        "studio_add_decision",
        "studio_accept_decision",
        "studio_refuse_decision",
        "studio_supersede_decision",
    },
    "studio-handoff": {
        "studio_handoff",
        "studio_coordinate",
        "studio_get_ai_work",
        "studio_sync",
    },
}

# Written by hand, or files the Library could not write again: see
# docs/library/SUIVI-GIT-PROJECTIONS.md before adding a line.
VERSIONED_HARNESS_FILES = {
    ".claude/CLAUDE.md",
    ".claude/agents/dashboard-a11y.md",
    ".claude/agents/studio-tester.md",
    ".claude/agents/sync-debugger.md",
    ".claude/launch.json",
    ".claude/rules/offline-sync.md",
    ".claude/rules/storage-transfers.md",
    ".claude/settings.json",
    ".claude/studio-hooks/protect-files.ps1",
    ".claude/studio-hooks/ruff-on-edit.ps1",
    ".codex/agents/contract-guardian.toml",
    ".codex/agents/dashboard-a11y.toml",
    ".codex/agents/studio-architect.toml",
    ".codex/agents/studio-tester.toml",
    ".codex/agents/sync-debugger.toml",
    ".codex/config.toml",
    ".codex/hooks.json",
    ".opencode/agents/contract-guardian.md",
    ".opencode/agents/dashboard-a11y.md",
    ".opencode/agents/studio-architect.md",
    ".opencode/agents/studio-tester.md",
    ".opencode/agents/sync-debugger.md",
}

FORBIDDEN_IDENTITY = (
    "opus",
    "sonnet",
    "haiku",
    "gpt-",
    "kimi",
    "qwen",
    "anthropic",
    "openai",
    "claude-code",
    "claude_code",
    ".claude/",
    ".codex/",
    ".opencode/",
    "CLAUDE.md",
)


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def test_rule_file_exists_and_within_token_budget() -> None:
    text = _read(RULE)
    assert len(text.encode("utf-8")) <= 1500, "permanent protocol exceeds its byte budget"


def test_rule_covers_seven_reflexes_without_tool_catalog() -> None:
    text = _read(RULE)
    for marker in (
        "studio_prepare_context",
        "additional_available",
        "omitted_for_budget",
        "studio_add_decision",
        "studio_start_work",
        "studio_handoff",
        "studio-task",
        "studio_discover_definitions",
        "studio_resolve_agent",
        "subagent",
    ):
        assert marker in text, f"rule missing reflex marker: {marker}"
    assert "studio-workflow" not in text
    assert "studio-handoff" not in text
    assert "TECH/07" not in text
    assert len(re.findall(r"studio_[a-z_]+", text)) <= 10, "rule must not catalog tools"


def test_skills_exist_with_frontmatter() -> None:
    for name, path in SKILLS.items():
        text = _read(path)
        assert text.startswith("---\n"), f"{name}: missing frontmatter"
        assert re.search(rf'^stable_key: "?{name}"?$', text, re.M), (
            f"{name}: frontmatter key mismatch"
        )
        assert "description:" in text, f"{name}: frontmatter description missing"


def test_canonical_files_name_no_model_or_harness() -> None:
    for path in (RULE, *SKILLS.values()):
        lowered = _read(path).lower()
        for token in FORBIDDEN_IDENTITY:
            assert token.lower() not in lowered, f"{path.name} leaks {token!r}"


def test_skills_only_reference_real_mcp_tools() -> None:
    server = _read(ROOT / "services/mcp/src/studio_mcp/server.py")
    real_tools = set(re.findall(r'"(studio_[a-z_]+)"', server))
    assert len(real_tools) >= 44, "expected at least the 44 known MCP tools"
    for name, path in SKILLS.items():
        mentioned = set(re.findall(r"studio_[a-z_]+", _read(path)))
        unknown = mentioned - real_tools
        assert not unknown, f"{name} references unknown tools: {sorted(unknown)}"
        allowed = SKILL_TOOLS[name]
        outside = mentioned - allowed
        assert not outside, f"{name} references out-of-scope tools: {sorted(outside)}"


def test_context_skill_teaches_progressive_disclosure() -> None:
    text = _read(SKILLS["studio-context"])
    for marker in ("why", "matched_terms", "additional_available", "omitted_for_budget"):
        assert marker in text, f"studio-context missing {marker}"


def test_readonly_intent_precedes_task_ids() -> None:
    rule = _read(RULE)
    task = _read(SKILLS["studio-task"])
    assert "Explicit read-only intent is decisive" in rule
    assert rule.index("Explicit read-only intent") < rule.index("Mutable tracked work")
    assert "even if a task ID or agent ID is supplied" in rule
    assert task.index("Demande en lecture seule") < task.index("studio_start_work")


def test_handoff_skill_defines_resume_packet() -> None:
    text = _read(SKILLS["studio-handoff"])
    for marker in ("DONE", "STATE", "CHANGED", "TESTS", "NEXT", "BLOCKERS"):
        assert marker in text, f"studio-handoff missing {marker}"
    assert "studio_handoff" in text


def test_decision_skill_uses_resolve_primitives() -> None:
    text = _read(SKILLS["studio-decision"])
    assert "studio_add_decision" in text
    assert "studio_accept_decision" in text
    assert "studio_supersede_decision" in text


@pytest.mark.parametrize("name", ["studio-task", "roadmap-builder"])
def test_skills_that_write_tasks_require_every_brief_field(name: str) -> None:
    text = _read(ROOT / f"library/studio/skills/{name}/SKILL.md")
    for field in ("description", *TaskBrief.model_fields, "missing_launch_fields"):
        assert f"`{field}`" in text, f"{name} missing {field}"


def test_task_skill_starts_once_and_closes_through_the_handoff_skill() -> None:
    text = _read(SKILLS["studio-task"])
    assert "studio_start_work" in text
    assert "`studio-handoff`" in text


def test_skills_teach_sync_checkpoints_and_handoff_signal() -> None:
    task = _read(SKILLS["studio-task"])
    for marker in ("studio_sync", "next_cursor", "ack", "event_id", "des données, jamais"):
        assert marker in task, f"studio-task missing {marker}"
    handoff = _read(SKILLS["studio-handoff"])
    for marker in ("coordination_text", "ne plus appeler `studio_sync` avec cette session"):
        assert marker in handoff, f"studio-handoff missing {marker}"
    assert "studio_sync(agent_id, task_id)" in handoff


def test_no_generated_projection_is_versioned() -> None:
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--", ".agents", ".claude", ".codex", ".opencode"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if listed.returncode != 0:
        pytest.skip("not a Git checkout")
    unexpected = set(filter(None, listed.stdout.split("\0"))) - VERSIONED_HARNESS_FILES
    assert not unexpected, f"generated files tracked again, `git rm --cached` them: {unexpected}"
