"""The home projections written through the shared engine (DEC-0528, step l2)."""

from __future__ import annotations

import json
import os
import tomllib
from pathlib import Path
from typing import Any

import pytest
from studio_client import linked_files
from studio_client.context.library import LibraryContextItem
from studio_client.daemon.skills_bridge import apply_definition_sync, plan_definition_sync
from studio_client.skill_sync import apply_skill_sync, plan_skill_sync


def item(
    key: str, kind: str, text: str, *, version: int = 1, deprecated: bool = False, files: Any = ()
) -> LibraryContextItem:
    return LibraryContextItem(
        library_kind=kind,
        stable_key=key,
        version=version,
        version_origin="active",
        scope="studio",
        title=key,
        text=text,
        content_schema=f"studio.library.{kind}/v1",
        deprecated=deprecated,
        files=files,
    )


def sync(home: Path, *items: LibraryContextItem) -> tuple[Any, Any]:
    skills = [i for i in items if i.library_kind == "skill"]
    others = [i for i in items if i.library_kind != "skill"]
    return (
        apply_skill_sync(plan_skill_sync(home, skills)),
        apply_definition_sync(plan_definition_sync(home, others)),
    )


def rows(home: Path, name: str, field: str) -> dict[str, Any]:
    payload = json.loads((home / ".studio-os" / name).read_text(encoding="utf-8"))
    return {row["stable_key"]: row for row in payload[field]}


def test_every_kind_is_one_file_with_two_names(tmp_path: Path) -> None:
    sync(
        tmp_path,
        item("s", "skill", "body", files=(("refs/a.md", "A\n"),)),
        item("r", "rule", "body"),
        item("a", "agent_definition", "body"),
    )
    for source, link in (
        (".agents/skills/s/SKILL.md", ".claude/skills/s/SKILL.md"),
        (".agents/skills/s/refs/a.md", ".claude/skills/s/refs/a.md"),
        (".agents/rules/r.md", ".claude/rules/r.md"),
        (".agents/definitions/a.md", ".claude/agents/a.md"),
    ):
        assert os.path.samefile(tmp_path / source, tmp_path / link)
    assert not (tmp_path / ".codex").exists()


def test_a_broken_link_is_repaired_without_any_conflict(tmp_path: Path) -> None:
    rule = item("r", "rule", "body")
    sync(tmp_path, rule)
    link = tmp_path / ".claude/rules/r.md"
    text = link.read_text(encoding="utf-8")
    link.unlink()
    link.write_text(text, encoding="utf-8")
    plan = plan_definition_sync(tmp_path, [rule])
    assert not plan.missing and not plan.outdated and not plan.locally_modified
    assert plan.needs_apply
    apply_definition_sync(plan)
    assert os.path.samefile(link, tmp_path / ".agents/rules/r.md")
    assert not plan_definition_sync(tmp_path, [rule]).needs_apply


def test_an_element_absent_from_the_answer_keeps_its_files_and_record(tmp_path: Path) -> None:
    sync(tmp_path, item("s", "skill", "x"), item("r", "rule", "x"), item("q", "rule", "x"))
    sync(tmp_path, item("q", "rule", "y"))
    assert (tmp_path / ".claude/skills/s/SKILL.md").is_file()
    assert (tmp_path / ".claude/rules/r.md").is_file()
    assert set(rows(tmp_path, "library-skills-manifest.json", "skills")) == {"s"}
    assert set(rows(tmp_path, "library-definitions-manifest.json", "items")) == {"q", "r"}
    _, result = sync(tmp_path, item("r", "rule", "x", deprecated=True))
    assert len(result.removed) == 2 and not (tmp_path / ".agents/rules/r.md").exists()


def test_a_conflict_keeps_the_known_base_until_it_is_settled(tmp_path: Path) -> None:
    sync(tmp_path, item("r", "rule", "one"), item("s", "skill", "one"))
    kept: dict[Path, str] = {}
    for path in (tmp_path / ".agents/rules/r.md", tmp_path / ".agents/skills/s/SKILL.md"):
        kept[path] = path.read_text(encoding="utf-8")
        path.write_text("mine\n", encoding="utf-8")
    newer = (item("r", "rule", "two", version=2), item("s", "skill", "two", version=2))
    for result in sync(tmp_path, *newer):
        assert not result.written and len(result.conflicts) == 2
    assert rows(tmp_path, "library-skills-manifest.json", "skills")["s"]["version"] == 1
    # The user undoes the edit: the file is ours again, the update goes through.
    for path, text in kept.items():
        path.write_text(text, encoding="utf-8")
    for result in sync(tmp_path, *newer):
        assert len(result.written) == 2 and not result.conflicts


