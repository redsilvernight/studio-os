from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from studio_client import cli
from studio_client.context.library import LibraryContextItem
from studio_client.daemon.skills_bridge import revert_override
from studio_client.skill_sync import (
    SkillSyncConflictError,
    SkillSyncError,
    apply_skill_sync,
    diff_skill_plan,
    fetch_skill_projections,
    plan_skill_sync,
    render_skill,
    split_opencode_section,
)

_OWNER = uuid4()


@dataclass
class _Resource:
    id: UUID
    stable_key: str
    scope: str
    project_id: UUID | None = None
    kind: str = "skill"
    status: str = "active"
    active_version: int = 1
    version: int = 1
    owner_user_id: UUID = _OWNER


@dataclass
class _Version:
    resource_id: UUID
    version: int
    title: str
    text: str
    description: str | None = None
    kind: str = "skill"

    @property
    def content(self) -> dict[str, str]:
        return {
            "content_schema": f"studio.library.{self.kind}/v1",
            "text": self.text,
        }


class _FakeApi:
    def __init__(self, resources: list[_Resource], versions: list[_Version]) -> None:
        self.resources = resources
        self.versions = versions
        self.calls: list[tuple[str, Any]] = []

    async def get_own_machine(self) -> Any:
        return SimpleNamespace(owner_user_id=_OWNER)

    async def list_library_resources(
        self, *, kind: str | None = None, limit: int
    ) -> list[_Resource]:
        self.calls.append(("resources", limit))
        return [row for row in self.resources if kind is None or row.kind == kind][:limit]

    async def deprecate_library_resource(
        self, resource_id: UUID, deprecate_in: Any, *, idempotency_key: str
    ) -> None:
        self.calls.append(("deprecate", deprecate_in.expected_resource_version))
        for row in self.resources:
            if row.id == resource_id:
                row.status = "deprecated"

    async def list_library_locks(self, *, project_id: UUID | None) -> list[Any]:
        self.calls.append(("locks", project_id))
        return []

    async def list_library_versions(self, resource_id: UUID) -> list[_Version]:
        self.calls.append(("versions", resource_id))
        return [row for row in self.versions if row.resource_id == resource_id]

    async def batch_library_versions(self, refs: list[tuple[UUID, int]]) -> Any:
        self.calls.append(("batch", len(refs)))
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


def _projection(
    stable_key: str = "studio-git-flow",
    *,
    text: str = "# Git flow\n\nUse task branches.",
    scope: str = "studio",
    deprecated: bool = False,
    description: str | None = None,
) -> LibraryContextItem:
    return LibraryContextItem(
        library_kind="skill",
        stable_key=stable_key,
        version=3,
        version_origin="active",
        scope=scope,
        title="Studio Git Flow",
        text=text,
        content_schema="studio.library.skill/v1",
        deprecated=deprecated,
        description=description,
    )


def _target(home: Path, harness: str, key: str = "studio-git-flow") -> Path:
    return home / f".{harness}" / "skills" / key / "SKILL.md"


@pytest.mark.asyncio
async def test_fetch_uses_effective_selection_and_keeps_only_global_scopes() -> None:
    project_id = uuid4()
    retained = _Resource(uuid4(), "retained", "studio")
    shadowed = _Resource(uuid4(), "shadowed", "studio")
    project_override = _Resource(uuid4(), "shadowed", "project", project_id)
    project_only = _Resource(uuid4(), "project-only", "project", project_id)
    user_override = _Resource(uuid4(), "retained", "user")
    user_only = _Resource(uuid4(), "user-only", "user")
    resources = [project_only, shadowed, retained, project_override, user_override, user_only]
    versions = [
        _Version(resource.id, 1, resource.stable_key, f"body:{resource.scope}")
        for resource in resources
    ]
    api = _FakeApi(resources, versions)

    result = await fetch_skill_projections(api, project_id, limit=12)

    assert [(item.stable_key, item.scope) for item in result] == [
        ("retained", "user"),
        ("user-only", "user"),
    ]
    assert all(item.text == "body:user" for item in result)
    assert api.calls[0] == ("resources", 12)
    assert ("locks", project_id) in api.calls


