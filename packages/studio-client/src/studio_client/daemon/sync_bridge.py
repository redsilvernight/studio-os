"""``sync.*``: the synchronization screen of the local interface.

No second engine: states, writes, backups, tidying and queues come from the modules the
CLI and the automatic pass use. What is added here is the owner's choice about one
element, and the shape the screen reads."""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal, cast
from uuid import UUID

from studio_contracts.library import LibraryResource, LibraryScope
from studio_contracts.local.common import ComponentId, LocalErrorCode
from studio_contracts.local.skills import (
    SkillLibraryKind,
    SkillResolution,
    SkillsApplyRequest,
    SkillsApplyResult,
    SkillsConfigureRequest,
    SkillSyncStatusState,
)
from studio_contracts.local.sync import (
    SyncAutoLinkRequest,
    SyncBackup,
    SyncChange,
    SyncChangeResult,
    SyncCheckout,
    SyncComparison,
    SyncHookDecisionRequest,
    SyncHookRefusal,
    SyncItem,
    SyncKind,
    SyncLegacyActionRequest,
    SyncMigrationApplyRequest,
    SyncMigrationPreview,
    SyncMigrationStep,
    SyncMigrationUndoRequest,
    SyncOverview,
    SyncPending,
    SyncPendingActionRequest,
    SyncProject,
    SyncProjectFile,
    SyncProjectItem,
    SyncResolveRequest,
    SyncRestoreRequest,
    SyncRetired,
    SyncRevertRequest,
    SyncSending,
    SyncState,
    SyncTarget,
)

from studio_client import bootstrap
from studio_client.api_client import StudioApiClient
from studio_client.auto_link import grant_consent, read_consent, revoke_consent
from studio_client.config import ClientConfig
from studio_client.context.library import (
    LibraryContextItem,
    LibraryContextProvider,
    LibraryReads,
)
from studio_client.daemon import skills_bridge as library
from studio_client.daemon.hooks_bridge import LibraryHooksBridge
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.project_projections import (
    RepoTarget,
    apply_project_update,
    project_projections_status,
)
from studio_client.daemon.runtime import DaemonRuntime
from studio_client.daemon.sync_decisions import (
    RETIRED,
    change_decisions,
    decisions_notice,
    home_element,
    load_decisions,
    retired_key,
)
from studio_client.drift import hash_text, load_managed_hashes
from studio_client.errors import StudioApiError
from studio_client.hook_sync import HookSyncError, HookSyncPlan, plan_project_hooks
from studio_client.linked_files import (
    is_linked,
    load_pending,
    read_local_file,
    redirected,
    source_path,
)
from studio_client.migration import (
    WRITES,
    MigrationError,
    MigrationPlan,
    apply_migration,
    latest_migration,
    prepare_migration,
    rollback_migration,
)
from studio_client.outbox.legacy import (
    DISCARD_CONFIRMATION,
    LegacyOutboxError,
    discard_legacy_outbox,
    export_legacy_outbox,
    inspect_legacy_outbox,
)
from studio_client.outbox.models import OutboxTable
from studio_client.outbox.store import OutboxStore, connect, connect_read_only, transaction
from studio_client.projection_backups import list_projection_backups, restore_projection_backup
from studio_client.projection_source import (
    PROJECT_SKILL_SUFFIX,
    ProjectionBundle,
    fetch_projection_bundle,
)
from studio_client.repo_git import RepoGitError, generated_paths, local_state, one_reading
from studio_client.repo_projection import RepoFile, RepoPlan, _element, plan_repo
from studio_client.skill_sync import SkillPlanEntry, SkillSyncError, diff_skill_plan, file_diff
from studio_client.team_rebuild import scan_committed_files
from studio_client.tokens import TokenStore, origin_of

_LOGGER = logging.getLogger("studio_client.daemon.sync")
_Look = tuple[RepoPlan, HookSyncPlan, tuple[str, ...]]
_MAX_CONTENT = 20_000
_MAX_DIFF = 400_000
_MAX_BACKUPS = 20
_LEGACY_WORD = "supprimer"
_NOTE_PATH_RE = re.compile(r"^/api/v1/vault/notes(?:/([0-9a-fA-F-]{36}))?$")
_ENTRY_FILES = frozenset({"CLAUDE.md", "AGENTS.md"})
_ACTIONS: dict[str, Any] = {
    "créer": "create",
    "remplacer": "replace",
    "lier": "link",
    "supprimer": "remove",
    "mettre à jour": "update",
    "conserver": "keep",
    "doublon": "duplicate",
    "signaler": "report",
}
_PLAN_STATES: dict[str, SyncState] = {
    "current": SyncState.CURRENT,
    "missing": SyncState.MISSING,
    "outdated": SyncState.OUTDATED,
    "obsolete": SyncState.OUTDATED,
    "tracked": SyncState.TRACKED,
    "waiting": SyncState.WAITING,
}
# The most telling state of a file present in several checkouts.
_ORDER = (
    SyncState.UNREADABLE,
    SyncState.MODIFIED,
    SyncState.KEPT,
    SyncState.TRACKED,
    SyncState.MISSING,
    SyncState.OUTDATED,
    SyncState.WAITING,
    SyncState.CURRENT,
)

type _Entry = SkillPlanEntry | library.DefinitionPlanEntry
type _Rows = Mapping[LibraryScope, LibraryResource]


@dataclass(frozen=True)
class _Edited:
    """One edited file of a project, in one checkout."""

    root: Path
    name: str
    file: RepoFile


