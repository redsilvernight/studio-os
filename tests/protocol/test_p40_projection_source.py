"""P40 — projections generated from the Library resolution (no DB)."""

from __future__ import annotations

import argparse
import asyncio
import uuid
from pathlib import Path
from typing import Any

import httpx
import pytest
from studio_client import bootstrap, cli
from studio_client.adapters_check import check_adapters
from studio_client.bootstrap import PlannedFile, plan_files
from studio_client.config import ClientConfig
from studio_client.projection_source import ProjectionBundle, fetch_projection_bundle
from studio_client.repo_projection import sync_repo

from tests.client.project_server import ProjectServer
from tests.library_bundle import bundle_from_resolved, sample_definitions


def _manifest() -> bootstrap.BootstrapManifest:
    return bootstrap.make_manifest("studio-os", "Studio OS", ["claude-code", "codex", "opencode"])


def _by_path(files: list[PlannedFile]) -> dict[str, str]:
    return {item.path: item.content for item in files if not item.block}


def test_resolved_bundle_projects_agents_rules_and_skills(tmp_path: Path) -> None:
    bundle = bundle_from_resolved(sample_definitions())

    assert list(bundle.agents) == sorted(bundle.agents)
    paths = set(_by_path(plan_files(tmp_path, _manifest(), bundle)))
    assert {path for path in paths if path.startswith(".claude/rules/")} == {
        ".claude/rules/contracts.md",
        ".claude/rules/testing.md",
    }
    assert any("/agents/" in path and "/skills/" not in path for path in paths)
    assert ".claude/skills/contract-change/references/notes.md" in paths


def test_plan_is_deterministic_and_never_reads_agents_dir(tmp_path: Path) -> None:
    definitions = sample_definitions()
    manifest = _manifest()
    assert not (tmp_path / ".agents").exists()

    first = plan_files(tmp_path, manifest, bundle_from_resolved(definitions))
    second = plan_files(tmp_path, manifest, bundle_from_resolved(list(reversed(definitions))))

    assert first == second
    assert not (tmp_path / ".agents").exists()


def test_rule_without_applies_to_is_global() -> None:
    definition = sample_definitions()[0]
    rule = definition.rules[0]
    content = {k: v for k, v in rule.content.items() if k != "applies_to"}
    bare = definition.model_copy(update={"rules": [rule.model_copy(update={"content": content})]})

    assert bundle_from_resolved([bare]).rules[rule.stable_key][0] == []


def test_adapters_check_passes_on_repo_without_agents_dir(tmp_path: Path) -> None:
    bundle = bundle_from_resolved(sample_definitions())
    manifest = _manifest()
    for item in plan_files(tmp_path, manifest, bundle):
        target = tmp_path / item.path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(item.content, encoding="utf-8", newline="\n")

    result = check_adapters(tmp_path, bundle=bundle)

    assert result.checked > 0
    assert result.failures == ()


def test_adapters_check_reports_drift_without_agents_dir(tmp_path: Path) -> None:
    bundle = bundle_from_resolved(sample_definitions())

    result = check_adapters(tmp_path, bundle=bundle)

    assert result.failures


def test_bundle_rejects_rule_without_text() -> None:
    definition = sample_definitions()[0]
    rule = definition.rules[0].model_copy(update={"content": {}})

    with pytest.raises(ValueError, match="no text content"):
        bundle_from_resolved([definition.model_copy(update={"rules": [rule]})])


def test_rule_v2_content_schema_accepts_applies_to() -> None:
    from studio_contracts.library import LibraryKind, content_validation_errors

    content = {"content_schema": "studio.library.rule/v2", "text": "x", "applies_to": ["a/**"]}
    assert content_validation_errors(LibraryKind.RULE, content) == []
    assert content_validation_errors(LibraryKind.RULE, {**content, "applies_to": "a"})
    v1 = {"content_schema": "studio.library.rule/v1", "text": "x"}
    assert content_validation_errors(LibraryKind.RULE, v1) == []