@pytest.mark.asyncio
async def test_global_fetch_never_applies_project_locks() -> None:
    resource = _Resource(uuid4(), "studio-git-flow", "studio")
    api = _FakeApi([resource], [_Version(resource.id, 1, resource.stable_key, "body")])

    result = await fetch_skill_projections(api, None)

    assert [item.stable_key for item in result] == ["studio-git-flow"]
    assert not any(call[0] == "locks" for call in api.calls)


def test_render_has_compatible_frontmatter_and_provenance() -> None:
    rendered = render_skill(_projection(text="Body with CRLF.\r\n"))

    assert rendered.startswith(
        '---\nname: "studio-git-flow"\ndescription: "Studio Git Flow"\n---\n'
    )
    assert "version=3; version_origin=active; scope=studio" in rendered
    assert rendered.endswith("Body with CRLF.\n")
    assert "\r" not in rendered


def test_render_emits_disable_model_invocation_only_when_set() -> None:
    plain = _projection()
    assert plain.disable_model_invocation is False
    assert "disable-model-invocation" not in render_skill(plain)

    flagged = LibraryContextItem(
        library_kind="skill",
        stable_key="alembic-migration",
        version=3,
        version_origin="active",
        scope="studio",
        title="Alembic Migration",
        text="Body.",
        content_schema="studio.library.skill/v2",
        description="Migrations.",
        disable_model_invocation=True,
    )
    rendered = render_skill(flagged)
    assert "\ndisable-model-invocation: true\n---\n" in rendered


@pytest.mark.parametrize("description", [None, "", " \t\r\n "])
def test_render_falls_back_to_title_for_empty_description(description: str | None) -> None:
    rendered = render_skill(_projection(description=description))

    assert 'description: "Studio Git Flow"\n' in rendered


def test_render_uses_definition_description_with_yaml_safe_escaping() -> None:
    rendered = render_skill(
        _projection(description=' Utiliser /next : "tâche".\r\n Déclencheurs : /next hotfix. ')
    )
    frontmatter = rendered.split("---", 2)[1]
    description_line = frontmatter.splitlines()[2]

    assert json.loads(description_line.removeprefix("description: ")) == (
        'Utiliser /next : "tâche". Déclencheurs : /next hotfix.'
    )


@pytest.mark.asyncio
async def test_fetch_preserves_version_description_for_skill_rendering() -> None:
    resource = _Resource(uuid4(), "next", "studio")
    description = "Mener une tâche de bout en bout. Déclencheur : /next."
    api = _FakeApi([resource], [_Version(resource.id, 1, "Next", "body", description)])

    (projection,) = await fetch_skill_projections(api, None)

    assert projection.description == description
    assert f"description: {json.dumps(description, ensure_ascii=False)}\n" in render_skill(
        projection
    )


def test_plan_distinguishes_current_missing_and_drifted(tmp_path: Path) -> None:
    first = _projection()
    second = _projection("release-skill", text="Release safely.")
    _target(tmp_path, "agents").parent.mkdir(parents=True)
    _target(tmp_path, "agents").write_text(render_skill(first), encoding="utf-8")
    _target(tmp_path, "claude").parent.mkdir(parents=True)
    _target(tmp_path, "claude").write_text("local edits\n", encoding="utf-8")

    plan = plan_skill_sync(tmp_path, [second, first])

    assert [entry.projection.stable_key for entry in plan.entries] == [
        "release-skill",
        "studio-git-flow",
    ]
    assert [target.harness for target in plan.current] == ["agents"]
    assert [target.harness for target in plan.drifted] == ["claude"]
    assert len(plan.missing) == 2