class SyncBridge:
    """``home``, ``targets`` and the runtime come from the daemon, never from the screen."""

    def __init__(
        self,
        config: ClientConfig,
        token_store: TokenStore,
        *,
        home: Callable[[], Path],
        data_root: Path,
        targets: Callable[[], Sequence[RepoTarget]],
        runtime: Callable[[], DaemonRuntime | None],
        hooks: LibraryHooksBridge,
    ) -> None:
        self._config = config
        self._token_store = token_store
        self._home = home
        self._data_root = data_root
        self._targets = targets
        self._runtime = runtime
        self._hooks = hooks

    # -- What is installed ------------------------------------------------------

    def overview(self) -> SyncOverview:
        home = self._home()
        targets = list(self._targets())
        project_ids = list(dict.fromkeys(target.project_id for target in targets))

        async def read(client: StudioApiClient) -> Any:
            reads = LibraryReads(frozenset(project_ids))
            items = await library.fetch_library_projections(
                client, None, limit=library._SKILL_LIMIT, reads=reads
            )
            rows = await LibraryContextProvider(client, reads).all_resources(library._SKILL_LIMIT)
            common = {
                (str(row.kind), row.stable_key, str(row.scope))
                for row in rows
                if row.scope in (LibraryScope.STUDIO, LibraryScope.PLATFORM)
                and row.active_version > 0
            }
            bundles: dict[UUID, ProjectionBundle | str] = {}
            for project_id in project_ids:
                try:
                    bundles[project_id] = await fetch_projection_bundle(client, project_id, reads)
                except StudioApiError as exc:
                    bundles[project_id] = exc.error_code or type(exc).__name__
            return items, common, bundles

        items, common, bundles = self._read(read)
        valid, invalid = library._set_invalid_aside(items)
        plans = self._plan(valid)
        decisions = load_decisions(self._data_root)
        kept = library.kept_paths(self._data_root, plans)
        rows: list[SyncItem] = []
        for plan in plans:
            pending = load_pending(plan.manifest_path)
            hashes = load_managed_hashes(plan.manifest_path)
            rows += [
                _item(home, entry, pending, hashes, kept, common)
                for entry in cast("Iterable[_Entry]", plan.entries)
            ]
        retired: dict[tuple[SyncKind, str], list[str]] = {}
        for plan in plans:
            for target in plan.retired_conflicts:
                if target.path not in kept:
                    retired.setdefault(home_element(home, target.path), []).append(
                        target.path.relative_to(home).as_posix()
                    )
        runtime = self._runtime()
        missing = [] if runtime is None else runtime.missing_repositories()
        seen = {target.workspace_id for target in targets}

        def look(target: RepoTarget) -> _Look | Exception | None:
            bundle = bundles[target.project_id]
            if isinstance(bundle, str):
                return None
            try:
                with one_reading():
                    return (
                        plan_repo(target.repo_path, bundle, home=home),
                        *plan_project_hooks(target.repo_path, bundle.hooks, home=home),
                    )
            except (RepoGitError, HookSyncError, OSError, ValueError) as exc:
                return exc

        def read_project(workspace_id: UUID) -> SyncProject:
            return self._project(
                workspace_id,
                [pair for pair in looks if pair[0].workspace_id == workspace_id],
                bundles,
                decisions.kept_files.get(str(workspace_id), {}),
                targets,
            )

        # Mostly waiting for Git: one after the other, twenty projects outlast the Desktop,
        # and so do the worktrees of a single one.
        with ThreadPoolExecutor(max_workers=8) as pool:
            looks = list(zip(targets, pool.map(look, targets), strict=True))
            projects = list(
                pool.map(read_project, dict.fromkeys(target.workspace_id for target in targets))
            )
        projects += [
            SyncProject(
                workspace_id=target.workspace_id,
                project_id=target.project_id,
                name=target.repo_path.name,
                missing=True,
            )
            for target in missing
            if target.workspace_id not in seen
        ]
        return SyncOverview(
            items=rows[:1000],
            retired=[
                SyncRetired(kind=kind, stable_key=key, files=files[:200])
                for (kind, key), files in retired.items()
            ],
            invalid=invalid[:100],
            projects=projects[:64],
            backups=[backup for _, _, backup in self._backups(targets)],
            hook_refusals=[
                SyncHookRefusal(
                    stable_key=key.partition("@")[0],
                    workspace_id=UUID(scope) if (scope := key.partition("@")[2]) else None,
                    fingerprint=fingerprint,
                )
                for key, fingerprint in decisions.refused_hooks.items()
            ],
            changes=[SyncChange.model_validate(row.model_dump()) for row in decisions.recent],
            notices=[notice] if (notice := decisions_notice(self._data_root)) else [],
            auto_sync=library.auto_sync_enabled(self._config, self._data_root),
            auto_link=read_consent(self._data_root) is not None,
            checked_at=datetime.now(UTC),
        )

    def _project(
        self,
        workspace_id: UUID,
        looks: Sequence[tuple[RepoTarget, _Look | Exception | None]],
        bundles: Mapping[UUID, ProjectionBundle | str],
        kept: Mapping[str, str],
        everywhere: Sequence[RepoTarget],
    ) -> SyncProject:
        main = looks[0][0]
        project = SyncProject(
            workspace_id=workspace_id, project_id=main.project_id, name=main.repo_path.name
        )
        bundle = bundles[main.project_id]
        if isinstance(bundle, str):
            return project.model_copy(
                update={"error": f"Le projet n’a pas pu être lu sur le serveur ({bundle})."}
            )
        home = self._home()
        files: dict[str, tuple[SyncState, list[str]]] = {}
        notices: dict[str, None] = dict.fromkeys(bundle.notices)
        checkouts: list[SyncCheckout] = []
        failures: list[str] = []
        for target, look in looks:
            root = target.repo_path
            if look is None or isinstance(look, Exception):
                _LOGGER.warning("%s not read (%s)", root.name, type(look).__name__, exc_info=look)
                failures.append(root.name)
                continue
            plan, hooks, told = look
            states: dict[str, SyncState] = {}
            for item in plan.files:
                name = item.path.relative_to(root).as_posix()
                state = _PLAN_STATES.get(item.state)
                if state is None:
                    state = _edited_state(item.path)
                    if kept.get(name) == hash_text(item.text or ""):
                        state = SyncState.KEPT
                states[name] = state
            for hook in hooks.pending:
                states[hook.path.relative_to(root).as_posix()] = _PLAN_STATES.get(
                    hook.state, SyncState.MODIFIED
                )
            for name, state in states.items():
                if state is SyncState.CURRENT:
                    continue
                worst, where = files.get(name, (state, []))
                files[name] = (min(worst, state, key=_ORDER.index), [*where, root.name])
            notices |= dict.fromkeys([*plan.notices, *told])
            checkouts.append(
                SyncCheckout(
                    name=root.name,
                    main=target is main,
                    paused=plan.state.paused.is_file(),
                    protected=not any(hook.state != "locally_modified" for hook in hooks.pending),
                    current=not any(
                        state not in (SyncState.CURRENT, SyncState.KEPT)
                        for state in states.values()
                    ),
                )
            )
        try:
            ignored = sorted(generated_paths(main.repo_path, home))
        except (RepoGitError, OSError):
            ignored = []
        return project.model_copy(
            update={
                "error": f"Dossier illisible : {', '.join(failures)}." if failures else None,
                "items": _project_items(bundle),
                "checkouts": checkouts,
                "files": [
                    SyncProjectFile(path=name, kind=_file_kind(name), state=state, checkouts=where)
                    for name, (state, where) in sorted(files.items())
                ][:500],
                "ignored": ignored[:500],
                "notices": self._plain_all(notices, everywhere)[:50],
            }
        )

    # -- One choice -------------------------------------------------------------

    def compare(self, target: SyncTarget) -> SyncComparison:
        if target.workspace_id is not None:
            return self._compare_project(target)
        home = self._home()
        entry = self._entry(target)
        if entry is None:
            files = self._retired(target)
            return SyncComparison(
                state=SyncState.MODIFIED,
                title=target.stable_key or "",
                files=[path.relative_to(home).as_posix() for path in files],
                diff="".join(_diff(path.relative_to(home).as_posix(), path, "") for path in files)[
                    :_MAX_DIFF
                ],
                preview_hash=_digest([read_local_file(path)[2] for path in files]),
            )
        plan = self._plan([entry.projection])[0 if isinstance(entry, SkillPlanEntry) else 1]
        row = _item(
            home,
            entry,
            {},
            load_managed_hashes(plan.manifest_path),
            library.kept_paths(self._data_root, [plan]),
            set(),
        )
        changed = [item for item in _files(entry) if item.state != "current"]
        reason = self._publish_refusal(entry)
        diff = (
            diff_skill_plan(replace(cast(Any, plan), entries=(entry,), retired=()))
            if isinstance(entry, SkillPlanEntry)
            else library._diff_definition_entry(home, entry)
        )
        return SyncComparison(
            state=row.state,
            title=entry.projection.title,
            version=entry.projection.version,
            files=[item.path.relative_to(home).as_posix() for item in changed],
            diff=self._plain(diff)[:_MAX_DIFF],
            copies_differ=reason == "copies_differ",
            publishable=reason is None and row.state in (SyncState.MODIFIED, SyncState.UNKNOWN),
            preview_hash=_shown_hash(_entry_hash(entry), self._rows(entry)),
        )

    def resolve(self, request: SyncResolveRequest) -> SyncChangeResult:
        target = request.target
        if target.workspace_id is not None:
            return self._resolve_project(request)
        if request.choice == "project":
            raise _refused("This element belongs to no project.")
        home = self._home()
        entry = self._entry(target)
        if entry is None:
            files = self._retired(target)
            if _digest([read_local_file(path)[2] for path in files]) != request.preview_hash:
                raise _changed()
            if request.choice != "here":
                raise _refused("The studio no longer has this element.")
            change_decisions(
                self._data_root,
                lambda kept: kept.kept_items.update(
                    {retired_key(home, path): RETIRED for path in files}
                ),
            )
            return self._settled(files)
        rows = self._rows(entry)
        if _shown_hash(_entry_hash(entry), rows) != request.preview_hash:
            raise _changed()
        kind = SkillLibraryKind(library._manifest_kind(entry.projection.library_kind))
        key = entry.projection.stable_key
        name = f"{kind.value}:{key}"
        if request.choice == "here":
            wanted = library.desired_hash(entry)
            change_decisions(
                self._data_root,
                lambda kept: kept.kept_items.update({name: wanted}),
            )
            return self._settled([item.path for item in _files(entry)])

        if request.choice in ("mine", "studio"):
            before = library.content_hashes([entry])
            scope = LibraryScope.USER if request.choice == "mine" else LibraryScope.STUDIO
            self._publish(entry, scope, rows)
            entry = self._entry(target)
            if entry is None:
                raise _changed()
            # A text saved during the publication is in no version: it stays.
            library._check_unchanged(before, library.content_hashes([entry]))
        applied = self._install(entry)
        change_decisions(self._data_root, lambda kept: _forget(kept.kept_items, name))
        return SyncChangeResult(
            files=self._plain_all(applied.written)[:500],
            left=self._plain_all(applied.conflicts)[:500],
        )

    def _install(self, entry: _Entry) -> SkillsApplyResult:
        """The version of the Library over the files of `entry`, as they were just read."""
        return library.apply_skills(
            self._config,
            self._token_store,
            SkillsApplyRequest(
                confirm=True,
                resolutions=[
                    SkillResolution(
                        kind=SkillLibraryKind(
                            library._manifest_kind(entry.projection.library_kind)
                        ),
                        stable_key=entry.projection.stable_key,
                        choice="library",
                        preview_hash=_entry_hash(entry),
                    )
                ],
            ),
            home=self._home(),
            data_root=self._data_root,
        )

    def _rows(self, entry: _Entry) -> _Rows:
        kind = library._manifest_kind(entry.projection.library_kind)
        return cast(
            "_Rows",
            self._read(
                lambda client: library.published_rows(client, kind, entry.projection.stable_key)
            ),
        )

    def _publish(self, entry: _Entry, scope: LibraryScope, rows: _Rows) -> None:
        kind = library._manifest_kind(entry.projection.library_kind)
        [draft] = library.override_drafts(
            *self._plan([entry.projection]),
            [
                SkillResolution(
                    kind=SkillLibraryKind(kind),
                    stable_key=entry.projection.stable_key,
                    choice="publish",
                    preview_hash=_entry_hash(entry),
                )
            ],
        )

        async def publish(client: StudioApiClient) -> None:
            await library._publish_override(client, draft, scope, seen=rows)
            if scope is LibraryScope.STUDIO and LibraryScope.USER in rows:
                # The personal version would keep hiding the one just published.
                await library.drop_override(
                    client,
                    entry.projection.library_kind,
                    entry.projection.stable_key,
                    override=rows[LibraryScope.USER],
                )

        self._read(publish)

    def revert(self, request: SyncRevertRequest) -> SyncChangeResult:
        entry = self._entry(SyncTarget(kind=request.kind, stable_key=request.stable_key))
        if (
            entry is None
            or _shown_hash(_entry_hash(entry), self._rows(entry)) != request.preview_hash
        ):
            raise _changed()
        seen = library.content_hashes([entry])
        kind = entry.projection.library_kind

        async def drop(client: StudioApiClient) -> Any:
            try:
                return await library.revert_override(
                    client, self._home(), kind, request.stable_key, seen=seen
                )
            except SkillSyncError as exc:
                raise _refused(str(exc)) from exc

        result = self._read(drop)
        return SyncChangeResult(files=self._plain_all(map(str, result.written))[:500])

    def _plan(self, items: Sequence[LibraryContextItem]) -> tuple[Any, Any]:
        try:
            return library.plan_library_sync(self._home(), tuple(items))
        except (SkillSyncError, OSError) as exc:
            _LOGGER.warning("home not read (%s)", type(exc).__name__, exc_info=True)
            raise library._error(
                LocalErrorCode.INTERNAL_ERROR,
                "The files of the account home could not be read safely.",
                ComponentId.DAEMON,
                retryable=True,
            ) from exc

    def _entry(self, target: SyncTarget) -> _Entry | None:
        kind = "agent_definition" if target.kind == "agent" else str(target.kind)
        items = self._read(
            lambda client: library.fetch_library_projections(
                client,
                None,
                limit=library._SKILL_LIMIT,
                selection={kind: {target.stable_key or ""}},
            )
        )
        valid, _ = library._set_invalid_aside(items)
        for plan in self._plan(valid):
            for entry in cast("Iterable[_Entry]", plan.entries):
                if (entry.projection.library_kind, entry.projection.stable_key) == (
                    kind,
                    target.stable_key,
                ):
                    return entry
        return None

    def _retired(self, target: SyncTarget) -> list[Path]:
        """The edited files of an element the Library no longer has."""
        home = self._home()
        items = self._read(
            lambda client: library.fetch_library_projections(
                client, None, limit=library._SKILL_LIMIT
            )
        )
        found = [
            item.path
            for plan in self._plan(library._set_invalid_aside(items)[0])
            for item in plan.retired_conflicts
            if home_element(home, item.path) == (target.kind, target.stable_key)
        ]
        if not found:
            raise _refused("Nothing to decide about this element any more.")
        return found

    def _publish_refusal(self, entry: _Entry) -> str | None:
        """Why the local content cannot become a version, or None."""
        kind = library._manifest_kind(entry.projection.library_kind)
        try:
            library.override_drafts(
                *self._plan([entry.projection]),
                [
                    SkillResolution(
                        kind=SkillLibraryKind(kind),
                        stable_key=entry.projection.stable_key,
                        choice="publish",
                        preview_hash=_entry_hash(entry),
                    )
                ],
            )
        except LocalFeatureError as exc:
            return str(exc.error.details.get("reason", "empty"))
        return None

    def _settled(self, paths: Iterable[Path]) -> SyncChangeResult:
        """The kept files leave the last status at once, without waiting for a pass."""
        home = self._home()
        kept = {str(path) for path in paths}
        kept |= {path.relative_to(home).as_posix() for path in paths if path.is_relative_to(home)}
        status = library._load_status(self._data_root)
        if status is not None and status.conflicts:
            left = [path for path in status.conflicts if path not in kept]
            update: dict[str, Any] = {"conflicts": left}
            if not left and status.state is SkillSyncStatusState.CONFLICTS:
                update["state"] = SkillSyncStatusState.UP_TO_DATE
            library._save_status(self._data_root, status.model_copy(update=update))
        return SyncChangeResult(left=sorted(path for path in kept if not Path(path).is_absolute()))

    # -- One choice, in a project -------------------------------------------------

    def _edited(self, target: SyncTarget) -> tuple[UUID, list[_Edited]]:
        checkouts = self._checkouts(target.workspace_id)
        path = target.path or ""
        if _file_kind(path) == "hook" or path.count("/") < 2:
            raise _refused("This file is decided on the protections screen.")
        project_id = checkouts[0].project_id
        bundle = self._read(lambda client: fetch_projection_bundle(client, project_id))
        element = _element(path)
        found: list[_Edited] = []
        for checkout in checkouts:
            root = checkout.repo_path
            for item in plan_repo(root, bundle, home=self._home()).files:
                name = item.path.relative_to(root).as_posix()
                if item.state != "locally_modified":
                    continue
                if name == path or (element is not None and _element(name) == element):
                    found.append(_Edited(root, name, item))
        if not found:
            raise _changed()
        return project_id, found

    def _compare_project(self, target: SyncTarget) -> SyncComparison:
        project_id, edited = self._edited(target)
        unreadable = any(read_local_file(item.file.path)[0] is None for item in edited)
        draft, rows, reason = self._publishable(project_id, edited)
        chunks: dict[str, None] = {}
        for item in edited:
            chunks[_diff(item.name, item.file.path, item.file.text or "")] = None
        element = _element(edited[0].name)
        kept = load_decisions(self._data_root).kept_files.get(str(target.workspace_id), {})
        state = SyncState.UNREADABLE if unreadable else SyncState.MODIFIED
        if all(kept.get(item.name) == hash_text(item.file.text or "") for item in edited):
            state = SyncState.KEPT
        return SyncComparison(
            state=state,
            title=draft.title if draft else element[1] if element else edited[0].name,
            version=draft.projection.version if draft else None,
            files=sorted({item.name for item in edited}),
            diff=self._plain("".join(chunks))[:_MAX_DIFF],
            copies_differ=reason == "copies_differ",
            publishable=draft is not None,
            preview_hash=_shown_hash(_edited_hash(edited), rows),
        )

    def _publishable(
        self, project_id: UUID, edited: Sequence[_Edited]
    ) -> tuple[library.OverrideDraft | None, _Rows, str | None]:
        """What would be published, over which rows, or why nothing can be."""
        try:
            draft = self._project_draft(project_id, edited)
        except LocalFeatureError as exc:
            if exc.error.code is not LocalErrorCode.INVALID_REQUEST:  # No answer of the server.
                raise
            return None, {}, str(exc.error.details.get("reason", "other"))
        rows = self._read(
            lambda client: library.published_rows(client, draft.kind, draft.stable_key, project_id)
        )
        return draft, rows, None

    def _resolve_project(self, request: SyncResolveRequest) -> SyncChangeResult:
        workspace_id = request.target.workspace_id
        assert workspace_id is not None
        if request.choice == "studio":
            raise _refused("A project file is published for its project.")
        project_id, edited = self._edited(request.target)
        draft, rows, _ = self._publishable(project_id, edited)
        if _shown_hash(_edited_hash(edited), rows) != request.preview_hash:
            raise _changed()
        home = self._home()
        if request.choice != "here" and any(
            local_state(root, home).paused.is_file() for root in {item.root for item in edited}
        ):
            raise _refused("The updates of this project are paused.", "project_paused")
        names = sorted({item.name for item in edited})
        only: dict[Path, dict[str, str | None]] = {}
        notices: list[str] = []
        if request.choice == "here":
            wanted = {item.name: hash_text(item.file.text or "") for item in edited}
            change_decisions(
                self._data_root,
                lambda kept: kept.kept_files.setdefault(str(workspace_id), {}).update(wanted),
            )
        else:
            if request.choice != "shared":
                if draft is None:
                    draft = self._project_draft(project_id, edited)  # Raises the reason.
                scope = LibraryScope.USER if request.choice == "mine" else LibraryScope.PROJECT
                self._read(
                    lambda client: library._publish_override(client, draft, scope, project_id, rows)
                )
                if scope is LibraryScope.USER:
                    notices = self._install_personal(draft)
            for item in edited:
                only.setdefault(item.root, {})[item.name] = item.file.current_sha256
            change_decisions(
                self._data_root,
                lambda kept: _forget(kept.kept_files.get(str(workspace_id), {}), *names),
            )
        applied = apply_project_update(
            self._config,
            self._token_store,
            self._targets(),
            self._data_root,
            workspace_id,
            home=home,
            only=only,
        )
        updates = [
            item
            for item in project_projections_status(self._data_root).updates
            if item.workspace_id == workspace_id
        ]
        left = [item.path for row in updates for item in row.files if item.state == "modified"]
        if only and set(names) & set(left):
            raise _changed()  # Saved again meanwhile: that text stays.
        notices += self._plain_all(notice for row in updates for notice in row.notices)
        return SyncChangeResult(files=applied.written[:500], left=left, notices=notices[:50])

    def _install_personal(self, draft: library.OverrideDraft) -> list[str]:
        """The project gives way to a personal version: the account must hold it first."""
        entry = self._entry(
            SyncTarget(kind=cast("SyncKind", draft.kind), stable_key=draft.stable_key)
        )
        if entry is None:
            raise _changed()
        if any(item.state == "locally_modified" for item in _files(entry)):
            return [
                f"« {draft.title} » : la copie de votre compte est aussi modifiée. "
                "Choisissez sa version dans « Mon compte »."
            ]
        self._install(entry)
        return []

    def _project_draft(self, project_id: UUID, edited: Sequence[_Edited]) -> library.OverrideDraft:
        """The edited files of one element as a new version of it."""
        element = _element(edited[0].name)
        if element is None or any(item.file.text is None for item in edited):
            raise _refused("This file belongs to no element that could be published.")
        kind, name = element
        items = self._read(lambda client: _project_items_of(client, project_id, kind, name))
        if not items:
            raise _refused("This element cannot be published from here.")
        projection: LibraryContextItem = items[0]
        texts: dict[str, str] = {}
        for item in edited:
            text = read_local_file(item.file.path)[0]
            if text is None:
                raise _refused(
                    "A file that is not UTF-8 text cannot be published.", "file_not_utf8"
                )
            # `.agents` and `.claude` hold the same content: one version for all of them.
            part = _part(kind, item.name)
            if texts.setdefault(part, text) != text:
                raise _refused("The local copies of this file differ.", "copies_differ")
        main = next((item for item in edited if not _part(kind, item.name)), None)
        if main is not None:
            _, body = library.split_local_override(main.file.text or "")
            if body.strip() != library.split_local_override(projection.text)[1].strip():
                # The file holds more than the text of the element: nothing to publish safely.
                raise _refused("This element cannot be published from here.")
        projection = replace(
            projection,
            files=tuple((path, texts.get(path, text)) for path, text in projection.files),
        )
        return library._override_draft(
            library._manifest_kind(kind), projection, texts.get("", projection.text)
        )

    def _checkouts(self, workspace_id: UUID | None) -> list[RepoTarget]:
        found = [target for target in self._targets() if target.workspace_id == workspace_id]
        if not found:
            raise library._error(
                LocalErrorCode.WORKSPACE_CONFIG_MISSING,
                "Unknown workspace on this machine.",
                ComponentId.DAEMON,
                retryable=False,
            )
        return found

    # -- Backups ------------------------------------------------------------------

    def _backups(
        self, targets: Sequence[RepoTarget] | None = None
    ) -> list[tuple[Path, Path, SyncBackup]]:
        """`(root, folder of the backup, what the screen shows)`, newest first."""
        home = self._home()
        found: list[tuple[Path, str | None, bootstrap.BackupJournal]] = [
            (home, None, journal) for journal in list_projection_backups(home)
        ]
        for target in self._targets() if targets is None else targets:
            try:
                journals = bootstrap.list_backups(target.repo_path)
            except (RepoGitError, OSError):
                continue
            found += [(target.repo_path, target.repo_path.name, item) for item in journals]
        rows = [
            (
                root,
                journal.directory,
                SyncBackup(
                    backup_id=_digest([str(journal.directory)])[:32],
                    created_at=datetime.fromisoformat(journal.created_at),
                    project=project,
                    files=[
                        entry.path
                        for entry in journal.entries
                        if not entry.path.startswith(".studio-os/")
                    ][:500],
                ),
            )
            for root, project, journal in found
            if journal.status == "applied"
        ]
        rows = [row for row in rows if row[2].files]
        return sorted(rows, key=lambda row: row[2].created_at, reverse=True)[:_MAX_BACKUPS]

    def restore(self, request: SyncRestoreRequest) -> SyncChangeResult:
        found = next(
            (row for row in self._backups() if row[2].backup_id == request.backup_id), None
        )
        if found is None:
            raise _refused("This backup is no longer available.")
        root, directory, backup = found
        home = self._home()
        notices: list[str] = []
        try:
            if backup.project is not None:
                files = bootstrap.rollback(
                    root, backup_id=directory.name, paused=local_state(root, home).paused
                )
                notices.append("Les mises à jour de ce projet sont en pause.")
            else:
                files = restore_projection_backup(home, directory.name)
                if library.auto_sync_enabled(self._config, self._data_root):
                    # The next pass would put back what was just undone.
                    library.configure_skills(
                        self._config,
                        self._token_store,
                        SkillsConfigureRequest(auto_sync=False),
                        home=home,
                        data_root=self._data_root,
                    )
                    notices.append("La synchronisation automatique est arrêtée.")
        except (bootstrap.BootstrapError, RepoGitError, OSError) as exc:
            _LOGGER.warning("backup not restored (%s)", exc)
            raise _refused(
                "A file changed since this backup: nothing was restored.", "changed_since"
            ) from exc
        return SyncChangeResult(files=self._plain_all(files)[:500], notices=notices)

    # -- Tidying --------------------------------------------------------------------

    def _migration(
        self, workspace_id: UUID
    ) -> tuple[list[RepoTarget], Callable[[], MigrationPlan]]:
        checkouts = self._checkouts(workspace_id)
        home = self._home()
        replan = self._read(lambda client: prepare_migration(client, home, checkouts))
        return checkouts, replan

    def migration_preview(self, workspace_id: UUID) -> SyncMigrationPreview:
        checkouts, replan = self._migration(workspace_id)
        try:
            plan = replan()
            findings = scan_committed_files(checkouts[0].repo_path)
        except (MigrationError, SkillSyncError, HookSyncError, RepoGitError, OSError) as exc:
            raise self._unreadable(exc) from exc
        steps = sorted(plan.steps, key=lambda step: step.action not in WRITES)
        labels = {
            "absolute_path": "chemin propre à un ordinateur",
            "secret": "texte qui ressemble à une clé",
        }
        shown = steps[:2000]
        paths = self._plain_all(step.path for step in shown)
        reasons = self._plain_all(step.reason for step in shown)
        return SyncMigrationPreview(
            fingerprint=plan.fingerprint,
            steps=[
                SyncMigrationStep(
                    folder=None if Path(step.root) == self._home() else Path(step.root).name,
                    path=path,
                    action=_ACTIONS[step.action],
                    reason=reason,
                )
                for step, path, reason in zip(shown, paths, reasons, strict=True)
            ],
            total=len(steps),
            writes=len(plan.writes),
            entry_files=sorted({step.path for step in plan.writes} & _ENTRY_FILES),
            findings=[
                f"{item.path}, ligne {item.line} : {labels.get(item.kind, item.kind)}"
                for item in findings
            ][:200],
            undo_available=self._undoable(checkouts),
        )

    def _undoable(self, checkouts: Sequence[RepoTarget]) -> bool:
        try:
            latest = latest_migration(self._home().resolve())
        except (OSError, ValueError, KeyError):
            return False
        roots = {target.repo_path.resolve() for target in checkouts}
        return latest is not None and any(
            Path(entry["root"]).resolve() in roots for entry in latest[1]["entries"]
        )

    def migration_apply(self, request: SyncMigrationApplyRequest) -> SyncChangeResult:
        _, replan = self._migration(request.workspace_id)
        try:
            result = apply_migration(self._home(), replan, request.fingerprint)
        except MigrationError as exc:
            _LOGGER.warning("migration refused (%s)", exc)
            raise _refused(self._plain(str(exc)), "migration_refused") from exc
        except (SkillSyncError, HookSyncError, RepoGitError, OSError) as exc:
            raise self._unreadable(exc) from exc
        return SyncChangeResult(
            files=[self._step(step) for step in result.done][:500],
            left=[self._step(step) for step in result.left][:500],
            notices=self._plain_all(result.notices)[:50],
        )

    def migration_undo(self, request: SyncMigrationUndoRequest) -> SyncChangeResult:
        if not self._undoable(self._checkouts(request.workspace_id)):
            raise _refused("There is no tidying of this project to undo.")
        try:
            result = rollback_migration(self._home())
        except MigrationError as exc:
            raise _refused(self._plain(str(exc)), "migration_refused") from exc
        except (RepoGitError, OSError) as exc:
            raise self._unreadable(exc) from exc
        return SyncChangeResult(
            files=self._plain_all(result.restored)[:500],
            left=self._plain_all((*result.kept, *result.unreachable))[:500],
        )

    def _step(self, step: Any) -> str:
        root = Path(step.root)
        return step.path if root == self._home() else f"{root.name}/{step.path}"

    # -- Sendings ---------------------------------------------------------------------

    def pending(self) -> SyncPending:
        path = self._outbox()
        runtime = self._runtime()
        sendings: list[SyncSending] = []
        waiting = 0
        if path.exists():
            with closing(connect_read_only(path)) as conn:
                store = OutboxStore(conn)
                waiting = store.pending_count()
                for dead in store.dead_letters():
                    sendings.append(_failed_sending(dead))
                for table in OutboxTable:
                    for row in store.list_pending(table, ready_only=False):
                        values = row.extra | {"payload_json": json.dumps(row.payload)}
                        sendings.append(
                            _sending(table, row.id, values, row.created_at, row.attempt_count)
                        )
                for upload in conn.execute("SELECT * FROM multipart_uploads"):
                    done = len(json.loads(upload["completed_parts_json"]))
                    parts = max(len(json.loads(upload["part_urls_json"])), 1)
                    waiting += 1
                    sendings.append(
                        SyncSending(
                            id=upload["transfer_id"],
                            kind="file",
                            label=f"{Path(upload['file_path']).name} : "
                            f"{min(100, done * 100 // parts)} % envoyés",
                            created_at=_moment(upload["created_at"]),
                            status="waiting",
                        )
                    )
        legacy = inspect_legacy_outbox()
        return SyncPending(
            sendings=sendings[:200],
            waiting=waiting,
            failed=sum(item.status == "failed" for item in sendings),
            sending=runtime is not None and runtime.sending,
            access_expired=runtime is not None and runtime.access_expired,
            other_accounts=self._other_accounts(path),
            legacy=sum(legacy.counts.values()),
        )

    def _other_accounts(self, mine: Path) -> int:
        count = 0
        for path in (self._data_root / "outbox").glob("*.sqlite3"):
            if path == mine:
                continue
            try:
                with closing(connect_read_only(path)) as conn:
                    store = OutboxStore(conn)
                    count += store.pending_count() + len(store.dead_letters())
            except Exception:  # noqa: BLE001 - an unreadable queue is not this account's.
                _LOGGER.warning("another queue is unreadable", exc_info=True)
        return count

    def pending_action(self, request: SyncPendingActionRequest) -> SyncPending:
        path = self._outbox()
        if not path.exists():
            raise _refused("Nothing is waiting.")
        with closing(connect(path)) as conn:
            store = OutboxStore(conn)
            if request.action == "send":
                with transaction(conn):
                    store.make_ready()
            elif request.action == "discard":
                with transaction(conn):
                    if not store.discard_dead_letter(request.id or ""):
                        raise _refused("This sending is no longer there.")
            else:
                dead = next((row for row in store.dead_letters() if row["id"] == request.id), None)
                if dead is None:
                    raise _refused("This sending is no longer there.")
                body = self._new_body(dead, request)
                with transaction(conn):
                    store.retry_dead_letter(dead["id"], body=body)
        runtime = self._runtime()
        if request.action != "discard" and runtime is not None:
            runtime.send_now()
        return self.pending()

    def _new_body(self, dead: Any, request: SyncPendingActionRequest) -> dict[str, Any] | None:
        """The corrected request of a refused note, None to send the same one again."""
        sending = _failed_sending(dead)
        if sending.kind != "note":
            return None
        body = dict(json.loads(json.loads(dead["payload_json"])["payload_json"]))
        before = dict(body)
        if request.title is not None:
            body["title"] = request.title
        if request.content is not None:
            body["body"] = request.content
        if sending.reason == "conflict" and sending.note_id is not None:
            note_id = sending.note_id
            note = self._read(
                lambda client: client._request("GET", f"/api/v1/vault/notes/{note_id}")
            )
            body["expected_version"] = note.json()["version"]
        return None if body == before else body

    def legacy_action(self, request: SyncLegacyActionRequest) -> SyncChangeResult:
        try:
            if request.action == "export":
                stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S")
                target = export_legacy_outbox(
                    self._data_root / "exports" / f"legacy-outbox-{stamp}.json"
                )
                return SyncChangeResult(files=[f"exports/{target.name}"])
            if (request.confirmation or "").strip().lower() != _LEGACY_WORD:
                raise _refused("The confirmation word is missing.")
            discard_legacy_outbox(DISCARD_CONFIRMATION)
        except (LegacyOutboxError, OSError) as exc:
            raise _refused("The old queue could not be processed.") from exc
        return SyncChangeResult()

    def _outbox(self) -> Path:
        runtime = self._runtime()
        if runtime is None:
            raise library._error(
                LocalErrorCode.INTERNAL_ERROR,
                "The local assistant is stopped.",
                ComponentId.DAEMON,
                retryable=True,
            )
        return runtime.outbox_path

    # -- Settings and protections ----------------------------------------------------

    def auto_link(self, request: SyncAutoLinkRequest) -> SyncAutoLinkRequest:
        if request.enabled:
            grant_consent(self._data_root, origin_of(self._config.api_base_url))
        else:
            revoke_consent(self._data_root)
        return request

    def hook_decision(self, request: SyncHookDecisionRequest) -> SyncChangeResult:
        if request.action == "restore":
            self._hooks.restore(request.stable_key, request.workspace_id)
            return SyncChangeResult()
        name = request.stable_key + (f"@{request.workspace_id}" if request.workspace_id else "")
        if request.action == "refuse":
            fingerprint = request.fingerprint or ""
            change_decisions(
                self._data_root, lambda kept: kept.refused_hooks.update({name: fingerprint})
            )
        else:
            change_decisions(self._data_root, lambda kept: _forget(kept.refused_hooks, name))
        return SyncChangeResult()

    # -- Common -------------------------------------------------------------------------

    def _read(self, read: Callable[[StudioApiClient], Any]) -> Any:
        async def fetch(config: ClientConfig, tokens: TokenStore) -> tuple[Any]:
            async with StudioApiClient(config, tokens) as client:
                return (await read(client),)

        return library._run_fetch(self._config, self._token_store, fetch)[0]

    def _plain(self, text: str) -> str:
        return self._plain_all([text])[0]

    def _plain_all(
        self, texts: Iterable[str], targets: Sequence[RepoTarget] | None = None
    ) -> list[str]:
        """No path of this machine reaches the screen: a folder goes by its name.

        Listing the folders asks Git about every repository: once for all the texts."""
        texts = list(texts)
        if not texts:
            return []
        folders = self._targets() if targets is None else targets
        roots = [(target.repo_path, target.repo_path.name) for target in folders]
        roots.sort(key=lambda row: len(str(row[0])), reverse=True)
        home = self._home()

        def plain(text: str) -> str:
            for root, name in roots:
                for shape in (str(root), root.as_posix()):
                    text = text.replace(shape, name)
            for shape in (str(home), home.as_posix()):
                text = text.replace(shape + "\\", "").replace(shape + "/", "")
                text = text.replace(shape, "compte")
            return text

        return [plain(text) for text in texts]

    def _unreadable(self, exc: Exception) -> LocalFeatureError:
        _LOGGER.warning("tidying stopped (%s)", type(exc).__name__, exc_info=True)
        return library._error(
            LocalErrorCode.INTERNAL_ERROR,
            "A file of this project could not be read or written.",
            ComponentId.DAEMON,
            retryable=True,
        )