_CONFIG = ClientConfig(api_base_url="http://127.0.0.1:9")


MINE, OTHER = uuid.uuid4(), uuid.uuid4()


def _fetch(server: ProjectServer, project_id: uuid.UUID | None = MINE) -> ProjectionBundle:
    async def fetch() -> ProjectionBundle:
        async with server.api() as api:
            return await fetch_projection_bundle(api, project_id)

    return asyncio.run(fetch())


def _server() -> ProjectServer:
    """The same three kinds in every scope, so a leak shows whatever its origin."""
    server = ProjectServer()
    for kind in ("rule", "skill", "agent_definition"):
        for scope in ("platform", "studio", "user"):
            server.publish(kind, f"{scope}-{kind[:5]}", scope, scope=scope)
        for name, project in (("mine", MINE), ("other", OTHER)):
            server.publish(kind, f"{name}-{kind[:5]}", name, scope="project", project=str(project))
    return server


def _keys(bundle: ProjectionBundle) -> set[str]:
    return {*bundle.agents, *bundle.rules, *bundle.skills}


def test_a_repository_receives_its_project_and_nothing_else() -> None:
    server = _server()

    assert _keys(_fetch(server)) == {"mine-rule", "mine-skill", "mine-agent"}
    assert _keys(_fetch(server, OTHER)) == {"other-rule", "other-skill", "other-agent"}
    assert _fetch(server, None) == ProjectionBundle()
    assert _fetch(server).notices == ()


def test_a_project_element_over_a_shared_one_asks_for_the_workaround() -> None:
    server = ProjectServer()
    for kind in ("rule", "skill", "agent_definition"):
        server.publish(kind, "same", "studio")
        server.publish(kind, "same", "project", scope="project", project=str(MINE))
    server.publish("rule", "method", "Lancer `/same` puis conclure ; voir docs/same.")
    server.publish("rule", "quiet", "Lire docs/same et /same-autre.")

    bundle = _fetch(server)

    assert bundle.rules["same"] == ([], "project")
    assert set(bundle.skills) == {"same-projet"} and "project" in bundle.skills["same-projet"]
    assert set(bundle.agents) == {"same"}
    assert (bundle.rule_overrides, bundle.skill_overrides) == (("same",), ("same",))
    renamed = next(notice for notice in bundle.notices if "/same-projet" in notice)
    assert renamed.endswith("Le citent encore : method.")
    assert any("à la racine" in notice for notice in bundle.notices)


def test_a_personal_version_keeps_the_project_one_out() -> None:
    server = ProjectServer()
    for kind in ("rule", "skill", "agent_definition"):
        server.publish(kind, "same", "project", scope="project", project=str(MINE))
        server.publish(kind, "same", "mine", scope="user")

    bundle = _fetch(server)

    assert not _keys(bundle)
    assert len(bundle.notices) == 3 and all("personnelle" in item for item in bundle.notices)


def test_a_lock_is_projected_only_when_it_differs_from_the_home() -> None:
    server = ProjectServer()
    for body in ("v1", "v2"):
        for kind in ("rule", "skill", "agent_definition"):
            server.publish(kind, "pinned", body)
    for kind in ("rule", "skill", "agent_definition"):
        server.lock(MINE, kind, "pinned", 2)
    assert not _keys(_fetch(server))

    for kind in ("rule", "skill", "agent_definition"):
        server.lock(MINE, kind, "pinned", 1)
        server.retire(kind, "pinned")  # A lock holds whatever the status.
    bundle = _fetch(server)
    assert bundle.rules["pinned"][1] == "v1"
    assert "v1" in bundle.skills["pinned-projet"]
    assert set(bundle.agents) == {"pinned"}
    assert not _keys(_fetch(server, OTHER))

    server.publish("rule", "pinned", "mine", scope="user")
    bundle = _fetch(server)
    assert "pinned" not in bundle.rules
    assert any("verrouillée" in notice for notice in bundle.notices)


