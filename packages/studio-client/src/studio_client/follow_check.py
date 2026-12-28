from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from uuid import UUID

from studio_contracts.local.daemon_control import instance_lock_key
from studio_contracts.local.identity import ProfileRef
from studio_workspaces import (
    RootConfirmationService,
    WorkspaceStore,
    daemon_watch_plan,
    read_app_origin,
)
from studio_workspaces.path_safety import workspace_binding_key

from studio_client.outbox.store import OutboxStore, connect_read_only
from studio_client.watchers.git_watcher import read_git_state

_SYNC_KEY_PREFIX = "git_watcher:"


class FollowStatus(StrEnum):
    FOLLOWED = "followed"
    NOT_OBSERVED = "not_observed"
    DAEMON_STOPPED = "daemon_stopped"
    WATCHING_OFF = "watching_off"
    OTHER_ORIGIN = "other_origin"
    NOT_LINKED = "not_linked"


@dataclass(frozen=True)
class FollowCheck:
    status: FollowStatus
    project_id: UUID | None = None
    server_origin: str | None = None
    app_origin: str | None = None
    observed_commit: str | None = None


def _daemon_runs(registry_dir: Path, profile: ProfileRef) -> bool:
    from studio_client.daemon.runtime import InstanceLock

    return InstanceLock(registry_dir / "locks" / f"{instance_lock_key(profile)}.lock").is_held()


def _observed_commits(registry_dir: Path, profile: ProfileRef) -> dict[str, str]:
    """Last commit recorded per repository by the daemon of `profile`. Each
    server origin has its own outbox: another one proves nothing here."""
    observed: dict[str, str] = {}
    for database in sorted((registry_dir / "outbox").glob("*.sqlite3")):
        try:
            with closing(connect_read_only(database)) as connection:
                binding = OutboxStore(connection).identity_binding()
                if (
                    binding is None
                    or binding.server_origin != profile.server_origin
                    or binding.profile_id != profile.profile_id
                ):
                    continue
                rows = connection.execute(
                    "SELECT key, value_json FROM sync_state WHERE key LIKE ?",
                    (f"{_SYNC_KEY_PREFIX}%",),
                ).fetchall()
        except (sqlite3.Error, ValueError):
            continue
        for key, value in rows:
            path = workspace_binding_key(key.removeprefix(_SYNC_KEY_PREFIX))
            try:
                observed[path] = str(json.loads(value)["commit_sha"])
            except (ValueError, KeyError, TypeError):
                continue
    return observed


def check_followed(path: Path, registry_dir: Path) -> FollowCheck:
    """A link alone proves nothing: the daemon of the link's origin must be
    running and have recorded the commit each repository is on now."""
    wanted = workspace_binding_key(str(path))
    app_origin = read_app_origin(registry_dir)
    store = WorkspaceStore(registry_dir, RootConfirmationService())
    links = [
        config
        for config in store.all_workspaces()
        if wanted
        in {
            workspace_binding_key(root)
            for root in (config.roots.workspace_root, *(r.path for r in config.roots.repo_roots))
        }
    ]
    if not links:
        return FollowCheck(FollowStatus.NOT_LINKED, app_origin=app_origin)
    link = next((c for c in links if c.profile.server_origin == app_origin), links[0])

    def result(status: FollowStatus, commit: str | None = None) -> FollowCheck:
        origin = link.profile.server_origin
        return FollowCheck(status, link.project_id, origin, app_origin, commit)

    if app_origin is not None and link.profile.server_origin != app_origin:
        return result(FollowStatus.OTHER_ORIGIN)
    plan = daemon_watch_plan(link)
    if not plan.enabled:
        return result(FollowStatus.WATCHING_OFF)
    if not _daemon_runs(registry_dir, link.profile):
        return result(FollowStatus.DAEMON_STOPPED)
    whole_link = wanted == workspace_binding_key(link.roots.workspace_root)
    observed = _observed_commits(registry_dir, link.profile)
    commit = None
    for repo in plan.repo_paths if whole_link else [str(path)]:
        state = read_git_state(Path(repo))
        commit = observed.get(workspace_binding_key(repo))
        if state is None or commit != state.commit_sha:
            return result(FollowStatus.NOT_OBSERVED, commit)
    return result(FollowStatus.FOLLOWED, commit)