def _refused(message: str, reason: str = "refused") -> LocalFeatureError:
    return library._error(
        LocalErrorCode.INVALID_REQUEST,
        message,
        ComponentId.DAEMON,
        retryable=False,
        details={"reason": reason},
    )


def _changed() -> LocalFeatureError:
    return _refused("This element changed since it was shown.", "preview_changed")


def _digest(parts: object) -> str:
    return sha256(json.dumps(parts).encode("utf-8")).hexdigest()


def _forget(values: dict[str, str], *names: str) -> None:
    for name in names:
        values.pop(name, None)


def _moment(value: str) -> datetime:
    moment = datetime.fromisoformat(value)
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


def _files(entry: _Entry) -> tuple[Any, ...]:
    return entry.all_files if isinstance(entry, SkillPlanEntry) else entry.all_targets


def _entry_hash(entry: _Entry) -> str:
    if isinstance(entry, SkillPlanEntry):
        return library._preview_hash(entry)
    return library._definition_preview_hash(entry)


def _shown_hash(files: str, rows: _Rows) -> str:
    """The files and the versions a choice was made on."""
    versions = [
        (scope.value, str(row.id), row.version, row.active_version) for scope, row in rows.items()
    ]
    return _digest([files, versions])


def _edited_hash(edited: Sequence[_Edited]) -> str:
    return _digest(
        [
            (str(item.root), item.name, item.file.current_sha256, hash_text(item.file.text or ""))
            for item in edited
        ]
    )


