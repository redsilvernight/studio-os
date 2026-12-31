"""A copy of what is about to be replaced never goes through a link."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import pytest
from studio_client.daemon.skills_bridge import apply_definition_sync, plan_definition_sync
from studio_client.hook_sync import HookSyncError
from studio_client.hooks import HARNESSES
from studio_client.machine_setup import apply_hooks, plan_hooks
from studio_client.repo_git import local_state
from studio_client.repo_projection import RepoProjectionError
from studio_client.skill_sync import SkillSyncError, apply_skill_sync, plan_skill_sync

from tests.client import test_hook_sync as hooks
from tests.client import test_repo_projection as repos
from tests.client.test_linked_files import redirect
from tests.client.test_skill_sync import _projection


def _skill(home: Path) -> tuple[Path, Callable[[], object]]:
    item = _projection()
    apply_skill_sync(plan_skill_sync(home, [item]))
    return home / ".claude/skills/studio-git-flow/SKILL.md", lambda: apply_skill_sync(
        plan_skill_sync(home, [item]), overwrite=True
    )


def _rule(home: Path) -> tuple[Path, Callable[[], object]]:
    item = replace(_projection(), library_kind="rule")
    apply_definition_sync(plan_definition_sync(home, [item]))
    return home / ".claude/rules/studio-git-flow.md", lambda: apply_definition_sync(
        plan_definition_sync(home, [item]), overwrite=True
    )


@pytest.mark.parametrize(("kind", "prepare"), [("skills", _skill), ("definitions", _rule)])
def test_library_files(
    tmp_path: Path, kind: str, prepare: Callable[[Path], tuple[Path, Callable[[], object]]]
) -> None:
    home, outside = tmp_path / "home", tmp_path / "outside"
    home.mkdir()
    outside.mkdir()
    edited, overwrite = prepare(home)
    edited.write_text("mine\n", encoding="utf-8")
    redirect(home / ".studio-os/backups" / kind, outside)

    with pytest.raises(SkillSyncError, match="passe par un lien"):
        overwrite()

    assert edited.read_text(encoding="utf-8") == "mine\n"
    assert list(outside.iterdir()) == []


def test_hook_settings(tmp_path: Path) -> None:
    home, outside = tmp_path / "home", tmp_path / "outside"
    outside.mkdir()
    hooks._seed_settings(home)
    before = (home / ".claude/settings.json").read_bytes()
    redirect(home / ".studio-os/backups/hooks", outside)
    provider = hooks._Provider()
    provider.publish("guard", 1, hooks._content())

    with pytest.raises(HookSyncError, match="passe par un lien"):
        hooks._sync(home, provider, consent=["guard"])

    assert (home / ".claude/settings.json").read_bytes() == before
    assert list(outside.iterdir()) == []


def test_machine_hooks(tmp_path: Path) -> None:
    home, outside = tmp_path / "home", tmp_path / "outside"
    home.mkdir()
    outside.mkdir()
    item = plan_hooks(home, HARNESSES[:1]).items[0]
    item.target.parent.mkdir(parents=True)
    item.target.write_text("mine\n", encoding="utf-8")
    redirect(home / ".studio-os/backups/setup", outside)

    result = apply_hooks(plan_hooks(home, HARNESSES[:1]), overwrite=frozenset({item.item_id}))

    assert next(row.outcome for row in result.items if row.item_id == item.item_id) == "failed"
    assert item.target.read_text(encoding="utf-8") == "mine\n"
    assert list(outside.iterdir()) == []


def test_repository_files(tmp_path: Path) -> None:
    home, repo, outside = tmp_path / "home", tmp_path / "repo", tmp_path / "outside"
    for folder in (home, repo, outside):
        folder.mkdir()
    repos._git(repo, "init", "-q")
    repos._sync(repo, home)
    edited = repo / ".claude/rules/canon.md"
    edited.write_text("mine\n", encoding="utf-8")
    redirect(local_state(repo, home).checkout / "backups", outside)

    with pytest.raises(RepoProjectionError, match="passe par un lien"):
        repos._sync(repo, home, overwrite=[".agents/rules/canon.md"])

    assert edited.read_text(encoding="utf-8") == "mine\n"
    assert list(outside.iterdir()) == []
