"""The passage from the former projection to the layered one (DEC-0528, step l5)."""

from __future__ import annotations

import asyncio
import json
import os
from argparse import Namespace
from collections.abc import Sequence
from dataclasses import replace
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import pytest
from studio_client import cli, migration
from studio_client.bootstrap import BackupEntry, _write_journal
from studio_client.canonical import render_claude_md_block_from
from studio_client.config import ClientConfig
from studio_client.daemon.project_projections import RepoTarget
from studio_client.drift import hash_text
from studio_client.errors import StudioApiError
from studio_client.hook_sync import ProjectHooks
from studio_client.migration import (
    Checkout,
    MigrationError,
    MigrationPlan,
    MigrationResult,
    apply_migration,
    plan_migration,
    rollback_migration,
)
from studio_client.projection_source import ProjectionBundle
from studio_client.repo_git import EXCLUDE_BEGIN, local_state
from studio_client.repo_projection import RepoProjectionError

from tests.client.test_library_global_sync import hook, item, sync
from tests.client.test_repo_projection import _git, _status, _sync

NEW = (
    item("canon", "rule", "Règle v2", version=2),
    item("play", "skill", "Jouer", files=(("refs/a.md", "A\n"),)),
    item("scout", "agent_definition", "Éclaireur"),
)
BUNDLE = ProjectionBundle(
    rules={"projet": ([], "Règle du projet.")},
    shared=frozenset({("rule", "canon"), ("skill", "play"), ("agent_definition", "scout")}),
)
OLD_COPIES = (
    ".claude/rules/canon.md",
    ".claude/skills/play/SKILL.md",
    ".agents/skills/play/SKILL.md",
    ".codex/skills/play/SKILL.md",
    ".claude/agents/scout.md",
)
PERSONAL = {
    ".claude/rules/perso.md": "à moi\n",
    ".claude/skills/mon-skill/SKILL.md": "à moi\n",
    ".claude/skills/play/notes.txt": "mes notes\n",
    ".codex/skills/autre/SKILL.md": "à moi\n",
    ".claude/CLAUDE.md": "mes consignes\n",
}


def _write(root: Path, path: str, text: str) -> Path:
    target = root / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(text.encode("utf-8"))
    return target


def _tree(*roots: Path) -> dict[Path, tuple[str, int]]:
    """Digest and number of names of every file, Git objects and backups left out."""
    return {
        path: (sha256(path.read_bytes()).hexdigest(), path.stat().st_nlink)
        for root in roots
        for path in root.rglob("*")
        if path.is_file()
        and not {"backups", "objects", "index"} & set(path.relative_to(root).parts)
        and path.suffix != ".lock"
    }


@pytest.fixture(autouse=True)
def _cleanup_transfer_storage() -> None:
    """Only files here: the shared fixture would connect to PostgreSQL and MinIO."""


@pytest.fixture
def home(tmp_path: Path) -> Path:
    """A home of the former client: separate copies, one old version, personal files."""
    home = tmp_path / "home"
    home.mkdir()
    sync(home, item("canon", "rule", "Règle v1"), *NEW[1:])
    for link in [path for path in (home / ".claude").rglob("*") if path.is_file()]:
        data = link.read_bytes()
        link.unlink()
        link.write_bytes(data)
    for path, text in PERSONAL.items():
        _write(home, path, text)
    return home


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """A repository where the former client copied the shared elements."""
    repo = tmp_path / "dépôt"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    _write(repo, "README.md", "x\n")
    _git(repo, "add", ".")
    _git(repo, "commit", "-qm", "init")
    entries = []
    for path in OLD_COPIES:
        text = f"ancienne copie de {path}\n"
        _write(repo, path, text)
        entries.append(BackupEntry(path, "created", None, f"sha256:{hash_text(text)}"))
    _write_journal(repo, repo / ".studio-os/backups/bootstrap/20260101T000000Z", entries)
    _write(repo, ".gitignore", f"{EXCLUDE_BEGIN}\n/.claude/rules/canon.md\n")
    _write(repo, ".claude/rules/perso-du-depot.md", "à moi\n")
    return repo


