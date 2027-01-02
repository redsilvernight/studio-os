"""The generated files of a repository: project layer, tracked files, overrides, worktrees."""

from __future__ import annotations

import json
import os
import subprocess
from dataclasses import replace
from pathlib import Path

import pytest
from studio_client import repo_git
from studio_client.projection_source import ProjectionBundle
from studio_client.repo_git import (
    _key,
    generated_paths,
    local_state,
    project_prefix,
    shared_root,
    worktrees,
)
from studio_client.repo_projection import (
    RepoProjectionBusy,
    RepoResult,
    is_current,
    plan_repo,
    sync_repo,
)

from tests.library_bundle import make_agent

SETTINGS = ".claude/settings.local.json"
BUNDLE = ProjectionBundle(
    agents={"scout": make_agent("scout")},
    rules={"canon": ([], "Règle du jeu.")},
    skills={"play": "---\nname: play\ndescription: Jouer.\n---\n\nJouer.\n"},
    skill_files={"play": (("references/a.md", "note\n"),)},
)


def _git(cwd: Path, *args: str) -> str:
    done = subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    return done.stdout


@pytest.fixture
def home(tmp_path: Path) -> Path:
    path = tmp_path / "home"
    path.mkdir()
    return path


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    path = tmp_path / "dépôt [1]"
    path.mkdir()
    _git(path, "init", "-q", "-b", "main")
    (path / "README.md").write_text("x\n", encoding="utf-8")
    _git(path, "add", ".")
    _git(path, "commit", "-qm", "init")
    return path


def _sync(repo: Path, home: Path, bundle: ProjectionBundle = BUNDLE, **kw: object) -> RepoResult:
    return sync_repo(repo, bundle, home=home, **kw)  # type: ignore[arg-type]


def _status(repo: Path) -> str:
    return _git(repo, "status", "--porcelain", "-uall")


def test_the_project_layer_is_linked_ignored_and_idempotent(repo: Path, home: Path) -> None:
    _sync(repo, home)

    for source, link in (
        (".agents/rules/canon.md", ".claude/rules/canon.md"),
        (".agents/skills/play/references/a.md", ".claude/skills/play/references/a.md"),
        (".agents/definitions/scout.md", ".claude/agents/scout.md"),
    ):
        assert os.path.samefile(repo / source, repo / link)
    assert not (repo / ".codex/skills").exists()
    assert not (repo / "AGENTS.md").exists() and not (repo / ".gitignore").exists()
    assert _status(repo) == ""
    assert is_current(plan_repo(repo, BUNDLE, home=home))
    assert not _sync(repo, home).written


def test_a_repository_without_project_element_stays_untouched(repo: Path, home: Path) -> None:
    before = (repo / ".git/info/exclude").read_bytes()
    assert _sync(repo, home, ProjectionBundle()) == RepoResult()
    assert sorted(p.name for p in repo.iterdir()) == [".git", "README.md"]
    assert (repo / ".git/info/exclude").read_bytes() == before


def test_local_backups_are_ignored_without_any_project_element(repo: Path, home: Path) -> None:
    journal = repo / ".studio-os/backups/bootstrap/1/journal.json"
    journal.parent.mkdir(parents=True)
    journal.write_text("{}", encoding="utf-8")
    assert _status(repo)

    for _ in range(2):
        assert _sync(repo, home, ProjectionBundle()) == RepoResult()
        assert _status(repo) == ""


def test_removed_elements_leave_and_clean_the_exclusions(repo: Path, home: Path) -> None:
    exclude = repo / ".git/info/exclude"
    exclude.write_bytes(b"mine\r\n")
    _sync(repo, home)
    assert exclude.read_bytes().startswith(b"mine\r\n# BEGIN")

    result = _sync(repo, home, ProjectionBundle())

    assert ".claude/rules/canon.md" in result.removed
    assert not (repo / ".agents/skills/play").exists()
    left = exclude.read_text(encoding="utf-8")
    assert left == "mine\n"
    assert _status(repo) == ""


def test_tracked_files_are_reported_never_written(repo: Path, home: Path) -> None:
    target = repo / ".claude/rules/canon.md"
    target.parent.mkdir(parents=True)
    target.write_text("ancien\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-qm", "suivi")

    result = _sync(repo, home)

    assert result.tracked == [".claude/rules/canon.md"]
    assert target.read_text(encoding="utf-8") == "ancien\n"
    assert _status(repo) == ""