def _diff(name: str, path: Path, wanted: str) -> str:
    text, raw, _ = read_local_file(path)
    return file_diff(name, text, wanted, raw)


def _edited_state(path: Path) -> SyncState:
    return SyncState.UNREADABLE if read_local_file(path)[0] is None else SyncState.MODIFIED


def _file_kind(path: str) -> Literal["skill", "rule", "agent", "hook", "other"]:
    folder = path.split("/")[1] if path.count("/") >= 2 else ""
    if folder in ("hooks", "studio-hooks", "plugins") or path.endswith("settings.local.json"):
        return "hook"
    element = _element(path) if folder else None
    kinds: dict[str, Literal["skill", "rule", "agent"]] = {
        "skill": "skill",
        "rule": "rule",
        "agent_definition": "agent",
    }
    return kinds.get(element[0], "other") if element else "other"


def _part(kind: str, path: str) -> str:
    """The auxiliary file of a skill, empty for the main text of an element."""
    rest = "/".join(path.split("/")[3:]) if kind == "skill" else ""
    return "" if rest == "SKILL.md" else rest


async def _project_items_of(
    client: StudioApiClient, project_id: UUID, kind: str, name: str
) -> list[LibraryContextItem]:
    """The element a project file comes from; a renamed skill goes by its original key."""
    if kind not in ("rule", "skill"):
        return []
    names = [name]
    if kind == "skill" and name.endswith(PROJECT_SKILL_SUFFIX):
        names.append(name.removesuffix(PROJECT_SKILL_SUFFIX))
    for key in names:
        found = await LibraryContextProvider(client).fetch(
            project_id, limit=500, kinds=(kind,), stable_keys={kind: {key}}
        )
        if found.items:
            return list(found.items)
    return []


