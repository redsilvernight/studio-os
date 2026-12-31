"""The shared write engine: every interruption resumes, no local edit is lost."""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from studio_client import linked_files
from studio_client.drift import hash_text
from studio_client.linked_files import (
    Change,
    ManagedFile,
    Outcome,
    apply_files,
    is_settled,
    load_pending,
    observe_state,
    projection_lock,
    undo_changes,
)

EMPTY = {"schema_version": 1, "rows": {}}


class Interrupted(BaseException):
    """Stands for a killed process: no handler of the engine may catch it."""


def paths(home: Path, name: str = "a.md") -> tuple[Path, Path, Path]:
    return (
        home / ".agents" / "rules" / name,
        home / ".claude" / "rules" / name,
        home / ".studio-os" / "manifest.json",
    )


def sync(home: Path, text: str | None, name: str = "a.md") -> Outcome:
    """One pass as the callers do it: what is on disk is accepted only if it is ours."""
    source, link, manifest = paths(home, name)
    before = manifest.read_text(encoding="utf-8") if manifest.is_file() else None
    rows: dict[str, str] = json.loads(before)["rows"] if before else {}
    ours = set(load_pending(manifest).get(f".agents/rules/{name}", ()))
    ours |= {rows[name]} if name in rows else set()

    def final(unsettled: frozenset[Path]) -> dict[str, Any]:
        kept = dict(rows)
        if source not in unsettled:
            kept.pop(name, None)
            if text is not None:
                kept[name] = hash_text(text)
        return {"schema_version": 1, "rows": kept}

    return apply_files(
        home,
        manifest,
        [ManagedFile(source, text, link, frozenset(ours))],
        before=before,
        empty=EMPTY,
        final=final,
    )


def assert_linked(home: Path, text: str) -> None:
    source, link, manifest = paths(home)
    assert source.read_text(encoding="utf-8") == text
    assert link.read_text(encoding="utf-8") == text
    assert os.path.samefile(source, link)
    payload = json.loads(manifest.read_text(encoding="utf-8"))
    assert "pending" not in payload
    assert payload["placement"] == {".claude/rules/a.md": "link"}
    assert payload["rows"] == {"a.md": hash_text(text)}
    leftovers = [p for p in home.rglob("*.tmp")]
    assert leftovers == []


def interrupt(monkeypatch: pytest.MonkeyPatch, step: int, *, after: bool) -> Callable[[], int]:
    """Kill the pass at the ``step``-th change of the disk, before or after it lands."""
    count = 0

    def wrap(real: Callable[..., Any]) -> Callable[..., Any]:
        def run(*args: Any, **kwargs: Any) -> Any:
            nonlocal count
            count += 1
            if count == step and not after:
                raise Interrupted
            result = real(*args, **kwargs)
            if count == step:
                raise Interrupted
            return result

        return run

    monkeypatch.setattr(linked_files.os, "replace", wrap(os.replace))
    monkeypatch.setattr(linked_files.os, "link", wrap(os.link))
    return lambda: count


def test_first_write_links_then_update_relinks(tmp_path: Path) -> None:
    sync(tmp_path, "v1\n")
    assert_linked(tmp_path, "v1\n")
    outcome = sync(tmp_path, "v2\n")
    assert outcome.written == list(paths(tmp_path)[:2])
    assert_linked(tmp_path, "v2\n")


def test_second_pass_writes_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sync(tmp_path, "v1\n")
    changes = interrupt(monkeypatch, 0, after=False)
    assert sync(tmp_path, "v1\n").written == []
    assert changes() == 0


