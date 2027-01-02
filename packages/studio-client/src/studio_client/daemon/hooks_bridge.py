"""``library_hooks.*``: the Library hooks of this machine, for the local interface.

No second engine: state, consent and installation come from ``hook_sync`` (the
``hooks-library`` pipeline). This is the only daemon path that may consent to a
hook, and it is reachable through the local bridge alone.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from collections.abc import Awaitable, Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from pydantic import ValidationError
from studio_contracts.library import HOOK_SCRIPT_MAX_LENGTH, HookContent, HookOs, HookShell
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
    LibraryHooksScopeError,
    LibraryHookState,
    LibraryHookSummary,
)

from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryReads
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.project_projections import RepoTarget
from studio_client.drift import hash_text
from studio_client.errors import (
    AuthenticationError,
    ForbiddenError,
    NotFoundError,
    StudioApiError,
)
from studio_client.hook_sync import (
    CLAUDE_EVENTS,
    ActiveHook,
    HookLocalState,
    HookPlanEntry,
    HookProjection,
    HookSyncError,
    HookSyncPlan,
    HookSyncResult,
    ProjectHooks,
    apply_hook_sync,
    current_hook_os,
    fetch_hook_projections,
    hook_fingerprint,
    match_approved,
    plan_hook_sync,
    plan_project_hooks,
    read_hook_state,
    select_script,
)
from studio_client.projection_source import fetch_project_hooks
from studio_client.repo_git import RepoGitError, one_reading
from studio_client.tokens import TokenStore, origin_of

_LOGGER = logging.getLogger("studio_client.daemon.hooks_bridge")


def _error(code: LocalErrorCode, message: str, *, retryable: bool = False) -> LocalFeatureError:
    return LocalFeatureError(
        LocalError(code=code, message=message, component=ComponentId.DAEMON, retryable=retryable)
    )


def _reads(project_ids: Sequence[UUID] = ()) -> LibraryReads:
    return LibraryReads(frozenset(project_ids), kinds=frozenset(("hook",)))


@dataclass(frozen=True)
class _Scope:
    """One installation root: the user home, or one checkout of a registered project."""

    root: Path
    hooks: ProjectHooks
    workspace_id: UUID | None = None

    @property
    def project(self) -> bool:
        return self.workspace_id is not None


def _script(content: HookContent) -> LibraryHookScript | None:
    script = select_script(content, current_hook_os())
    if script is None:
        return None
    return LibraryHookScript(os=script.os, interpreter=script.shell, body=script.body)


def _approved(state: HookLocalState, key: str) -> tuple[int, str, HookContent] | None:
    record = state.approved.get(key)
    if record is None:
        return None
    try:
        content = HookContent.model_validate(record["content"])
        return int(record["version"]), str(record.get("title") or key), content
    except (KeyError, TypeError, ValueError, ValidationError):
        return None


def _rendered(script: LibraryHookScript | None) -> str | None:
    """The text a synchronization writes for this script."""
    if script is None:
        return None
    body = script.body.replace("\r\n", "\n").replace("\r", "\n")
    return body if body.endswith("\n") else f"{body}\n"


def _read_script(active: ActiveHook | None) -> str | None:
    if active is None or active.script is None:
        return None
    try:
        return active.script.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _on_disk(active: ActiveHook | None) -> LibraryHookScript | None:
    text = _read_script(active)
    if (
        active is None
        or active.script is None
        or text is None
        or len(text) > HOOK_SCRIPT_MAX_LENGTH
    ):
        return None
    interpreter = {".ps1": HookShell.PWSH, ".py": HookShell.PYTHON, ".js": HookShell.NODE}
    return LibraryHookScript(
        os=HookOs(current_hook_os()),
        interpreter=interpreter.get(active.script.suffix, HookShell.BASH),
        body=text,
    )


def _modified(state: HookLocalState, key: str, expected: str | None) -> bool:
    text = _read_script(state.active.get(key))
    if text is None:
        return False
    row = state.rows.get(key)
    if row is not None:
        return hash_text(text) != row.get("sha256")
    return text != expected


def _runs(state: HookLocalState, key: str) -> bool:
    if state.plugin_altered is not None and key in state.plugin_altered:
        return True
    active = state.active.get(key)
    return active is not None and active.script is not None


def _commands(state: HookLocalState, key: str) -> list[str]:
    active = state.active.get(key)
    lines: list[str] = []
    for event, group in active.occurrences if active else ():
        matcher = group.get("matcher")
        where = event if matcher is None else f"{event} [{matcher}]"
        lines.append(f"{where} : {group['hooks'][0].get('command')}")
    if active and active.plugin_row:
        row = active.plugin_row
        argv = " ".join(map(str, row.get("argv") or []))
        lines.append(f"OpenCode {row.get('event')} [{row.get('matcher')}] : {argv}")
    if state.plugin_altered is not None and key in state.plugin_altered:
        lines.append("OpenCode : le plugin studio-hooks.js a été modifié à la main")
    return [line[:2000] for line in lines[:50]]


def _summary(scope: _Scope, entry: HookPlanEntry, state: HookLocalState) -> LibraryHookSummary:
    projection = entry.projection
    key = projection.stable_key
    content = projection.content
    # What this user approved here and what therefore may be running.
    baseline = projection if entry.status in ("installed", "no_variant") else None
    consented = entry.status == "needs_consent" and key in state.consents
    record = _approved(state, key)
    if consented and record is not None and hook_fingerprint(record[2]) == state.consents[key]:
        baseline = replace(projection, content=record[2])
    match = None
    if baseline is not None:
        match = match_approved(scope.root, state, baseline, project=scope.project)
    running = _runs(state, key)
    unapproved = match == "differs" or (baseline is None and running)
    if unapproved:
        hook_state = LibraryHookState.UNAPPROVED
    elif entry.status == "installed":
        hook_state = LibraryHookState.ENABLED if match == "match" else LibraryHookState.MISSING
    elif consented:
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
        installed=running or unapproved,
        locally_modified=_modified(state, key, _rendered(_script(content))),
        fingerprint=projection.fingerprint,
        approved_version=None if approved is None else approved[0],
    )


def _retired(
    scope: _Scope, plan: HookSyncPlan, state: HookLocalState
) -> dict[str, LibraryHookSummary]:
    """Hooks still run although the Library no longer offers them."""
    known = {entry.projection.stable_key for entry in plan.entries}
    events = {name: event for event, name in CLAUDE_EVENTS.items()}
    found: dict[str, LibraryHookSummary] = {}
    for key, active in sorted(state.active.items()):
        if key in known or not _runs(state, key):
            continue
        row = state.rows.get(key, {})
        record = _approved(state, key)
        content = None if record is None else record[2]
        names = [event for event, _ in active.occurrences] + [str(row.get("claude_event"))]
        trigger = next((events[name] for name in names if name in events), None)
        if trigger is None:
            continue
        origin = row.get("scope") or (LibraryHookOrigin.PROJECT if scope.project else "user")
        found[key] = LibraryHookSummary(
            stable_key=key,
            origin=LibraryHookOrigin(origin),
            workspace_id=scope.workspace_id,
            title=key if record is None else record[1][:1000],
            description=None if content is None else content.description,
            version=row.get("version"),
            trigger=trigger,
            matcher=None if content is None else content.matcher,
            mode=None if content is None else content.mode,
            timeout_seconds=None if content is None else content.timeout_seconds,
            state=LibraryHookState.RETIRED,
            installed=True,
            locally_modified=_modified(state, key, None) if row else False,
            approved_version=None if record is None else record[0],
        )
    return found


_Look = tuple[HookSyncPlan, HookLocalState]


@dataclass(frozen=True)
class _Shown:
    """What the interface says of one hook, and the checkout it is read from."""

    hook: LibraryHookSummary
    entry: HookPlanEntry | None
    state: HookLocalState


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
    """``home``, ``targets`` and the loaders are resolved by the daemon, never the Desktop.

    A decision holds for every checkout of the project, worktrees included."""

    def __init__(
        self,
        config: ClientConfig,
        token_store: TokenStore,
        *,
        home: Callable[[], Path] = Path.home,
        targets: Callable[[], Sequence[RepoTarget]] = lambda: (),
        load: Callable[[LibraryReads], Sequence[HookProjection]] | None = None,
        load_projects: Callable[
            [Sequence[UUID], LibraryReads], Mapping[UUID, ProjectHooks | LocalFeatureError]
        ]
        | None = None,
    ) -> None:
        self._config = config
        self._token_store = token_store
        self._home = home
        self._targets = targets
        self._load = load or self._fetch
        self._load_projects = load_projects or self._fetch_projects
        self._lock = threading.Lock()

    def list(self) -> LibraryHooksListResult:
        targets = [t for t in self._targets() if t.repo_path.is_dir()]
        workspaces = dict.fromkeys(target.workspace_id for target in targets)
        hooks: list[LibraryHookSummary] = []
        errors: list[LibraryHooksScopeError] = []

        with self._lock:
            # An unreachable Library fails the whole list; a refused project or an
            # unreadable folder only fails its own.
            project_ids = tuple(dict.fromkeys(target.project_id for target in targets))
            reads = _reads(project_ids)
            home = self._scopes(None, reads)
            loaded = self._load_projects(project_ids, reads) if project_ids else {}
            scopes: dict[UUID | None, list[_Scope]] = {None: list(home)}
            refused: dict[UUID, LocalFeatureError] = {}
            for target in targets:
                project = loaded[target.project_id]
                if isinstance(project, LocalFeatureError):
                    refused[target.workspace_id] = project
                else:
                    scopes.setdefault(target.workspace_id, []).append(
                        _Scope(target.repo_path, project, target.workspace_id)
                    )
            looks = iter(self._looks([scope for group in scopes.values() for scope in group]))
            looked = {key: [next(looks) for _ in group] for key, group in scopes.items()}
            for workspace_id in (None, *workspaces):
                try:
                    if workspace_id in refused:
                        raise refused[workspace_id]
                    shown = self._shown(scopes[workspace_id], looked[workspace_id])
                    hooks.extend(item.hook for item in shown.values())
                except LocalFeatureError as exc:
                    errors.append(
                        LibraryHooksScopeError(workspace_id=workspace_id, message=exc.error.message)
                    )
        return LibraryHooksListResult(hooks=hooks, errors=errors, checked_at=datetime.now(UTC))

    def get(self, request: LibraryHookGetRequest) -> LibraryHookDetail:
        key = request.stable_key
        with self._lock:
            shown = self._find(self._shown(self._scopes(request.workspace_id)), key)
        hook, entry, state = shown.hook, shown.entry, shown.state
        disk = _on_disk(state.active.get(key))
        if entry is None:
            return LibraryHookDetail(
                hook=hook, installed_source=disk, installed_commands=_commands(state, key)
            )
        source = _script(entry.projection.content)
        previous = _approved(state, key)
        approved = None
        changes: list[LibraryHookChange] = []
        if previous is not None:
            version, _, content = previous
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
        unapproved = hook.state is LibraryHookState.UNAPPROVED
        return LibraryHookDetail(
            hook=hook,
            source=source,
            installed_source=disk if unapproved else None,
            installed_commands=_commands(state, key) if unapproved else [],
            approved=approved,
            changes=changes,
        )

    def enable(self, request: LibraryHookEnableRequest) -> LibraryHookChangeResult:
        key = request.stable_key
        with self._lock:
            scopes = self._scopes(request.workspace_id)
            shown = self._entry(self._plan(scopes[0]), key).projection
            if shown.fingerprint != request.fingerprint:
                raise _error(
                    LocalErrorCode.PLAN_EXPIRED,
                    "The hook changed since it was shown; review it again.",
                )
            if select_script(shown.content, current_hook_os()) is None:
                raise _error(
                    LocalErrorCode.NOT_SUPPORTED, "This hook has no script for this system."
                )
            results = self._apply_all(scopes, key, consent=(key,))
            hook = self._find(self._shown(scopes), key).hook
        return self._result(hook, results)

    def disable(self, request: LibraryHookDisableRequest) -> LibraryHookChangeResult:
        key = request.stable_key
        with self._lock:
            scopes = self._scopes(request.workspace_id)
            before = self._find(self._shown(scopes), key)
            results = self._apply_all(scopes, key, disable=(key,))
            if before.entry is not None:
                hook = self._find(self._shown(scopes), key).hook
            else:
                hook = before.hook.model_copy(
                    update={"state": LibraryHookState.DISABLED, "installed": False}
                )
        return self._result(hook, results)

    def restore(self, stable_key: str, workspace_id: UUID | None) -> None:
        """Puts back the script its owner approved. Consents to nothing."""
        with self._lock:
            self._apply_all(self._scopes(workspace_id), stable_key)

    def _apply_all(
        self,
        scopes: Sequence[_Scope],
        key: str,
        *,
        consent: Sequence[str] = (),
        disable: Sequence[str] = (),
    ) -> Sequence[HookSyncResult]:
        """Every checkout is tried: a refused hook must not stay in the reachable ones."""
        results: list[HookSyncResult] = []
        failure: LocalFeatureError | None = None
        for scope in scopes:
            try:
                results.append(
                    self._apply(self._plan(scope, consent=consent, disable=disable), key)
                )
            except LocalFeatureError as exc:
                failure = failure or exc
        if failure is not None:
            raise failure
        return results

    def _looks(self, scopes: Sequence[_Scope]) -> Sequence[_Look | LocalFeatureError]:
        """What each checkout has. Mostly waiting for Git: a project may have many worktrees."""

        def look(scope: _Scope) -> _Look | LocalFeatureError:
            try:
                with one_reading():
                    return self._plan(scope), self._state(scope)
            except LocalFeatureError as exc:
                return exc

        with ThreadPoolExecutor(max_workers=8) as pool:
            return list(pool.map(look, scopes))

    def _shown(
        self, scopes: Sequence[_Scope], looks: Sequence[_Look | LocalFeatureError] | None = None
    ) -> dict[str, _Shown]:
        """Each hook as the first checkout has it, unless another one holds something else."""
        found: dict[str, _Shown] = {}
        for scope, look in zip(scopes, looks or self._looks(scopes), strict=True):
            if isinstance(look, LocalFeatureError):
                if scope is scopes[0]:
                    raise look
                continue  # Reported by the project synchronization.
            plan, state = look
            rows = [_Shown(_summary(scope, entry, state), entry, state) for entry in plan.entries]
            rows += [_Shown(hook, None, state) for hook in _retired(scope, plan, state).values()]
            for row in rows:
                key = row.hook.stable_key
                first = found.setdefault(key, row)
                expected = (LibraryHookState.ENABLED, LibraryHookState.DISABLED)
                if first.hook.state in expected and row.hook.state is not first.hook.state:
                    found[key] = row
        return found

    @staticmethod
    def _find(shown: dict[str, _Shown], key: str) -> _Shown:
        if key not in shown:
            raise _error(LocalErrorCode.INVALID_REQUEST, "Unknown or inactive hook.")
        return shown[key]

    def _apply(self, plan: HookSyncPlan, key: str) -> HookSyncResult:
        # What runs must be what was approved (or nothing): the hook's own script
        # and the generated plugin are replaced, after a backup, even if edited.
        forced = {target.path for target in plan.files if target.role == "opencode_plugin"}
        forced |= {
            entry.script_path
            for entry in plan.entries
            if entry.projection.stable_key == key and entry.script_path is not None
        }
        try:
            return apply_hook_sync(plan, overwrite_paths=forced)
        except (HookSyncError, RepoGitError, OSError) as exc:
            _LOGGER.warning("library_hooks: apply failed (%s)", type(exc).__name__)
            raise _error(
                LocalErrorCode.INTERNAL_ERROR,
                "The hook files could not be written.",
                retryable=True,
            ) from exc

    @staticmethod
    def _result(
        hook: LibraryHookSummary, results: Sequence[HookSyncResult]
    ) -> LibraryHookChangeResult:
        return LibraryHookChangeResult(
            hook=hook,
            left_modified=sum(len(result.conflicts) for result in results),
            backups_created=any(result.backups for result in results),
        )

    def _state(self, scope: _Scope) -> HookLocalState:
        try:
            return read_hook_state(scope.root, user_home=self._home() if scope.project else None)
        except (HookSyncError, RepoGitError, OSError) as exc:
            _LOGGER.warning("library_hooks: state unreadable (%s)", type(exc).__name__)
            raise _error(
                LocalErrorCode.INTERNAL_ERROR, "A local hook file could not be read safely."
            ) from exc

    def _scopes(
        self, workspace_id: UUID | None, reads: LibraryReads | None = None
    ) -> Sequence[_Scope]:
        if workspace_id is None:
            return [_Scope(self._home(), ProjectHooks(tuple(self._load(reads or _reads()))))]
        targets = [
            target
            for target in self._targets()
            if target.workspace_id == workspace_id and target.repo_path.is_dir()
        ]
        if not targets:
            raise _error(
                LocalErrorCode.WORKSPACE_CONFIG_MISSING, "Unknown workspace on this machine."
            )
        project_id = targets[0].project_id
        hooks = self._load_projects((project_id,), _reads((project_id,)))[project_id]
        if isinstance(hooks, LocalFeatureError):
            raise hooks
        return [_Scope(target.repo_path, hooks, workspace_id) for target in targets]

    def _plan(
        self,
        scope: _Scope,
        *,
        consent: Sequence[str] = (),
        disable: Sequence[str] = (),
    ) -> HookSyncPlan:
        try:
            if scope.project:
                return plan_project_hooks(
                    scope.root, scope.hooks, home=self._home(), consent=consent, disable=disable
                )[0]
            return plan_hook_sync(
                scope.root, scope.hooks.projections, consent=consent, disable=disable
            )
        except (HookSyncError, RepoGitError, OSError) as exc:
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

    def _fetch(self, reads: LibraryReads) -> Sequence[HookProjection]:
        # A faulty hook is logged and left out; it never hides the others.
        return self._read(
            lambda client: fetch_hook_projections(client, None, invalid=[], reads=reads)
        )

    def _fetch_projects(
        self, project_ids: Sequence[UUID], reads: LibraryReads
    ) -> Mapping[UUID, ProjectHooks | LocalFeatureError]:
        async def fetch(client: StudioApiClient) -> dict[UUID, ProjectHooks | LocalFeatureError]:
            found: dict[UUID, ProjectHooks | LocalFeatureError] = {}
            for key in project_ids:
                try:
                    found[key] = await fetch_project_hooks(client, key, reads)
                except (ForbiddenError, NotFoundError) as exc:
                    _LOGGER.warning("library_hooks: project refused (%s)", type(exc).__name__)
                    found[key] = _error(
                        LocalErrorCode.INTERNAL_ERROR, "The server refused access to this project."
                    )
            return found

        return self._read(fetch)

    def _read[T](self, read: Callable[[StudioApiClient], Awaitable[T]]) -> T:
        if not self._token_store.get_token(origin_of(self._config.api_base_url)):
            raise _error(LocalErrorCode.SECRET_ABSENT, "No machine credential is stored.")

        async def fetch() -> T:
            async with StudioApiClient(self._config, self._token_store) as client:
                return await read(client)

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