def test_inactive_unresolvable_or_unsafe_keys_are_skipped() -> None:
    server = ProjectServer()
    mine = {"scope": "project", "project": str(MINE)}
    server.publish("skill", "retired", "x", **mine)
    server.resources[str(MINE), "skill", "retired"]["status"] = "deprecated"
    server.publish("rule", "../escape", "x", **mine)
    server.publish("rule", "studio-protocol", "x", **mine)
    server.publish("agent_definition", "broken", "x", **mine)
    real = server.__call__

    class Broken(ProjectServer):
        def __call__(self, request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/v1/resolutions":
                return httpx.Response(
                    404,
                    json={"detail": {"error_code": "definition_not_found", "message": "absent"}},
                )
            return real(request)

    assert not _keys(_fetch(Broken()))


def test_an_invalid_element_stops_nothing_and_keeps_its_installed_copy(tmp_path: Path) -> None:
    server = _server()
    mine = {"scope": "project", "project": str(MINE)}
    server.publish("rule", "faulty", "avant", **mine)
    server.publish("skill", "faulty", "avant", **mine)
    server.publish("hook", "faulty", "echo avant", **mine)
    server.publish("hook", "fine", "echo ok", **mine)
    home, root = tmp_path / "home", tmp_path / "repo"
    root.mkdir()
    sync_repo(root, _fetch(server), home=home)
    installed = [root / ".agents/rules/faulty.md", root / ".agents/skills/faulty/SKILL.md"]
    before = [path.read_bytes() for path in installed]

    for kind in ("rule", "skill", "hook"):
        server.publish(kind, "faulty", "après", **mine)
        row = server.resources[str(MINE), kind, "faulty"]
        server.versions[row["id"], row["active_version"]]["content"] = {"text": 3}
    server.publish("rule", "late", "nouvelle", **mine)
    bundle = _fetch(server)
    result = sync_repo(root, bundle, home=home)

    assert [path.read_bytes() for path in installed] == before and not result.removed
    assert (root / ".agents/rules/late.md").is_file()
    assert [hook.stable_key for hook in bundle.hooks.projections] == ["fine"]
    assert sum("faulty" in notice for notice in bundle.notices + bundle.hooks.notices) == 3


def _args(root: Path, **extra: object) -> argparse.Namespace:
    values: dict[str, object] = {
        "repo_root": str(root),
        "project_id": str(uuid.uuid4()),
        "yes": True,
        "overwrite": [],
        "wire_mcp": False,
        "json": False,
        "registry_dir": str(root / "registry"),
    }
    return argparse.Namespace(**{**values, **extra})


def test_cli_sync_from_library_writes_the_project_layer_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = _server()

    async def run(action: Any) -> Any:
        async with server.api() as api:
            return await action(api)

    monkeypatch.setattr(cli, "_run", lambda _config, action: asyncio.run(run(action)))
    args = _args(tmp_path, project_id=str(MINE))

    cli._bootstrap_sync(args, _CONFIG)

    names = {
        path.relative_to(tmp_path).as_posix()
        for path in tmp_path.rglob("*")
        if path.is_file() and ".studio-os" not in path.parts
    }
    assert names - {"AGENTS.md", "CLAUDE.md"} == {
        ".agents/definitions/mine-agent.md",
        ".agents/rules/mine-rule.md",
        ".agents/skills/mine-skill/SKILL.md",
        ".claude/agents/mine-agent.md",
        ".claude/rules/mine-rule.md",
        ".claude/skills/mine-skill/SKILL.md",
        ".codex/agents/mine-agent.toml",
        ".opencode/agents/mine-agent.md",
        ".opencode/skills/mine-skill/SKILL.md",
    }
    cli._bootstrap_report(args, _CONFIG, emit_diff=False)


def test_cli_projection_commands_require_project_id() -> None:
    for command in ("check", "diff", "sync"):
        with pytest.raises(SystemExit):
            cli._build_parser().parse_args(["bootstrap", command])