@pytest.mark.parametrize("after", [False, True])
@pytest.mark.parametrize("step", range(1, 6))
@pytest.mark.parametrize("start", [None, "v1\n"])
def test_interruption_at_every_step_then_a_third_version(
    tmp_path: Path, step: int, after: bool, start: str | None
) -> None:
    """v1 -> v2 cut at each step, v3 cut at the same step, then v3 completes."""
    if start is not None:
        sync(tmp_path, start)
    for text in ("v2\n", "v3\n"):
        with pytest.MonkeyPatch.context() as patch:
            interrupt(patch, step, after=after)
            with pytest.raises(Interrupted):
                sync(tmp_path, text)
    source, link, manifest = paths(tmp_path)
    recorded = load_pending(manifest).get(".agents/rules/a.md", frozenset())
    rows = json.loads(manifest.read_text(encoding="utf-8"))["rows"] if manifest.is_file() else {}
    for path in (source, link):
        if path.is_file():
            text = path.read_text(encoding="utf-8")
            digest = hash_text(text)
            assert observe_state(text, digest, "v4\n", rows.get("a.md"), recorded) == "outdated"
    assert sync(tmp_path, "v3\n").refused == []
    assert_linked(tmp_path, "v3\n")


def test_the_steps_above_cover_the_whole_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    changes = interrupt(monkeypatch, 0, after=False)
    sync(tmp_path, "v1\n")
    # Journal, source, hard link, destination, manifest.
    assert changes() == 5


@pytest.mark.parametrize("edited", [0, 1])
def test_a_local_edit_of_either_name_is_never_replaced(tmp_path: Path, edited: int) -> None:
    sync(tmp_path, "v1\n")
    both = paths(tmp_path)[:2]
    both[edited].unlink()  # an editor that saves by replacing breaks the link
    both[edited].write_text("mine\n", encoding="utf-8")
    outcome = sync(tmp_path, "v2\n")
    assert outcome.refused == [both[0]] and outcome.written == []
    assert both[edited].read_text(encoding="utf-8") == "mine\n"
    assert both[1 - edited].read_text(encoding="utf-8") == "v1\n"
    rows = json.loads(paths(tmp_path)[2].read_text(encoding="utf-8"))["rows"]
    assert rows == {"a.md": hash_text("v1\n")}


@pytest.mark.parametrize("edited", [0, 1])
def test_an_edit_saved_just_before_the_replacement_survives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, edited: int
) -> None:
    sync(tmp_path, "v1\n")
    path = paths(tmp_path)[edited]
    # The user saves once the new content is ready on disk, before it takes the name.
    name = "fsync" if edited == 0 else "link"
    real = getattr(os, name)

    def save(*args: Any) -> None:
        real(*args)
        staged = list(paths(tmp_path)[0].parent.glob("*.tmp"))
        if edited == 1 or staged:
            path.write_text("mine\n", encoding="utf-8")

    monkeypatch.setattr(linked_files.os, name, save)
    outcome = sync(tmp_path, "v2\n")
    assert path.read_text(encoding="utf-8") == "mine\n"
    assert outcome.refused == [paths(tmp_path)[0]]


def test_same_content_with_a_broken_link_is_linked_again(tmp_path: Path) -> None:
    sync(tmp_path, "v1\n")
    source, link, _ = paths(tmp_path)
    link.unlink()
    link.write_text("v1\n", encoding="utf-8")
    assert not is_settled([ManagedFile(source, "v1\n", link)], {}, tmp_path)
    assert sync(tmp_path, "v1\n").written == []
    assert_linked(tmp_path, "v1\n")
    assert is_settled([ManagedFile(source, "v1\n", link)], {}, tmp_path)


@pytest.mark.parametrize("case", ["cross_device", "distinct_file"])
def test_copy_only_where_links_are_impossible_then_link_again(tmp_path: Path, case: str) -> None:
    source, link, manifest = paths(tmp_path)

    def refuse(*_: Any, **__: Any) -> None:
        exc = OSError(18, "cross-device")
        exc.winerror = 17
        raise exc

    def distinct(src: Path, dst: Path) -> None:
        Path(dst).write_bytes(Path(src).read_bytes())

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(linked_files.os, "link", refuse if case == "cross_device" else distinct)
        sync(tmp_path, "v1\n")
        sync(tmp_path, "v2\n")
    assert link.read_text(encoding="utf-8") == "v2\n" and not os.path.samefile(source, link)
    placement = json.loads(manifest.read_text(encoding="utf-8"))["placement"]
    assert placement == {".claude/rules/a.md": "copy"}
    sync(tmp_path, "v2\n")
    assert_linked(tmp_path, "v2\n")


