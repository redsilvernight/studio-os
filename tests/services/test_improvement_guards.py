"""What a suggestion may never change or contain. No database."""

from __future__ import annotations

from typing import Any

import pytest
from studio_api.services import improvement_guards as guards
from studio_contracts.library import LibraryKind

AGENT = LibraryKind.AGENT_DEFINITION


def definition(*dependencies: tuple[str, str], title: str = "t", **content: Any):
    return guards.Definition(title, None, content, frozenset(dependencies))


@pytest.mark.parametrize(
    ("kind", "before", "after", "refusal"),
    [
        (LibraryKind.HOOK, None, definition(mode="blocking"), "blocking_hook"),
        (LibraryKind.HOOK, definition(mode="blocking"), None, "blocking_hook"),
        (LibraryKind.HOOK, definition(mode="advisory"), definition(mode="advisory"), None),
        (AGENT, None, definition(tools=["bash"]), None),
        (AGENT, definition(tools=["read"]), definition(tools=["read", "bash"]), "agent_tools"),
        (AGENT, definition(tools=["read"]), None, "agent_tools"),
        (AGENT, definition(edit_policy="deny"), definition(), "agent_edit_policy"),
        (AGENT, definition(tools=["a", "b"]), definition(tools=["b", "a"]), None),
        (AGENT, definition(("model_profile", "m")), definition(), "model_requirement"),
        (LibraryKind.SKILL, definition(("rule", "r")), definition(), "dependency_removed"),
        (LibraryKind.SKILL, definition(("rule", "r")), None, None),
        (LibraryKind.SKILL, definition(), definition(("rule", "r")), None),
        (LibraryKind.RULE, definition(text="a"), definition(text="b"), None),
    ],
)
def test_definition_refusals(kind, before, after, refusal) -> None:
    assert guards.definition_refusal(kind, before, after) == refusal


@pytest.mark.parametrize(
    ("before", "after", "lowered"),
    [
        ({"context_window_min": 100}, {"context_window_min": 99}, True),
        ({"context_window_min": 100}, {"context_window_min": 200}, False),
        ({"tools_required": ["a"]}, {"tools_required": ["a", "b"]}, False),
        ({"tools_required": ["a", "b"]}, {"tools_required": ["b"]}, True),
        ({"reasoning": "high"}, {"reasoning": "low"}, True),
        ({"coding": True}, {"coding": False}, True),
        ({"coding": False, "cost": None}, {}, False),
        ({"coding": True}, None, True),
    ],
)
def test_a_model_requirement_never_goes_down(before, after, lowered) -> None:
    refusal = guards.definition_refusal(
        LibraryKind.MODEL_PROFILE,
        definition(requirements=before),
        definition(requirements=after) if after is not None else None,
    )
    assert (refusal == "model_requirement") is lowered


def test_protected_keys_ignore_the_case() -> None:
    assert guards.is_protected(LibraryKind.RULE, "Core")
    assert guards.is_protected(LibraryKind.WORKFLOW, "release")
    assert not guards.is_protected(LibraryKind.SKILL, "core")


@pytest.mark.parametrize("key", ["reviewer_", "-reviewer", "verifier.", "improvement.analyst"])
def test_punctuation_does_not_hide_a_protected_key(key: str) -> None:
    assert guards.is_protected(LibraryKind.AGENT_DEFINITION, key)
    assert not guards.is_protected(LibraryKind.AGENT_DEFINITION, f"my-{key}")


def test_warning_terms_come_from_changed_lines_only() -> None:
    old = definition(text="Toujours valider.\nLire le fichier.")
    assert guards.warning_terms(old, definition(text="Toujours valider.\nLire tout.")) == set()
    assert guards.warning_terms(old, definition(text="Lire le fichier.")) == {"valider"}
    assert guards.warning_terms(old, None) == {"valider"}
    assert guards.warning_terms(None, definition(text="Sécurité : d'accord, never.")) == {
        "securite",
        "accord",
        "never",
    }
    assert guards.warning_terms(None, definition(text="according to an invalid plan")) == set()


def patch(path: str, *lines: str) -> str:
    added = lines or ("x",)
    return "\n".join(
        [
            f"diff --git a/{path} b/{path}",
            "index 1111111..2222222 100644",
            f"--- a/{path}",
            f"+++ b/{path}",
            f"@@ -1,1 +1,{1 + len(added)} @@ def f():",
            " kept",
            *(f"+{line}" for line in added),
            "",
        ]
    )