def _plan(home: Path, *repos: Path, items: Sequence[object] = NEW) -> MigrationPlan:
    return plan_migration(home, items, [Checkout(repo, BUNDLE) for repo in repos])  # type: ignore[arg-type]


def _apply(home: Path, *repos: Path) -> MigrationResult:
    return apply_migration(home, lambda: _plan(home, *repos), _plan(home, *repos).fingerprint)


def _steps(plan: MigrationPlan, root: Path) -> dict[str, str]:
    return {step.path: step.action for step in plan.steps if Path(step.root) == root.resolve()}


def test_the_list_writes_nothing_and_names_every_change(home: Path, repo: Path) -> None:
    before = _tree(home, repo)
    plan = _plan(home, repo)
    assert _tree(home, repo) == before
    at_home, here = _steps(plan, home), _steps(plan, repo)
    assert at_home[".claude/rules/canon.md"] == "remplacer"
    assert at_home[".claude/agents/scout.md"] == "lier"
    assert {here[path] for path in OLD_COPIES} == {"supprimer"}
    assert here[".claude/rules/projet.md"] == here[".agents/rules/projet.md"] == "créer"
    assert here[".claude/rules/perso-du-depot.md"] == "conserver"
    assert here[".gitignore"] == "signaler"
    assert "doublon" not in {**at_home, **here}.values()

    result = _apply(home, repo)

    assert not result.left and not result.notices
    after = _tree(home, repo)
    changed = {path for path in before.keys() | after.keys() if before.get(path) != after.get(path)}
    listed = {step.target for step in plan.writes}
    # A new link also counts one more name for its unchanged source.
    linked = {path for path in changed if before.get(path, ("",))[0] == after.get(path, ("-",))[0]}
    # A journal may be written again with the same content.
    journals = {step.target for step in plan.writes if step.action == "mettre à jour"}
    assert changed - linked <= listed
    assert listed - journals <= changed
    assert all(after[step.target][0] == step.after for step in plan.writes if step.after)
    assert os.path.samefile(home / ".agents/rules/canon.md", home / ".claude/rules/canon.md")


def test_personal_files_stay_and_the_second_pass_does_nothing(home: Path, repo: Path) -> None:
    ignore = (repo / ".gitignore").read_bytes()
    _apply(home, repo)
    for path, text in PERSONAL.items():
        assert (home / path).read_text(encoding="utf-8") == text
    assert (repo / ".claude/rules/perso-du-depot.md").is_file()
    assert (repo / ".gitignore").read_bytes() == ignore

    before = _tree(home, repo)
    again = _plan(home, repo)
    assert not again.writes
    assert "doublon" not in {step.action for step in again.steps}
    assert _apply(home, repo).backup is None
    assert _tree(home, repo) == before


def test_a_change_after_the_agreement_refuses_everything(home: Path, repo: Path) -> None:
    agreed = _plan(home, repo).fingerprint
    _write(home, ".claude/agents/scout.md", "corrigé à la main\n")
    before = _tree(home, repo)
    with pytest.raises(MigrationError, match="a changé"):
        apply_migration(home, lambda: _plan(home, repo), agreed)
    assert _tree(home, repo) == before
    assert not (home / ".studio-os/backups/migration").exists()
    # Edited: kept under both names, and said.
    assert _steps(_plan(home), home)[".claude/agents/scout.md"] == "conserver"
    _apply(home, repo)
    assert (home / ".claude/agents/scout.md").read_text(encoding="utf-8") == "corrigé à la main\n"