def test_partial_sync_keeps_unselected_manifest_and_retired_copies(tmp_path: Path) -> None:
    old = [_projection(key, text="old") for key in ("delegate", "graphify", "studio-old")]
    apply_skill_sync(plan_skill_sync(tmp_path, old))
    before = json.loads((tmp_path / ".studio-os" / "library-skills-manifest.json").read_text())
    plan = plan_skill_sync(
        tmp_path,
        [
            _projection("delegate", text="new"),
            _projection("graphify", text="new"),
            _projection("studio-old", deprecated=True),
        ],
    )
    result = apply_skill_sync(plan, selected_keys={"delegate"})
    assert all("delegate" in str(path) for path in result.written)
    assert result.removed == ()
    assert (tmp_path / ".agents" / "skills" / "studio-old" / "SKILL.md").is_file()
    after = json.loads(result.manifest_path.read_text())
    assert [row for row in after["skills"] if row["stable_key"] != "delegate"] == [
        row for row in before["skills"] if row["stable_key"] != "delegate"
    ]
    assert plan_skill_sync(tmp_path, [_projection("graphify", text="new")]).outdated


def test_apply_skips_drift_without_overwrite_and_applies_others(tmp_path: Path) -> None:
    agents = _target(tmp_path, "agents")
    agents.parent.mkdir(parents=True)
    agents.write_text("keep me\n", encoding="utf-8")
    plan = plan_skill_sync(tmp_path, [_projection(), _projection("delegate")])

    result = apply_skill_sync(plan)

    assert agents.read_text(encoding="utf-8") == "keep me\n"
    assert result.conflicts == (agents,)
    # Both names of one file: writing only the other one would make two versions.
    assert not _target(tmp_path, "claude").exists()
    assert _target(tmp_path, "claude", "delegate").is_file()
    rows = json.loads(plan.manifest_path.read_text(encoding="utf-8"))["skills"]
    assert [row["stable_key"] for row in rows] == ["delegate"]


def test_apply_overwrite_backs_up_both_harnesses_and_writes_manifest(
    tmp_path: Path,
) -> None:
    agents = _target(tmp_path, "agents")
    claude = _target(tmp_path, "claude")
    for path, content in ((agents, "agents local\n"), (claude, "claude local\n")):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    projection = _projection()
    plan = plan_skill_sync(tmp_path, [projection])

    result = apply_skill_sync(plan, overwrite=True)

    desired = render_skill(projection)
    assert agents.read_text(encoding="utf-8") == desired
    assert claude.read_text(encoding="utf-8") == desired
    assert len(result.backups) == 2
    backup_root = result.backups[0].parents[1]
    assert (backup_root / "studio-git-flow" / "SKILL.md").read_text(
        encoding="utf-8"
    ) == "agents local\n"
    assert (backup_root / "studio-git-flow" / "claude" / "SKILL.md").read_text(
        encoding="utf-8"
    ) == "claude local\n"
    manifest = json.loads(result.manifest_path.read_text(encoding="utf-8"))
    assert os.path.samefile(agents, claude)
    assert manifest == {
        "placement": {".claude/skills/studio-git-flow/SKILL.md": "link"},
        "schema_version": 1,
        "skills": [
            {
                "scope": "studio",
                "sha256": plan.entries[0].sha256,
                "stable_key": "studio-git-flow",
                "version": 3,
                "version_origin": "active",
            }
        ],
    }


def test_managed_outdated_skill_updates_without_overwrite(tmp_path: Path) -> None:
    initial = _projection(text="version 2")
    apply_skill_sync(plan_skill_sync(tmp_path, [initial]))

    updated = _projection(text="version 3")
    plan = plan_skill_sync(tmp_path, [updated])

    assert len(plan.outdated) == 2
    assert not plan.locally_modified
    result = apply_skill_sync(plan)
    assert len(result.written) == 2
    assert not result.backups


@pytest.mark.parametrize(
    "stable_key",
    [
        "../escape",
        "nested/escape",
        r"nested\escape",
        "..",
        "skill..backup",
        "con",
        "nul.txt",
        "trailing.",
    ],
)
def test_traversal_and_ambiguous_stable_keys_are_rejected(
    tmp_path: Path,
    stable_key: str,
) -> None:
    with pytest.raises(SkillSyncError, match="unsafe skill stable_key"):
        plan_skill_sync(tmp_path, [_projection(stable_key)])