@pytest.mark.parametrize("call", ["link", "replace"])
def test_a_file_in_use_is_retried_not_copied(tmp_path: Path, call: str) -> None:
    sync(tmp_path, "v1\n")
    source, link, manifest = paths(tmp_path)
    real = getattr(os, call)

    def locked(src: Any, dst: Any, *args: Any) -> None:
        if ".claude" in str(dst):
            raise PermissionError(13, "in use")
        real(src, dst, *args)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(linked_files.os, call, locked)
        outcome = sync(tmp_path, "v2\n")
    assert outcome.retry == [source] and outcome.refused == []
    assert link.read_text(encoding="utf-8") == "v1\n"
    assert load_pending(manifest) == {".agents/rules/a.md": {hash_text("v2\n")}}
    assert sync(tmp_path, "v2\n").retry == []
    assert_linked(tmp_path, "v2\n")


@pytest.mark.skipif(os.name != "nt", reason="Windows sharing rules")
def test_a_really_open_file_does_not_stop_the_others(tmp_path: Path) -> None:
    sync(tmp_path, "v1\n")
    source, link, manifest = paths(tmp_path)
    other = ManagedFile(tmp_path / ".agents/rules/b.md", "b\n", tmp_path / ".claude/rules/b.md")
    with source.open("rb"):
        outcome = apply_files(
            tmp_path,
            manifest,
            [ManagedFile(source, "v2\n", link, frozenset({hash_text("v1\n")})), other],
            before=manifest.read_text(encoding="utf-8"),
            empty=EMPTY,
            final=lambda _: {"schema_version": 1, "rows": {"a.md": hash_text("v1\n")}},
        )
    assert outcome.retry == [source]
    assert other.link is not None and other.link.read_text(encoding="utf-8") == "b\n"
    sync(tmp_path, "v2\n")
    assert source.read_text(encoding="utf-8") == link.read_text(encoding="utf-8") == "v2\n"


@pytest.mark.parametrize("name", [0, 1])
def test_a_file_unreadable_at_first_does_not_stop_the_others(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: int
) -> None:
    """An editor saving by rename denies access for an instant."""
    sync(tmp_path, "v1\n")
    source, link, manifest = paths(tmp_path)
    busy, real, denied = (source, link)[name], Path.read_bytes, []

    def read(path: Path) -> bytes:
        if path == busy and not denied:
            denied.append(path)
            raise PermissionError(13, "in use")
        return real(path)

    monkeypatch.setattr(Path, "read_bytes", read)
    other = ManagedFile(tmp_path / ".agents/rules/b.md", "b\n", tmp_path / ".claude/rules/b.md")
    outcome = apply_files(
        tmp_path,
        manifest,
        [ManagedFile(source, "v2\n", link, frozenset({hash_text("v1\n")})), other],
        before=manifest.read_text(encoding="utf-8"),
        empty=EMPTY,
        final=lambda _: {"schema_version": 1, "rows": {"a.md": hash_text("v1\n")}},
    )
    assert denied and outcome.retry == [source] and outcome.refused == []
    assert outcome.written == list(other.paths)
    assert source.read_text(encoding="utf-8") == link.read_text(encoding="utf-8") == "v1\n"
    assert sync(tmp_path, "v2\n").retry == []
    assert source.read_text(encoding="utf-8") == link.read_text(encoding="utf-8") == "v2\n"


