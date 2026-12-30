"""The home projections written through the shared engine (DEC-0528, step l2)."""

from __future__ import annotations

import json
import os
import tomllib
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from studio_client import linked_files
from studio_client.context.library import LibraryContextItem
from studio_client.daemon.skills_bridge import apply_definition_sync, plan_definition_sync
from studio_client.hook_sync import (
    HookProjection,
    apply_hook_sync,
    plan_hook_sync,
    refresh_approved_hooks,
)
from studio_client.skill_sync import apply_skill_sync, plan_skill_sync
from studio_contracts.library import HookContent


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


@pytest.mark.parametrize("names", [(".agents",), (".claude",), (".agents", ".claude")])
@pytest.mark.parametrize(
    ("kind", "edited"),
    [
        ("skill", "skills/k/SKILL.md"),
        ("skill", "skills/k/refs/a.md"),
        ("rule", "rules/k.md"),
        ("agent_definition", "agents/k.md"),
    ],
)
def test_an_element_edited_then_retired_is_a_visible_conflict(
    tmp_path: Path, kind: str, edited: str, names: tuple[str, ...]
) -> None:
    files = (("refs/a.md", "A\n"),) if kind == "skill" else ()
    sync(tmp_path, item("k", kind, "body", files=files))
    claude = tmp_path / ".claude" / edited
    original = claude.read_bytes()
    source = tmp_path / ".agents" / edited.replace("agents/", "definitions/")
    changed = [source if name == ".agents" else claude for name in names]
    for path in changed:  # as an editor saves: under this one name
        path.unlink()
        path.write_text("mine\n", encoding="utf-8")
    manifest, field = (
        ("library-skills-manifest.json", "skills")
        if kind == "skill"
        else ("library-definitions-manifest.json", "items")
    )
    gone = item("k", kind, "body", version=2, deprecated=True)
    for _ in range(2):
        plans = (
            plan_skill_sync(tmp_path, [gone] if kind == "skill" else []),
            plan_definition_sync(tmp_path, [gone] if kind != "skill" else []),
        )
        assert set(changed) <= {t.path for plan in plans for t in plan.locally_modified}
        results = sync(tmp_path, gone)
        assert set(changed) <= {path for result in results for path in result.conflicts}
        assert all(path.read_text(encoding="utf-8") == "mine\n" for path in changed)
        assert "k" in rows(tmp_path, manifest, field)
    # The conflict alone asks for no further pass, and ends once the content is back.
    assert not any(plan.needs_apply for plan in plans)
    for path in (source, claude):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(original)
    results = sync(tmp_path, gone)
    assert not source.exists() and not claude.exists()
    assert not any(result.conflicts for result in results)
    assert "k" not in rows(tmp_path, manifest, field)


def hook(body: str = "echo one\n", *, version: int = 1, key: str = "guard") -> HookProjection:
    content = HookContent.model_validate(
        {
            "content_schema": "studio.library.hook/v1",
            "event": "pre_tool",
            "matcher": "Bash",
            "scripts": [{"os": "any", "shell": "bash", "body": body}],
        }
    )
    return HookProjection(key, version, "active", "studio", "Guard", content)


def retired(key: str = "guard") -> HookProjection:
    return replace(hook(key=key), deprecated=True)


def approve(home: Path, *hooks: HookProjection) -> None:
    apply_hook_sync(plan_hook_sync(home, hooks, consent=[h.stable_key for h in hooks]))


def command_count(home: Path, key: str = "guard") -> int:
    path = home / ".claude/settings.json"
    return path.read_text(encoding="utf-8").count(f"{key}.sh") if path.is_file() else 0


SCRIPT = ".claude/studio-hooks/guard.sh"
SOURCE = ".agents/hooks/guard.sh"


def test_a_new_or_changed_hook_waits_for_its_exact_approval(tmp_path: Path) -> None:
    assert refresh_approved_hooks(tmp_path, [hook()]) is None
    assert list(tmp_path.iterdir()) == []
    approve(tmp_path, hook())
    assert os.path.samefile(tmp_path / SCRIPT, tmp_path / SOURCE)
    assert refresh_approved_hooks(tmp_path, [hook()]) is None

    newer = hook("echo two\n", version=2)
    refresh_approved_hooks(tmp_path, [newer, hook("echo new\n", key="other")])
    assert (tmp_path / SCRIPT).read_text(encoding="utf-8") == "echo one\n"
    assert command_count(tmp_path) == 1 and command_count(tmp_path, "other") == 0
    # While version two waits, a lost script comes back from what was approved.
    (tmp_path / SCRIPT).unlink()
    (tmp_path / SOURCE).unlink()
    result = refresh_approved_hooks(tmp_path, [newer])
    assert result is not None and len(result.written) == 2 and not result.conflicts
    assert (tmp_path / SCRIPT).read_text(encoding="utf-8") == "echo one\n"
    assert plan_hook_sync(tmp_path, [newer]).retained == ("guard",)


@pytest.mark.parametrize("name", [SCRIPT, SOURCE])
def test_an_edited_hook_script_is_reported_and_never_removed(tmp_path: Path, name: str) -> None:
    approve(tmp_path, hook())
    (tmp_path / name).write_text("echo mine\n", encoding="utf-8")
    for library in ([hook()], [hook("echo two\n", version=2)], [retired()], [retired()]):
        gone = library == [retired()]
        result = refresh_approved_hooks(tmp_path, library)
        assert result is not None and tmp_path / name in result.conflicts
        assert not result.written or gone
        assert rows(tmp_path, "library-hooks-manifest.json", "hooks").keys() == {"guard"}
        assert (tmp_path / SCRIPT).read_text(encoding="utf-8") == "echo mine\n"
        assert command_count(tmp_path) == (0 if gone else 1)
    # The explicit agreement puts the approved content back, after a backup.
    (tmp_path / ".claude/settings.json").unlink()
    result = refresh_approved_hooks(tmp_path, [hook()])
    assert result is not None and result.conflicts and command_count(tmp_path) == 0
    plan = plan_hook_sync(tmp_path, [hook()], consent=["guard"])
    assert len(apply_hook_sync(plan, overwrite=True).backups) == 2
    assert os.path.samefile(tmp_path / SCRIPT, tmp_path / SOURCE)
    assert (tmp_path / SCRIPT).read_text(encoding="utf-8") == "echo one\n"


