from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryContextItem
from studio_client.daemon import skills_bridge
from studio_client.projection_backups import list_projection_backups, restore_projection_backup
from studio_client.skill_sync import SkillSyncBusyError, SkillSyncConflictError
from studio_client.tokens import MemoryTokenStore
from studio_contracts.local.common import ComponentId, LocalErrorCode

ORIGIN = "https://studio.example"


def _projection(
    key: str,
    kind: str,
    text: str,
    *,
    scope: str = "studio",
    version: int = 1,
) -> LibraryContextItem:
    schema = {
        "skill": "studio.library.skill/v1",
        "rule": "studio.library.rule/v1",
        "agent_definition": "studio.library.agent_definition/v1",
    }[kind]
    return LibraryContextItem(
        library_kind=kind,
        stable_key=key,
        version=version,
        version_origin="active",
        scope=scope,
        title=f"{kind} {key}",
        text=text,
        content_schema=schema,
    )


def _config(home: Path, data_root: Path) -> tuple[ClientConfig, MemoryTokenStore]:
    token_store = MemoryTokenStore()
    token_store.set_token(ORIGIN, "tok")
    return (
        ClientConfig(api_base_url=f"{ORIGIN}/api/v1", profile_id="main", machine_id=uuid4()),
        token_store,
    )


def _run(home: Path, data_root: Path) -> skills_bridge._AutoSyncRunner:
    config, token_store = _config(home, data_root)
    runner = skills_bridge._AutoSyncRunner(config, token_store, home, data_root)
    runner._run()
    return runner


def _patch_fetch(monkeypatch: pytest.MonkeyPatch, projections: list[LibraryContextItem]) -> None:
    async def fake(_config: ClientConfig, _token_store: MemoryTokenStore) -> Any:
        return projections

    monkeypatch.setattr(skills_bridge, "_fetch", fake)


def test_definition_failure_rolls_back_skills_without_publishing_successful_journal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    data_root = tmp_path / "data"
    _patch_fetch(monkeypatch, [_projection("standard", "skill", "Version one")])
    _run(home, data_root)
    path = home / ".agents/skills/standard/SKILL.md"
    before = path.read_bytes()
    journals_before = {j.directory.name for j in list_projection_backups(home)}
    _patch_fetch(
        monkeypatch,
        [
            _projection("standard", "skill", "Version two", version=2),
            _projection("coding", "rule", "A rule"),
        ],
    )

    def fail(*args: object, **kwargs: object) -> None:
        raise OSError("injected definition write failure")

    monkeypatch.setattr(skills_bridge, "apply_definition_sync", fail)
    _run(home, data_root)
    assert path.read_bytes() == before
    assert {j.directory.name for j in list_projection_backups(home)} == journals_before
    assert not (home / ".agents/rules/coding.md").exists()


@pytest.mark.parametrize("failure", [SkillSyncConflictError, SkillSyncBusyError, OSError])
@pytest.mark.parametrize("edited", ["rules/coding.md", "skills/standard/SKILL.md"])
def test_a_pass_that_stops_never_undoes_what_the_user_saved_meanwhile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: type[Exception], edited: str
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    rule = _projection("coding", "rule", "A rule")
    _patch_fetch(monkeypatch, [_projection("standard", "skill", "Version one"), rule])
    _run(home, tmp_path / "data")
    _patch_fetch(
        monkeypatch,
        [
            _projection("standard", "skill", "Version two", version=2),
            _projection("coding", "rule", "A newer rule", version=2),
        ],
    )

    def stop(*_args: object, **_kwargs: object) -> None:
        (home / ".claude" / edited).write_text("what I just saved\n", encoding="utf-8")
        raise failure("injected")

    monkeypatch.setattr(skills_bridge, "apply_definition_sync", stop)
    _run(home, tmp_path / "data")
    assert (home / ".claude" / edited).read_text(encoding="utf-8") == "what I just saved\n"


