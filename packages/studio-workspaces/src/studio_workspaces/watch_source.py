from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from studio_contracts.local.identity import ProfileRef
from studio_contracts.local.workspace import LocalWorkspaceConfig

from studio_workspaces.daemon_config import WatchPlan, daemon_watch_plan
from studio_workspaces.root_confirmation import RootConfirmationService
from studio_workspaces.store import WorkspaceStore

# A child of the only logger written to daemon.log.
_LOGGER = logging.getLogger("studio_client.daemon.workspaces")


@dataclass(frozen=True)
class WorkspaceWatchEntry:
    workspace_id: UUID
    project_id: UUID
    plan: WatchPlan


WatchSource = Callable[[ProfileRef], list[WorkspaceWatchEntry]]
ConfigSource = Callable[[ProfileRef], list[LocalWorkspaceConfig]]


def registry_watch_source(registry_dir: Path) -> WatchSource:
    store = WorkspaceStore(registry_dir, RootConfirmationService())
    reported: frozenset[UUID] = frozenset()

    def source(profile: ProfileRef) -> list[WorkspaceWatchEntry]:
        nonlocal reported
        # Read on every sync: only a change of the ignored set is logged.
        workspaces = store.all_workspaces()
        ignored = [
            config
            for config in workspaces
            if config.profile.profile_id == profile.profile_id and config.profile != profile
        ]
        current = frozenset(config.workspace_id for config in ignored)
        if current != reported:
            for config in ignored:
                if config.workspace_id not in reported:
                    _LOGGER.warning(
                        "workspace %s (project %s) is not followed: linked to %s, the app uses %s",
                        config.workspace_id,
                        config.project_slug or config.project_id,
                        config.profile.server_origin,
                        profile.server_origin,
                    )
            reported = current
        return [
            WorkspaceWatchEntry(config.workspace_id, config.project_id, daemon_watch_plan(config))
            for config in workspaces
            if config.profile == profile
        ]

    return source


def registry_config_source(registry_dir: Path) -> ConfigSource:
    """The full stored configuration of each workspace of a profile, for the
    daemon's local features. Reads only the machine-local registry — never the
    server, never the repository."""
    store = WorkspaceStore(registry_dir, RootConfirmationService())

    def source(profile: ProfileRef) -> list[LocalWorkspaceConfig]:
        return list(store.list_workspaces(profile))

    return source