def test_a_command_edited_by_hand_is_not_doubled(tmp_path: Path) -> None:
    approve(tmp_path, hook())
    path = tmp_path / ".claude/settings.json"
    text = path.read_text(encoding="utf-8").replace('"bash ', '"bash -x ')
    path.write_text(text, encoding="utf-8")
    refresh_approved_hooks(tmp_path, [hook()])
    assert path.read_text(encoding="utf-8") == text


def test_a_hook_missing_from_the_answer_keeps_running_and_is_reported(tmp_path: Path) -> None:
    approve(tmp_path, hook(), hook(key="other"))
    for library in ([hook(key="other")], []):
        refresh_approved_hooks(tmp_path, library)
        assert os.path.samefile(tmp_path / SCRIPT, tmp_path / SOURCE)
        assert command_count(tmp_path) == 1
        plan = plan_hook_sync(tmp_path, library)
        assert "guard" in plan.absent and plan.removed == () and plan.is_current
    # It can still be stopped, and comes back under the same approval.
    assert refresh_approved_hooks(tmp_path, [hook(), hook(key="other")]) is None
    apply_hook_sync(plan_hook_sync(tmp_path, [], disable=["guard"]))
    assert command_count(tmp_path) == 0 and not (tmp_path / SOURCE).exists()
    assert command_count(tmp_path, "other") == 1


def test_a_retired_hook_goes_away_with_its_two_names(tmp_path: Path) -> None:
    approve(tmp_path, hook(), hook(key="other"))
    result = refresh_approved_hooks(tmp_path, [retired(), hook(key="other")])
    assert result is not None and not result.conflicts and len(result.deleted) == 2
    assert plan_hook_sync(tmp_path, [retired(), hook(key="other")]).is_current
    assert not (tmp_path / SOURCE).exists() and not (tmp_path / SCRIPT).exists()
    assert command_count(tmp_path) == 0 and command_count(tmp_path, "other") == 1


def test_an_installation_from_an_older_version_is_linked(tmp_path: Path) -> None:
    approve(tmp_path, hook())
    manifest = tmp_path / ".studio-os/library-hooks-manifest.json"
    payload = json.loads(manifest.read_text(encoding="utf-8"))
    del payload["placement"]
    manifest.write_text(json.dumps(payload), encoding="utf-8")
    (tmp_path / SOURCE).unlink()
    result = refresh_approved_hooks(tmp_path, [hook()])
    assert result is not None and not result.conflicts
    assert os.path.samefile(tmp_path / SCRIPT, tmp_path / SOURCE)


@pytest.mark.parametrize("action", ["install", "update", "retire"])
def test_hooks_interrupted_at_any_step_are_finished_by_the_next_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str
) -> None:
    class Killed(BaseException):
        pass

    real = os.replace
    for stop in range(1, 20):
        home = tmp_path / str(stop)
        home.mkdir()
        if action != "install":
            approve(home, hook())
        calls = 0

        def interrupted(source: Any, target: Any, stop: int = stop) -> None:
            nonlocal calls
            calls += 1
            if calls == stop:
                raise Killed
            real(source, target)

        wanted = hook("echo two\n", version=2)
        library = [retired()] if action == "retire" else [wanted]
        monkeypatch.setattr(linked_files.os, "replace", interrupted)
        try:
            if action == "retire":
                refresh_approved_hooks(home, library)
            else:
                approve(home, wanted)
        except Killed:
            pass
        else:
            assert stop > 2
            return
        finally:
            monkeypatch.setattr(linked_files.os, "replace", real)
        # Killed before the approval was recorded: nothing new may run.
        consents = (home / ".studio/hook-consent.json").is_file() and json.loads(
            (home / ".studio/hook-consent.json").read_text(encoding="utf-8")
        ).get("guard")
        result = refresh_approved_hooks(home, library)
        assert result is None or not (result.conflicts or result.retry)
        text = (home / SCRIPT).read_text(encoding="utf-8") if (home / SCRIPT).is_file() else None
        if action == "retire":
            assert text is None and command_count(home) == 0
        elif consents == wanted.fingerprint:
            assert text == "echo two\n" and command_count(home) == 1
            assert os.path.samefile(home / SCRIPT, home / SOURCE)
        else:
            assert text == ("echo one\n" if action == "update" else None)
        assert plan_hook_sync(home, library).is_current
    raise AssertionError("never completed")


def test_a_script_stays_while_settings_still_call_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    approve(tmp_path, hook())
    real = os.replace

    def locked(source: Any, target: Any) -> None:
        if Path(target) == tmp_path / ".claude/settings.json":
            raise PermissionError(13, "in use", str(target), 5)
        real(source, target)

    monkeypatch.setattr(linked_files.os, "replace", locked)
    result = refresh_approved_hooks(tmp_path, [retired()])
    assert result is not None and result.retry and not result.deleted and not result.backups
    assert (tmp_path / SCRIPT).is_file()
    monkeypatch.setattr(linked_files.os, "replace", real)
    refresh_approved_hooks(tmp_path, [retired()])
    assert command_count(tmp_path) == 0 and not (tmp_path / SCRIPT).exists()
