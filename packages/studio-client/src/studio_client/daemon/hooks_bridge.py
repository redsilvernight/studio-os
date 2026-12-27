"""``library_hooks.*``: the Library hooks of this machine, for the local interface.

No second engine: state, consent and installation come from ``hook_sync`` (the
``hooks-library`` pipeline). This is the only daemon path that may consent to a
hook, and it is reachable through the local bridge alone.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from pydantic import ValidationError
from studio_contracts.library import HookContent
from studio_contracts.local.common import ComponentId, LocalError, LocalErrorCode
from studio_contracts.local.library_hooks import (
    LibraryHookApproved,
    LibraryHookChange,
    LibraryHookChangeResult,
    LibraryHookDetail,
    LibraryHookDisableRequest,
    LibraryHookEnableRequest,
    LibraryHookGetRequest,
    LibraryHookOrigin,
    LibraryHookScript,
    LibraryHooksListResult,
    LibraryHookState,
    LibraryHookSummary,
)

from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.project_projections import RepoTarget
from studio_client.errors import AuthenticationError, StudioApiError
from studio_client.hook_sync import (
    HookLocalState,
    HookPlanEntry,
    HookProjection,
    HookSyncError,
    HookSyncPlan,
    apply_hook_sync,
    current_hook_os,
    fetch_hook_projections,
    plan_hook_sync,
    read_hook_state,
    select_script,
)
from studio_client.tokens import TokenStore, origin_of

_LOGGER = logging.getLogger("studio_client.daemon.hooks_bridge")


def _error(code: LocalErrorCode, message: str, *, retryable: bool = False) -> LocalFeatureError:
    return LocalFeatureError(
        LocalError(code=code, message=message, component=ComponentId.DAEMON, retryable=retryable)
    )


@dataclass(frozen=True)
class _Scope:
    """One installation root: the user home, or a registered project checkout."""

    root: Path
    projections: tuple[HookProjection, ...]
    workspace_id: UUID | None = None

    @property
    def project(self) -> bool:
        return self.workspace_id is not None


def _script(content: HookContent) -> LibraryHookScript | None:
    script = select_script(content, current_hook_os())
    if script is None:
        return None
    return LibraryHookScript(os=script.os, interpreter=script.shell, body=script.body)


def _approved(state: HookLocalState, key: str) -> tuple[int, HookContent] | None:
    record = state.approved.get(key)
    if record is None:
        return None
    try:
        return int(record["version"]), HookContent.model_validate(record["content"])
    except (KeyError, TypeError, ValueError, ValidationError):
        return None


def _summary(scope: _Scope, entry: HookPlanEntry, state: HookLocalState) -> LibraryHookSummary:
    projection = entry.projection
    key = projection.stable_key
    content = projection.content
    if entry.status == "installed":
        hook_state = LibraryHookState.ENABLED
    elif entry.status == "needs_consent" and key in state.consents:
        hook_state = LibraryHookState.NEEDS_RECONSENT
    elif select_script(content, current_hook_os()) is None:
        hook_state = LibraryHookState.UNSUPPORTED
    else:
        hook_state = LibraryHookState.DISABLED
    approved = _approved(state, key)
    return LibraryHookSummary(
        stable_key=key,
        origin=LibraryHookOrigin(projection.scope),
        workspace_id=scope.workspace_id,
        title=projection.title[:1000],
        description=content.description,
        version=projection.version,
        trigger=content.event,
        matcher=content.matcher,
        mode=content.mode,
        timeout_seconds=content.timeout_seconds,
        state=hook_state,
        installed=key in state.installed,
        locally_modified=state.installed.get(key, False),
        fingerprint=projection.fingerprint,
        approved_version=None if approved is None else approved[0],
    )


def _changes(old: HookContent, new: HookContent) -> list[LibraryHookChange]:
    checks = (
        (LibraryHookChange.TRIGGER, old.event != new.event),
        (LibraryHookChange.MATCHER, old.matcher != new.matcher),
        (LibraryHookChange.MODE, old.mode != new.mode),
        (LibraryHookChange.TIMEOUT, old.timeout_seconds != new.timeout_seconds),
        (LibraryHookChange.SCRIPT, _script(old) != _script(new)),
        (LibraryHookChange.DESCRIPTION, old.description != new.description),
    )
    found = [change for change, differs in checks if differs]
    if old.scripts != new.scripts and LibraryHookChange.SCRIPT not in found:
        found.append(LibraryHookChange.OTHER_PLATFORMS)
    return found


class LibraryHooksBridge:
    """``home``, ``targets`` and ``load`` are resolved by the daemon, never the Desktop."""

    def __init__(
        self,
        config: ClientConfig,
        token_store: TokenStore,
        *,
        home: Callable[[], Path] = Path.home,
        targets: Callable[[], Sequence[RepoTarget]] = lambda: (),
        load: Callable[[UUID | None], Sequence[HookProjection]] | None = None,
    ) -> None:
        self._config = config
        self._token_store = token_store
        self._home = home
        self._targets = targets
        self._load = load or self._fetch
        self._lock = threading.Lock()

    def list(self) -> LibraryHooksListResult:
        workspaces = [t.workspace_id for t in self._targets() if t.repo_path.is_dir()]
        hooks: list[LibraryHookSummary] = []
        with self._lock:
            for workspace_id in (None, *workspaces):
                scope = self._scope(workspace_id)
                plan = self._plan(scope)
                state = read_hook_state(scope.root, project=scope.project)
                hooks.extend(_summary(scope, entry, state) for entry in plan.entries)
        return LibraryHooksListResult(hooks=hooks, checked_at=datetime.now(UTC))

    def get(self, request: LibraryHookGetRequest) -> LibraryHookDetail:
        with self._lock:
            scope = self._scope(request.workspace_id)
            entry = self._entry(self._plan(scope), request.stable_key)
            state = read_hook_state(scope.root, project=scope.project)
        previous = _approved(state, request.stable_key)
        approved = None
        changes: list[LibraryHookChange] = []
        if previous is not None:
            version, content = previous
            approved = LibraryHookApproved(
                version=version,
                trigger=content.event,
                matcher=content.matcher,
                mode=content.mode,
                timeout_seconds=content.timeout_seconds,
                description=content.description,
                source=_script(content),
            )
            changes = _changes(content, entry.projection.content)
        return LibraryHookDetail(
            hook=_summary(scope, entry, state),
            source=_script(entry.projection.content),
            approved=approved,
            changes=changes,
        )

    def enable(self, request: LibraryHookEnableRequest) -> LibraryHookChangeResult:
        key = request.stable_key
        with self._lock:
            scope = self._scope(request.workspace_id)
            shown = self._entry(self._plan(scope), key).projection
            if shown.fingerprint != request.fingerprint:
                raise _error(
                    LocalErrorCode.PLAN_EXPIRED,
                    "The hook changed since it was shown; review it again.",
                )
            if select_script(shown.content, current_hook_os()) is None:
                raise _error(
                    LocalErrorCode.NOT_SUPPORTED, "This hook has no script for this system."
                )
            return self._apply(scope, self._plan(scope, consent=(key,)), key)

    def disable(self, request: LibraryHookDisableRequest) -> LibraryHookChangeResult:
        key = request.stable_key
        with self._lock:
            scope = self._scope(request.workspace_id)
            self._entry(self._plan(scope), key)
            return self._apply(scope, self._plan(scope, disable=(key,)), key)

    def _apply(self, scope: _Scope, plan: HookSyncPlan, key: str) -> LibraryHookChangeResult:
        # What runs must be what was approved (or nothing): the hook's own script
        # and the generated plugin are replaced, after a backup, even if edited.
        forced = {target.path for target in plan.files if target.role == "opencode_plugin"}
        entry = self._entry(plan, key)
        if entry.script_path is not None:
            forced.add(entry.script_path)
        try:
            result = apply_hook_sync(plan, overwrite_paths=forced)
        except (HookSyncError, OSError) as exc:
            _LOGGER.warning("library_hooks: apply failed (%s)", type(exc).__name__)
            raise _error(
                LocalErrorCode.INTERNAL_ERROR,
                "The hook files could not be written.",
                retryable=True,
            ) from exc
        state = read_hook_state(scope.root, project=scope.project)
        return LibraryHookChangeResult(
            hook=_summary(scope, entry, state),
            left_modified=len(result.conflicts),
            backups_created=bool(result.backups),
        )

    def _scope(self, workspace_id: UUID | None) -> _Scope:
        if workspace_id is None:
            return _Scope(self._home(), tuple(self._load(None)))
        for target in self._targets():
            if target.workspace_id == workspace_id and target.repo_path.is_dir():
                projections = tuple(
                    p for p in self._load(target.project_id) if p.scope == "project"
                )
                return _Scope(target.repo_path, projections, workspace_id)
        raise _error(LocalErrorCode.WORKSPACE_CONFIG_MISSING, "Unknown workspace on this machine.")

    def _plan(
        self,
        scope: _Scope,
        *,
        consent: Sequence[str] = (),
        disable: Sequence[str] = (),
    ) -> HookSyncPlan:
        try:
            return plan_hook_sync(
                scope.root,
                scope.projections,
                consent=consent,
                disable=disable,
                project=scope.project,
            )
        except (HookSyncError, OSError) as exc:
            _LOGGER.warning("library_hooks: plan failed (%s)", type(exc).__name__)
            raise _error(
                LocalErrorCode.INTERNAL_ERROR, "A local hook file could not be read safely."
            ) from exc

    @staticmethod
    def _entry(plan: HookSyncPlan, key: str) -> HookPlanEntry:
        for entry in plan.entries:
            if entry.projection.stable_key == key:
                return entry
        raise _error(LocalErrorCode.INVALID_REQUEST, "Unknown or inactive hook.")

    def _fetch(self, project_id: UUID | None) -> Sequence[HookProjection]:
        if not self._token_store.get_token(origin_of(self._config.api_base_url)):
            raise _error(LocalErrorCode.SECRET_ABSENT, "No machine credential is stored.")

        async def fetch() -> tuple[HookProjection, ...]:
            async with StudioApiClient(self._config, self._token_store) as client:
                return await fetch_hook_projections(client, project_id)

        try:
            with ThreadPoolExecutor(max_workers=1) as pool:
                return pool.submit(asyncio.run, fetch()).result()
        except AuthenticationError as exc:
            raise _error(
                LocalErrorCode.SECRET_REVOKED, "The machine credential was rejected."
            ) from exc
        except (StudioApiError, HookSyncError) as exc:
            _LOGGER.warning("library_hooks: library unavailable (%s)", type(exc).__name__)
            raise _error(
                LocalErrorCode.INTERNAL_ERROR,
                "The Studio OS Library could not be read.",
                retryable=True,
            ) from exc


__all__ = ["LibraryHooksBridge"]