def test_undo_keeps_a_new_file_edited_since(tmp_path: Path) -> None:
    edited, untouched = tmp_path / "edited.md", tmp_path / "untouched.md"
    edited.write_bytes(b"mine")
    untouched.write_bytes(b"new")
    undo_changes([Change(edited, None, b"new"), Change(untouched, None, b"new")])
    assert edited.read_bytes() == b"mine"
    assert not untouched.exists()


@pytest.mark.parametrize("before", [None, b"old manifest"])
def test_undo_stops_at_the_manifest_of_another_pass(tmp_path: Path, before: bytes | None) -> None:
    rule, manifest = tmp_path / "a.md", tmp_path / "manifest.json"
    rule.write_bytes(b"new")
    manifest.write_bytes(b"theirs")
    undo_changes([Change(rule, b"old", b"new"), Change(manifest, before, b"ours", manifest=True)])
    assert (rule.read_bytes(), manifest.read_bytes()) == (b"new", b"theirs")


def redirect(link: Path, target: Path) -> None:
    link.parent.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True
        )
    else:
        link.symlink_to(target, target_is_directory=True)


@pytest.mark.parametrize("side", [".agents", ".claude"])
def test_a_junction_is_neither_written_nor_deleted_through(tmp_path: Path, side: str) -> None:
    home, outside = tmp_path / "home", tmp_path / "outside"
    outside.mkdir()
    (outside / "a.md").write_text("v1\n", encoding="utf-8")
    redirect(home / side / "rules", outside)
    source, link, manifest = paths(home)
    for text in ("v1\n", None):
        outcome = apply_files(
            home,
            manifest,
            [ManagedFile(source, text, link, frozenset({hash_text("v1\n")}))],
            before=manifest.read_text(encoding="utf-8") if manifest.is_file() else None,
            empty=EMPTY,
            final=lambda _: EMPTY,
        )
        assert outcome.refused == [source]
    assert [p.name for p in outside.iterdir()] == ["a.md"]
    assert (outside / "a.md").read_text(encoding="utf-8") == "v1\n"


def test_removal_deletes_the_link_first_and_prunes_only_empty_folders(tmp_path: Path) -> None:
    source = tmp_path / ".agents/skills/k/scripts/run.py"
    link = tmp_path / ".claude/skills/k/scripts/run.py"
    manifest = tmp_path / ".studio-os/manifest.json"
    item = ManagedFile(source, "x\n", link, frozenset({hash_text("x\n")}))

    def run(entry: ManagedFile) -> Outcome:
        return apply_files(
            tmp_path,
            manifest,
            [entry],
            before=manifest.read_text(encoding="utf-8") if manifest.is_file() else None,
            empty=EMPTY,
            final=lambda _: EMPTY,
        )

    run(item)
    mine = link.parents[1] / "notes.md"
    mine.write_text("mine\n", encoding="utf-8")
    assert run(ManagedFile(source, None, link, item.seen)).removed == [link, source]
    assert not (tmp_path / ".agents/skills/k").exists()
    assert (tmp_path / ".agents/skills").is_dir()
    assert mine.read_text(encoding="utf-8") == "mine\n" and not link.parent.exists()


def test_removal_keeps_a_file_whose_content_is_no_longer_ours(tmp_path: Path) -> None:
    sync(tmp_path, "v1\n")
    source, link, _ = paths(tmp_path)
    source.write_text("mine\n", encoding="utf-8")  # in place: both names change
    assert sync(tmp_path, None).refused == [source]
    assert link.read_text(encoding="utf-8") == source.read_text(encoding="utf-8") == "mine\n"


def test_one_writer_at_a_time(tmp_path: Path) -> None:
    with projection_lock(tmp_path, BlockingIOError):
        with pytest.raises(BlockingIOError), projection_lock(tmp_path, BlockingIOError):
            pass
    with projection_lock(tmp_path, BlockingIOError):
        pass