def test_an_edited_repository_copy_stays_and_is_a_duplicate(home: Path, repo: Path) -> None:
    for path in (".claude/rules/canon.md", ".codex/skills/play/SKILL.md"):
        _write(repo, path, "corrigé\n")
    steps = _plan(home, repo).steps
    found = {(step.action, step.path) for step in steps}
    assert {("conserver", ".claude/rules/canon.md"), ("doublon", ".claude/rules/canon.md")} <= found
    assert ("doublon", ".codex/skills/play/SKILL.md") in found
    _apply(home, repo)
    assert (repo / ".claude/rules/canon.md").read_text(encoding="utf-8") == "corrigé\n"


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_the_generated_import_of_the_protocol_leaves_when_the_home_has_it(
    home: Path, repo: Path, newline: str
) -> None:
    items = (*NEW, item("studio-protocol", "rule", "Protocole"))
    block = render_claude_md_block_from(True).replace("\n", newline)
    mine = _write(repo, "CLAUDE.md", f"À moi{newline}{newline}{block}")
    before = mine.read_bytes()
    assert "CLAUDE.md" not in _steps(_plan(home, repo), repo)  # The home has no protocol.

    plan = _plan(home, repo, items=items)
    assert _steps(plan, repo)["CLAUDE.md"] == "remplacer"
    assert not apply_migration(home, lambda: _plan(home, repo, items=items), plan.fingerprint).left
    after = render_claude_md_block_from(False).replace("\n", newline)
    assert mine.read_bytes() == f"À moi{newline}{newline}{after}".encode()
    assert not _plan(home, repo, items=items).writes

    rollback_migration(home)
    assert mine.read_bytes() == before


def test_an_import_that_is_not_ours_or_is_tracked_is_only_reported(home: Path, repo: Path) -> None:
    items = (*NEW, item("studio-protocol", "rule", "Protocole"))
    block = render_claude_md_block_from(True)
    _write(repo, "CLAUDE.md", block.replace("Règles,", "Mes règles,"))
    assert _steps(_plan(home, repo, items=items), repo)["CLAUDE.md"] == "doublon"
    _write(repo, "CLAUDE.md", block)
    _git(repo, "add", "CLAUDE.md")
    assert _steps(_plan(home, repo, items=items), repo)["CLAUDE.md"] == "doublon"


def test_rollback_restores_every_byte_and_keeps_a_later_edit(home: Path, repo: Path) -> None:
    before = _tree(home, repo)
    _apply(home, repo)
    rollback_migration(home)
    paused = local_state(repo, home).paused
    assert paused.is_file()
    after = _tree(home, repo)
    after.pop(paused)
    assert after == before
    with pytest.raises(MigrationError, match="Aucune"):
        rollback_migration(home)

    _apply(home, repo)
    assert not paused.exists()
    edited = _write(home, ".claude/rules/canon.md", "après la migration\n")
    result = rollback_migration(home)
    assert str(edited) in result.kept
    assert edited.read_text(encoding="utf-8") == "après la migration\n"


def test_a_damaged_backup_restores_nothing(home: Path, repo: Path) -> None:
    result = _apply(home, repo)
    assert result.backup is not None
    next((result.backup / "files").iterdir()).write_bytes(b"x")
    before = _tree(home, repo)
    with pytest.raises(MigrationError, match="abîmée"):
        rollback_migration(home)
    assert _tree(home, repo) == before


@pytest.mark.parametrize("stop", ["apply_skill_sync", "apply_definition_sync", "apply_repo"])
@pytest.mark.parametrize("after", [False, True])
def test_an_interruption_can_be_finished_or_undone(
    home: Path, repo: Path, monkeypatch: pytest.MonkeyPatch, stop: str, after: bool
) -> None:
    before = _tree(home, repo)
    real = getattr(migration, stop)

    def interrupted(*args: object) -> None:
        if after:
            real(*args)
        raise KeyboardInterrupt

    for finish in (False, True):
        with monkeypatch.context() as patch:
            patch.setattr(migration, stop, interrupted)
            with pytest.raises(KeyboardInterrupt):
                _apply(home, repo)
        if finish:
            assert not _apply(home, repo).left
            assert not _plan(home, repo).writes
            continue
        assert not rollback_migration(home).kept
        left = _tree(home, repo)
        left.pop(local_state(repo, home).paused)
        assert left == before