def test_non_global_projection_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(SkillSyncError, match="non-global"):
        plan_skill_sync(tmp_path, [_projection(scope="project")])


def test_user_projection_preview_and_local_edits_are_protected(tmp_path: Path) -> None:
    projection = _projection(scope="user", text="Personal adaptation")
    plan = plan_skill_sync(tmp_path, [projection], include_opencode=True)

    assert "Personal adaptation" in diff_skill_plan(plan)
    assert not plan.manifest_path.exists()
    apply_skill_sync(plan)
    for target in plan.entries[0].all_targets:
        assert "scope=user" in target.path.read_text(encoding="utf-8")

    edited = _target(tmp_path, "claude")
    edited.write_text("Local edit\n", encoding="utf-8")
    updated = plan_skill_sync(
        tmp_path, [_projection(scope="user", text="Updated adaptation")], include_opencode=True
    )
    result = apply_skill_sync(updated)
    assert edited in result.conflicts
    assert edited.read_text(encoding="utf-8") == "Local edit\n"
    assert _target(tmp_path, "agents").read_text(encoding="utf-8") == "Local edit\n"
    assert "Updated adaptation" in _opencode(tmp_path).read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_two_users_project_only_their_visible_effective_skills(tmp_path: Path) -> None:
    base = _Resource(uuid4(), "shared", "studio")
    for username in ("alice", "bob"):
        personal = _Resource(uuid4(), "shared", "user")
        api = _FakeApi(
            [base, personal],
            [
                _Version(base.id, 1, "Shared", "Common base"),
                _Version(personal.id, 1, "Personal", f"Private {username}"),
            ],
        )
        projections = await fetch_skill_projections(api, None)
        plan = plan_skill_sync(tmp_path / username, projections, include_opencode=True)
        apply_skill_sync(plan)
        for target in plan.entries[0].all_targets:
            text = target.path.read_text(encoding="utf-8")
            assert f"Private {username}" in text
            assert ("Private bob" if username == "alice" else "Private alice") not in text


def test_diff_is_deterministic_for_missing_and_drifted_targets(tmp_path: Path) -> None:
    claude = _target(tmp_path, "claude")
    claude.parent.mkdir(parents=True)
    claude.write_text("old\n", encoding="utf-8")
    plan = plan_skill_sync(tmp_path, [_projection(text="new")])

    first = diff_skill_plan(plan)
    second = diff_skill_plan(plan)

    assert first == second
    assert "--- /dev/null" in first
    assert "--- .claude/skills/studio-git-flow/SKILL.md" in first
    assert "+new\n" in first
    assert "-old\n" in first


def test_diff_lists_identical_copies_once(tmp_path: Path) -> None:
    for harness in ("agents", "claude"):
        path = _target(tmp_path, harness)
        path.parent.mkdir(parents=True)
        path.write_text("old\n", encoding="utf-8")

    diff = diff_skill_plan(plan_skill_sync(tmp_path, [_projection()]))

    assert diff.count("@@") == 2


def test_apply_rejects_a_target_changed_after_planning(tmp_path: Path) -> None:
    plan = plan_skill_sync(tmp_path, [_projection()])
    agents = _target(tmp_path, "agents")
    agents.parent.mkdir(parents=True)
    agents.write_text("appeared later\n", encoding="utf-8")

    with pytest.raises(SkillSyncConflictError, match="changed since planning"):
        apply_skill_sync(plan)


def test_apply_never_deletes_unmanaged_skills(tmp_path: Path) -> None:
    unmanaged = _target(tmp_path, "agents", "unmanaged")
    unmanaged.parent.mkdir(parents=True)
    unmanaged.write_text("keep\n", encoding="utf-8")

    apply_skill_sync(plan_skill_sync(tmp_path, [_projection()]))

    assert unmanaged.read_text(encoding="utf-8") == "keep\n"