def _project_items(bundle: ProjectionBundle) -> list[SyncProjectItem]:
    rows: list[SyncProjectItem] = []
    for name in bundle.skills:
        key = name.removesuffix(PROJECT_SKILL_SUFFIX)
        renamed = name != key and key in bundle.skill_overrides
        rows.append(
            SyncProjectItem(
                kind="skill",
                stable_key=key if renamed else name,
                installed_as=name if renamed else None,
                replaces_common=renamed,
            )
        )
    rows += [
        SyncProjectItem(kind="rule", stable_key=key, replaces_common=key in bundle.rule_overrides)
        for key in bundle.rules
    ]
    rows += [
        SyncProjectItem(
            kind="agent",
            stable_key=key,
            replaces_common=("agent_definition", key) in bundle.shared,
        )
        for key in bundle.agents
    ]
    return rows[:500]


def _replaced(
    projection: Any, common: set[tuple[str, str, str]]
) -> Literal["platform", "studio"] | None:
    """The closest common version this one hides."""
    hidden: tuple[Literal["platform", "studio"], ...] = ("studio", "platform")
    for scope in hidden[["user", "studio", "platform"].index(projection.scope) :]:
        if (projection.library_kind, projection.stable_key, scope) in common:
            return scope
    return None


def _item(
    home: Path,
    entry: _Entry,
    pending: Mapping[str, Any],
    hashes: Mapping[tuple[str, str], str],
    kept: set[Path],
    common: set[tuple[str, str, str]],
) -> SyncItem:
    projection = entry.projection
    kind = library._manifest_kind(projection.library_kind)
    files = _files(entry)
    edited = [item for item in files if item.state == "locally_modified"]
    states = {item.state for item in files}
    if any(redirected(home, item.path) is not None for item in files):
        state = SyncState.REDIRECTED
    elif edited:
        if all(item.path in kept for item in edited):
            state = SyncState.KEPT
        elif any(item.current_text is None for item in edited):
            state = SyncState.UNREADABLE
        elif isinstance(entry, SkillPlanEntry):
            unknown = any(not item.managed for item in edited)
            state = SyncState.UNKNOWN if unknown else SyncState.MODIFIED
        else:
            known = (kind, projection.stable_key) in hashes
            state = SyncState.MODIFIED if known else SyncState.UNKNOWN
    elif any(
        source_path(home, item.path).relative_to(home).as_posix() in pending for item in files
    ):
        state = SyncState.RETRY
    elif "outdated" in states:
        state = SyncState.OUTDATED
    else:
        state = SyncState.MISSING if "missing" in states else SyncState.CURRENT
    # Codex reads its agents in a format of its own: neither a link nor a copy.
    shared = [item.path for item in entry.all_targets if item.harness != "codex"]
    present = [path for path in shared[1:] if path.exists()]
    mode: Literal["link", "copy"] | None = None
    if present and shared[0].exists():
        mode = "link" if all(is_linked(shared[0], path) for path in present) else "copy"
    return SyncItem(
        kind=cast("SyncKind", kind),
        stable_key=projection.stable_key,
        title=projection.title,
        description=projection.description,
        origin=cast(Any, projection.scope),
        version=projection.version,
        state=state,
        tools=list(dict.fromkeys(item.harness for item in entry.all_targets)),
        mode=mode,
        replaces=_replaced(projection, common),
    )