OVERRIDES = replace(BUNDLE, rules={"canon": ([], "Du projet.")}, rule_overrides=("canon",))
SETTINGS = ".claude/settings.local.json"
EXCLUDE = ".git/info/exclude"


@pytest.mark.parametrize("after", [False, True])
@pytest.mark.parametrize("case", ["settings created", "permission added", "line excluded"])
def test_an_edit_after_an_interruption_survives_the_undo_and_the_resume(
    home: Path,
    repo: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    case: str,
    after: bool,
) -> None:
    def plan() -> MigrationPlan:
        return plan_migration(home, NEW, [Checkout(repo, OVERRIDES)])

    def interrupted(*args: object) -> None:
        if after:
            real(*args)  # type: ignore[arg-type]
        raise KeyboardInterrupt

    def edit() -> bytes:
        if case == "line excluded":
            mine.write_bytes(mine.read_bytes() + b"/a-moi.txt\n")
        else:
            held = json.loads(mine.read_bytes()) if mine.is_file() else {}
            _write(repo, SETTINGS, json.dumps({**held, "permissions": {"allow": ["Bash"]}}))
        return mine.read_bytes()

    mine = repo / (EXCLUDE if case == "line excluded" else SETTINGS)
    if case == "permission added":
        _write(repo, SETTINGS, '{"model": "x"}')
    real = migration.apply_repo
    for undo in (True, False):
        with monkeypatch.context() as patch:
            patch.setattr(migration, "apply_repo", interrupted)
            with pytest.raises(KeyboardInterrupt):
                apply_migration(home, plan, plan().fingerprint)
        edited = edit()
        if undo:
            with pytest.raises(SystemExit) as stopped:
                cli._library_migrate_rollback(Namespace(home=str(home)), None)
            assert stopped.value.code == 1
            assert f"conservé, modifié depuis : {mine}" in capsys.readouterr().out.splitlines()
            assert mine.read_bytes() == edited
    assert not apply_migration(home, plan, plan().fingerprint).left
    text = mine.read_text(encoding="utf-8")
    assert ("/a-moi.txt" if case == "line excluded" else '"Bash"') in text
    assert not plan().writes


def test_a_record_cut_short_does_not_hide_the_others(tmp_path: Path) -> None:
    (tmp_path / "written.jsonl").write_text(
        '\n["a", "1"]\n\n["b", "2\n["c", "3"]\n\n["d"', encoding="utf-8"
    )
    assert migration._written(tmp_path) == {("a", "1"), ("c", "3")}