@pytest.mark.parametrize("stop", range(1, 9))
def test_v1_to_v2_interrupted_then_v3_never_looks_like_a_local_edit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stop: int
) -> None:
    def version(number: int) -> tuple[LibraryContextItem, ...]:
        return (
            item("s", "skill", f"v{number}", version=number, files=(("a.md", f"{number}\n"),)),
            item("a", "agent_definition", f"v{number}", version=number),
        )

    (tmp_path / ".codex").mkdir()
    sync(tmp_path, *version(1))
    calls = 0
    real = os.replace

    class Killed(BaseException):
        pass

    def replace(source: Any, target: Any) -> None:
        nonlocal calls
        calls += 1
        if calls == stop:
            raise Killed
        real(source, target)

    monkeypatch.setattr(linked_files.os, "replace", replace)
    with pytest.raises(Killed):
        sync(tmp_path, *version(2))
    monkeypatch.setattr(linked_files.os, "replace", real)

    for result in sync(tmp_path, *version(3)):
        assert not result.conflicts and not result.retry
    for path in (".agents/skills/s/SKILL.md", ".claude/agents/a.md", ".codex/agents/a.toml"):
        assert "v3" in (tmp_path / path).read_text(encoding="utf-8")
    assert os.path.samefile(tmp_path / ".agents/skills/s/a.md", tmp_path / ".claude/skills/s/a.md")
    assert "pending" not in (tmp_path / ".studio-os/library-skills-manifest.json").read_text()


@pytest.mark.parametrize(
    "body", ["Relit.\n\nSans rien modifier : l'auteur corrige.", "a ''' b \x7f"]
)
def test_codex_receives_its_own_agent_file(tmp_path: Path, body: str) -> None:
    (tmp_path / ".codex" / "agents").mkdir(parents=True)
    own = tmp_path / ".codex/agents/mine.toml"
    own.write_text('name = "mine"\n', encoding="utf-8")
    sync(tmp_path, item("reviewer", "agent_definition", body), item("r", "rule", "x"))
    path = tmp_path / ".codex/agents/reviewer.toml"
    payload = tomllib.loads(path.read_text(encoding="utf-8"))
    assert payload["name"] == payload["description"] == "reviewer"
    assert payload["developer_instructions"].endswith(f"\n{body}\n")
    assert sorted(p.name for p in path.parent.iterdir()) == ["mine.toml", "reviewer.toml"]

    path.write_text(path.read_text(encoding="utf-8") + "# mine\n", encoding="utf-8")
    _, result = sync(tmp_path, item("reviewer", "agent_definition", "new", version=2))
    assert result.conflicts == (path,) and len(result.written) == 2
    _, result = sync(tmp_path, item("reviewer", "agent_definition", "new", deprecated=True))
    assert path.is_file() and own.is_file() and len(result.removed) == 2


def test_a_redirected_folder_is_a_conflict_not_a_write_elsewhere(tmp_path: Path) -> None:
    home, elsewhere = tmp_path / "home", tmp_path / "elsewhere"
    elsewhere.mkdir()
    (home / ".claude").mkdir(parents=True)
    try:
        (home / ".claude" / "rules").symlink_to(elsewhere, target_is_directory=True)
    except OSError:
        import _winapi

        _winapi.CreateJunction(str(elsewhere), str(home / ".claude" / "rules"))
    _, result = sync(home, item("r", "rule", "x"), item("a", "agent_definition", "x"))
    assert result.conflicts == (home / ".claude/rules/r.md",)
    assert list(elsewhere.iterdir()) == []
    assert (home / ".claude/agents/a.md").is_file()


def test_a_file_in_use_waits_for_the_next_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sync(tmp_path, item("r", "rule", "one"), item("q", "rule", "one"))
    real = os.replace

    def locked(source: Any, target: Any) -> None:
        if Path(target) == tmp_path / ".claude/rules/r.md":
            raise PermissionError(13, "in use", str(target), 5)
        real(source, target)

    newer = (item("r", "rule", "two", version=2), item("q", "rule", "two", version=2))
    monkeypatch.setattr(linked_files.os, "replace", locked)
    _, result = sync(tmp_path, *newer)
    assert result.retry == (tmp_path / ".agents/rules/r.md",) and not result.conflicts
    assert "two" in (tmp_path / ".claude/rules/q.md").read_text(encoding="utf-8")
    monkeypatch.setattr(linked_files.os, "replace", real)
    plan = plan_definition_sync(tmp_path, newer)
    assert plan.needs_apply and not plan.locally_modified
    apply_definition_sync(plan)
    assert os.path.samefile(tmp_path / ".claude/rules/r.md", tmp_path / ".agents/rules/r.md")
