"""P41 — the project layer of every followed checkout, worktrees included (DEC-0528)."""

from __future__ import annotations

import json
import subprocess
import uuid
from dataclasses import dataclass, field, replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from studio_client import linked_files, repo_projection
from studio_client.bootstrap import (
    apply_files,
    make_manifest,
    observe,
    plan_files,
    rollback,
    write_manifest,
)
from studio_client.config import ClientConfig
from studio_client.daemon import project_projections as pp
from studio_client.daemon import runtime
from studio_client.hook_sync import (
    HookProjection,
    HookSyncError,
    ProjectHooks,
    apply_hook_sync,
    plan_project_hooks,
)
from studio_client.projection_source import ProjectionBundle
from studio_client.tokens import MemoryTokenStore
from studio_contracts.library import HookContent
from studio_contracts.local.project_projections import ProjectProjectionsStatus

from tests.library_bundle import sample_bundle


def _git(repo: Path, *args: str) -> str:
    who = ("-c", "user.name=t", "-c", "user.email=t@example.test")
    done = subprocess.run(["git", *who, *args], cwd=repo, check=True, capture_output=True)
    return done.stdout.decode()


def _hook(key: str = "guard", body: str = "echo one\n", version: int = 1) -> HookProjection:
    content = HookContent.model_validate(
        {
            "content_schema": "studio.library.hook/v1",
            "event": "pre_tool",
            "matcher": "Bash",
            "scripts": [{"os": "any", "shell": "bash", "body": body}],
        }
    )
    return HookProjection(key, version, "active", "project", key, content)


@dataclass
class Machine:
    root: Path
    repo: Path
    bundle: ProjectionBundle = field(default_factory=sample_bundle)
    workspace: uuid.UUID = field(default_factory=uuid.uuid4)
    project: uuid.UUID = field(default_factory=uuid.uuid4)

    @property
    def home(self) -> Path:
        return self.root / "home"

    @property
    def data(self) -> Path:
        return self.root / "data"

    def targets(self) -> list[pp.RepoTarget]:
        plan = SimpleNamespace(repo_paths=[str(self.repo)])
        return pp.repo_targets(
            [SimpleNamespace(workspace_id=self.workspace, project_id=self.project, plan=plan)]
        )

    def sync(self, *, write: bool = True) -> bool:
        return pp.sync_projects(
            None,  # type: ignore[arg-type]
            None,  # type: ignore[arg-type]
            self.targets(),
            self.data,
            home=self.home,
            write=write,
        )

    def confirm(self) -> Any:
        return pp.apply_project_update(
            None,  # type: ignore[arg-type]
            None,  # type: ignore[arg-type]
            self.targets(),
            self.data,
            self.workspace,
            home=self.home,
        )

    def approve(self, key: str = "guard") -> None:
        plan, _ = plan_project_hooks(self.repo, self.bundle.hooks, home=self.home, consent=[key])
        apply_hook_sync(plan)

    def offer(self, *hooks: HookProjection) -> None:
        self.bundle = replace(self.bundle, hooks=ProjectHooks(hooks))

    def worktree(self, name: str) -> Path:
        path = self.root / name
        _git(self.repo, "worktree", "add", "-q", "-b", name, str(path))
        return path

    def states(self) -> dict[str, str]:
        updates = pp.project_projections_status(self.data).updates
        return {file.path: file.state for update in updates for file in update.files}

    def notices(self) -> str:
        updates = pp.project_projections_status(self.data).updates
        return "\n".join(notice for update in updates for notice in update.notices)