@pytest.mark.parametrize("failure", [SkillSyncConflictError, SkillSyncBusyError, OSError])
def test_a_refused_pass_never_undoes_the_one_that_won(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: type[Exception]
) -> None:
    home = tmp_path / "home"
    home.mkdir()

    def library(version: int) -> list[LibraryContextItem]:
        return [
            _projection("standard", "skill", f"Skill v{version}", version=version),
            _projection("coding", "rule", f"Rule v{version}", version=version),
        ]

    _patch_fetch(monkeypatch, library(1))
    _run(home, tmp_path / "data")
    apply = skills_bridge.apply_definition_sync
    _patch_fetch(monkeypatch, library(2))

    def lose(*_args: object, **_kwargs: object) -> None:
        skills, definitions = skills_bridge.plan_library_sync(home, library(3))
        skills_bridge.apply_skill_sync(skills)
        apply(definitions)
        raise failure("injected")

    monkeypatch.setattr(skills_bridge, "apply_definition_sync", lose)
    _run(home, tmp_path / "data")
    for path in (".claude/skills/standard/SKILL.md", ".claude/rules/coding.md"):
        assert "v3" in (home / path).read_text(encoding="utf-8")
    skills, definitions = skills_bridge.plan_library_sync(home, library(3))
    assert not skills.needs_apply and not definitions.needs_apply


def _snapshot(root: Path) -> dict[str, tuple[bytes, int]]:
    return {
        str(path.relative_to(root)): (path.read_bytes(), path.stat().st_mtime_ns)
        for path in root.rglob("*")
        if path.is_file()
    }