def test_deprecated_skill_is_never_projected(tmp_path: Path) -> None:
    plan = plan_skill_sync(
        tmp_path,
        [_projection(), _projection("studio-old", deprecated=True)],
        include_opencode=True,
    )

    assert [entry.projection.stable_key for entry in plan.entries] == ["studio-git-flow"]
    assert plan.retired == ()
    apply_skill_sync(plan)
    assert not _target(tmp_path, "agents", "studio-old").exists()
    assert not _target(tmp_path, "claude", "studio-old").exists()
    assert not _opencode(tmp_path, "studio-old").exists()
    assert "studio-old" not in plan.manifest_text


def test_deprecated_managed_copies_are_removed_but_local_edits_kept(tmp_path: Path) -> None:
    apply_skill_sync(plan_skill_sync(tmp_path, [_projection("studio-old")], include_opencode=True))
    edited = _target(tmp_path, "claude", "studio-old")
    edited.unlink()  # an editor that replaces the file breaks the link
    edited.write_text("local notes\n", encoding="utf-8")

    plan = plan_skill_sync(
        tmp_path, [_projection("studio-old", deprecated=True)], include_opencode=True
    )
    assert [target.path for target in plan.locally_modified] == [edited]
    result = apply_skill_sync(plan, overwrite=True)
    assert result.conflicts == (edited,)

    assert set(result.removed) == {
        _target(tmp_path, "agents", "studio-old"),
        _opencode(tmp_path, "studio-old"),
    }
    assert not _target(tmp_path, "agents", "studio-old").parent.exists()
    assert not _opencode(tmp_path, "studio-old").exists()
    assert edited.read_text(encoding="utf-8") == "local notes\n"
    # Still known, so the conflict stays visible at the next pass; nothing left to do.
    assert "studio-old" in result.manifest_path.read_text(encoding="utf-8")
    again = plan_skill_sync(
        tmp_path, [_projection("studio-old", deprecated=True)], include_opencode=True
    )
    assert again.locally_modified == again.retired and not again.needs_apply


def test_cli_check_is_read_only_and_nonzero_when_projection_is_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(cli, "_load_config", lambda: object())
    monkeypatch.setattr(cli, "_run", lambda _config, _action: (_projection(),))

    with pytest.raises(SystemExit, match="1"):
        cli.main(["skills", "check", "--home", str(tmp_path), "--json"])

    payload = json.loads(capsys.readouterr().out)
    assert payload["failures"] == 3
    assert not (tmp_path / ".config").exists()
    assert not (tmp_path / ".agents").exists()
    assert not (tmp_path / ".claude").exists()