@pytest.fixture
def machine(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Machine:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-q")
    (repo / ".gitignore").write_text("node_modules/\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "init")
    found = Machine(tmp_path, repo)
    monkeypatch.setattr(pp, "_fetch_bundle", lambda *_: found.bundle)
    return found


RULE = ".agents/rules/testing.md"
SCRIPT = ".claude/studio-hooks/guard.sh"
SETTINGS = ".claude/settings.local.json"


def test_without_automatic_sync_the_update_is_only_announced(machine: Machine) -> None:
    machine.sync(write=False)

    assert _git(machine.repo, "status", "--porcelain") == ""
    assert not (machine.repo / ".agents").exists()
    assert set(machine.states().values()) == {"absent"}

    result = machine.confirm()

    assert RULE in result.written and RULE in result.ignored
    assert pp.project_projections_status(machine.data) == ProjectProjectionsStatus()


def test_every_worktree_is_written_and_git_sees_nothing(machine: Machine) -> None:
    settings = machine.repo / ".claude" / "settings.json"
    settings.parent.mkdir()
    settings.write_text('{"keep": true}\n', encoding="utf-8")
    _git(machine.repo, "add", "-A")
    _git(machine.repo, "commit", "-qm", "settings")
    machine.sync()
    heads = pp.checkout_heads(_watch(machine))
    other = machine.worktree("other")
    assert pp.checkout_heads(_watch(machine)) != heads

    assert machine.sync()

    for root in (machine.repo, other):
        assert (root / RULE).is_file() and (root / ".claude/rules/testing.md").is_file()
        assert _git(root, "status", "--porcelain") == ""
        assert (root / ".gitignore").read_text(encoding="utf-8") == "node_modules/\n"
        assert (root / ".claude/settings.json").read_text(encoding="utf-8") == '{"keep": true}\n'
        assert not (root / "AGENTS.md").exists()


def _watch(machine: Machine) -> list[Any]:
    return [SimpleNamespace(plan=SimpleNamespace(repo_paths=[str(machine.repo)]))]


def test_an_edited_file_waits_for_its_owner(machine: Machine) -> None:
    machine.sync()
    rule = machine.repo / RULE
    rule.write_text("à moi\n", encoding="utf-8")

    machine.sync()
    assert rule.read_text(encoding="utf-8") == "à moi\n"
    assert machine.states() == {RULE: "modified"}

    # The Library drops it: an edited file is still a conflict, not a silent leftover.
    machine.bundle = replace(machine.bundle, rules={})
    machine.sync()
    machine.sync()
    assert rule.read_text(encoding="utf-8") == "à moi\n"
    assert machine.states() == {RULE: "modified"}

    machine.confirm()
    assert not rule.exists() and machine.states() == {}
    backups = (machine.repo / ".studio-os" / "backups").rglob("testing.md")
    assert "à moi\n" in {path.read_text(encoding="utf-8") for path in backups}


def test_a_file_git_follows_is_reported_and_never_written(machine: Machine) -> None:
    rule = machine.repo / ".claude/rules/testing.md"
    rule.parent.mkdir(parents=True)
    rule.write_text("ancienne copie\n", encoding="utf-8")
    _git(machine.repo, "add", "-A")
    _git(machine.repo, "commit", "-qm", "copy")

    machine.sync()
    machine.confirm()

    assert rule.read_text(encoding="utf-8") == "ancienne copie\n"
    assert machine.states()[".claude/rules/testing.md"] == "tracked"
    assert _git(machine.repo, "status", "--porcelain") == ""


def test_a_hook_reaches_a_new_worktree_only_once_approved(machine: Machine) -> None:
    machine.offer(_hook())
    first = machine.worktree("first")
    machine.sync()

    assert not (machine.repo / SCRIPT).exists() and not (first / SCRIPT).exists()
    assert "à approuver : guard" in machine.notices()

    machine.approve()
    late = machine.worktree("late")
    machine.sync()
    for root in (machine.repo, first, late):
        assert (root / SCRIPT).read_text(encoding="utf-8") == "echo one\n"
        assert (root / ".agents/hooks/guard.sh").is_file()
        assert "guard.sh" in (root / SETTINGS).read_text(encoding="utf-8")
        assert _git(root, "status", "--porcelain") == ""

    # A new version waits for its agreement: a new worktree gets the approved one.
    machine.offer(_hook(body="echo two\n", version=2))
    newest = machine.worktree("newest")
    machine.sync()
    assert (newest / SCRIPT).read_text(encoding="utf-8") == "echo one\n"
    assert "à approuver : guard" in machine.notices()


def test_copied_approved_content_never_installs_a_hook(machine: Machine) -> None:
    machine.offer(_hook())
    record = {"guard": {"content": _hook().content.model_dump(mode="json"), "version": 1}}
    for folder in (machine.repo, machine.repo / ".git"):
        (folder / ".studio-os").mkdir()
        (folder / ".studio-os" / "hook-approved.json").write_text(json.dumps(record), "utf-8")

    machine.sync()

    assert not (machine.repo / SCRIPT).exists() and not (machine.repo / SETTINGS).exists()


def test_a_missing_hook_script_returns_and_an_edited_one_waits(machine: Machine) -> None:
    machine.offer(_hook())
    machine.approve()
    script = machine.repo / SCRIPT
    script.unlink()
    (machine.repo / ".agents/hooks/guard.sh").unlink()
    machine.sync()
    assert script.read_text(encoding="utf-8") == "echo one\n"

    script.write_text("echo edited\n", encoding="utf-8")
    machine.sync()
    assert script.read_text(encoding="utf-8") == "echo edited\n"
    assert "guard.sh" in (machine.repo / SETTINGS).read_text(encoding="utf-8")
    assert "modified" in machine.states().values()

    machine.confirm()
    assert script.read_text(encoding="utf-8") == "echo one\n"


def test_only_a_deprecated_hook_is_removed(machine: Machine) -> None:
    machine.offer(_hook())
    machine.approve()

    machine.offer()
    machine.sync()
    assert (machine.repo / SCRIPT).is_file()
    assert "gardées" in machine.notices() and "guard" in machine.notices()

    machine.offer(replace(_hook(), deprecated=True))
    machine.sync()
    assert not (machine.repo / SCRIPT).exists()
    assert "guard" not in (machine.repo / SETTINGS).read_text(encoding="utf-8")


def test_a_deprecated_hook_git_still_calls_keeps_its_script(machine: Machine) -> None:
    machine.offer(_hook())
    machine.approve()
    entries = json.loads((machine.repo / SETTINGS).read_text(encoding="utf-8"))
    versioned = machine.repo / ".claude/settings.json"
    versioned.write_text(json.dumps(entries), encoding="utf-8")
    _git(machine.repo, "add", ".claude/settings.json")

    machine.offer(replace(_hook(), deprecated=True))
    machine.sync()

    assert (machine.repo / SCRIPT).is_file()
    assert json.loads(versioned.read_text(encoding="utf-8")) == entries


def test_a_deprecated_hook_is_never_installed(machine: Machine) -> None:
    machine.offer(replace(_hook(), deprecated=True))
    with pytest.raises(HookSyncError):
        machine.approve()
    machine.sync()

    assert not (machine.repo / SCRIPT).exists() and not (machine.repo / SETTINGS).exists()


def test_an_agreement_covers_one_exact_content(machine: Machine) -> None:
    """Two projects in one repository, same hook key: neither speaks for the other."""
    a, b = machine.repo / "a", machine.repo / "b"
    a.mkdir()
    b.mkdir()
    ours, theirs = _hook(body="echo a\n"), _hook(body="echo b\n")

    def run(root: Path, hook: HookProjection, *consent: str) -> str | None:
        plan, _ = plan_project_hooks(
            root, ProjectHooks((hook,)), home=machine.home, consent=consent
        )
        apply_hook_sync(plan)
        script = root / SCRIPT
        return script.read_text(encoding="utf-8") if script.is_file() else None

    assert run(a, ours, "guard") == "echo a\n"
    # Nothing is installed in the other project: not its own content, nor the first one's.
    assert run(b, theirs) is None
    assert run(b, theirs, "guard") == "echo b\n"
    assert run(a, ours) == "echo a\n"
    # At the same place too, the agreement stops at the content that was read.
    assert run(a, theirs) == "echo a\n"


def test_a_rollback_pauses_the_automatic_pass_until_an_explicit_one(machine: Machine) -> None:
    machine.sync()
    manifest = make_manifest("client", "main", ["claude-code"])
    write_manifest(machine.repo, manifest)
    planned = plan_files(machine.repo, manifest, machine.bundle)
    report = observe(machine.repo, manifest, planned=planned)
    assert apply_files(machine.repo, manifest, report, planned=planned)
    rollback(machine.repo)
    (machine.repo / RULE).unlink()

    machine.sync()
    assert not (machine.repo / RULE).exists()
    assert "en pause depuis votre retour en arrière" in machine.notices()
    assert machine.states()[RULE] == "absent"

    machine.confirm()
    assert (machine.repo / RULE).is_file()
    (machine.repo / RULE).unlink()
    machine.sync()
    assert (machine.repo / RULE).is_file() and "en pause" not in machine.notices()


def test_an_edit_during_an_interrupted_pass_is_never_overwritten(
    machine: Machine, monkeypatch: pytest.MonkeyPatch
) -> None:
    machine.sync()
    rule = machine.repo / RULE
    old = rule.read_text(encoding="utf-8")
    machine.bundle = replace(
        machine.bundle,
        rules={k: (paths, f"{text}\nplus\n") for k, (paths, text) in machine.bundle.rules.items()},
    )
    write, calls = linked_files.atomic_write, []

    def interrupted(path: Path, *args: Any, **kw: Any) -> Any:
        calls.append(path)
        if len(calls) == 2:
            for edited in (machine.repo / ".agents/rules").glob("*.md"):
                edited.write_text("à moi\n", encoding="utf-8")
            raise OSError("disk")
        return write(path, *args, **kw)

    monkeypatch.setattr(linked_files, "atomic_write", interrupted)
    machine.sync()
    monkeypatch.undo()
    monkeypatch.setattr(pp, "_fetch_bundle", lambda *_: machine.bundle)
    assert len(calls) >= 2 and old != "à moi\n"
    assert rule.read_text(encoding="utf-8") == "à moi\n"

    machine.sync()
    assert rule.read_text(encoding="utf-8") == "à moi\n"
    assert machine.states()[RULE] == "modified"


def test_settings_saved_during_the_pass_are_kept(
    machine: Machine, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = next(iter(machine.bundle.rules))
    shared = machine.home / f".claude/rules/{key}.md"
    shared.parent.mkdir(parents=True)
    shared.write_text("partagé\n", encoding="utf-8")
    machine.bundle = replace(machine.bundle, rule_overrides=(key,))
    settings = machine.repo / SETTINGS
    plan_settings = repo_projection._plan_settings

    def saved_meanwhile(*args: Any) -> Any:
        change = plan_settings(*args)
        settings.write_text('{"mine": 1}\n', encoding="utf-8")
        return change

    with monkeypatch.context() as patch:
        patch.setattr(repo_projection, "_plan_settings", saved_meanwhile)
        result = repo_projection.sync_repo(machine.repo, machine.bundle, home=machine.home)
    assert settings.read_text(encoding="utf-8") == '{"mine": 1}\n'
    assert SETTINGS in result.retry

    machine.sync()
    merged = json.loads(settings.read_text(encoding="utf-8"))
    assert merged["mine"] == 1 and merged["claudeMdExcludes"]


def test_a_shared_hook_of_the_machine_wins_over_the_project_one(machine: Machine) -> None:
    from studio_client.hook_sync import plan_hook_sync

    machine.home.mkdir()
    shared = replace(_hook(), scope="studio")
    apply_hook_sync(plan_hook_sync(machine.home, [shared], consent=["guard"]))
    machine.offer(_hook(body="echo project\n"))

    machine.sync()

    assert not (machine.repo / SCRIPT).exists()
    assert "Protection du projet inactive : « guard »" in machine.notices()


def test_one_unreadable_checkout_does_not_stop_the_others(machine: Machine) -> None:
    broken = machine.worktree("broken")
    (broken / ".claude").mkdir()
    (broken / ".claude/settings.json").write_text("{ not json", encoding="utf-8")
    fine = machine.worktree("fine")

    assert not machine.sync()

    assert (fine / RULE).is_file()
    assert "« broken » n'a pas pu être vérifié" in machine.notices()


def test_an_unreachable_library_keeps_what_was_announced(
    machine: Machine, monkeypatch: pytest.MonkeyPatch
) -> None:
    machine.sync(write=False)
    before = pp.project_projections_status(machine.data)

    def down(*_: object) -> ProjectionBundle:
        raise OSError("down")

    monkeypatch.setattr(pp, "_fetch_bundle", down)
    with pytest.raises(OSError):
        machine.sync()
    assert pp.project_projections_status(machine.data) == before


def test_apply_rejects_an_unknown_workspace(machine: Machine) -> None:
    machine.workspace, targets = uuid.uuid4(), machine.targets()
    with pytest.raises(ValueError):
        pp.apply_project_update(
            None,  # type: ignore[arg-type]
            None,  # type: ignore[arg-type]
            targets,
            machine.data,
            uuid.uuid4(),
            home=machine.home,
        )


def test_the_daemon_syncs_moved_checkouts_and_retries_incomplete_passes(
    machine: Machine, monkeypatch: pytest.MonkeyPatch
) -> None:
    passes: list[bool] = []
    outcome = [False]
    clock = [0.0]

    def sync(*_: object, **__: object) -> bool:
        passes.append(outcome[0])
        return outcome[0]

    monkeypatch.setattr(runtime, "sync_projects", sync)
    monkeypatch.setattr(runtime.time, "monotonic", lambda: clock[0])
    daemon = runtime.DaemonRuntime(
        ClientConfig(profile_id="main", machine_id=uuid.uuid4()),
        data_root=machine.data,
        token_store=MemoryTokenStore(),
        skills_home=lambda: machine.home,
    )
    daemon._workspace_inputs = _watch(machine)  # type: ignore[assignment]
    monkeypatch.setattr(daemon, "project_repo_targets", machine.targets)

    daemon._sync_project_checkouts()
    daemon._sync_project_checkouts()
    assert len(passes) == 1
    outcome[0], clock[0] = True, 301.0
    daemon._sync_project_checkouts()
    clock[0] = 1e6
    daemon._sync_project_checkouts()
    assert len(passes) == 2
    _git(machine.repo, "commit", "-qm", "moved", "--allow-empty")
    daemon._sync_project_checkouts()
    assert len(passes) == 3