def _failed_sending(dead: Any) -> SyncSending:
    row = json.loads(dead["payload_json"])
    error = str(dead["error"] or "").lower()
    reason: Literal["secret", "conflict", "access", "other"] = "other"
    if "secret_detected" in error:
        reason = "secret"
    elif "version_conflict" in error:
        reason = "conflict"
    elif "project_access_denied" in error:
        reason = "access"
    sending = _sending(
        OutboxTable(dead["source_table"]),
        dead["id"],
        row,
        row.get("created_at") or dead["failed_at"],
        int(row.get("attempt_count") or 0),
    )
    return sending.model_copy(update={"status": "failed", "reason": reason})


def _sending(
    table: OutboxTable, row_id: str, row: Mapping[str, Any], created_at: Any, attempts: int
) -> SyncSending:
    try:
        body = json.loads(row.get("payload_json") or "{}")
    except ValueError:
        body = {}
    body = body if isinstance(body, dict) else {}
    kind: Literal["event", "note", "mutation", "marker"] = "mutation"
    label = title = content = note_id = None
    if table is OutboxTable.EVENTS:
        kind, label = "event", str(row.get("event_type") or "")
    elif table is OutboxTable.MARKERS:
        kind = "marker"
    elif (match := _NOTE_PATH_RE.match(str(row.get("path") or ""))) is not None:
        kind, note_id = "note", match[1]
        title, content = body.get("title"), body.get("body")
    else:
        label = f"{row.get('method', '')} {row.get('path', '')}".strip()
    project = row.get("project_id") or body.get("project_id")
    return SyncSending(
        id=row_id,
        kind=kind,
        label=str(title or label or kind)[:2000],
        project_id=_uuid(project),
        note_id=_uuid(note_id),
        created_at=created_at if isinstance(created_at, datetime) else _moment(str(created_at)),
        status="waiting",
        attempts=attempts,
        title=title[:2000] if isinstance(title, str) else None,
        # Truncated, it could not be sent again corrected: the screen shows none.
        content=content if isinstance(content, str) and len(content) <= _MAX_CONTENT else None,
    )


def _uuid(value: Any) -> UUID | None:
    try:
        return UUID(str(value)) if value else None
    except ValueError:
        return None


__all__ = ["SyncBridge"]