def test_cli_sync_overwrite_backs_up_existing_skill(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    existing = _target(tmp_path, "agents")
    existing.parent.mkdir(parents=True)
    existing.write_text("legacy\n", encoding="utf-8")
    monkeypatch.setattr(cli, "_load_config", lambda: object())
    monkeypatch.setattr(cli, "_run", lambda _config, _action: (_projection(),))

    cli.main(["skills", "sync", "--home", str(tmp_path), "--overwrite", "--json"])

    payload = json.loads(capsys.readouterr().out)
    assert len(payload["written"]) == 3
    assert len(payload["backups"]) == 1
    assert existing.read_text(encoding="utf-8") == render_skill(_projection())


def _opencode(home: Path, key: str = "studio-git-flow") -> Path:
    return home / ".config" / "opencode" / "skills" / key / "SKILL.md"


_ADDENDUM = "## Spécificités OpenCode\n\nUtiliser l'outil `task` pour déléguer.\n"


def test_opencode_target_is_opt_in_and_reports_missing(tmp_path: Path) -> None:
    assert plan_skill_sync(tmp_path, [_projection()]).entries[0].opencode is None

    plan = plan_skill_sync(tmp_path, [_projection()], include_opencode=True)

    target = plan.entries[0].opencode
    assert target is not None
    assert target.harness == "opencode"
    assert target.path == _opencode(tmp_path)
    assert target.state == "missing"
    assert len(plan.missing) == 3


def test_opencode_stale_copy_is_updated_preserving_addendum(tmp_path: Path) -> None:
    old = _projection(text="old body")
    apply_skill_sync(plan_skill_sync(tmp_path, [old], include_opencode=True))
    path = _opencode(tmp_path)
    path.write_text(path.read_text(encoding="utf-8") + "\n" + _ADDENDUM, encoding="utf-8")

    new = _projection(text="new body")
    plan = plan_skill_sync(tmp_path, [new], include_opencode=True)
    assert [t.harness for t in plan.outdated] == ["agents", "claude", "opencode"]
    result = apply_skill_sync(plan)

    text = path.read_text(encoding="utf-8")
    assert not result.backups
    assert "new body" in text
    assert "old body" not in text
    assert text.endswith("\n\n" + _ADDENDUM)
    assert text == render_skill(new) + "\n" + _ADDENDUM
    again = plan_skill_sync(tmp_path, [new], include_opencode=True)
    assert not again.missing and not again.drifted


def test_opencode_addendum_edit_alone_is_not_drift(tmp_path: Path) -> None:
    projection = _projection()
    apply_skill_sync(plan_skill_sync(tmp_path, [projection], include_opencode=True))
    path = _opencode(tmp_path)
    path.write_text(path.read_text(encoding="utf-8") + "\n" + _ADDENDUM, encoding="utf-8")

    plan = plan_skill_sync(tmp_path, [projection], include_opencode=True)

    assert plan.entries[0].opencode is not None
    assert plan.entries[0].opencode.state == "current"


def test_opencode_locally_modified_is_skipped_without_overwrite(tmp_path: Path) -> None:
    path = _opencode(tmp_path)
    path.parent.mkdir(parents=True)
    path.write_text("hand written\n\n" + _ADDENDUM, encoding="utf-8")
    plan = plan_skill_sync(tmp_path, [_projection()], include_opencode=True)
    assert [t.harness for t in plan.locally_modified] == ["opencode"]

    result = apply_skill_sync(plan)
    assert path.read_text(encoding="utf-8").startswith("hand written")
    assert result.conflicts == (path,)
    assert _target(tmp_path, "agents").is_file()

    plan = plan_skill_sync(tmp_path, [_projection()], include_opencode=True)
    result = apply_skill_sync(plan, overwrite=True)

    assert len(result.backups) == 1
    assert result.backups[0].parent.name == "opencode"
    assert result.backups[0].read_text(encoding="utf-8").startswith("hand written")
    assert path.read_text(encoding="utf-8") == render_skill(_projection()) + "\n" + _ADDENDUM


def test_opencode_manifest_is_backward_compatible(tmp_path: Path) -> None:
    plain = plan_skill_sync(tmp_path, [_projection()])
    assert "target_sha256" not in plain.manifest_text

    plan = plan_skill_sync(tmp_path, [_projection()], include_opencode=True)
    row = json.loads(plan.manifest_text)["skills"][0]
    assert row["sha256"] == plan.entries[0].sha256
    assert row["target_sha256"] == {"opencode": plan.entries[0].sha256}


def test_opencode_ignores_unlisted_folders_and_diff_names_target(tmp_path: Path) -> None:
    stray = _opencode(tmp_path, "local-delegation")
    stray.parent.mkdir(parents=True)
    stray.write_text("no marker\n", encoding="utf-8")

    plan = plan_skill_sync(tmp_path, [_projection()], include_opencode=True)
    apply_skill_sync(plan)

    assert stray.read_text(encoding="utf-8") == "no marker\n"
    assert "+++ .config/opencode/skills/studio-git-flow/SKILL.md" in diff_skill_plan(plan)


def test_split_opencode_section_roundtrip() -> None:
    base, addendum = split_opencode_section("body\n\n" + _ADDENDUM)
    assert base == "body\n"
    assert addendum == _ADDENDUM
    assert split_opencode_section("body\n") == ("body\n", None)


def _override_api(kind: str = "skill") -> tuple[_FakeApi, _Resource]:
    common = _Resource(uuid4(), "studio-git-flow", "studio", kind=kind)
    mine = _Resource(uuid4(), "studio-git-flow", "user", kind=kind, version=4)
    versions = [
        _Version(common.id, 1, "Studio Git Flow", "common body", kind=kind),
        _Version(mine.id, 1, "Studio Git Flow", "my body", kind=kind),
    ]
    return _FakeApi([common, mine], versions), mine


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "relative"),
    [
        ("skill", ".agents/skills/studio-git-flow/SKILL.md"),
        ("rule", ".agents/rules/studio-git-flow.md"),
    ],
)
async def test_revert_override_projects_common_and_is_restorable(
    tmp_path: Path, kind: str, relative: str
) -> None:
    from studio_client.daemon.skills_bridge import (
        apply_definition_sync,
        fetch_library_projections,
        plan_library_sync,
    )
    from studio_client.projection_backups import restore_projection_backup

    api, mine = _override_api(kind)
    projections = await fetch_library_projections(api, None)
    skill_plan, definition_plan = plan_library_sync(tmp_path, projections)
    apply_skill_sync(skill_plan)
    apply_definition_sync(definition_plan)
    target = tmp_path / relative
    assert "my body" in target.read_text(encoding="utf-8")

    await revert_override(api, tmp_path, kind, "studio-git-flow", include_opencode=False)

    assert ("deprecate", 4) in api.calls
    assert mine.status == "deprecated"
    assert "common body" in target.read_text(encoding="utf-8")
    restore_projection_backup(tmp_path)
    assert "my body" in target.read_text(encoding="utf-8")


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["server", "edited"])
async def test_revert_override_loses_no_text_when_it_stops(tmp_path: Path, failure: str) -> None:
    from studio_client.daemon.skills_bridge import fetch_library_projections, plan_library_sync

    api, mine = _override_api()
    skill_plan, _ = plan_library_sync(tmp_path, await fetch_library_projections(api, None))
    apply_skill_sync(skill_plan)
    target = tmp_path / ".agents/skills/studio-git-flow/SKILL.md"
    before = target.read_text(encoding="utf-8")
    written: list[str] = []

    async def refused(*_: Any, **__: Any) -> None:
        written.append(target.read_text(encoding="utf-8"))
        raise RuntimeError("server unreachable")

    api.deprecate_library_resource = refused  # type: ignore[method-assign]
    seen = {target: "another content"} if failure == "edited" else None
    with pytest.raises(Exception, match="server unreachable|changed since preview"):
        await revert_override(
            api, tmp_path, "skill", "studio-git-flow", include_opencode=False, seen=seen
        )

    assert target.read_text(encoding="utf-8") == before
    # The common version is on disk before the server drops the personal one.
    assert ["common body" in text for text in written] == ([True] if failure == "server" else [])
    assert mine.status != "deprecated"


@pytest.mark.asyncio
async def test_revert_override_refuses_without_override_or_common(tmp_path: Path) -> None:
    api, mine = _override_api()
    only_common = _FakeApi([r for r in api.resources if r is not mine], api.versions)
    with pytest.raises(SkillSyncError, match="no active user override"):
        await revert_override(only_common, tmp_path, "skill", "studio-git-flow")
    only_mine = _FakeApi([mine], api.versions)
    with pytest.raises(SkillSyncError, match="no common version"):
        await revert_override(only_mine, tmp_path, "skill", "studio-git-flow")
    assert not any(call[0] == "deprecate" for call in only_mine.calls + only_common.calls)


def test_platform_projection_is_global(tmp_path: Path) -> None:
    plan = plan_skill_sync(tmp_path, [_projection(scope="platform")])

    assert apply_skill_sync(plan).written
    assert "scope=platform" in _target(tmp_path, "claude").read_text(encoding="utf-8")