def test_a_diff_names_every_file_it_touches() -> None:
    renamed = (
        "diff --git a/src/a.py b/src/b.py\nsimilarity index 100%\n"
        "rename from src/a.py\nrename to src/b.py\n"
    )
    parsed = guards.parse_diff(patch("README.md", "++ b/CLAUDE.md") + renamed)
    assert parsed.paths == {"README.md", "src/a.py", "src/b.py"}
    assert parsed.added == ["def f():", "++ b/CLAUDE.md"]
    titled = patch("README.md", "x").replace(" @@ def f():\n", " @@ C:/Users/me\n")
    assert "C:/Users/me" in guards.parse_diff(titled).added


@pytest.mark.parametrize(
    "diff",
    [
        "",
        "hello",
        "@@ -1 +1 @@\n-a\n+b",
        patch("a.py").replace("+1,2", "+1,3"),
        patch("a.py") + "GIT binary patch\n",
        patch("a.py").replace("--- a/", "--- x/"),
        patch("a.py").replace("index 1111111..2222222 100644", "new file mode 120000"),
        patch("a.py").replace("index 1111111..2222222 100644", "index 1111111..2222222 160000"),
    ],
)
def test_an_unreadable_diff_is_refused(diff: str) -> None:
    with pytest.raises(guards.InvalidDiff):
        guards.parse_diff(diff)


@pytest.mark.parametrize(
    "path",
    [
        "library/studio/rules/core.md",
        "sub/.claude/settings.json",
        ".Claude/x",
        ".claude./x",
        "a//.codex/x",
        "pkg/AGENTS.md",
        "Release.md",
        ".env.production",
        "app/.env",
        ".github/workflows/ci.yml",
        "dashboard/.opencode/agent/x.md",
        ".mcp.json",
        ".gitlab-ci.yml",
        "CLAUDE.local.md",
        "tests/api/test_improvements.py",
        "docker/Dockerfile",
        "services/api/alembic/versions/1.py",
        "services/api/src/studio_api/security_log.py",
        "services/api/src/studio_api/deps.py",
        "services/api/src/studio_api/services/authz.py",
        "services/api/src/studio_api/services/improvement_guards.py",
        "packages/studio-contracts/src/studio_contracts/improvements.py",
        "benchmarks/improvement/README.md",
        "docs/IMPROVEMENT_CONTRACT.md",
        "scripts/improvement_baseline.py",
        "scripts/improvement_bench.py",
        ".cl\u200baude/x",
        "src/../CLAUDE.md",
        '"b/\\303\\251"',
        "GITHUB~1/x",
        "/etc/passwd",
        "C:/x",
    ],
)
def test_refused_paths(path: str) -> None:
    assert guards.path_refusal(path)


@pytest.mark.parametrize(
    "path", ["src/app.py", "src/library/a.py", "docs/a.md", "environment.py", "é/à.md", "a~b.py"]
)
def test_ordinary_paths(path: str) -> None:
    assert guards.path_refusal(path) is None


@pytest.mark.parametrize(
    "text",
    [
        r"see C:\Users\me",
        "see C:/work/x",
        "cd /c/Users/me",
        "/mnt/c/dev/x",
        "/home/me/x",
        "/Users/me/x",
        "~/notes.md",
        r"\\nas\share",
        "~/.claude/projects/secret-client/x",
        r'path = "C:\\Users\\me"',
        "cd /e/Work/client-x",
        "file:///srv/me/x",
    ],
)
def test_private_paths(text: str) -> None:
    assert guards.private_path(text)


@pytest.mark.parametrize(
    "text",
    [
        "https://example.test/home/x",
        "~/.claude/rules/core.md",
        "src/home/x.py",
        "a/b",
        "ratio: 1/2",
        "GET /api/v1/improvements",
    ],
)
def test_generic_texts(text: str) -> None:
    assert not guards.private_path(text)


def test_a_line_of_the_base_is_accepted_but_never_a_secret() -> None:
    old = definition(text="run C:/tools/x")
    assert guards.definition_text_refusal(definition(text="run C:/tools/x\nmore"), [old]) is None
    assert guards.definition_text_refusal(definition(text="run C:/tools/y"), [old])
    leaked = definition(password="hunter2-hunter2")
    assert guards.definition_text_refusal(leaked, [leaked]) == "secret"
