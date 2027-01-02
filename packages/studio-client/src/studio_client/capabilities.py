from __future__ import annotations

import os
from collections.abc import Callable, Iterable
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from studio_contracts.auth import HarnessReport, MachineCapabilities, ProjectBootstrapStatus

from studio_client.config import ClientConfig
from studio_client.harness.base import MCP_PATH, DetectionState, HarnessContext
from studio_client.harness.registry import HarnessRegistry, default_adapters
from studio_client.projection_source import ProjectionBundle

CapabilitiesProvider = Callable[[], MachineCapabilities | None]


def neutral_context(config: ClientConfig) -> HarnessContext:
    """Probing context for harness detection. Paths stay machine-local —
    only IDs and stable tokens ever leave in the report. The MCP URL is the
    endpoint the harness entries point at (`<origin>/mcp`), not the bare REST
    base, so a correctly wired harness is detected as configured."""
    cwd = Path.cwd()
    return HarnessContext(
        workspace_root=cwd,
        mcp_url=config.api_base_url.rstrip("/") + MCP_PATH,
        env=dict(os.environ),
        probe_cwd=cwd,
    )


def registered_project_ids(config: ClientConfig) -> list[UUID]:
    """Registered project UUIDs from watcher configuration — IDs only,
    never a repository path."""
    seen: set[UUID] = set()
    ordered: list[UUID] = []
    candidates = [watch.project_id for watch in config.git_watches]
    if config.godot_watch_project_id is not None:
        candidates.append(config.godot_watch_project_id)
    for project_id in candidates:
        if project_id not in seen:
            seen.add(project_id)
            ordered.append(project_id)
    return sorted(ordered)


BundleFor = Callable[[UUID], ProjectionBundle | None]


def bootstrap_statuses(
    config: ClientConfig, bundle_for: BundleFor | None = None, *, now: datetime | None = None
) -> list[ProjectBootstrapStatus]:
    """Read-only `bootstrap check` of every watched repository that has a
    manifest, against the Library bundle `bundle_for` returns for its project:
    state counts only, never a path. A repository without a valid manifest,
    unreadable, or whose bundle is unavailable (None, or no `bundle_for`) is
    left out - absence means "not reported"."""
    from studio_client.bootstrap import BootstrapError, load_manifest, observe, plan_files

    if bundle_for is None:
        return []

    checked_at = now if now is not None else datetime.now(UTC)
    statuses: dict[UUID, ProjectBootstrapStatus] = {}
    for watch in config.git_watches:
        if watch.project_id in statuses:
            continue
        try:
            manifest = load_manifest(watch.repo_path)
            bundle = bundle_for(watch.project_id)
            if bundle is None:
                continue
            planned = plan_files(watch.repo_path, manifest, bundle)
            report = observe(watch.repo_path, manifest, planned=planned)
        except (BootstrapError, OSError):
            continue
        statuses[watch.project_id] = ProjectBootstrapStatus(
            project_id=watch.project_id,
            # A kept bundle proves nothing about what the library became since.
            checked_at=bundle.read_at or checked_at,
            summary=report.summary,
        )
    return [statuses[project_id] for project_id in sorted(statuses)]


def build_capabilities(
    config: ClientConfig,
    *,
    registry: HarnessRegistry | None = None,
    ctx: HarnessContext | None = None,
    running_launches: int = 0,
    extra_project_ids: Iterable[UUID] = (),
    bundle_for: BundleFor | None = None,
) -> MachineCapabilities:
    """Pure report builder: detected harnesses (IDs + state + version),
    registered project IDs, launch opt-in and occupancy. `launch_profiles`
    advertises that this machine applies the work profile a launch carries
    (DEC-0198), which is what makes the server send one.

    `extra_project_ids` adds projects registered by a local source other than
    `config.git_watches` — namely the Desktop workspace registry (project ↔
    folder), so a project registered there counts as registered on this machine
    (AIB R1 + Desktop P5)."""
    active_registry = registry if registry is not None else HarnessRegistry(default_adapters())
    active_ctx = ctx if ctx is not None else neutral_context(config)
    harnesses = [
        HarnessReport(
            harness_id=adapter.harness_id,
            detected=detection.state is not DetectionState.NOT_INSTALLED
            and detection.state is not DetectionState.UNAVAILABLE,
            configured=detection.state is DetectionState.CONFIGURED,
            version=detection.version,
        )
        for adapter, detection in active_registry.detect_all(active_ctx)
    ]
    harnesses.sort(key=lambda entry: entry.harness_id)
    return MachineCapabilities(
        harnesses=harnesses,
        project_ids=sorted({*registered_project_ids(config), *extra_project_ids}),
        accepts_launches=config.launch_opt_in,
        running_launches=running_launches,
        max_launches=config.max_concurrent_launches,
        bootstrap=bootstrap_statuses(config, bundle_for) or None,
        launch_profiles=True,
        launch_safety=True,
    )