def test_every_file_edited_after_an_interruption_is_kept(
    home: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def stop(*args: object) -> None:
        real(*args)  # type: ignore[arg-type]
        raise KeyboardInterrupt

    real = migration.apply_repo
    plan = _plan(home, repo)
    monkeypatch.setattr(migration, "apply_repo", stop)
    with pytest.raises(KeyboardInterrupt):
        _apply(home, repo)
    assert {step.action for step in plan.writes} == migration.WRITES
    for step in plan.writes:
        _write(Path(step.root), step.path, "à moi\n")
    assert set(rollback_migration(home).kept) == {str(step.target) for step in plan.writes}
    assert {step.target.read_text(encoding="utf-8") for step in plan.writes} == {"à moi\n"}


def test_an_edit_during_the_run_is_not_taken_for_ours(
    home: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def edited(*args: object) -> object:
        exclude.write_bytes(exclude.read_bytes() + b"/a-moi.txt\n")
        return real(*args)  # type: ignore[arg-type]

    exclude = repo / EXCLUDE
    real = migration.apply_repo
    monkeypatch.setattr(migration, "apply_repo", edited)
    _apply(home, repo)
    assert str(exclude) in rollback_migration(home).kept
    assert "/a-moi.txt" in exclude.read_text(encoding="utf-8")


def test_a_locked_file_stops_the_undo_with_the_synchronization_paused(
    home: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def locked(*_: object) -> None:
        raise PermissionError("utilisé")

    _apply(home, repo)
    with monkeypatch.context() as patch:
        patch.setattr(migration, "_put_back", locked)
        with pytest.raises(PermissionError):
            rollback_migration(home)
    assert local_state(repo, home).paused.is_file()
    assert not rollback_migration(home).kept


def test_a_failed_write_says_what_to_run(
    home: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def full(*_: object) -> None:
        raise OSError("disque plein")

    before = _tree(home, repo)
    monkeypatch.setattr(migration, "apply_definition_sync", full)
    with pytest.raises(MigrationError) as failed:
        _apply(home, repo)
    (backup,) = (home / ".studio-os/backups/migration").iterdir()
    for words in ("disque plein", "début des écritures", str(backup), "library migrate-rollback`"):
        assert words in str(failed.value)
    rollback_migration(home)
    left = _tree(home, repo)
    left.pop(local_state(repo, home).paused)
    assert left == before


def test_each_removal_says_why_and_an_element_not_answered_stays(home: Path, repo: Path) -> None:
    def reasons(bundle: ProjectionBundle, items: Sequence[object] = NEW) -> dict[str, str]:
        steps = plan_migration(home, items, [Checkout(repo, bundle)]).steps  # type: ignore[arg-type]
        return {step.path: step.reason for step in steps if step.action == "supprimer"}

    assert reasons(BUNDLE) == dict.fromkeys(OLD_COPIES, "fourni par le poste")
    project = replace(BUNDLE, skills={"play": "---\nname: play\n---\nx\n"}, shared=frozenset())
    assert set(reasons(project)) == {".codex/skills/play/SKILL.md"}
    assert "projet" in reasons(project)[".codex/skills/play/SKILL.md"]

    partial = replace(BUNDLE, shared=BUNDLE.shared - {("rule", "canon")})
    assert ".claude/rules/canon.md" not in reasons(partial, NEW[1:])
    assert not reasons(ProjectionBundle(), ())
    agreed = plan_migration(home, NEW, [Checkout(repo, partial)])
    kept = {step.path: step.reason for step in agreed.steps if step.action == "conserver"}
    assert "absent de la réponse" in kept[".claude/rules/canon.md"]
    apply_migration(
        home, lambda: plan_migration(home, NEW, [Checkout(repo, partial)]), agreed.fingerprint
    )
    assert (repo / ".claude/rules/canon.md").is_file()
    assert not plan_migration(home, NEW, [Checkout(repo, partial)]).writes


@pytest.mark.parametrize("failing", ["poste", "projet"])
def test_a_server_error_lists_no_removal(
    home: Path,
    repo: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failing: str,
) -> None:
    async def answer(*_: object, **__: object) -> list[object]:
        return []

    async def error(*_: object, **__: object) -> None:
        raise StudioApiError(503, "unavailable", "indisponible")

    def run(_: object, call: object) -> object:
        return asyncio.run(call(None))  # type: ignore[operator]

    bridge = "studio_client.daemon.skills_bridge.fetch_library_projections"
    monkeypatch.setattr(bridge, error if failing == "poste" else answer)
    monkeypatch.setattr("studio_client.hook_sync.fetch_hook_projections", answer)
    monkeypatch.setattr("studio_client.projection_source.fetch_projection_bundle", error)
    target = RepoTarget(uuid4(), uuid4(), repo.resolve())
    monkeypatch.setattr(migration, "registered_checkouts", lambda *_: ([target], []))
    monkeypatch.setattr(cli, "_run", run)
    args = Namespace(home=str(home), registry_dir=str(home), skip_repo=[], confirm=None)
    config = ClientConfig(api_base_url="http://localhost", profile_id="p")
    before = _tree(home, repo)
    if failing == "poste":
        with pytest.raises(StudioApiError):
            cli._library_migrate(args, config)
    else:
        cli._library_migrate(args, config)
    printed = capsys.readouterr().out
    assert ("projet non lu" in printed) == (failing == "projet")
    assert "supprimer" not in printed
    assert _tree(home, repo) == before


def test_the_home_registered_as_a_repository_is_refused(home: Path) -> None:
    plan = _plan(home, home)
    assert not plan.repos
    assert any("refusé" in step.reason for step in plan.steps if step.path == ".")
    _apply(home, home)
    assert not (home / ".claude/rules/projet.md").exists()


def test_a_failing_repository_leaves_the_others_done(
    home: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def busy(*_: object) -> None:
        raise RepoProjectionError("occupé")

    monkeypatch.setattr(migration, "apply_repo", busy)
    result = _apply(home, repo)
    assert any("occupé" in notice for notice in result.notices)
    assert {Path(step.root) for step in result.left if step.action != "mettre à jour"} == {
        repo.resolve()
    }


def test_the_copies_wait_when_the_home_will_not_have_them(home: Path, repo: Path) -> None:
    retired = item("canon", "rule", "Règle v1", deprecated=True)
    plan = _plan(home, repo, items=(retired, *NEW[1:]))
    assert _steps(plan, home)[".claude/rules/canon.md"] == "supprimer"
    assert _steps(plan, repo)[".claude/rules/canon.md"] == "conserver"


def test_a_moved_repository_keeps_its_journals_and_asks_again_for_its_hooks(
    home: Path, repo: Path
) -> None:
    moved = repo.rename(repo.with_name("ailleurs"))
    bundle = ProjectionBundle(
        rules=BUNDLE.rules,
        shared=BUNDLE.shared,
        hooks=ProjectHooks((replace(hook(), scope="project"),)),
    )

    def plan() -> MigrationPlan:
        return plan_migration(home, NEW, [Checkout(moved, bundle)])

    first = plan()
    assert _steps(first, moved)[".codex/skills/play/SKILL.md"] == "supprimer"
    assert any("guard" in step.reason for step in first.steps if step.action == "signaler")
    apply_migration(home, plan, first.fingerprint)
    assert not (moved / ".claude/studio-hooks").exists()


@pytest.mark.skipif(os.name != "nt", reason="NTFS junctions")
def test_a_link_to_the_outside_is_never_followed(home: Path, repo: Path, tmp_path: Path) -> None:
    import _winapi

    outside = tmp_path / "dehors"
    _write(outside, "canon.md", "dehors\n")
    (repo / ".claude/rules/canon.md").unlink()
    (repo / ".claude/rules/perso-du-depot.md").unlink()
    (repo / ".claude/rules").rmdir()
    _winapi.CreateJunction(str(outside), str(repo / ".claude/rules"))
    kept = {step.path: step.reason for step in _plan(home, repo).steps if step.root == str(repo)}
    assert "lien" in kept[".claude/rules"]
    _apply(home, repo)
    assert [path.name for path in outside.iterdir()] == ["canon.md"]
    rollback_migration(home)
    assert (outside / "canon.md").read_text(encoding="utf-8") == "dehors\n"


def test_two_projects_of_one_repository_keep_their_exclusions(repo: Path, home: Path) -> None:
    for name in ("jeu", "outil"):
        (repo / name).mkdir()
        _sync(repo / name, home, ProjectionBundle(rules={name: ([], "x")}))
    _sync(repo, home, ProjectionBundle(rules={"racine": ([], "x")}))
    exclude = repo / ".git/info/exclude"
    wanted = ("/jeu/.claude/rules/jeu.md", "/outil/.claude/rules/outil.md")
    lines = exclude.read_text(encoding="utf-8").splitlines()
    assert {*wanted, "/.claude/rules/racine.md"} <= set(lines)
    assert "rules/jeu.md" not in _status(repo)

    _sync(repo / "jeu", home, ProjectionBundle())
    lines = exclude.read_text(encoding="utf-8").splitlines()
    assert wanted[0] not in lines and wanted[1] in lines
