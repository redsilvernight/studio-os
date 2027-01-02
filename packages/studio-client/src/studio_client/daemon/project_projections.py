"""The project layer of every checkout this machine follows, kept up to date (DEC-0528).

A repository receives only its project elements, and its hooks only once they were
approved. What somebody edited, and what Git follows, waits for its owner."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from collections.abc import Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from studio_contracts.local.project_projections import (
    PendingProjectionFile,
    PendingProjectionUpdate,
    ProjectProjectionsApplyResult,
    ProjectProjectionsStatus,
)

from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryReads
from studio_client.daemon.sync_decisions import load_decisions
from studio_client.drift import hash_text
from studio_client.errors import AuthenticationError, StudioApiError
from studio_client.hook_sync import apply_hook_sync, plan_project_hooks
from studio_client.projection_source import ProjectionBundle, fetch_projection_bundle
from studio_client.repo_git import (
    RepoGitError,
    generated_paths,
    git,
    tracked_files,
    worktrees,
)
from studio_client.repo_projection import _element, apply_repo, plan_repo
from studio_client.tokens import TokenStore

_LOGGER = logging.getLogger("studio_client.daemon.project_projections")

PENDING_FILE_NAME = "project-projections-pending.json"
_MAX_FILES, _MAX_NOTICES, _MAX_NOTICE = 500, 50, 1000
_FileState = Literal["absent", "obsolete", "modified", "tracked"]
_STATES: dict[str, _FileState] = {
    "missing": "absent",
    "outdated": "obsolete",
    "obsolete": "obsolete",
    "locally_modified": "modified",
    "tracked": "tracked",
}
# One pass at a time: Library events, checkouts and confirmations come from three threads.
_PASS = threading.Lock()


@dataclass(frozen=True)
class RepoTarget:
    """One checkout of a workspace: a repository, or one of its worktrees."""

    workspace_id: UUID
    project_id: UUID
    repo_path: Path


@dataclass
class CheckoutReport:
    files: dict[str, _FileState] = field(default_factory=dict)
    notices: list[str] = field(default_factory=list)
    written: list[str] = field(default_factory=list)
    settled: bool = True
    """False when a file was in use, the checkout unreadable, or a shared copy kept until
    the home has it: another pass is due."""


def repo_targets(workspaces: Iterable[object]) -> list[RepoTarget]:
    """Every checkout of each workspace, its first repository first."""

    def checkouts(watch: Any) -> list[RepoTarget]:
        found: dict[Path, None] = {}
        for repo in map(Path, watch.plan.repo_paths):
            if not repo.is_dir():
                continue
            found.setdefault(repo.resolve())
            try:
                # The project may be a folder of its Git repository.
                prefix = (git(repo, "rev-parse", "--show-prefix") or "").strip()
                for other in worktrees(repo):
                    if (other / prefix).is_dir():
                        found.setdefault((other / prefix).resolve())
            except (RepoGitError, OSError):
                _LOGGER.warning("worktrees not listed", exc_info=True)
        return [RepoTarget(watch.workspace_id, watch.project_id, path) for path in found]

    # Asked before every command of the screen, and mostly waiting for Git.
    with ThreadPoolExecutor(max_workers=8) as pool:
        return [target for targets in pool.map(checkouts, workspaces) for target in targets]


def main_targets(targets: Iterable[RepoTarget]) -> list[RepoTarget]:
    """The first checkout of each workspace."""
    first: dict[UUID, RepoTarget] = {}
    for target in targets:
        first.setdefault(target.workspace_id, target)
    return list(first.values())


def checkout_heads(workspaces: Iterable[object]) -> dict[Path, str | None]:
    """What changes with a new worktree, a checkout, a merge or a pull: the commit of every
    checkout, one Git call per repository."""
    heads: dict[Path, str | None] = {}
    for watch in workspaces:
        for repo in map(Path, watch.plan.repo_paths):  # type: ignore[attr-defined]
            try:
                heads[repo] = git(repo, "worktree", "list", "--porcelain")
            except (RepoGitError, OSError):
                heads[repo] = None
    return heads


def sync_checkout(
    root: Path,
    bundle: ProjectionBundle,
    *,
    home: Path,
    write: bool = True,
    overwrite: Iterable[str] = (),
    resume: bool = False,
    kept: Mapping[str, str] = {},
    only: Mapping[str, str | None] | None = None,
) -> CheckoutReport:
    """Bring one checkout to its project layer. `overwrite` names the edited files whose
    owner agreed to lose the edit, `resume` ends the pause a rollback left, `kept` the
    edits they keep, by path, and the hash of the version they keep them over. `only`
    writes nothing but these edited files, each while it still has the hash that was
    shown, and the other copies of their element; the rest is only reported. It never
    approves a hook."""
    root = root.resolve()
    chosen = set(overwrite)
    report = CheckoutReport()
    plan = plan_repo(root, bundle, home=home)
    part = plan
    if only is not None:
        named = {item.path.relative_to(root).as_posix(): item for item in plan.files}
        chosen = {
            name
            for name, seen in only.items()
            if name in named and named[name].current_sha256 == seen
        }
        elements = {_element(name) for name in chosen} - {None}
        chosen |= {
            name
            for name, item in named.items()
            if item.state != "locally_modified" and _element(name) in elements
        }
        write = write and bool(chosen)
        part = replace(plan, files=tuple(named[name] for name in sorted(chosen)))
    accepted = {
        name
        for item in plan.files
        if item.state == "locally_modified"
        and (name := item.path.relative_to(root).as_posix()) not in chosen
        and kept.get(name) == hash_text(item.text or "")
    }
    paused = plan.state.paused
    if resume:
        paused.unlink(missing_ok=True)
    if paused.is_file():
        if plan.paths("missing", "outdated", "obsolete", "locally_modified"):
            write = False
            report.notices.append(
                f"« {root.name} » : mise à jour automatique en pause depuis votre retour en "
                "arrière. Elle reprend dès que vous confirmez l'écriture dans ce dépôt."
            )
        elif write:  # Nothing left that could undo the rollback, nor to confirm.
            paused.unlink(missing_ok=True)
    if write:
        result = apply_repo(part, overwrite=chosen)
        report.written += [*result.written, *result.removed]
        report.files |= dict.fromkeys(result.modified, "modified")
        report.files |= dict.fromkeys(result.tracked, "tracked")
        report.notices += result.notices
        report.settled = not result.retry and not plan.paths("waiting")
    if not write or only is not None:
        for item in plan.files:
            name = item.path.relative_to(root).as_posix()
            if item.state in _STATES and not (write and name in chosen):
                report.files[name] = _STATES[item.state]
    if not write:
        report.notices += plan.notices

    # Read after the files above: both share the settings of the checkout.
    hooks, notices = plan_project_hooks(root, bundle.hooks, home=home)
    report.notices += notices
    left = {target.path: target.state for target in hooks.pending}
    if write and only is None and not hooks.is_current:
        followed = tracked_files(root)
        agreed = [
            path
            for path in left
            if (name := path.relative_to(root).as_posix()) in chosen and name not in followed
        ]
        applied = apply_hook_sync(hooks, overwrite_paths=agreed)
        report.written += [
            path.relative_to(root).as_posix() for path in (*applied.written, *applied.deleted)
        ]
        report.settled = report.settled and not applied.retry
        left = dict.fromkeys(applied.conflicts, "locally_modified")
    report.files |= {path.relative_to(root).as_posix(): _STATES[s] for path, s in left.items()}
    for name in accepted:
        report.files.pop(name, None)
    return report


def project_projections_status(data_root: Path) -> ProjectProjectionsStatus:
    try:
        payload = json.loads((data_root / PENDING_FILE_NAME).read_text(encoding="utf-8"))
        return ProjectProjectionsStatus.model_validate(payload)
    except (OSError, UnicodeDecodeError, ValueError):
        return ProjectProjectionsStatus()


def sync_projects(
    config: ClientConfig,
    token_store: TokenStore,
    targets: Sequence[RepoTarget],
    data_root: Path,
    *,
    home: Path,
    write: bool,
) -> bool:
    """Bring every checkout to its project layer, or only announce what differs.

    One unreadable checkout or project never stops the others. Returns False when another
    pass is due; an unreachable Library is raised once the others are done."""
    failure: Exception | None = None
    settled = True
    with _PASS:
        updates = {
            item.workspace_id: item for item in project_projections_status(data_root).updates
        }
        kept: list[PendingProjectionUpdate] = []
        bundles: dict[UUID, ProjectionBundle | None] = {}
        mains = main_targets(targets)
        reads = LibraryReads(frozenset(main.project_id for main in mains))
        for main in mains:
            project_id, workspace_id = main.project_id, main.workspace_id
            if project_id not in bundles:
                try:
                    bundles[project_id] = _fetch_bundle(config, token_store, project_id, reads)
                except (StudioApiError, AuthenticationError, OSError, ValueError) as exc:
                    _LOGGER.warning("project layer not read (%s)", type(exc).__name__)
                    bundles[project_id], failure = None, exc
            bundle = bundles[project_id]
            if bundle is None:
                if workspace_id in updates:
                    kept.append(updates[workspace_id])
                continue
            checkouts = [item for item in targets if item.workspace_id == workspace_id]
            report = _sync_workspace(
                checkouts,
                bundle,
                home=home,
                write=write,
                kept=load_decisions(data_root).kept_files.get(str(workspace_id), {}),
            )
            settled = settled and report.settled
            if report.files or report.notices:
                kept.append(_update(main, report))
        _save(data_root, ProjectProjectionsStatus(updates=kept[:32]))
    if failure is not None:
        raise failure
    return settled


def apply_project_update(
    config: ClientConfig,
    token_store: TokenStore,
    targets: Sequence[RepoTarget],
    data_root: Path,
    workspace_id: UUID,
    *,
    home: Path,
    only: Mapping[Path, Mapping[str, str | None]] | None = None,
) -> ProjectProjectionsApplyResult:
    """Write the pending files of one workspace after its owner's confirmation. Only the
    edited files that were shown are replaced, after a backup. When the owner answered for
    some of them alone, `only` gives these, by checkout, with the hash that was shown:
    nothing else is written, and a pause stays."""
    checkouts = [item for item in targets if item.workspace_id == workspace_id]
    if not checkouts:
        raise ValueError("unknown workspace repository")
    bundle = _fetch_bundle(config, token_store, checkouts[0].project_id)
    with _PASS:
        updates = project_projections_status(data_root).updates
        shown = [
            item.path
            for update in updates
            if update.workspace_id == workspace_id
            for item in update.files
            if item.state == "modified"
        ]
        report = _sync_workspace(
            checkouts,
            bundle,
            home=home,
            write=True,
            overwrite=shown if only is None else (),
            resume=only is None,
            kept=load_decisions(data_root).kept_files.get(str(workspace_id), {}),
            only=only,
        )
        remaining = [item for item in updates if item.workspace_id != workspace_id]
        if report.files or report.notices:
            remaining.append(_update(checkouts[0], report))
        _save(data_root, ProjectProjectionsStatus(updates=remaining))
    try:
        ignored = generated_paths(checkouts[0].repo_path, home)
    except (RepoGitError, OSError):  # Already told by the notice of that checkout.
        ignored = set()
    return ProjectProjectionsApplyResult(
        workspace_id=workspace_id,
        written=sorted(set(report.written))[:_MAX_FILES],
        ignored=sorted(ignored)[:_MAX_FILES],
    )


def _sync_workspace(
    checkouts: Sequence[RepoTarget],
    bundle: ProjectionBundle,
    *,
    home: Path,
    write: bool,
    overwrite: Sequence[str] = (),
    resume: bool = False,
    kept: Mapping[str, str] = {},
    only: Mapping[Path, Mapping[str, str | None]] | None = None,
) -> CheckoutReport:
    total = CheckoutReport()
    for checkout in checkouts:
        name = checkout.repo_path.name
        try:
            report = sync_checkout(
                checkout.repo_path,
                bundle,
                home=home,
                write=write,
                overwrite=overwrite,
                resume=resume,
                kept=kept,
                only=None if only is None else only.get(checkout.repo_path, {}),
            )
        except Exception as exc:  # noqa: BLE001 - what one repository holds stops only itself.
            _LOGGER.warning("%s not synchronized (%s)", name, type(exc).__name__, exc_info=True)
            total.notices.append(
                f"« {name} » n'a pas pu être vérifié : ses règles et ses protections ne sont "
                "peut-être pas à jour."
            )
            total.settled = False
            continue
        for path, state in report.files.items():
            # An edit in one checkout is the thing to show, whatever the others hold.
            if total.files.get(path) != "modified":
                total.files[path] = state
        total.written += report.written
        total.settled = total.settled and report.settled
        for notice in report.notices:
            # The same for every checkout of the project: said once.
            if notice not in total.notices:
                total.notices.append(notice)
    return total


def _update(target: RepoTarget, report: CheckoutReport) -> PendingProjectionUpdate:
    notices = [notice[:_MAX_NOTICE] for notice in report.notices[:_MAX_NOTICES]]
    if len(report.files) > _MAX_FILES:
        notices[_MAX_NOTICES - 1 :] = [f"{len(report.files)} fichiers au total."]
    # What needs an answer first: a long list of followed files never hides it.
    order = {"modified": 0, "absent": 1, "obsolete": 1, "tracked": 2}
    files = sorted(report.files.items(), key=lambda item: (order[item[1]], item[0]))
    return PendingProjectionUpdate(
        workspace_id=target.workspace_id,
        project_id=target.project_id,
        files=[PendingProjectionFile(path=path, state=state) for path, state in files[:_MAX_FILES]],
        notices=notices,
        checked_at=datetime.now(UTC),
    )


def _fetch_bundle(
    config: ClientConfig,
    token_store: TokenStore,
    project_id: UUID,
    reads: LibraryReads | None = None,
) -> ProjectionBundle:
    async def fetch() -> ProjectionBundle:
        async with StudioApiClient(config, token_store) as client:
            return await fetch_projection_bundle(client, project_id, reads)

    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, fetch()).result()


def _save(data_root: Path, status: ProjectProjectionsStatus) -> None:
    path = data_root / PENDING_FILE_NAME
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(status.model_dump_json(indent=2), encoding="utf-8")
    temporary.replace(path)


__all__ = [
    "RepoTarget",
    "apply_project_update",
    "checkout_heads",
    "main_targets",
    "project_projections_status",
    "repo_targets",
    "sync_checkout",
    "sync_projects",
]