def test_an_edit_is_kept_until_the_user_agrees(repo: Path, home: Path) -> None:
    _sync(repo, home)
    edited = repo / ".claude/rules/canon.md"
    with edited.open("a", encoding="utf-8") as stream:
        stream.write("à moi\n")

    assert _sync(repo, home).modified == [".agents/rules/canon.md"]
    assert "à moi" in edited.read_text(encoding="utf-8")

    assert not _sync(repo, home, overwrite=[".agents/rules/canon.md"]).modified
    assert "à moi" not in edited.read_text(encoding="utf-8")
    saved = list(local_state(repo, home).checkout.rglob("canon.md"))
    assert saved and all("à moi" in path.read_text(encoding="utf-8") for path in saved)


def test_a_handwritten_file_of_the_same_name_stays_visible(repo: Path, home: Path) -> None:
    mine = repo / ".claude/rules/canon.md"
    mine.parent.mkdir(parents=True)
    mine.write_text("à la main\n", encoding="utf-8")

    assert _sync(repo, home).modified == [".claude/rules/canon.md"]
    assert mine.read_text(encoding="utf-8") == "à la main\n"
    assert ".claude/rules/canon.md" in _status(repo)


def test_shared_copies_leave_only_when_the_home_has_them(repo: Path, home: Path) -> None:
    _sync(repo, home)
    shared = ProjectionBundle(shared=frozenset({("rule", "canon"), ("skill", "play")}))

    first = _sync(repo, home, shared)
    assert (repo / ".claude/rules/canon.md").is_file()
    assert not (repo / ".claude/agents/scout.md").exists()
    assert any("canon" in notice and "play" in notice for notice in first.notices)

    for name in (".claude/rules/canon.md", ".claude/skills/play/SKILL.md"):
        for folder in (".claude", ".agents"):
            target = home / name.replace(".claude", folder)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("x", encoding="utf-8")
    _sync(repo, home, shared)
    assert not (repo / ".claude/rules/canon.md").exists()
    assert not (repo / ".agents/skills/play").exists()


def test_an_unknown_copy_of_a_shared_element_needs_an_agreement(repo: Path, home: Path) -> None:
    copy = repo / ".claude/rules/core.md"
    copy.parent.mkdir(parents=True)
    copy.write_text("copie\n", encoding="utf-8")
    bundle = ProjectionBundle(shared=frozenset({("rule", "core")}))

    assert _sync(repo, home, bundle).modified == [".claude/rules/core.md"]
    assert copy.is_file()
    assert _sync(repo, home, bundle, overwrite=[".claude/rules/core.md"]).removed
    assert not copy.exists()


OVERRIDE = replace(
    BUNDLE,
    skills={"play-projet": BUNDLE.skills["play"]},
    skill_files={},
    rule_overrides=("canon",),
    skill_overrides=("play",),
)


def test_overrides_come_and_go_without_touching_personal_settings(repo: Path, home: Path) -> None:
    settings = repo / SETTINGS
    settings.parent.mkdir()
    mine = {"model": "x", "claudeMdExcludes": ["/a"], "skillOverrides": {"b": "off"}}
    settings.write_text(json.dumps(mine), encoding="utf-8")

    _sync(repo, home, OVERRIDE)

    rule = (home.resolve() / ".claude/rules/canon.md").as_posix()
    assert json.loads(settings.read_text(encoding="utf-8")) == {
        "model": "x",
        "claudeMdExcludes": ["/a", rule],
        "skillOverrides": {"b": "off", "play": "off"},
    }
    assert is_current(plan_repo(repo, OVERRIDE, home=home))
    _sync(repo, home)
    assert json.loads(settings.read_text(encoding="utf-8")) == mine


def test_a_personal_choice_on_an_overridden_skill_wins(repo: Path, home: Path) -> None:
    settings = repo / SETTINGS
    settings.parent.mkdir()
    settings.write_text('{"skillOverrides": {"play": "on"}}', encoding="utf-8")

    result = _sync(repo, home, OVERRIDE)

    assert json.loads(settings.read_text(encoding="utf-8"))["skillOverrides"] == {"play": "on"}
    assert any("/play actif" in notice for notice in result.notices)
    assert is_current(plan_repo(repo, OVERRIDE, home=home))


def test_unreadable_settings_are_left_alone(repo: Path, home: Path) -> None:
    settings = repo / SETTINGS
    settings.parent.mkdir()
    settings.write_text("{oops", encoding="utf-8")

    assert any("illisible" in notice for notice in _sync(repo, home, OVERRIDE).notices)
    assert settings.read_text(encoding="utf-8") == "{oops"


