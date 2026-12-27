from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from uuid import UUID

from studio_workspaces import RootConfirmationService, WorkspaceStore, read_app_origin
from studio_workspaces.path_safety import workspace_binding_key

from studio_client.outbox.store import connect_read_only

_SYNC_KEY_PREFIX = "git_watcher:"


class FollowStatus(StrEnum):
    FOLLOWED = "followed"
    NOT_OBSERVED = "not_observed"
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


def _observed_commit(registry_dir: Path, binding_key: str) -> str | None:
    """Last commit the daemon recorded for this folder: the only proof that it
    is followed, a link alone proves nothing. Reads the outboxes read-only."""
    for database in sorted((registry_dir / "outbox").glob("*.sqlite3")):
        try:
            with closing(connect_read_only(database)) as connection:
                rows = connection.execute(
                    "SELECT key, value_json FROM sync_state WHERE key LIKE ?",
                    (f"{_SYNC_KEY_PREFIX}%",),
                ).fetchall()
        except sqlite3.Error:
            continue
        for key, value in rows:
            if workspace_binding_key(key.removeprefix(_SYNC_KEY_PREFIX)) != binding_key:
                continue
            commit = json.loads(value).get("commit_sha")
            if isinstance(commit, str):
                return commit
    return None


def check_followed(path: Path, registry_dir: Path) -> FollowCheck:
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
    origin = link.profile.server_origin
    if app_origin is not None and origin != app_origin:
        return FollowCheck(FollowStatus.OTHER_ORIGIN, link.project_id, origin, app_origin)
    if not link.features.watchers:
        return FollowCheck(FollowStatus.WATCHING_OFF, link.project_id, origin, app_origin)
    commit = _observed_commit(registry_dir, wanted)
    status = FollowStatus.FOLLOWED if commit else FollowStatus.NOT_OBSERVED
    return FollowCheck(status, link.project_id, origin, app_origin, commit)