def test_auto_sync_projects_skills_rules_and_agents(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(
        monkeypatch,
        [
            _projection("studio-git-flow", "skill", "Skill body"),
            _projection("coding-standard", "rule", "Rule body"),
            _projection("studio-tester", "agent_definition", "Agent body"),
        ],
    )

    _run(home, tmp_path / "data")

    assert (home / ".agents" / "skills" / "studio-git-flow" / "SKILL.md").is_file()
    assert (home / ".claude" / "skills" / "studio-git-flow" / "SKILL.md").is_file()
    assert (home / ".agents" / "rules" / "coding-standard.md").is_file()
    assert (home / ".claude" / "rules" / "coding-standard.md").is_file()
    assert (home / ".agents" / "definitions" / "studio-tester.md").is_file()
    assert (home / ".claude" / "agents" / "studio-tester.md").is_file()
    assert "Rule body" in (home / ".claude" / "rules" / "coding-standard.md").read_text(
        encoding="utf-8"
    )
    status = skills_bridge._load_status(tmp_path / "data")
    assert status is not None
    assert status.state.value == "updated"
    assert status.conflicts == []


def test_auto_sync_includes_user_skills_and_excludes_project_skills(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(
        monkeypatch,
        [
            _projection("personal", "skill", "Personal skill", scope="user"),
            _projection("project-only", "skill", "Project skill", scope="project"),
        ],
    )

    _run(home, tmp_path / "data")

    for harness in ("agents", "claude"):
        assert "Personal skill" in (
            home / f".{harness}" / "skills" / "personal" / "SKILL.md"
        ).read_text(encoding="utf-8")
        assert not (home / f".{harness}" / "skills" / "project-only").exists()


def test_applied_merge_choices_are_journaled_and_restorable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    data_root = tmp_path / "data"
    path = home / ".claude" / "rules" / "shared.md"
    _patch_fetch(monkeypatch, [_projection("shared", "rule", "My override", scope="user")])
    _run(home, data_root)
    _patch_fetch(
        monkeypatch, [_projection("shared", "rule", "Merged text", scope="user", version=2)]
    )
    _run(home, data_root)
    merged = path.read_text(encoding="utf-8")
    assert "Merged text" in merged
    _patch_fetch(monkeypatch, [_projection("shared", "rule", "Common text", version=3)])
    _run(home, data_root)
    assert "Common text" in path.read_text(encoding="utf-8")

    restore_projection_backup(home)
    assert path.read_text(encoding="utf-8") == merged
    restore_projection_backup(home)
    assert "My override" in path.read_text(encoding="utf-8")


def test_local_conflict_skips_only_its_target_and_stays_visible(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    edited = home / ".claude" / "rules" / "coding-standard.md"
    edited.parent.mkdir(parents=True)
    edited.write_text("hand edited\n", encoding="utf-8")
    _patch_fetch(
        monkeypatch,
        [
            _projection("studio-git-flow", "skill", "Skill body"),
            _projection("coding-standard", "rule", "Rule body"),
        ],
    )

    _run(home, tmp_path / "data")

    assert edited.read_text(encoding="utf-8") == "hand edited\n"
    assert (home / ".agents" / "skills" / "studio-git-flow" / "SKILL.md").is_file()
    assert not (home / ".agents" / "rules" / "coding-standard.md").exists()
    status = skills_bridge._load_status(tmp_path / "data")
    assert status is not None
    assert status.state.value == "conflicts"
    assert ".claude/rules/coding-standard.md" in status.conflicts


def test_two_syncs_write_nothing_the_second_time(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(
        monkeypatch,
        [
            _projection("studio-git-flow", "skill", "Skill body"),
            _projection("coding-standard", "rule", "Rule body"),
            _projection("studio-tester", "agent_definition", "Agent body"),
        ],
    )

    _run(home, tmp_path / "data")
    after_first = _snapshot(home)
    _run(home, tmp_path / "data")

    assert _snapshot(home) == after_first
    manifest = json.loads(
        (home / ".studio-os" / "library-definitions-manifest.json").read_text(encoding="utf-8")
    )
    assert [row["kind"] for row in manifest["items"]] == ["agent", "rule"]


_OWNER = uuid4()


@dataclass
class _Resource:
    id: UUID
    stable_key: str
    kind: str
    scope: str = "studio"
    status: str = "active"
    active_version: int = 1
    project_id: UUID | None = None
    owner_user_id: UUID = _OWNER


@dataclass
class _Version:
    resource_id: UUID
    version: int
    title: str
    content: dict[str, object]
    description: str | None = None


class _ReadOnlyApi:
    def __init__(self, resources: list[_Resource], versions: list[_Version]) -> None:
        self.resources = resources
        self.versions = versions
        self.calls: list[str] = []

    async def get_own_machine(self) -> Any:
        return SimpleNamespace(owner_user_id=_OWNER)

    async def list_library_resources(
        self, *, kind: str | None = None, limit: int = 100
    ) -> list[_Resource]:
        self.calls.append("list_library_resources")
        return [row for row in self.resources if kind is None or row.kind == kind][:limit]

    async def list_library_locks(self, *, project_id: UUID | None) -> list[Any]:
        self.calls.append("list_library_locks")
        return []

    async def list_library_versions(self, resource_id: UUID) -> list[_Version]:
        self.calls.append("list_library_versions")
        return [row for row in self.versions if row.resource_id == resource_id]

    async def batch_library_versions(self, refs: list[tuple[UUID, int]]) -> Any:
        self.calls.append("batch_library_versions")
        return SimpleNamespace(
            items=[
                SimpleNamespace(
                    resource_id=r,
                    version=v,
                    detail=next(
                        (x for x in self.versions if x.resource_id == r and x.version == v), None
                    ),
                )
                for r, v in refs
            ]
        )


def test_fetch_only_reads_the_library_never_publishes() -> None:
    resources = [
        _Resource(uuid4(), "studio-git-flow", "skill"),
        _Resource(uuid4(), "coding-standard", "rule"),
        _Resource(uuid4(), "studio-tester", "agent_definition"),
    ]
    versions = [
        _Version(
            resource.id,
            1,
            resource.stable_key,
            {
                "content_schema": f"studio.library.{resource.kind}/v1",
                "text": f"body of {resource.stable_key}",
            }
            if resource.kind != "agent_definition"
            else {
                "content_schema": "studio.library.agent_definition/v1",
                "summary": f"summary of {resource.stable_key}",
            },
        )
        for resource in resources
    ]
    api = _ReadOnlyApi(resources, versions)

    result = asyncio.run(skills_bridge.fetch_library_projections(api, None))

    assert {item.library_kind for item in result} == {"skill", "rule", "agent_definition"}
    assert set(api.calls) == {"list_library_resources", "batch_library_versions"}
    assert not any(
        word in call
        for call in api.calls
        for word in ("create", "publish", "update", "activate", "post")
    )


def test_definition_plan_conflicts_when_target_becomes_unreadable(tmp_path: Path) -> None:
    home = tmp_path / "home"
    projection = _projection("coding-standard", "rule", "Rule body")
    rendered = skills_bridge.render_definition(projection)
    target = home / ".claude" / "rules" / "coding-standard.md"
    target.parent.mkdir(parents=True)
    target.write_text(rendered, encoding="utf-8")
    plan = skills_bridge.plan_definition_sync(home, [projection])
    target.write_bytes(bytes([0xFF, 0xFE]))

    with pytest.raises(SkillSyncConflictError):
        skills_bridge.apply_definition_sync(plan)


def test_auto_sync_rolls_back_skills_when_definitions_fail(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(
        monkeypatch,
        [
            _projection("studio-git-flow", "skill", "Skill body"),
            _projection("coding-standard", "rule", "Rule body"),
        ],
    )

    def fail(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(skills_bridge, "apply_definition_sync", fail)
    _run(home, tmp_path / "data")

    assert not (home / ".agents" / "skills" / "studio-git-flow" / "SKILL.md").exists()
    assert not (home / ".claude" / "skills" / "studio-git-flow" / "SKILL.md").exists()
    assert not (home / ".agents" / "rules" / "coding-standard.md").exists()
    status = skills_bridge._load_status(tmp_path / "data")
    assert status is not None
    assert status.state.value == "not_synced"


def test_the_report_tells_the_server_what_this_workstation_did(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, data_root = tmp_path / "home", tmp_path / "data"
    edited = home / ".claude" / "rules" / "coding-standard.md"
    edited.parent.mkdir(parents=True)
    edited.write_text("hand edited\n", encoding="utf-8")
    _patch_fetch(
        monkeypatch,
        [_projection("good", "skill", "Body"), _projection("coding-standard", "rule", "Rule")],
    )
    runner = _run(home, data_root)
    report = runner.report
    assert report is not None
    assert (report.state, report.conflicts) == ("done", ["rule:coding-standard"])
    assert (report.hooks, report.to_approve, report.invalid) == ("unmanaged", [], [])
    assert str(tmp_path) not in report.model_dump_json()

    def unreachable(*_: object) -> None:
        raise skills_bridge._error(
            LocalErrorCode.INTERNAL_ERROR, "offline", ComponentId.DAEMON, retryable=True
        )

    # Offline proves nothing newer: the previous pass stays the last one known.
    monkeypatch.setattr(skills_bridge, "_fetch_projections", unreachable)
    runner._run()
    assert runner.report == report

    def broken(*_: object) -> None:
        raise ValueError("broken")

    monkeypatch.setattr(skills_bridge, "_fetch_projections", broken)
    runner._run()
    assert runner.report is not None and runner.report.state == "failed"
    runner._save_disabled()
    assert runner.report.state == "disabled"


def test_an_unreadable_hook_file_does_not_hide_the_other_kinds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(monkeypatch, [_projection("coding", "rule", "A rule")])
    monkeypatch.setattr(skills_bridge, "manages_hooks", lambda _home: True)

    def unreadable(*_: object) -> None:
        raise skills_bridge.HookSyncError("settings.json is not JSON")

    monkeypatch.setattr(skills_bridge, "_fetch_hooks", unreadable)
    report = _run(home, tmp_path / "data").report
    assert report is not None
    assert (report.state, report.hooks) == ("done", "failed")
