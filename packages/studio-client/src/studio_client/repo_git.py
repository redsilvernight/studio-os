"""What the repository layer asks Git: shared folder, tracked files, worktrees, exclusions.

Nothing here writes to a file Git follows: generated files are ignored through the
`info/exclude` of the common Git directory, which every worktree shares (DEC-0528)."""

from __future__ import annotations

import json
import os
import re
import subprocess
from collections.abc import Iterable
from pathlib import Path

from studio_client.linked_files import atomic_write, redirected

GENERATED_DIRS = (".agents", ".claude", ".codex", ".opencode")
SETTINGS_PATH = ".claude/settings.local.json"
PROJECT_MANIFEST = ".studio-os/library-project-manifest.json"
AUTO_SYNC_PAUSED = ".studio-os/automatic-sync-paused"
"""Left by a rollback: the automatic pass writes nothing here until an explicit one."""
HOOKS_MANIFEST = ".studio-os/library-hooks-manifest.json"
EXCLUDE_BEGIN = "# BEGIN studio-os generated projections"
EXCLUDE_END = "# END studio-os generated projections"


class RepoGitError(RuntimeError):
    """Git could not answer: nothing is written, the reason is reported."""


def git(root: Path, *args: str) -> str | None:
    """Standard output, or `None` outside a repository."""
    try:
        done = subprocess.run(
            ["git", *args],
            cwd=root,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            env={**os.environ, "LC_ALL": "C"},
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        if isinstance(exc, FileNotFoundError) and not any(
            (folder / ".git").exists() for folder in (root, *root.parents)
        ):
            return None  # No Git on this machine, and none needed here.
        raise RepoGitError(f"git did not answer in {root}: {exc}") from exc
    if done.returncode == 0:
        return done.stdout.decode("utf-8", errors="surrogateescape")
    message = done.stderr.decode("utf-8", errors="replace").strip()
    if "not a git repository" in message:
        return None
    raise RepoGitError(f"git {args[0]} failed in {root}: {message[:300]}")


def shared_root(root: Path) -> Path:
    """Where the worktrees of `root` keep what they share; `root` itself without Git."""
    common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    return root if common is None else Path(common.rstrip("\r\n")).resolve()


def project_prefix(root: Path) -> str:
    """The folder of its repository that `root` is, with a final `/`; empty at the top."""
    return (git(root, "rev-parse", "--show-prefix") or "").rstrip("\r\n")


def tracked_files(root: Path, paths: Iterable[str] = GENERATED_DIRS) -> frozenset[str]:
    """The files under `paths` Git follows, relative to `root`."""
    listed = git(root, "ls-files", "-z", "--", *paths)
    return frozenset(filter(None, (listed or "").split("\0")))


def worktrees(root: Path) -> list[Path]:
    """Every checkout of the repository still on disk, `root` alone without Git."""
    listed = git(root, "worktree", "list", "--porcelain", "-z")
    if listed is None:
        return [root]
    found = [
        Path(field.removeprefix("worktree "))
        for field in listed.split("\0")
        if field.startswith("worktree ")
    ]
    return [path for path in found if (path / ".git").exists()]


def generated_paths(root: Path) -> set[str]:
    """What Studio OS generated in one checkout, read from its manifests."""
    paths: set[str] = set()
    for name in (PROJECT_MANIFEST, HOOKS_MANIFEST):
        try:
            payload = json.loads((root / name).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(payload, dict):
            continue
        listed = payload.get("files")
        paths |= set(listed) if isinstance(listed, dict) else set()
        rows = payload.get("hooks")
        for row in rows if isinstance(rows, list) else ():
            script = row.get("script") if isinstance(row, dict) else None
            if isinstance(script, str):
                paths |= {script, ".agents/hooks/" + script.rsplit("/", 1)[1]}
    return {path for path in paths if path.startswith(tuple(f"{d}/" for d in GENERATED_DIRS))}


def refresh_exclude(root: Path, planned: Iterable[str] = ()) -> list[str]:
    """Ignore the generated files of every worktree; one shared block, rebuilt each time.

    The caller holds the shared lock. Returns the handwritten files of `root` that a
    generated file of another worktree now hides from `git status`."""
    located = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude")
    if located is None:
        return []
    exclude = Path(located.rstrip("\r\n"))
    prefix = project_prefix(root)
    own = {*planned, *generated_paths(root)}
    union = {prefix + path for path in own}
    private = (root / ".studio-os").is_dir()
    for other in worktrees(root):
        base = other / prefix if prefix else other
        if base.is_dir():
            union |= {prefix + path for path in generated_paths(base)}
            private = private or (base / ".studio-os").is_dir()
    if union:
        union.add(prefix + SETTINGS_PATH)
    if union or private:
        union.add(f"{prefix}.studio-os/")
    _write_block(exclude, sorted(union))
    hidden = {path.removeprefix(prefix) for path in union} - own - {".studio-os/", SETTINGS_PATH}
    present = {path for path in hidden if (root / path).is_file()}
    return sorted(present - tracked_files(root)) if present else []


def _write_block(exclude: Path, paths: list[str]) -> None:
    before = (
        exclude.read_bytes().decode("utf-8", errors="surrogateescape") if exclude.is_file() else ""
    )
    lines = ["/" + re.sub(r"([\\*?\[ ])", r"\\\1", path) for path in paths]
    block = "\n".join([EXCLUDE_BEGIN, *lines, EXCLUDE_END]) + "\n" if lines else ""
    begin = before.rfind(EXCLUDE_BEGIN)
    end = before.find(EXCLUDE_END, begin) if begin != -1 else -1
    if end != -1:
        tail = before[end + len(EXCLUDE_END) :].removeprefix("\r").removeprefix("\n")
        after = before[:begin] + block + tail
    else:
        after = before + ("\n" if block and before and not before.endswith("\n") else "") + block
    if after == before:
        return
    if redirected(exclude.parent.parent, exclude) is not None:
        raise RepoGitError(f"{exclude} is a link: it is left alone")
    atomic_write(exclude, after.encode("utf-8", errors="surrogateescape"))
