"""Preparation of an accepted remote launch (AIB R3): the daemon-owned
worktree for the task, then the machine-local AI configuration inside it.

The executor decides *whether* to honour a launch (`launch_policy`) and pulls
it (`launch_puller`); this module only prepares the ground before the harness
runs. Nothing here launches a process, talks to the network on its own, or
writes outside the task worktree: the worktree is created from the project's
watched repository using the `studio-git-flow` convention
(`<repo>-wt-<id8>` on `task/<id8>-<slug>`), and the AI configuration is
applied through injected configurators so a failure is reported with a closed
step name rather than a raw stack trace.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import subprocess
import unicodedata
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from studio_client.daemon.project_projections import sync_checkout
from studio_client.errors import AuthenticationError, StudioApiError
from studio_client.projection_source import ProjectionBundle
from studio_client.repo_git import SAFE_GIT, generated_paths

logger = logging.getLogger(__name__)

WORKTREE_SUFFIX = "-wt-"
DEFAULT_BASE_BRANCH: str | None = None
SLUG_MAX_LENGTH = 40
SLUG_FALLBACK = "task"
STEP_BOOTSTRAP = "bootstrap"
STEP_IA_CONFIG = "ia_config"


class PreparationError(RuntimeError):
    """A launch cannot be prepared. `step` names the failed stage so the
    executor reports the closed `preparation_failed` reason; the message is
    machine-facing and never carries a secret."""

    def __init__(self, step: str, message: str) -> None:
        super().__init__(message)
        self.step = step


@dataclass(frozen=True)
class GitResult:
    returncode: int
    stdout: str
    stderr: str


GitRunner = Callable[[Sequence[str], Path], GitResult]


def run_git(args: Sequence[str], cwd: Path) -> GitResult:
    try:
        completed = subprocess.run(
            [*SAFE_GIT, *args],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=30,
        )
    except subprocess.TimeoutExpired as exc:
        raise PreparationError("worktree", "git command timed out after 30 seconds") from exc
    return GitResult(completed.returncode, completed.stdout, completed.stderr)


def task_slug(title: str | None, *, max_length: int = SLUG_MAX_LENGTH) -> str:
    """Kebab-case slug from a task title, ascii and bounded, so it is safe in
    a branch name. Falls back to `task` when nothing usable remains."""
    ascii_title = unicodedata.normalize("NFKD", title or "").encode("ascii", "ignore").decode()
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_title.lower()).strip("-")
    return slug[:max_length].strip("-") or SLUG_FALLBACK


def worktree_path(repo_root: Path | str, task_id: UUID) -> Path:
    root = Path(repo_root)
    return root.parent / f"{root.name}{WORKTREE_SUFFIX}{task_id.hex[:8]}"


def task_branch_name(task_id: UUID, slug: str) -> str:
    return f"task/{task_id.hex[:8]}-{slug}"


@dataclass(frozen=True)
class Worktree:
    path: Path
    branch: str
    created: bool
    base_ref: str | None = None


@dataclass(frozen=True)
class _WorktreeEntry:
    path: Path
    branch: str | None


def _parse_worktrees(porcelain: str) -> list[_WorktreeEntry]:
    entries: list[_WorktreeEntry] = []
    path: Path | None = None
    branch: str | None = None
    for line in porcelain.splitlines():
        if line.startswith("worktree "):
            if path is not None:
                entries.append(_WorktreeEntry(path, branch))
            path = Path(line[len("worktree ") :].strip())
            branch = None
        elif line.startswith("branch "):
            ref = line[len("branch ") :].strip()
            branch = ref[len("refs/heads/") :] if ref.startswith("refs/heads/") else ref
    if path is not None:
        entries.append(_WorktreeEntry(path, branch))
    return entries


def _same_path(left: Path, right: Path) -> bool:
    return os.path.normcase(os.path.abspath(left)) == os.path.normcase(os.path.abspath(right))


def _verify(runner: GitRunner, root: Path, ref: str) -> bool:
    return runner(["rev-parse", "--verify", "--quiet", ref], root).returncode == 0


def _has_origin(runner: GitRunner, root: Path) -> bool:
    result = runner(["remote"], root)
    return result.returncode == 0 and "origin" in result.stdout.split()


def ensure_task_worktree(
    repo_root: Path | str,
    task_id: UUID,
    slug: str,
    *,
    base: str | None = DEFAULT_BASE_BRANCH,
    fetch: bool = True,
    runner: GitRunner = run_git,
) -> Worktree:
    """Create or reuse the task worktree `<repo>-wt-<id8>` on
    `task/<id8>-<slug>`, based on the up-to-date `origin/<base>` when
    available. An existing worktree of the same branch is reused whatever its
    path (a harness-managed worktree is never renamed nor recreated); an
    occupied path or an unknown directory is refused rather than clobbered."""
    root = Path(repo_root).resolve()
    branch = task_branch_name(task_id, slug)
    target = worktree_path(root, task_id)

    listed = runner(["worktree", "list", "--porcelain"], root)
    if listed.returncode != 0:
        raise PreparationError("worktree", listed.stderr.strip() or "git worktree list failed")
    entries = _parse_worktrees(listed.stdout)
    for entry in entries:
        if entry.branch == branch:
            return Worktree(entry.path, branch, created=False)
    for entry in entries:
        if _same_path(entry.path, target):
            raise PreparationError(
                "worktree",
                f"{target} already holds worktree of {entry.branch or 'a detached head'}",
            )
    if target.exists():
        raise PreparationError("worktree", f"{target} exists but is not a managed worktree")

    if fetch and _has_origin(runner, root):
        fetched = runner(["fetch", "origin"], root)
        if fetched.returncode != 0:
            logger.warning("launch prepare: git fetch origin failed; using the local base")

    if base is None:
        remote_head = runner(
            ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], root
        )
        if remote_head.returncode == 0 and _verify(runner, root, remote_head.stdout.strip()):
            base = remote_head.stdout.strip()
        else:
            local_head = runner(["symbolic-ref", "--quiet", "--short", "HEAD"], root)
            base = local_head.stdout.strip() if local_head.returncode == 0 else "HEAD"
    base_ref = (
        f"origin/{base}"
        if not base.startswith("origin/") and _verify(runner, root, f"origin/{base}")
        else base
    )
    if not _verify(runner, root, base_ref):
        raise PreparationError("worktree", f"base branch {base!r} not found")

    if _verify(runner, root, f"refs/heads/{branch}"):
        added = runner(["worktree", "add", str(target), branch], root)
    else:
        added = runner(["worktree", "add", "-b", branch, str(target), base_ref], root)
    if added.returncode != 0:
        raise PreparationError("worktree", added.stderr.strip() or "git worktree add failed")
    return Worktree(target, branch, created=True, base_ref=base_ref)


@dataclass(frozen=True)
class PreparationRequest:
    repo_root: Path
    project_id: UUID
    task_id: UUID
    task_title: str | None
    harness_id: str
    base_branch: str | None = DEFAULT_BASE_BRANCH


@dataclass(frozen=True)
class PreparedLaunch:
    worktree: Worktree
    steps: tuple[str, ...]


IaConfigurator = Callable[[Path, PreparationRequest], Sequence[str]]


BundleFetcher = Callable[[UUID], ProjectionBundle]


def make_bootstrap_configurator(
    fetch_bundle: BundleFetcher, *, home: Path | None = None
) -> IaConfigurator:
    """Give the new worktree its project layer before any session: the project elements
    and the hooks this machine approved. A project without any writes nothing; an
    unreachable server leaves the worktree unprojected."""

    def configure(root: Path, request: PreparationRequest) -> Sequence[str]:
        try:
            bundle = fetch_bundle(request.project_id)
        except (StudioApiError, AuthenticationError, OSError):
            logger.warning("launch prepare: Library unreachable, bootstrap skipped")
            return ()
        try:
            report = sync_checkout(root, bundle, home=home or Path.home())
        except Exception:  # noqa: BLE001 - the task starts without its project layer.
            logger.warning("launch prepare: project layer not written", exc_info=True)
            return ()
        logger.info("launch prepare: project layer wrote %d file(s)", len(report.written))
        for notice in report.notices:
            logger.warning("launch prepare: %s", notice)
        return (STEP_BOOTSTRAP,) if report.written else ()

    return configure


_GIT_SHA = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")


@dataclass(frozen=True)
class WorktreeObservation:
    """What git itself reports for a prepared worktree — never what the
    preparation declared. `problem` is a closed token naming why the
    worktree is not proven (`git_unavailable`, `toplevel_mismatch`,
    `head_unreadable`, `detached_head`, `branch_mismatch`); a mismatched
    top-level drops the commit, which would belong to another tree."""

    git_sha: str | None
    branch: str | None
    dirty: bool | None
    problem: str | None = None

    @property
    def verified(self) -> bool:
        return self.problem is None and self.git_sha is not None


def _resolved(path: Path) -> Path:
    try:
        return path.resolve()
    except OSError:
        return path


def observe_worktree(worktree: Worktree, *, runner: GitRunner = run_git) -> WorktreeObservation:
    path = worktree.path
    top = runner(["rev-parse", "--show-toplevel"], path)
    if top.returncode != 0 or not top.stdout.strip():
        return WorktreeObservation(None, None, None, "git_unavailable")
    if not _same_path(_resolved(Path(top.stdout.strip())), _resolved(path)):
        return WorktreeObservation(None, None, None, "toplevel_mismatch")
    head = runner(["rev-parse", "HEAD"], path)
    sha = head.stdout.strip() if head.returncode == 0 else ""
    if not _GIT_SHA.match(sha):
        return WorktreeObservation(None, None, None, "head_unreadable")
    status = runner(["status", "--porcelain"], path)
    dirty = bool(status.stdout.strip()) if status.returncode == 0 else None
    ref = runner(["symbolic-ref", "--quiet", "--short", "HEAD"], path)
    branch = ref.stdout.strip() if ref.returncode == 0 else ""
    if not branch:
        return WorktreeObservation(sha, None, dirty, "detached_head")
    problem = None if branch == worktree.branch else "branch_mismatch"
    return WorktreeObservation(sha, branch, dirty, problem)


def file_digest(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def projection_digests(root: Path, home: Path) -> list[tuple[str, str]] | None:
    """Digest of every file generated in the worktree, read after preparation (the
    applied bytes, not the planned ones). Targets stay repository-relative. A project
    without elements gives `[]`; `None` means the digests could not be computed."""
    try:
        return [
            (target, file_digest(root / target))
            for target in sorted(generated_paths(root, home))
            if (root / target).is_file()
        ]
    except Exception:  # noqa: BLE001
        logger.warning("launch snapshot: projection digests unavailable")
        return None


class LaunchPreparer:
    """Prepares the worktree then runs each injected AI configurator in order.
    Default configuration is the project layer when a `bundle_fetcher` is
    supplied (none otherwise); skills sync and
    `harness.apply` are supplied by the daemon wiring (they need the API
    client and the workspace registry). Any failure becomes a
    `PreparationError`, so the executor never sees a partial success."""

    def __init__(
        self,
        *,
        configurators: Sequence[IaConfigurator] | None = None,
        bundle_fetcher: BundleFetcher | None = None,
        home: Path | None = None,
        base_branch: str | None = DEFAULT_BASE_BRANCH,
        fetch: bool = True,
        runner: GitRunner = run_git,
    ) -> None:
        default = (
            (make_bootstrap_configurator(bundle_fetcher, home=home),) if bundle_fetcher else ()
        )
        self._configurators: tuple[IaConfigurator, ...] = (
            tuple(configurators) if configurators is not None else default
        )
        self._base_branch = base_branch
        self._fetch = fetch
        self._runner = runner

    def prepare(self, request: PreparationRequest) -> PreparedLaunch:
        worktree = ensure_task_worktree(
            request.repo_root,
            request.task_id,
            task_slug(request.task_title),
            base=request.base_branch or self._base_branch,
            fetch=self._fetch,
            runner=self._runner,
        )
        steps: list[str] = []
        for configure in self._configurators:
            try:
                steps.extend(configure(worktree.path, request))
            except PreparationError:
                raise
            except Exception as exc:
                raise PreparationError(STEP_IA_CONFIG, str(exc)) from exc
        return PreparedLaunch(worktree, tuple(steps))

    def observe(self, worktree: Worktree) -> WorktreeObservation:
        """Ask git, with the preparer's own runner, what the worktree really is."""
        return observe_worktree(worktree, runner=self._runner)