def test_settings_created_for_an_override_leave_with_it(repo: Path, home: Path) -> None:
    _sync(repo, home, OVERRIDE)
    assert (repo / SETTINGS).is_file()
    _sync(repo, home)
    assert not (repo / SETTINGS).exists()


def test_the_local_state_of_a_checkout_keeps_its_folder(
    repo: Path, home: Path, tmp_path: Path
) -> None:
    """Another folder would forget the agreements and manifests already on the machine."""
    linked, plain = tmp_path / "l'autre é", tmp_path / "plain"
    _git(repo, "worktree", "add", "-q", str(linked), "-b", "autre")
    for folder in (repo / "jeu", linked / "jeu", plain):
        folder.mkdir()
    projects = home.resolve() / ".studio-os" / "projects"
    for root in (repo, repo / "jeu", linked, linked / "jeu", plain):
        state = local_state(root, home)
        assert state.shared == projects / _key(str(shared_root(root)), project_prefix(root))
        assert state.checkout == state.shared / "checkouts" / _key(str(root.resolve()))
    assert local_state(linked, home).shared == local_state(repo, home).shared
    assert local_state(repo / "jeu", home).shared != local_state(repo, home).shared


def test_worktrees_share_one_exclusion_block(repo: Path, home: Path, tmp_path: Path) -> None:
    other = tmp_path / "autre"
    _git(repo, "worktree", "add", "-q", str(other), "-b", "autre")
    extra = replace(BUNDLE, rules={**BUNDLE.rules, "extra": ([], "Autre.")})
    _sync(repo, home)
    _sync(other, home, extra)
    assert shared_root(other) == shared_root(repo) == (repo / ".git").resolve()
    assert _status(repo) == _status(other) == ""

    # The entry stays while the other worktree uses it, and a file it hides is named.
    hidden = repo / ".claude/rules/extra.md"
    hidden.write_text("à la main\n", encoding="utf-8")
    assert any("extra.md" in notice for notice in _sync(repo, home).notices)
    assert "rules/extra.md" in (repo / ".git/info/exclude").read_text(encoding="utf-8")

    _sync(other, home)
    assert "rules/extra.md" not in (repo / ".git/info/exclude").read_text(encoding="utf-8")
    assert ".claude/rules/extra.md" in _status(repo)


def test_a_listed_checkout_of_another_repository_is_ignored(
    repo: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mine, foreign = tmp_path / "mine", tmp_path / "foreign"
    _git(repo, "worktree", "add", "-q", str(mine), "-b", "mine")
    foreign.mkdir()
    _git(foreign, "init", "-q")
    (repo / ".git" / "worktrees" / "mine" / "gitdir").write_text(
        f"{(foreign / '.git').as_posix()}\n", encoding="utf-8"
    )

    assert [path.resolve() for path in worktrees(repo)] == [repo.resolve()]

    real = repo_git.shared_root

    def fails_on_foreign(path: Path) -> Path:
        if path.resolve() == foreign.resolve():
            raise repo_git.RepoGitError("busy")
        return real(path)

    monkeypatch.setattr(repo_git, "shared_root", fails_on_foreign)
    assert [path.resolve() for path in worktrees(repo)] == [repo.resolve()]


@pytest.mark.skipif(os.name != "nt", reason="NTFS junctions")
def test_a_junction_is_never_followed(repo: Path, home: Path, tmp_path: Path) -> None:
    import _winapi

    outside = tmp_path / "ailleurs"
    outside.mkdir()
    (repo / ".claude").mkdir()
    _winapi.CreateJunction(str(outside), str(repo / ".claude/rules"))

    result = _sync(repo, home)

    assert not list(outside.iterdir())
    assert ".agents/rules/canon.md" in result.modified
    assert (repo / ".claude/agents/scout.md").is_file()


def test_the_lock_is_shared_and_a_damaged_manifest_erases_nothing(repo: Path, home: Path) -> None:
    from studio_client.linked_files import projection_lock

    with (
        projection_lock(local_state(repo, home).shared, RuntimeError),
        pytest.raises(RepoProjectionBusy),
    ):
        _sync(repo, home)

    _sync(repo, home)
    local_state(repo, home).manifest.write_text("[]", encoding="utf-8")
    assert not generated_paths(repo, home)
    result = _sync(repo, home, ProjectionBundle())
    assert not result.removed and (repo / ".claude/rules/canon.md").is_file()


def test_a_folder_without_git_is_still_served(tmp_path: Path, home: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    _sync(plain, home)
    assert (plain / ".claude/rules/canon.md").is_file()
