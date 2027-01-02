"""What the repository layer asks Git: shared folder, tracked files, worktrees, exclusions.

Nothing here writes to a file Git follows: generated files are ignored through the
`info/exclude` of the common Git directory, which every worktree shares (DEC-0528).

What this machine decided or recorded about a repository lives in the home: a clone or an
archive brings its own files, sometimes its own Git directory, never an agreement."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path

from studio_client.linked_files import atomic_write, redirected

GENERATED_DIRS = (".agents", ".claude", ".codex", ".opencode")
SETTINGS_PATH = ".claude/settings.local.json"
SAFE_GIT = (
    "git",
    "--no-optional-locks",
    *("-c", "safe.bareRepository=explicit"),
    *("-c", "core.fsmonitor=false"),
    *("-c", "log.showSignature=false"),
)
"""How a repository we did not write is read: no monitor nor signature program starts, and
a folder shaped like a Git directory among its files is not one. The content filters it
names still run on what compares contents, `status` first. Reading rewrites no index,
so it runs no hook."""
SAFE_GIT_ENV = {"GIT_NO_LAZY_FETCH": "1"}
"""Reading fetches nothing, so it starts no transport the repository names."""
EXCLUDE_BEGIN = "# BEGIN studio-os generated projections"
EXCLUDE_END = "# END studio-os generated projections"


class RepoGitError(RuntimeError):
    """Git could not answer: nothing is written, the reason is reported."""


@dataclass(frozen=True)
class LocalState:
    """What this machine keeps about one checkout, in the home of its user."""

    shared: Path
    """Common to every worktree of the project: agreements, approved contents, lock."""
    checkout: Path

    @property
    def manifest(self) -> Path:
        return self.checkout / "library-project-manifest.json"

    @property
    def hooks_manifest(self) -> Path:
        return self.checkout / "library-hooks-manifest.json"

    @property
    def paused(self) -> Path:
        """Left by a rollback: the automatic pass writes nothing until an explicit one."""
        return self.checkout / "automatic-sync-paused"

    def new_backup(self) -> Path:
        return self.checkout / "backups" / datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")


def _key(*parts: str) -> str:
    return sha256("\0".join(map(os.path.normcase, parts)).encode("utf-8")).hexdigest()[:24]


def local_state(root: Path, home: Path) -> LocalState:
    """One folder per project, that is per common Git directory and folder inside the
    repository, then one per checkout.

    shortcut: the folder of a deleted checkout stays; clean them up if they add up."""
    root = root.resolve()
    projects = home.resolve() / ".studio-os" / "projects"
    # Both in one call: a pass asks it several times per checkout.
    asked = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-prefix")
    common, _, prefix = (asked or "").partition("\n")
    origin = root if asked is None else Path(common.rstrip("\r")).resolve()
    shared = projects / _key(str(origin), prefix.rstrip("\r\n"))
    return LocalState(shared, shared / "checkouts" / _key(str(root)))


_ANSWERS: ContextVar[dict[tuple[str, ...], str | None] | None] = ContextVar(
    "git_answers", default=None
)


@contextmanager
def one_reading() -> Iterator[None]:
    """Inside, in this thread, Git is asked the same question once. Only around what writes
    nothing: an answer is not asked again."""
    token = _ANSWERS.set({})
    try:
        yield
    finally:
        _ANSWERS.reset(token)


def git(root: Path, *args: str) -> str | None:
    """Standard output, or `None` outside a repository."""
    answers = _ANSWERS.get()
    if answers is None:
        return _ask(root, *args)
    asked = (str(root), *args)
    if asked not in answers:
        answers[asked] = _ask(root, *args)
    return answers[asked]


def _ask(root: Path, *args: str) -> str | None:
    try:
        done = subprocess.run(
            [*SAFE_GIT, *args],
            cwd=root,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            env={**os.environ, **SAFE_GIT_ENV, "LC_ALL": "C"},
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


_ONE_CASE = sys.platform in {"win32", "darwin"}


class TrackedFiles(frozenset[str]):
    """Names Git follows. Where the disk ignores case, `.Claude/x` is `.claude/x`."""

    def __contains__(self, path: object) -> bool:
        return super().__contains__(path.lower() if _ONE_CASE and isinstance(path, str) else path)


def tracked_files(root: Path, paths: Iterable[str] = GENERATED_DIRS) -> TrackedFiles:
    """The files under `paths` Git follows, relative to `root`."""
    magic = ":(icase)" if _ONE_CASE else ""
    listed = git(root, "ls-files", "-z", "--", *(magic + path for path in paths)) or ""
    return TrackedFiles(filter(None, (listed.lower() if _ONE_CASE else listed).split("\0")))


def _shares(path: Path, shared: Path) -> bool:
    """Read from the link itself: Git may fail once, then answer for another repository."""
    link = path / ".git"
    try:
        if link.is_file():
            link = path / link.read_text(encoding="utf-8").removeprefix("gitdir:").strip()
        link = link.resolve()
    except (OSError, ValueError):
        return False
    return link == shared or link.parent == shared / "worktrees"


def worktrees(root: Path) -> list[Path]:
    """Every checkout of the repository still on disk, `root` alone without Git.

    An archive may ship a list naming another repository: only what shares ours is kept."""
    listed = git(root, "worktree", "list", "--porcelain", "-z")
    if listed is None:
        return [root]
    found = [
        Path(field.removeprefix("worktree "))
        for field in listed.split("\0")
        if field.startswith("worktree ")
    ]
    shared = shared_root(root)
    return [path for path in found if (path / ".git").exists() and _shares(path, shared)]


def generated_paths(root: Path, home: Path) -> set[str]:
    """What Studio OS generated in one checkout, read from its manifests."""
    return _generated(local_state(root, home))


def _generated(state: LocalState) -> set[str]:
    paths: set[str] = set()
    for manifest in (state.manifest, state.hooks_manifest):
        try:
            payload = json.loads(manifest.read_text(encoding="utf-8"))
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
                paths |= {script, ".agents/hooks/" + script.rpartition("/")[2]}
    return {path for path in paths if path.startswith(tuple(f"{d}/" for d in GENERATED_DIRS))}


def _sibling(state: LocalState, root: Path) -> LocalState:
    """The state of another worktree of the same project."""
    return LocalState(state.shared, state.checkout.with_name(_key(str(root.resolve()))))


def exclude_file(root: Path) -> Path | None:
    located = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude")
    return None if located is None else Path(located.rstrip("\r\n"))


def refresh_exclude(root: Path, home: Path, planned: Iterable[str] = ()) -> list[str]:
    """Ignore the generated files of every worktree; one shared block, rebuilt each time.
    The lines of another project of the same repository stay.

    The caller holds the shared lock. Returns the handwritten files of `root` that a
    generated file of another worktree now hides from `git status`."""
    exclude = exclude_file(root)
    if exclude is None:
        return []
    prefix = project_prefix(root)
    state = local_state(root, home)
    own = {*planned, *_generated(state)}
    union = {prefix + path for path in own}
    private = (root / ".studio-os").is_dir()
    for other in worktrees(root):
        base = other / prefix if prefix else other
        if base.is_dir():
            union |= {prefix + path for path in _generated(_sibling(state, base))}
            private = private or (base / ".studio-os").is_dir()
    if union:
        union.add(prefix + SETTINGS_PATH)
    if union or private:
        union.add(f"{prefix}.studio-os/")
    _write_block(exclude, union, prefix)
    hidden = {path.removeprefix(prefix) for path in union} - own - {".studio-os/", SETTINGS_PATH}
    present = {path for path in hidden if (root / path).is_file()}
    if not present:
        return []
    tracked = tracked_files(root)
    return sorted(path for path in present if path not in tracked)


def _line(path: str) -> str:
    return "/" + re.sub(r"([\\*?\[ ])", r"\\\1", path)


def _write_block(exclude: Path, paths: Iterable[str], prefix: str) -> None:
    """shortcut: the lines of a project whose folder was deleted stay, and two projects
    writing at the same instant may lose one update until the next pass; lock the common
    Git directory if that shows."""
    before = (
        exclude.read_bytes().decode("utf-8", errors="surrogateescape") if exclude.is_file() else ""
    )
    begin = before.rfind(EXCLUDE_BEGIN)
    end = before.find(EXCLUDE_END, begin) if begin != -1 else -1
    listed = before[begin:end].splitlines()[1:] if end != -1 else []
    ours = tuple(_line(f"{prefix}{folder}/") for folder in (*GENERATED_DIRS, ".studio-os"))
    others = {line for line in listed if line.startswith("/") and not line.startswith(ours)}
    lines = sorted({*map(_line, paths), *others})
    block = "\n".join([EXCLUDE_BEGIN, *lines, EXCLUDE_END]) + "\n" if lines else ""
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
