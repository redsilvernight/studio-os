"""Bridge commands for skills synchronization.

Provides ``skills.check`` (read-only), ``skills.preview`` (diff), ``skills.apply``
(apply with confirmation), and ``skills.status`` (persisted sync status).
The automatic synchronization runs while the daemon does (``daemon.runtime``).
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
import tomllib
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal
from uuid import UUID, uuid4

from studio_contracts.auth import LibrarySyncReport
from studio_contracts.library import (
    RULE_SKILL_TEXT_MAX_LENGTH,
    SKILL_FILE_TEXT_MAX_LENGTH,
    SKILL_FILES_TOTAL_MAX_LENGTH,
    LibraryActivate,
    LibraryDeprecate,
    LibraryKind,
    LibraryResource,
    LibraryResourceCreate,
    LibraryScope,
    LibraryVersionCreate,
    LibraryVersionRef,
)
from studio_contracts.local.common import ComponentId, LocalError, LocalErrorCode, MetadataValue
from studio_contracts.local.skills import (
    SkillCheckEntry,
    SkillHarnessTarget,
    SkillLibraryKind,
    SkillPreviewEntry,
    SkillsApplyRequest,
    SkillsApplyResult,
    SkillsCheckResult,
    SkillsConfigureRequest,
    SkillsPreviewResult,
    SkillsSyncStatus,
    SkillSyncState,
    SkillSyncStatusState,
    SkillTargetState,
)

from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.context.errors import ContextError
from studio_client.context.library import (
    LibraryContextItem,
    LibraryContextProvider,
    LibraryReads,
    without_foreign_user_rows,
)
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.sync_decisions import (
    RETIRED,
    ChangeKind,
    RecentChange,
    home_element,
    load_decisions,
    record_changes,
    retired_key,
)
from studio_client.drift import (
    SyncState,
    dump_manifest_v2,
    hash_text,
    load_managed_hashes,
)
from studio_client.errors import (
    AuthenticationError,
    ConflictError,
    RateLimitError,
    StudioApiError,
)
from studio_client.hook_sync import (
    HookProjection,
    HookSyncConflictError,
    HookSyncError,
    fetch_hook_projections,
    manages_hooks,
    plan_hook_sync,
    refresh_approved_hooks,
)
from studio_client.linked_files import (
    Change,
    ManagedFile,
    apply_files,
    atomic_write,
    is_settled,
    load_pending,
    observe_state,
    pair_files,
    projection_lock,
    read_local_file,
    redirected,
    source_path,
    undo_changes,
    write_backup,
)
from studio_client.projection_backups import (
    ProjectionBackup,
    commit_projection_backup,
    prepare_projection_backup,
    settle_projection_backup,
)
from studio_client.skill_sync import (
    _STABLE_KEY_RE,
    _WINDOWS_RESERVED_NAMES,
    GLOBAL_PROJECTION_SCOPES,
    SkillPlanEntry,
    SkillSyncBusyError,
    SkillSyncConflictError,
    SkillSyncError,
    SkillSyncPlan,
    SkillSyncResult,
    SkillTargetPlan,
    apply_skill_sync,
    check_skill,
    diff_skill_plan,
    fetch_skill_projections,
    file_diff,
    plan_skill_sync,
)
from studio_client.tokens import TokenStore, origin_of

_LOGGER = logging.getLogger("studio_client.daemon.skills_bridge")

_SKILL_LIMIT = 500

# The contract stays vendor-neutral: the wire names the global skill
# directories by role, not by product.
_HARNESS = {
    "agents": SkillHarnessTarget.AGENTS,
    "codex": SkillHarnessTarget.AGENTS,
    "claude": SkillHarnessTarget.ASSISTANT,
}

# While the application runs: a Studio publication triggers a pass at once; the Library
# sends no event for platform and user resources, so those wait for the periodic pass.
_AUTO_SYNC_SECONDS = 300.0
_RETRY_SECONDS = 60.0
# Fixed texts: the Desktop recognizes them (`dashboard/src/skillsApi.ts`) to word its own.
_FILES_IN_USE = "Some files are in use; the synchronization will finish later"
_POSTPONED = "Another synchronization was running or a file just changed; trying again soon"
_RETRIED = (_FILES_IN_USE, _POSTPONED)
_INVALID_ITEMS = "Some Library items are invalid and were left out"
_ABSENT_HOOKS = "Some approved hooks are missing from the Library answer and were left as they are"

_STATUS_FILE_NAME = "skills-sync-status.json"
_SETTINGS_FILE_NAME = "skills-sync-settings.json"
_DEFINITIONS_MANIFEST_NAME = "library-definitions-manifest.json"

_TOML_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_DEFINITION_KINDS = frozenset({"rule", "agent_definition"})
_GLOBAL_SCOPES = GLOBAL_PROJECTION_SCOPES


def _status_path(data_root: Path) -> Path:
    return data_root / _STATUS_FILE_NAME


@dataclass(frozen=True)
class DefinitionTargetPlan:
    harness: Literal["agents", "claude", "codex"]
    path: Path
    state: SyncState
    current_text: str | None
    current_sha256: str | None
    desired_text: str
    raw: bytes | None = None


@dataclass(frozen=True)
class DefinitionPlanEntry:
    projection: LibraryContextItem
    rendered: str
    sha256: str
    targets: tuple[DefinitionTargetPlan, ...]
    """The ``.agents`` source, its ``.claude`` link, and for an agent the Codex file."""

    @property
    def all_targets(self) -> tuple[DefinitionTargetPlan, ...]:
        return self.targets


@dataclass(frozen=True)
class DefinitionSyncPlan:
    home: Path
    entries: tuple[DefinitionPlanEntry, ...]
    manifest_path: Path
    manifest_text: str
    retired: tuple[DefinitionTargetPlan, ...] = ()
    """Managed copies no longer wanted: removed on apply, unless ``locally_modified``."""
    manifest_before: str | None = None

    def files(self, *, overwrite: bool = False) -> list[ManagedFile]:
        """The files a pass may write; a pair holding a local edit is left out."""
        targets = [target for entry in self.entries for target in entry.all_targets]
        return pair_files(
            self.home, targets, lambda target: target.desired_text, overwrite=overwrite
        )

    def removals(self) -> list[ManagedFile]:
        """An edited name stays; the untouched one beside it still goes."""
        wanted = [target for target in self.retired if target.state != "locally_modified"]
        return pair_files(self.home, wanted, lambda _: None)

    @property
    def needs_apply(self) -> bool:
        """Something to write, remove, link again or settle, conflicts aside."""
        files = self.files()
        writable = {path for item in files for path in item.paths}
        return (
            bool(self.removals())
            or any(target.path in writable for target in (*self.missing, *self.outdated))
            or not is_settled(files, load_pending(self.manifest_path), self.home)
        )

    @property
    def current(self) -> tuple[DefinitionTargetPlan, ...]:
        return self._targets_with_state("current")

    @property
    def missing(self) -> tuple[DefinitionTargetPlan, ...]:
        return self._targets_with_state("missing")

    @property
    def outdated(self) -> tuple[DefinitionTargetPlan, ...]:
        return self._targets_with_state("outdated")

    @property
    def locally_modified(self) -> tuple[DefinitionTargetPlan, ...]:
        return (*self._targets_with_state("locally_modified"), *self.retired_conflicts)

    @property
    def retired_conflicts(self) -> tuple[DefinitionTargetPlan, ...]:
        """Edited copies of what the Library retired: never removed, even on overwrite."""
        return tuple(target for target in self.retired if target.state == "locally_modified")

    def _targets_with_state(self, state: SyncState) -> tuple[DefinitionTargetPlan, ...]:
        return tuple(
            target
            for entry in self.entries
            for target in entry.all_targets
            if target.state == state
        )


def _error(
    code: LocalErrorCode,
    message: str,
    component: ComponentId,
    *,
    retryable: bool,
    details: dict[str, MetadataValue] | None = None,
) -> LocalFeatureError:
    return LocalFeatureError(
        LocalError(
            code=code,
            message=message,
            component=component,
            retryable=retryable,
            details=details or {},
        )
    )


def _load_status(data_root: Path) -> SkillsSyncStatus | None:
    path = _status_path(data_root)
    if not path.is_file():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        return SkillsSyncStatus.model_validate(payload)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError):
        return None


def _save_status(data_root: Path, status: SkillsSyncStatus) -> None:
    content = status.model_dump_json(indent=2)
    for _ in range(20):
        try:
            atomic_write(_status_path(data_root), content)
            return
        except PermissionError:  # Windows: the screen is reading it right now.
            time.sleep(0.02)
    atomic_write(_status_path(data_root), content)


def _manifest_kind(library_kind: str) -> str:
    return "agent" if library_kind == "agent_definition" else library_kind


def _definition_paths(
    home: Path, library_kind: str, stable_key: str
) -> tuple[tuple[Literal["agents", "claude", "codex"], Path], ...]:
    if library_kind == "rule":
        return (
            ("agents", home / ".agents" / "rules" / f"{stable_key}.md"),
            ("claude", home / ".claude" / "rules" / f"{stable_key}.md"),
        )
    return (
        ("agents", home / ".agents" / "definitions" / f"{stable_key}.md"),
        ("claude", home / ".claude" / "agents" / f"{stable_key}.md"),
        ("codex", home / ".codex" / "agents" / f"{stable_key}.toml"),
    )


def render_definition(projection: LibraryContextItem, harness: str = "agents") -> str:
    """The file of a rule or an agent: Markdown, or the TOML Codex reads in its home."""
    _validate_definition_projection(projection)
    description = " ".join((projection.description or "").split())
    if not description:
        description = " ".join(projection.title.split())
    body = projection.text.replace("\r\n", "\n").replace("\r", "\n").strip()
    text = (
        "<!-- studio-os-library: "
        f"kind={projection.library_kind}; stable_key={projection.stable_key}; "
        f"version={projection.version}; version_origin={projection.version_origin}; "
        f"scope={projection.scope} -->\n"
    )
    if body:
        text += f"\n{body}\n"
    name = json.dumps(projection.stable_key, ensure_ascii=False)
    summary = json.dumps(description, ensure_ascii=False)
    if harness == "codex":
        literal = "'''" not in text and not _TOML_CONTROL_RE.search(text)
        instructions = (
            f"'''\n{text}'''" if literal else json.dumps(text, ensure_ascii=False)
        ).replace("\x7f", "\\u007f")
        return f"name = {name}\ndescription = {summary}\ndeveloper_instructions = {instructions}\n"
    return f"---\nname: {name}\ndescription: {summary}\n---\n\n{text}"


def _validate_definition_projection(projection: LibraryContextItem) -> None:
    key = projection.stable_key
    windows_stem = key.split(".", 1)[0].upper()
    if (
        not _STABLE_KEY_RE.fullmatch(key)
        or key in {".", ".."}
        or ".." in key
        or key.endswith(".")
        or windows_stem in _WINDOWS_RESERVED_NAMES
    ):
        raise SkillSyncError(f"unsafe definition stable_key: {key!r}")
    if projection.library_kind not in _DEFINITION_KINDS:
        raise SkillSyncError(
            f"expected a rule or agent_definition projection, got {projection.library_kind!r}"
        )
    if projection.scope not in _GLOBAL_SCOPES:
        raise SkillSyncError(
            f"refusing to project definition {key!r} with scope {projection.scope!r}"
        )
    if projection.version <= 0:
        raise SkillSyncError(f"invalid definition version for {key!r}: {projection.version}")


async def fetch_library_projections(
    api: Any,
    project_id: Any,
    limit: int = 500,
    selection: dict[str, set[str]] | None = None,
    include_user: bool = True,
    reads: LibraryReads | None = None,
) -> tuple[LibraryContextItem, ...]:
    provider = LibraryContextProvider(api, reads)
    textual = await provider.fetch(
        project_id,
        limit=limit,
        kinds=("rule", "skill"),
        stable_keys=selection,
        include_user=include_user,
    )
    items = [item for item in textual.items if item.scope in _GLOBAL_SCOPES]

    for row in await provider.fetch_effective_versions(
        project_id,
        kind="agent_definition",
        limit=limit,
        stable_keys=(selection or {}).get("agent_definition"),
        include_user=include_user,
    ):
        status = str(getattr(row.resource, "status", "active"))
        if status not in {"active", "deprecated"}:
            continue
        if str(row.resource.scope) not in _GLOBAL_SCOPES:
            continue
        content = dict(row.version_row.content)
        parts = [
            str(content[field]).strip()
            for field in ("summary", "intended_use")
            if isinstance(content.get(field), str) and str(content[field]).strip()
        ]
        items.append(
            LibraryContextItem(
                library_kind="agent_definition",
                stable_key=row.resource.stable_key,
                version=row.version,
                version_origin=row.version_origin,
                scope=str(row.resource.scope),
                title=row.version_row.title,
                text="\n\n".join(parts),
                content_schema=str(
                    content.get("content_schema", "studio.library.agent_definition/v1")
                ),
                deprecated=status == "deprecated",
            )
        )

    return tuple(sorted(items, key=lambda item: (item.library_kind, item.stable_key)))


def plan_definition_sync(
    home: Path | str,
    projections: tuple[LibraryContextItem, ...] | list[LibraryContextItem],
) -> DefinitionSyncPlan:
    root = Path(home).expanduser().resolve()
    manifest_path = root / ".studio-os" / _DEFINITIONS_MANIFEST_NAME
    manifest_before = manifest_path.read_text(encoding="utf-8") if manifest_path.is_file() else None
    managed_hashes = load_managed_hashes(manifest_path)
    previous = _definition_rows(manifest_before)
    pending = load_pending(manifest_path)
    entries: list[DefinitionPlanEntry] = []
    retired: list[DefinitionTargetPlan] = []
    seen: set[tuple[str, str]] = set()

    for projection in sorted(
        projections, key=lambda item: (_manifest_kind(item.library_kind), item.stable_key)
    ):
        _validate_definition_projection(projection)
        manifest_kind = _manifest_kind(projection.library_kind)
        identity = (manifest_kind, projection.stable_key)
        if identity in seen:
            raise SkillSyncError(
                f"duplicate {projection.library_kind} stable_key: {projection.stable_key!r}"
            )
        seen.add(identity)
        rendered = render_definition(projection)
        targets: list[DefinitionTargetPlan] = []
        for harness, path in _definition_paths(
            root, projection.library_kind, projection.stable_key
        ):
            codex = harness == "codex"
            managed_hash = (
                _codex_hash(previous.get(identity)) if codex else managed_hashes.get(identity)
            )
            known = pending.get(source_path(root, path).relative_to(root).as_posix(), frozenset())
            target = _plan_definition_target(
                root,
                harness,
                path,
                render_definition(projection, harness) if codex else rendered,
                managed_hash,
                known,
            )
            if not projection.deprecated:
                # Codex is served only on a machine that has it.
                if not codex or (root / ".codex").is_dir():
                    targets.append(target)
            elif target.state in {"current", "outdated"}:
                retired.append(replace(target, state="outdated"))
            elif (
                target.state == "locally_modified"
                and managed_hash is not None
                and redirected(root, path) is None
            ):
                retired.append(target)
        if not projection.deprecated:
            entries.append(
                DefinitionPlanEntry(
                    projection=projection,
                    rendered=rendered,
                    sha256=hash_text(rendered),
                    targets=tuple(targets),
                )
            )

    manifest_text = dump_manifest_v2(
        [
            {
                "kind": _manifest_kind(entry.projection.library_kind),
                "scope": entry.projection.scope,
                "sha256": entry.sha256,
                "stable_key": entry.projection.stable_key,
                "version": entry.projection.version,
                "version_origin": entry.projection.version_origin,
                **_codex_record(entry, previous),
            }
            for entry in entries
        ]
        # Not in the answer is not retired: its files stay, so does their record.
        + [row for identity, row in previous.items() if identity not in seen]
    )
    return DefinitionSyncPlan(
        home=root,
        entries=tuple(entries),
        manifest_path=manifest_path,
        manifest_text=manifest_text,
        retired=tuple(retired),
        manifest_before=manifest_before,
    )


def _definition_rows(manifest: str | None) -> dict[tuple[str, str], dict[str, Any]]:
    try:
        payload = json.loads(manifest) if manifest is not None else {}
    except json.JSONDecodeError:
        return {}
    rows = payload.get("items") if isinstance(payload, dict) else None
    return {
        (row["kind"], row["stable_key"]): row
        for row in (rows if isinstance(rows, list) else [])
        if isinstance(row, dict)
        and isinstance(row.get("kind"), str)
        and isinstance(row.get("stable_key"), str)
    }


def _codex_hash(row: dict[str, Any] | None) -> str | None:
    recorded = (row or {}).get("target_sha256")
    value = recorded.get("codex") if isinstance(recorded, dict) else None
    return value if isinstance(value, str) else None


def _codex_target(entry: DefinitionPlanEntry) -> DefinitionTargetPlan | None:
    return next((target for target in entry.targets if target.harness == "codex"), None)


def _codex_record(
    entry: DefinitionPlanEntry, previous: dict[tuple[str, str], dict[str, Any]]
) -> dict[str, Any]:
    """The Codex file differs from the Markdown one, so it has its own hash."""
    target = _codex_target(entry)
    identity = (_manifest_kind(entry.projection.library_kind), entry.projection.stable_key)
    recorded = (
        hash_text(target.desired_text)
        if target is not None
        else _codex_hash(previous.get(identity))
    )
    return {} if recorded is None else {"target_sha256": {"codex": recorded}}


def _final_definition_manifest(
    plan: DefinitionSyncPlan, settled: frozenset[Path]
) -> dict[str, Any]:
    """The planned manifest, keeping the previous record of each file left untouched."""
    payload: dict[str, Any] = json.loads(plan.manifest_text)
    previous = _definition_rows(plan.manifest_before)
    entries = {
        (_manifest_kind(entry.projection.library_kind), entry.projection.stable_key): entry
        for entry in plan.entries
    }
    rows: list[dict[str, Any]] = []
    for row in payload["items"]:
        identity = (row["kind"], row["stable_key"])
        if (entry := entries.get(identity)) is not None:
            before = previous.get(identity)
            if entry.targets[0].path not in settled:
                if before is None:
                    continue
                row = {**row, **{k: before[k] for k in ("sha256", "version") if k in before}}
            codex = _codex_target(entry)
            if codex is not None and codex.path not in settled:
                recorded = _codex_hash(before)
                row.pop("target_sha256", None)
                if recorded is not None:
                    row["target_sha256"] = {"codex": recorded}
        rows.append(row)
    left = {
        t.path
        for t in plan.retired
        if t.state == "locally_modified" or not {t.path, source_path(plan.home, t.path)} & settled
    }
    for identity, row in previous.items():
        library_kind = "agent_definition" if identity[0] == "agent" else identity[0]
        paths = {path for _, path in _definition_paths(plan.home, library_kind, identity[1])}
        if paths & left:
            rows.append(row)
    payload["items"] = sorted(rows, key=lambda row: (str(row["kind"]), str(row["stable_key"])))
    return payload


def _plan_definition_target(
    home: Path,
    harness: Literal["agents", "claude", "codex"],
    path: Path,
    rendered: str,
    managed_hash: str | None,
    pending: frozenset[str],
) -> DefinitionTargetPlan:
    through = redirected(home, path) is not None
    if not path.exists():
        missing: SyncState = "locally_modified" if through else "missing"
        return DefinitionTargetPlan(harness, path, missing, None, None, rendered)
    if not path.is_file():
        raise SkillSyncError(f"definition target is not a regular file: {path}")
    current, raw, current_hash = read_local_file(path)
    state: SyncState = (
        "locally_modified"
        if through
        else observe_state(current, current_hash, rendered, managed_hash, pending)
    )
    return DefinitionTargetPlan(harness, path, state, current, current_hash, rendered, raw)


def _verify_definition_plan_is_fresh(plan: DefinitionSyncPlan) -> None:
    if plan.manifest_path.exists() and not plan.manifest_path.is_file():
        raise SkillSyncConflictError("definition manifest changed since planning")
    manifest = (
        plan.manifest_path.read_text(encoding="utf-8") if plan.manifest_path.is_file() else None
    )
    if manifest != plan.manifest_before:
        raise SkillSyncConflictError("definition manifest changed since planning")
    for target in [*(t for e in plan.entries for t in e.all_targets), *plan.retired]:
        if target.path.exists():
            if not target.path.is_file():
                raise SkillSyncConflictError(
                    f"definition target changed since planning: {target.path}"
                )
            current_hash = read_local_file(target.path)[2]
        else:
            current_hash = None
        if current_hash != target.current_sha256:
            raise SkillSyncConflictError(f"definition target changed since planning: {target.path}")


def _select_definitions(
    plan: DefinitionSyncPlan, selected: set[tuple[str, str]]
) -> DefinitionSyncPlan:
    known = {
        (_manifest_kind(e.projection.library_kind), e.projection.stable_key) for e in plan.entries
    }
    if selected - known:
        raise SkillSyncError("unknown definition selection")
    manifest = json.loads(plan.manifest_text)
    previous_text = (
        plan.manifest_path.read_text(encoding="utf-8") if plan.manifest_path.is_file() else None
    )
    previous = json.loads(previous_text) if previous_text is not None else {}
    if not isinstance(previous, dict) or not isinstance(previous.get("items", []), list):
        raise SkillSyncError("invalid existing definition manifest")

    def identity(row: Any) -> tuple[Any, Any]:
        return (row.get("kind"), row.get("stable_key")) if isinstance(row, dict) else (None, None)

    items = [
        row
        for row in previous.get("items", [])
        if isinstance(row, dict) and identity(row) not in selected
    ] + [row for row in manifest["items"] if identity(row) in selected]
    return replace(
        plan,
        entries=tuple(
            entry
            for entry in plan.entries
            if (_manifest_kind(entry.projection.library_kind), entry.projection.stable_key)
            in selected
        ),
        retired=(),
        manifest_text=dump_manifest_v2(items),
        manifest_before=previous_text,
    )


def apply_definition_sync(
    plan: DefinitionSyncPlan,
    *,
    overwrite: bool = False,
    selected: set[tuple[str, str]] | None = None,
    journal_sink: list[ProjectionBackup] | None = None,
    changes: list[Change] | None = None,
) -> SkillSyncResult:
    if selected is not None:
        if not selected:
            return SkillSyncResult(
                written=(), backups=(), manifest_path=plan.manifest_path, removed=()
            )
        plan = _select_definitions(plan, selected)
    with projection_lock(plan.home, SkillSyncBusyError):
        return _apply_definition_sync(plan, overwrite, journal_sink, changes)


def _apply_definition_sync(
    plan: DefinitionSyncPlan,
    overwrite: bool,
    journal_sink: list[ProjectionBackup] | None,
    changes: list[Change] | None,
) -> SkillSyncResult:
    conflicts = plan.locally_modified
    skipped = plan.retired_conflicts if overwrite else conflicts
    files = [
        *plan.files(overwrite=overwrite),
        *plan.removals(),
    ]
    _verify_definition_plan_is_fresh(plan)
    journal = prepare_projection_backup(
        plan.home,
        {
            **{
                path: item.text
                for item in files
                for path in item.paths
                if redirected(plan.home, path) is None
            },
            plan.manifest_path: plan.manifest_text,
        },
    )
    _verify_definition_plan_is_fresh(plan)

    backup_root: Path | None = None
    backups: list[Path] = []
    if conflicts and overwrite:
        timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S.%fZ")
        backup_root = plan.home / ".studio-os" / "backups" / "definitions" / timestamp
        for entry in plan.entries:
            for target in entry.all_targets:
                if target.state != "locally_modified":
                    continue
                original = target.current_text if target.raw is None else target.raw
                if original is None:
                    continue
                backup_path = (
                    backup_root
                    / _manifest_kind(entry.projection.library_kind)
                    / entry.projection.stable_key
                    / target.harness
                    / f"definition{target.path.suffix}"
                )
                write_backup(plan.home, backup_path, original, SkillSyncError)
                backups.append(backup_path)

    sources = frozenset(item.source for item in files)
    outcome = apply_files(
        plan.home,
        plan.manifest_path,
        files,
        before=plan.manifest_before,
        empty=json.loads(dump_manifest_v2([])),
        final=lambda unsettled: _final_definition_manifest(plan, sources - unsettled),
        changes=changes,
    )
    journal = settle_projection_backup(
        journal,
        (*outcome.written, *outcome.removed),
        plan.manifest_path,
        plan.manifest_before,
        outcome.manifest_text,
    )
    if journal_sink is None:
        commit_projection_backup(journal)
    elif journal is not None:
        journal_sink.append(journal)
    return SkillSyncResult(
        written=tuple(outcome.written),
        backups=tuple(backups),
        manifest_path=plan.manifest_path,
        removed=tuple(outcome.removed),
        conflicts=tuple(dict.fromkeys((*(target.path for target in skipped), *outcome.refused))),
        retry=tuple(outcome.retry),
    )


async def _own_override(api: Any, library_kind: str, stable_key: str, limit: int) -> Any:
    rows = await api.list_library_resources(kind=library_kind, limit=limit)
    live = await without_foreign_user_rows(
        api, [r for r in rows if r.stable_key == stable_key and str(r.status) == "active"]
    )
    override = next((r for r in live if str(r.scope) == "user"), None)
    if override is None:
        raise SkillSyncError("no active user override for this item")
    if all(str(r.scope) == "user" for r in live):
        raise SkillSyncError("no common version to return to")
    return override


async def drop_override(
    api: Any, library_kind: str, stable_key: str, *, limit: int = 500, override: Any = None
) -> None:
    """Deprecate the caller's User override, never delete it; the local files are left alone."""
    override = override or await _own_override(api, library_kind, stable_key, limit)
    await api.deprecate_library_resource(
        override.id,
        LibraryDeprecate(expected_resource_version=override.version),
        idempotency_key=f"revert-override-{override.id}-{override.version}",
    )


async def revert_override(
    api: Any,
    home: Path,
    library_kind: str,
    stable_key: str,
    *,
    include_opencode: bool = True,
    limit: int = 500,
    seen: Mapping[Path, str | None] | None = None,
) -> SkillSyncResult:
    """Drop the caller's User override of one skill, rule or agent definition and
    re-project the common version.

    The override is deprecated, never deleted (it stays in the owner's history). The local
    files are rewritten first, through the journaled sync, so ``library restore`` brings
    the override text back; they return to what they were when the server refuses. ``seen``
    holds the hashes that were shown: another content stops everything."""

    override = await _own_override(api, library_kind, stable_key, limit)
    projections, _ = _set_invalid_aside(
        await fetch_library_projections(api, None, limit=limit, include_user=False)
    )
    if not any(
        (i.library_kind, i.stable_key, i.deprecated) == (library_kind, stable_key, False)
        for i in projections
    ):
        raise SkillSyncError("no common version to return to")
    journals: list[ProjectionBackup] = []
    changes: list[Change] = []
    try:
        if library_kind == "skill":
            skills = [i for i in projections if i.library_kind == "skill"]
            plan = plan_skill_sync(home, skills, include_opencode=include_opencode)
            _check_unchanged(seen, content_hashes(plan.entries))
            result = apply_skill_sync(
                plan,
                overwrite=True,
                selected_keys={stable_key},
                journal_sink=journals,
                changes=changes,
            )
        else:
            definitions = [i for i in projections if i.library_kind in _DEFINITION_KINDS]
            definition_plan = plan_definition_sync(home, definitions)
            _check_unchanged(seen, content_hashes(definition_plan.entries))
            result = apply_definition_sync(
                definition_plan,
                overwrite=True,
                selected={(_manifest_kind(library_kind), stable_key)},
                journal_sink=journals,
                changes=changes,
            )
        await drop_override(api, library_kind, stable_key, override=override)
    except Exception:
        _undo_after_failure(home, changes)
        raise
    for journal in journals:
        commit_projection_backup(journal)
    return result


def content_hashes(
    entries: Iterable[SkillPlanEntry | DefinitionPlanEntry],
) -> dict[Path, str | None]:
    """What the files of these elements hold on this machine, by path."""
    return {
        target.path: target.current_sha256
        for entry in entries
        for target in (entry.all_files if isinstance(entry, SkillPlanEntry) else entry.all_targets)
    }


def _check_unchanged(
    before: Mapping[Path, str | None] | None, after: Mapping[Path, str | None]
) -> None:
    """A file saved since it was read keeps its text: nothing is written over it."""
    if before is not None and any(
        before[path] != after[path] for path in before.keys() & after.keys()
    ):
        raise preview_changed()


def preview_changed() -> LocalFeatureError:
    return _error(
        LocalErrorCode.INVALID_REQUEST,
        "Skill versions changed since preview; compare them again before applying.",
        ComponentId.DAEMON,
        retryable=False,
        details={"reason": "preview_changed"},
    )


def _set_invalid_aside(
    projections: Sequence[LibraryContextItem],
) -> tuple[list[LibraryContextItem], list[str]]:
    """The items that can be written, and the `kind:key` of the others: one faulty item (unsafe
    name, bad file path) never holds back the rest."""
    valid: list[LibraryContextItem] = []
    invalid: list[str] = []
    for item in projections:
        try:
            if item.scope in _GLOBAL_SCOPES and item.library_kind == "skill":
                check_skill(item)
            elif item.scope in _GLOBAL_SCOPES and item.library_kind in _DEFINITION_KINDS:
                _validate_definition_projection(item)
        except SkillSyncError as exc:
            _LOGGER.warning("library item left out: %s", exc)
            invalid.append(f"{item.library_kind}:{item.stable_key}")
        else:
            valid.append(item)
    return valid, invalid


def plan_library_sync(
    home: Path,
    projections: tuple[LibraryContextItem, ...] | list[LibraryContextItem],
) -> tuple[SkillSyncPlan, DefinitionSyncPlan]:
    skills = [
        item
        for item in projections
        if item.library_kind == "skill" and item.scope in _GLOBAL_SCOPES
    ]
    definitions = [
        item
        for item in projections
        if item.library_kind in _DEFINITION_KINDS and item.scope in _GLOBAL_SCOPES
    ]
    return plan_skill_sync(home, skills), plan_definition_sync(home, definitions)


def _run_fetch(
    config: ClientConfig,
    token_store: TokenStore,
    fetcher: Callable[[ClientConfig, TokenStore], Any],
) -> tuple[Any, ...]:
    if not token_store.get_token(origin_of(config.api_base_url)):
        raise _error(
            LocalErrorCode.SECRET_ABSENT,
            "No machine credential is stored.",
            ComponentId.SECRET_STORE,
            retryable=False,
        )
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            return tuple(pool.submit(asyncio.run, fetcher(config, token_store)).result())
    except AuthenticationError as exc:
        raise _error(
            LocalErrorCode.SECRET_REVOKED,
            "The machine credential was rejected.",
            ComponentId.SECRET_STORE,
            retryable=False,
        ) from exc
    except RateLimitError as exc:
        _LOGGER.warning("skills.sync: library rate limited (retry_after=%s)", exc.retry_after)
        wait = f" Retry in about {exc.retry_after}s." if exc.retry_after is not None else ""
        raise _error(
            LocalErrorCode.INTERNAL_ERROR,
            f"The Studio OS Library is rate limiting requests.{wait}",
            ComponentId.DAEMON,
            retryable=True,
        ) from exc
    except StudioApiError as exc:
        _LOGGER.warning("skills.sync: library unreachable (%s)", type(exc).__name__)
        raise _error(
            LocalErrorCode.INTERNAL_ERROR,
            "The Studio OS Library could not be reached.",
            ComponentId.DAEMON,
            retryable=True,
        ) from exc
    except (SkillSyncError, ContextError) as exc:
        _LOGGER.warning("skills.sync: invalid library definition (%s)", type(exc).__name__)
        raise _error(
            LocalErrorCode.INTERNAL_ERROR,
            "A Library definition could not be checked.",
            ComponentId.DAEMON,
            retryable=False,
        ) from exc


def _fetch_projections(
    config: ClientConfig,
    token_store: TokenStore,
    selection: dict[str, set[str]] | None = None,
) -> tuple[LibraryContextItem, ...]:
    if selection is None:
        return _run_fetch(config, token_store, _fetch)
    return _run_fetch(config, token_store, lambda c, t: _fetch(c, t, selection))


def _fetch_skill_projections(
    config: ClientConfig, token_store: TokenStore
) -> tuple[LibraryContextItem, ...]:
    return _run_fetch(config, token_store, _fetch_skills_only)


def _fetch_and_plan(
    config: ClientConfig,
    token_store: TokenStore,
    home: Path,
) -> SkillSyncPlan:
    projections, _ = _set_invalid_aside(_fetch_skill_projections(config, token_store))
    return plan_skill_sync(home, projections)


def _fetch_and_plan_library(
    config: ClientConfig,
    token_store: TokenStore,
    home: Path,
    selection: dict[str, set[str]] | None = None,
) -> tuple[SkillSyncPlan, DefinitionSyncPlan]:
    projections, _ = _set_invalid_aside(_fetch_projections(config, token_store, selection))
    return plan_library_sync(home, projections)


async def _fetch(
    config: ClientConfig,
    token_store: TokenStore,
    selection: dict[str, set[str]] | None = None,
) -> Any:
    async with StudioApiClient(config, token_store) as client:
        return await fetch_library_projections(
            client, None, limit=_SKILL_LIMIT, selection=selection
        )


async def _fetch_hooks(
    config: ClientConfig, token_store: TokenStore, invalid: list[str]
) -> tuple[HookProjection, ...]:
    async with StudioApiClient(config, token_store) as client:
        return await fetch_hook_projections(client, None, limit=_SKILL_LIMIT, invalid=invalid)


async def _fetch_skills_only(config: ClientConfig, token_store: TokenStore) -> Any:
    async with StudioApiClient(config, token_store) as client:
        return await fetch_skill_projections(client, None, limit=_SKILL_LIMIT)


_STATE_SEVERITY = {"current": 0, "missing": 1, "outdated": 2, "locally_modified": 3}


def _target_states(
    targets: Sequence[SkillTargetPlan | DefinitionTargetPlan],
) -> list[SkillTargetState]:
    """One state per harness role: the worst over all its files."""
    worst: dict[SkillHarnessTarget, str] = {}
    for target in targets:
        harness = _HARNESS[target.harness]
        previous = worst.get(harness, "current")
        worst[harness] = max(previous, target.state, key=_STATE_SEVERITY.__getitem__)
    return [
        SkillTargetState(harness=harness, state=SkillSyncState(state))
        for harness, state in worst.items()
    ]


def summarize(plan: SkillSyncPlan, *, checked_at: datetime | None = None) -> SkillsCheckResult:
    entries = [
        SkillCheckEntry(
            stable_key=entry.projection.stable_key,
            version=entry.projection.version,
            targets=_target_states(entry.all_files),
        )
        for entry in plan.entries
    ]
    counts = Counter(target.state for entry in entries for target in entry.targets)
    return SkillsCheckResult(
        skills=entries,
        current=counts[SkillSyncState.CURRENT],
        missing=counts[SkillSyncState.MISSING],
        outdated=counts[SkillSyncState.OUTDATED],
        locally_modified=counts[SkillSyncState.LOCALLY_MODIFIED],
        in_sync=not plan.missing and not plan.retired and not plan.drifted,
        checked_at=checked_at or datetime.now(UTC),
    )


def check_skills(
    config: ClientConfig,
    token_store: TokenStore,
    *,
    home: Path | None = None,
) -> SkillsCheckResult:
    """Compare the effective Library skills with the local harness copies."""
    plan = _fetch_and_plan(config, token_store, home if home is not None else Path.home())
    return summarize(plan)


def _preview_hash(entry: SkillPlanEntry) -> str:
    payload = {
        "stable_key": entry.projection.stable_key,
        "version": entry.projection.version,
        "desired_sha256": entry.sha256,
        "desired_files": entry.aux_hashes,
        "targets": [
            (target.harness, target.rel, target.current_sha256) for target in entry.all_files
        ],
    }
    return sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()


def _definition_kind(entry: DefinitionPlanEntry) -> SkillLibraryKind:
    return SkillLibraryKind(_manifest_kind(entry.projection.library_kind))


def _selection_from_resolutions(
    resolutions: list[Any],
) -> dict[str, set[str]]:
    selected: dict[str, set[str]] = {}
    for resolution in resolutions:
        kind = resolution.kind.value
        if kind == "agent":
            kind = "agent_definition"
        selected.setdefault(kind, set()).add(resolution.stable_key)
    return selected


_PUBLISH_KINDS: dict[str, LibraryKind] = {
    "skill": LibraryKind.SKILL,
    "rule": LibraryKind.RULE,
    "agent": LibraryKind.AGENT_DEFINITION,
}
"""Manifest kind (`agent`) to the Library kind it overrides
(`agent_definition`). Publication only ever targets the three kinds the skill
synchronization projects."""

_PROVENANCE_PREFIX = "<!-- studio-os-library:"


@dataclass(frozen=True)
class OverrideDraft:
    """One locally modified item to publish as the caller's personal version.

    Carries the local content only: the common base is resolved over HTTP at
    publication time, by the server that owns the precedence rules."""

    kind: str
    stable_key: str
    title: str
    description: str | None
    text: str
    projection: LibraryContextItem


def split_local_override(text: str) -> tuple[str | None, str]:
    """Inverse of the projection renderers: `(description, body)` of a file.

    Drops the generated YAML frontmatter and the Studio OS provenance comment
    so the published version stores the user's prose, never the projection
    marker of the previous version."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    description: str | None = None
    if normalized.startswith("---\n"):
        end = normalized.find("\n---\n", 4)
        if end != -1:
            for line in normalized[4:end].splitlines():
                name, separator, raw = line.partition(":")
                if separator and name.strip() == "description":
                    try:
                        parsed = json.loads(raw.strip())
                    except json.JSONDecodeError:
                        parsed = raw.strip()
                    if isinstance(parsed, str) and parsed.strip():
                        description = " ".join(parsed.split())
            normalized = normalized[end + 5 :]
    lines = normalized.splitlines(keepends=True)
    while lines and (not lines[0].strip() or lines[0].lstrip().startswith(_PROVENANCE_PREFIX)):
        lines.pop(0)
    return description, "".join(lines).strip("\n")


def _refuse_publish(
    kind: str, stable_key: str, reason: str, message: str, **extra: MetadataValue
) -> LocalFeatureError:
    details: dict[str, MetadataValue] = {
        "reason": reason,
        "kind": kind,
        "stable_key": stable_key,
        **extra,
    }
    return _error(
        LocalErrorCode.INVALID_REQUEST,
        message,
        ComponentId.DAEMON,
        retryable=False,
        details={k: v[:256] if isinstance(v, str) else v for k, v in details.items()},
    )


def _locally_modified_text(
    home: Path,
    kind: str,
    stable_key: str,
    targets: Sequence[SkillTargetPlan | DefinitionTargetPlan],
) -> str | None:
    """The user's own copy of one file, refused when it is unreadable or ambiguous."""
    modified = [target for target in targets if target.state == "locally_modified"]
    for target in modified:
        if target.current_text is None:
            raise _refuse_publish(
                kind,
                stable_key,
                "file_not_utf8",
                "A file that is not UTF-8 text cannot be published.",
                file=target.path.relative_to(home).as_posix(),
            )
    for target in modified[1:]:
        if _published_part(target) != _published_part(modified[0]):
            raise _refuse_publish(
                kind,
                stable_key,
                "copies_differ",
                "The local copies of this file differ; make them identical before publishing.",
                file=modified[0].path.relative_to(home).as_posix(),
                other_file=target.path.relative_to(home).as_posix(),
            )
    return _local_markdown(modified[0]) if modified else None


def _local_markdown(target: SkillTargetPlan | DefinitionTargetPlan) -> str:
    """The local text in the shape of the Markdown projection, whatever its harness."""
    text = target.current_text or ""
    if target.harness != "codex":
        return text
    try:
        payload = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        payload = {}
    description = json.dumps(str(payload.get("description", "")), ensure_ascii=False)
    body = payload.get("developer_instructions")
    return f"---\ndescription: {description}\n---\n\n{body if isinstance(body, str) else ''}"


def _published_part(target: SkillTargetPlan | DefinitionTargetPlan) -> object:
    if isinstance(target, SkillTargetPlan) and target.rel is not None:
        return target.current_text
    return split_local_override(_local_markdown(target))


def _with_local_files(home: Path, entry: SkillPlanEntry) -> LibraryContextItem:
    """The projection with the user's own copy of each modified auxiliary file."""
    local: dict[str, str] = {}
    for path, _ in entry.projection.files:
        text = _locally_modified_text(
            home,
            "skill",
            entry.projection.stable_key,
            [target for target in entry.aux if target.rel == path],
        )
        if text is not None:
            local[path] = text
    return replace(
        entry.projection,
        files=tuple((path, local.get(path, text)) for path, text in entry.projection.files),
    )


def _check_publishable_length(kind: str, projection: LibraryContextItem, text: str) -> None:
    message = "The content exceeds the length the Library accepts."
    if kind == "agent":
        return
    main = "SKILL.md" if kind == "skill" else f"{projection.stable_key}.md"
    for path, content, limit in (
        (main, text, RULE_SKILL_TEXT_MAX_LENGTH),
        *((path, content, SKILL_FILE_TEXT_MAX_LENGTH) for path, content in projection.files),
    ):
        if len(content) > limit:
            raise _refuse_publish(
                kind,
                projection.stable_key,
                "content_too_long",
                message,
                file=path,
                limit=limit,
            )
    if sum(len(content) for _, content in projection.files) > SKILL_FILES_TOTAL_MAX_LENGTH:
        raise _refuse_publish(
            kind,
            projection.stable_key,
            "content_too_long",
            message,
            limit=SKILL_FILES_TOTAL_MAX_LENGTH,
        )


def _override_draft(
    kind: str, projection: LibraryContextItem, local_text: str | None
) -> OverrideDraft:
    description, text = split_local_override(local_text or "")
    if local_text is None or not text.strip():
        raise _error(
            LocalErrorCode.INVALID_REQUEST,
            "Only a locally modified file with content can be published as an override.",
            ComponentId.DAEMON,
            retryable=False,
        )
    _check_publishable_length(kind, projection, text)
    return OverrideDraft(
        kind=kind,
        stable_key=projection.stable_key,
        title=projection.title,
        description=description or projection.description,
        text=text,
        projection=projection,
    )


def override_drafts(
    plan: SkillSyncPlan,
    definitions: DefinitionSyncPlan,
    resolutions: list[Any],
) -> list[OverrideDraft]:
    """One draft per `publish` resolution, in resolution order."""
    wanted = {
        (resolution.kind.value, resolution.stable_key)
        for resolution in resolutions
        if resolution.choice == "publish"
    }
    drafts: dict[tuple[str, str], OverrideDraft] = {}
    for skill_entry in plan.entries:
        identity = ("skill", skill_entry.projection.stable_key)
        if identity in wanted:
            projection = _with_local_files(plan.home, skill_entry)
            local_text = _locally_modified_text(
                plan.home, "skill", projection.stable_key, skill_entry.all_targets
            )
            main_modified = any(
                target.state == "locally_modified" for target in skill_entry.all_targets
            )
            if not main_modified and projection.files != skill_entry.projection.files:
                local_text = skill_entry.rendered
            drafts[identity] = _override_draft("skill", projection, local_text)
    for definition_entry in definitions.entries:
        kind = _manifest_kind(definition_entry.projection.library_kind)
        identity = (kind, definition_entry.projection.stable_key)
        if identity in wanted:
            drafts[identity] = _override_draft(
                kind,
                definition_entry.projection,
                _locally_modified_text(
                    definitions.home,
                    kind,
                    definition_entry.projection.stable_key,
                    definition_entry.targets,
                ),
            )
    missing = [
        (resolution.kind.value, resolution.stable_key)
        for resolution in resolutions
        if resolution.choice == "publish"
        and (resolution.kind.value, resolution.stable_key) not in drafts
    ]
    if missing:
        raise _error(
            LocalErrorCode.INVALID_REQUEST,
            "A published choice names an item this machine does not compare; compare again.",
            ComponentId.DAEMON,
            retryable=False,
        )
    return [
        drafts[(resolution.kind.value, resolution.stable_key)]
        for resolution in resolutions
        if resolution.choice == "publish"
    ]


def _override_content(draft: OverrideDraft, base: dict[str, Any] | None) -> dict[str, Any]:
    """The common version as a template, with the user's local prose in it.

    Keeping the common `content_schema` preserves every other field the
    schema allows (`applies_to`, agent instructions) while the free prose and
    the skill files become the caller's own."""
    content: dict[str, Any] = (
        dict(base) if base else {"content_schema": draft.projection.content_schema}
    )
    if draft.kind == "skill":
        content["files"] = [
            {
                "path": path,
                "text": text,
                "sha256": sha256(text.encode("utf-8")).hexdigest(),
            }
            for path, text in draft.projection.files
        ]
        if content["content_schema"].endswith("/v2") or "disable_model_invocation" in content:
            content.setdefault(
                "disable_model_invocation", draft.projection.disable_model_invocation
            )
        content["text"] = draft.text
    elif draft.kind == "agent":
        summary, _, rest = draft.text.partition("\n\n")
        content["summary"] = summary.strip() or None
        content["intended_use"] = rest.strip() or None
        content.pop("text", None)
    else:
        content["text"] = draft.text
    return content


async def _find_library_resource(
    client: StudioApiClient,
    kind: LibraryKind,
    stable_key: str,
    scope: LibraryScope,
    project_id: UUID | None = None,
) -> LibraryResource | None:
    offset = 0
    while True:
        page = await client.list_library_resources(
            kind=kind.value,
            scope=scope.value,
            project_id=project_id,
            limit=_SKILL_LIMIT,
            offset=offset,
        )
        matches = [r for r in page if r.stable_key == stable_key]
        own: list[LibraryResource] = await without_foreign_user_rows(client, matches)
        if own:
            return own[0]
        if len(page) < _SKILL_LIMIT:
            return None
        offset += _SKILL_LIMIT


async def _base_version_content(
    client: StudioApiClient, resource: LibraryResource | None
) -> dict[str, Any] | None:
    if resource is None or resource.active_version <= 0:
        return None
    result = await client.batch_library_versions([(resource.id, resource.active_version)])
    detail = result.items[0].detail if result.items else None
    return dict(detail.content) if detail is not None else None


async def published_rows(
    client: StudioApiClient, kind: str, stable_key: str, project_id: UUID | None = None
) -> dict[LibraryScope, LibraryResource]:
    """The rows a publication of this element may replace, as they are now."""
    owners: dict[LibraryScope, UUID | None] = dict.fromkeys(
        (LibraryScope.USER, LibraryScope.STUDIO)
    )
    if project_id is not None:
        owners[LibraryScope.PROJECT] = project_id
    found = {
        scope: await _find_library_resource(client, _PUBLISH_KINDS[kind], stable_key, scope, owner)
        for scope, owner in owners.items()
    }
    return {scope: row for scope, row in found.items() if row is not None}


async def _publish_override(
    client: StudioApiClient,
    draft: OverrideDraft,
    scope: LibraryScope = LibraryScope.USER,
    project_id: UUID | None = None,
    seen: Mapping[LibraryScope, LibraryResource] | None = None,
) -> None:
    """Publish the local content as the active version of `scope`, the caller's own by default.

    Reuses the existing override publication surface (create resource with
    `derived_from`, or a new version of the caller's own override, then
    activation). The row stays private: only its owner's machines receive it;
    an admin can still read it but never projects nor publishes over it. For the studio
    or a project, the server checks the right to publish. `project_id` names the project
    whose version was edited: it is the base, before the studio one. `seen` holds the rows
    that were shown (`published_rows`): the server refuses to activate over a newer one."""
    kind = _PUBLISH_KINDS[draft.kind]
    owner = project_id if scope is LibraryScope.PROJECT else None
    mine = (
        seen.get(scope)
        if seen is not None
        else await _find_library_resource(client, kind, draft.stable_key, scope, owner)
    )
    common = await _find_library_resource(client, kind, draft.stable_key, LibraryScope.STUDIO)
    if common is None or common.active_version <= 0:
        # A never-activated studio draft is no base: the platform one applies.
        common = (
            await _find_library_resource(client, kind, draft.stable_key, LibraryScope.PLATFORM)
            or common
        )
    base = common
    if scope is LibraryScope.STUDIO and mine is not None and mine.active_version > 0:
        base = mine
    elif project_id is not None:
        edited = await _find_library_resource(
            client, kind, draft.stable_key, LibraryScope.PROJECT, project_id
        )
        if edited is not None and edited.active_version > 0:
            base = edited
    content = _override_content(draft, await _base_version_content(client, base))
    derived_from = (
        LibraryVersionRef(resource_id=common.id, version=common.active_version)
        # The server only follows the common version behind a personal one.
        if scope is LibraryScope.USER and common is not None and common.active_version > 0
        else None
    )
    if mine is None:
        mine = await client.create_library_resource(
            LibraryResourceCreate(
                kind=kind,
                stable_key=draft.stable_key,
                scope=scope,
                project_id=owner,
                title=draft.title,
                description=draft.description,
                content=content,
                derived_from=derived_from,
            ),
            idempotency_key=str(uuid4()),
        )
        version, expected = 1, mine.version
    else:
        expected = mine.version
        if (await client.get_library_resource(mine.id)).version != mine.version:
            raise preview_changed()  # Told before a draft nobody asked for is left there.
        if mine.active_version > 0 and await _base_version_content(client, mine) == content:
            return
        created = await client.create_library_version(
            mine.id,
            LibraryVersionCreate(
                title=draft.title,
                description=draft.description,
                content=content,
                derived_from=derived_from,
            ),
            idempotency_key=str(uuid4()),
        )
        version = created.version
        expected += 1  # The new draft counts as one change of the resource.
    if mine.active_version != version:
        try:
            await client.activate_library_version(
                mine.id,
                LibraryActivate(version=version, expected_resource_version=expected),
                idempotency_key=str(uuid4()),
            )
        except ConflictError as exc:
            raise preview_changed() from exc


async def _publish_overrides(
    config: ClientConfig, token_store: TokenStore, drafts: list[OverrideDraft]
) -> tuple[LibraryContextItem, ...]:
    async with StudioApiClient(config, token_store) as client:
        for draft in drafts:
            await _publish_override(client, draft)
    return ()


def _definition_preview_hash(entry: DefinitionPlanEntry) -> str:
    payload = {
        "kind": _manifest_kind(entry.projection.library_kind),
        "stable_key": entry.projection.stable_key,
        "version": entry.projection.version,
        "desired_sha256": entry.sha256,
        "targets": [(target.harness, target.current_sha256) for target in entry.all_targets],
    }
    return sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()


def _diff_definition_entry(home: Path, entry: DefinitionPlanEntry) -> str:
    chunks: list[str] = []
    seen: set[tuple[str | None, str]] = set()
    for target in entry.all_targets:
        if target.state == "current":
            continue
        relative = target.path.relative_to(home).as_posix()
        if target.current_text is not None:
            if (target.current_text, target.desired_text) in seen:
                chunks.append(f"Same change in {relative}\n")
                continue
            seen.add((target.current_text, target.desired_text))
        chunks.append(file_diff(relative, target.current_text, target.desired_text, target.raw))
    return "".join(chunks)


def _target_label(
    plan: SkillSyncPlan | DefinitionSyncPlan,
    target: SkillTargetPlan | DefinitionTargetPlan,
) -> str:
    return target.path.relative_to(plan.home).as_posix()


def _written_labels(
    home: Path, plans: Sequence[SkillSyncPlan | DefinitionSyncPlan], written: Sequence[Path]
) -> tuple[list[str], list[str]]:
    """What was really written, split into new files and updated ones."""
    missing = {target.path for plan in plans for target in plan.missing}
    added = [path.relative_to(home).as_posix() for path in written if path in missing]
    updated = [path.relative_to(home).as_posix() for path in written if path not in missing]
    return added, updated


def _keep_finished(journals: Sequence[ProjectionBackup]) -> None:
    """Another writer won: what this pass finished stays, with its way back."""
    for journal in journals:
        commit_projection_backup(journal)


def _undo_after_failure(home: Path, changes: Sequence[Change]) -> None:
    """Undo only what this pass wrote and nobody touched since."""
    try:
        with projection_lock(home, SkillSyncBusyError):
            undo_changes(changes)
    except (SkillSyncBusyError, OSError):
        _LOGGER.exception("skills.apply: rollback incomplete")


def preview_skills(
    config: ClientConfig,
    token_store: TokenStore,
    *,
    home: Path | None = None,
    selection: dict[str, list[str]] | None = None,
) -> SkillsPreviewResult:
    """Return a preview (unified diff) of the skill, rule and agent synchronization plan."""
    plan, definitions = _fetch_and_plan_library(
        config,
        token_store,
        home if home is not None else Path.home(),
        {kind: set(keys) for kind, keys in selection.items()} if selection is not None else None,
    )
    entries = [
        SkillPreviewEntry(
            stable_key=entry.projection.stable_key,
            version=entry.projection.version,
            targets=_target_states(entry.all_files),
            diff=diff_skill_plan(replace(plan, entries=(entry,), retired=())),
            preview_hash=_preview_hash(entry),
        )
        for entry in plan.entries
    ] + [
        SkillPreviewEntry(
            kind=_definition_kind(entry),
            stable_key=entry.projection.stable_key,
            version=entry.projection.version,
            targets=_target_states(entry.all_targets),
            diff=_diff_definition_entry(definitions.home, entry),
            preview_hash=_definition_preview_hash(entry),
        )
        for entry in definitions.entries
    ]
    diff_text = diff_skill_plan(plan)
    skill_targets = (*plan.current, *plan.missing, *plan.outdated, *plan.locally_modified)
    counts = Counter(target.state for target in skill_targets)
    return SkillsPreviewResult(
        skills=entries,
        current=counts["current"],
        missing=counts["missing"],
        outdated=counts["outdated"],
        locally_modified=counts["locally_modified"],
        diff=diff_text,
        checked_at=datetime.now(UTC),
    )


def apply_skills(
    config: ClientConfig,
    token_store: TokenStore,
    request: SkillsApplyRequest,
    *,
    home: Path | None = None,
    data_root: Path | None = None,
) -> SkillsApplyResult:
    """Apply the skill synchronization plan. Requires explicit confirmation."""
    if not request.confirm:
        raise _error(
            LocalErrorCode.INVALID_REQUEST,
            "Explicit confirmation is required to apply skill changes.",
            ComponentId.DAEMON,
            retryable=False,
        )
    root = home if home is not None else Path.home()
    definitions: DefinitionSyncPlan | None = None
    if request.resolutions is None:
        plan = _fetch_and_plan(config, token_store, root)
    else:
        plan, definitions = _fetch_and_plan_library(
            config,
            token_store,
            root,
            _selection_from_resolutions(request.resolutions),
        )
    selected_keys: set[str] | None = None
    selected_definitions: set[tuple[str, str]] = set()
    if request.resolutions is not None and definitions is not None:
        skill_hashes = {entry.projection.stable_key: _preview_hash(entry) for entry in plan.entries}
        definition_hashes = {
            (_manifest_kind(entry.projection.library_kind), entry.projection.stable_key): (
                _definition_preview_hash(entry)
            )
            for entry in definitions.entries
        }
        for resolution in request.resolutions:
            expected = (
                skill_hashes.get(resolution.stable_key)
                if resolution.kind is SkillLibraryKind.SKILL
                else definition_hashes.get((resolution.kind.value, resolution.stable_key))
            )
            if expected is None or resolution.preview_hash != expected:
                raise preview_changed()
        if any(resolution.choice == "publish" for resolution in request.resolutions):
            # `publish` writes the local content as the caller's own version
            # first, then the plan is re-read so the applied content and the
            # recorded sync base are the version that now shadows the common.
            drafts = override_drafts(plan, definitions, request.resolutions)
            before = content_hashes((*plan.entries, *definitions.entries))
            _run_fetch(
                config,
                token_store,
                lambda c, t: _publish_overrides(c, t, drafts),
            )
            plan, definitions = _fetch_and_plan_library(
                config,
                token_store,
                root,
                _selection_from_resolutions(request.resolutions),
            )
            _check_unchanged(before, content_hashes((*plan.entries, *definitions.entries)))
        library_choices = [r for r in request.resolutions if r.choice in {"library", "publish"}]
        selected_keys = {r.stable_key for r in library_choices if r.kind is SkillLibraryKind.SKILL}
        selected_definitions = {
            (r.kind.value, r.stable_key)
            for r in library_choices
            if r.kind is not SkillLibraryKind.SKILL
        }
    overwrite = request.overwrite or selected_keys is not None
    remaining = (
        plan
        if selected_keys is None
        else replace(
            plan,
            entries=tuple(
                entry for entry in plan.entries if entry.projection.stable_key not in selected_keys
            ),
        )
    )

    def is_selected_definition(entry: DefinitionPlanEntry) -> bool:
        identity = (_manifest_kind(entry.projection.library_kind), entry.projection.stable_key)
        return identity in selected_definitions

    remaining_definitions = (
        None
        if definitions is None
        else replace(
            definitions,
            entries=tuple(e for e in definitions.entries if not is_selected_definition(e)),
        )
    )
    conflict_keys = [_target_label(plan, target) for target in remaining.locally_modified]
    if remaining_definitions is not None:
        conflict_keys.extend(
            _target_label(remaining_definitions, target)
            for target in remaining_definitions.locally_modified
        )
    if overwrite and selected_keys is None:
        conflict_keys = []
    enabled = auto_sync_enabled(config, data_root)

    journals: list[ProjectionBackup] = []
    changes: list[Change] = []
    try:
        result = apply_skill_sync(
            plan,
            overwrite=overwrite,
            selected_keys=selected_keys,
            journal_sink=journals,
            changes=changes,
        )
        if definitions is not None:
            definition_result = apply_definition_sync(
                definitions,
                overwrite=True,
                selected=selected_definitions,
                journal_sink=journals,
                changes=changes,
            )
            result = replace(
                result,
                written=(*result.written, *definition_result.written),
                backups=(*result.backups, *definition_result.backups),
                conflicts=(*result.conflicts, *definition_result.conflicts),
                retry=(*result.retry, *definition_result.retry),
            )
        for extra in result.conflicts:
            label = (extra.relative_to(root) if extra.is_absolute() else extra).as_posix()
            if label not in conflict_keys:
                conflict_keys.append(label)
        for journal in journals:
            commit_projection_backup(journal)
    except SkillSyncConflictError as exc:
        _keep_finished(journals)
        _LOGGER.warning("skills.apply: conflicts prevented overwrite (%s)", exc)
        status = SkillsSyncStatus(
            state=SkillSyncStatusState.CONFLICTS,
            last_check=datetime.now(UTC),
            conflicts=conflict_keys,
            auto_sync_enabled=enabled,
        )
        if data_root is not None:
            _save_status(data_root, status)
        raise _error(
            LocalErrorCode.INVALID_REQUEST,
            "Locally modified skill files would be overwritten; resolve conflicts first.",
            ComponentId.DAEMON,
            retryable=False,
        ) from exc

    except SkillSyncBusyError as exc:
        _keep_finished(journals)
        raise _error(
            LocalErrorCode.INTERNAL_ERROR,
            "Another synchronization is running; try again in a moment.",
            ComponentId.DAEMON,
            retryable=True,
        ) from exc

    except (SkillSyncError, OSError, ValueError) as exc:
        _undo_after_failure(root, changes)
        raise _error(
            LocalErrorCode.INVALID_REQUEST,
            "The skill plan could not be applied safely; compare the versions again.",
            ComponentId.DAEMON,
            retryable=False,
        ) from exc

    plans = (plan,) if definitions is None else (plan, definitions)
    added, updated = _written_labels(plan.home, plans, result.written)
    state = SkillSyncStatusState.UPDATED if (added or updated) else SkillSyncStatusState.UP_TO_DATE
    if conflict_keys:
        state = SkillSyncStatusState.CONFLICTS
    elif result.retry:
        state = SkillSyncStatusState.UPDATE_PENDING
    elif selected_keys is not None and (
        remaining.missing
        or remaining.outdated
        or (
            remaining_definitions is not None
            and (remaining_definitions.missing or remaining_definitions.outdated)
        )
    ):
        state = SkillSyncStatusState.NOT_SYNCED
    previous = _load_status(data_root) if data_root is not None else None
    successful_sync = (
        datetime.now(UTC)
        if state in {SkillSyncStatusState.UPDATED, SkillSyncStatusState.UP_TO_DATE}
        else previous.last_successful_sync
        if previous is not None
        else None
    )
    status = SkillsSyncStatus(
        state=state,
        last_successful_sync=successful_sync,
        last_check=datetime.now(UTC),
        added=added,
        updated=updated,
        conflicts=conflict_keys,
        error_message=_FILES_IN_USE if result.retry else None,
        auto_sync_enabled=enabled,
    )
    if data_root is not None:
        _save_status(data_root, status)

    return SkillsApplyResult(
        written=[str(p) for p in result.written],
        backups=[str(p) for p in result.backups],
        manifest_path=str(result.manifest_path),
        added=added,
        updated=updated,
        conflicts=conflict_keys,
        applied_at=datetime.now(UTC),
    )


def skills_status(
    config: ClientConfig,
    token_store: TokenStore,
    *,
    home: Path | None = None,
    data_root: Path | None = None,
) -> SkillsSyncStatus:
    """Return the persisted synchronization status, refreshing if stale."""
    persisted = _load_status(data_root) if data_root is not None else None
    if persisted is not None:
        return persisted
    # Fallback: compute current state without persisting
    try:
        plan = _fetch_and_plan(config, token_store, home if home is not None else Path.home())
        if plan.missing or plan.outdated or plan.removals():
            state = SkillSyncStatusState.UPDATED
        elif plan.locally_modified:
            state = SkillSyncStatusState.CONFLICTS
        else:
            state = SkillSyncStatusState.UP_TO_DATE
    except LocalFeatureError as exc:
        if exc.error.retryable:
            state = SkillSyncStatusState.NOT_SYNCED
        else:
            state = SkillSyncStatusState.NOT_SYNCED
    except Exception:  # noqa: BLE001
        state = SkillSyncStatusState.NOT_SYNCED
    return SkillsSyncStatus(
        state=state,
        last_check=datetime.now(UTC),
        auto_sync_enabled=auto_sync_enabled(config, data_root),
    )


def auto_sync_enabled(config: ClientConfig, data_root: Path | None = None) -> bool:
    """The local setting wins over the configuration default."""
    if data_root is not None:
        try:
            payload = json.loads((data_root / _SETTINGS_FILE_NAME).read_text(encoding="utf-8"))
            if isinstance(payload, dict) and isinstance(payload.get("auto_sync"), bool):
                return bool(payload["auto_sync"])
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            pass
    return getattr(config, "skills_auto_sync", True)


def configure_skills(
    config: ClientConfig,
    token_store: TokenStore,
    request: SkillsConfigureRequest,
    *,
    home: Path,
    data_root: Path,
) -> SkillsSyncStatus:
    """Persist the auto-sync setting; enabling starts a synchronization now."""
    data_root.mkdir(parents=True, exist_ok=True)
    (data_root / _SETTINGS_FILE_NAME).write_text(
        json.dumps({"auto_sync": request.auto_sync}), encoding="utf-8"
    )
    if not request.auto_sync:
        status = SkillsSyncStatus(
            state=SkillSyncStatusState.DISABLED,
            last_check=datetime.now(UTC),
            auto_sync_enabled=False,
        )
        _save_status(data_root, status)
        return status
    start_auto_sync(config, token_store, home, data_root)
    return SkillsSyncStatus(
        state=SkillSyncStatusState.IN_PROGRESS,
        last_check=datetime.now(UTC),
        auto_sync_enabled=True,
    )


def desired_hash(entry: SkillPlanEntry | DefinitionPlanEntry) -> str:
    """What the Library wants for one element, auxiliary files included."""
    aux = entry.aux_hashes if isinstance(entry, SkillPlanEntry) else ()
    return sha256(json.dumps([entry.sha256, *sorted(aux)]).encode("utf-8")).hexdigest()


def kept_paths(data_root: Path, plans: Sequence[SkillSyncPlan | DefinitionSyncPlan]) -> set[Path]:
    """The edited files their owner keeps on this machine until the next version."""
    kept = load_decisions(data_root).kept_items
    if not kept:
        return set()
    paths = {
        target.path
        for plan in plans
        for entry in plan.entries
        if kept.get(
            f"{_manifest_kind(entry.projection.library_kind)}:{entry.projection.stable_key}"
        )
        == desired_hash(entry)
        for target in (entry.all_files if isinstance(entry, SkillPlanEntry) else entry.all_targets)
    }
    return paths | {
        target.path
        for plan in plans
        for target in plan.retired_conflicts
        if kept.get(retired_key(plan.home, target.path)) == RETIRED
    }


_REPORT_KIND = {"agent": "agent_definition"}
_REPORTED_KEY = re.compile(r"[^\\/:\s]{1,200}")


@dataclass
class _HookReport:
    """What the hook part of a pass tells the server."""

    state: Literal["done", "unmanaged", "postponed", "failed"] = "postponed"
    conflicts: set[str] = field(default_factory=set)
    to_approve: set[str] = field(default_factory=set)


class _AutoSyncRunner:
    """Keeps the home up to date from one background thread while the daemon runs:
    at startup, when asked by ``start`` and periodically. Never delays the daemon."""

    def __init__(
        self,
        config: ClientConfig,
        token_store: TokenStore,
        home: Path,
        data_root: Path,
    ) -> None:
        self.config = config
        self.token_store = token_store
        self.home = home
        self.data_root = data_root
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stopped = False
        self.report: LibrarySyncReport | None = None
        """Last settled pass, for the server. A pass to try again leaves the previous
        one: it proves nothing newer."""

    def start(self) -> None:
        """Ask for a pass now; the first call also starts the thread."""
        with self._lock:
            if self._stopped:
                return
            if not auto_sync_enabled(self.config, self.data_root):
                self._save_disabled()
                return
            self._wake.set()
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._loop, name="studio-skills-auto-sync", daemon=True
                )
                self._thread.start()

    def stop(self) -> None:
        """No new pass starts after this; one already writing finishes on its own."""
        with self._lock:
            self._stopped = True
            self._wake.set()

    def _loop(self) -> None:
        delay: float | None = None
        while True:
            asked = self._wake.wait(delay)
            self._wake.clear()
            if self._stopped:
                return
            delay = _AUTO_SYNC_SECONDS
            try:
                if auto_sync_enabled(self.config, self.data_root):
                    if self._run(announce=asked):
                        delay = _RETRY_SECONDS
                    if not auto_sync_enabled(self.config, self.data_root):
                        self._save_disabled()
            except OSError:  # The status could not be saved: the thread must survive it.
                _LOGGER.exception("Auto-sync status not saved")
                delay = _RETRY_SECONDS

    def _report(self, started_at: datetime, state: Literal["failed", "disabled"]) -> None:
        self.report = LibrarySyncReport(started_at=started_at, state=state)

    def _save_disabled(self) -> None:
        self._report(datetime.now(UTC), "disabled")
        _save_status(
            self.data_root,
            SkillsSyncStatus(
                state=SkillSyncStatusState.DISABLED,
                last_check=datetime.now(UTC),
                auto_sync_enabled=False,
            ),
        )

    def _run(self, *, announce: bool = True) -> bool:
        """One pass. True when it must be tried again soon."""
        previous = _load_status(self.data_root)
        last_success = previous.last_successful_sync if previous is not None else None

        def save(state: SkillSyncStatusState, message: str | None = None) -> None:
            _save_status(
                self.data_root,
                SkillsSyncStatus(
                    state=state,
                    last_successful_sync=last_success,
                    last_check=datetime.now(UTC),
                    error_message=message,
                    auto_sync_enabled=True,
                ),
            )

        if announce:
            save(SkillSyncStatusState.IN_PROGRESS)
        started_at = datetime.now(UTC)
        try:
            status = self._synchronize(last_success)
        except LocalFeatureError as exc:
            _LOGGER.warning("Auto-sync: %s", exc.error.message)
            # A periodic pass while offline changes nothing to what is known.
            if not exc.error.retryable:
                self._report(started_at, "failed")
            if announce or not exc.error.retryable:
                save(SkillSyncStatusState.NOT_SYNCED, exc.error.message)
            return exc.error.retryable
        except (SkillSyncBusyError, SkillSyncConflictError, PermissionError) as exc:
            # Another writer, or a file changed since the plan: what that kind was about to
            # write is left for the next pass; a kind already finished stays in place.
            _LOGGER.warning("Auto-sync postponed (%s)", type(exc).__name__)
            in_use = isinstance(exc, PermissionError)
            save(SkillSyncStatusState.UPDATE_PENDING, _FILES_IN_USE if in_use else _POSTPONED)
            return True
        except Exception as exc:  # noqa: BLE001
            _LOGGER.exception("Auto-sync failed unexpectedly")
            self._report(started_at, "failed")
            save(SkillSyncStatusState.NOT_SYNCED, "Unexpected error during auto-sync")
            return isinstance(exc, OSError)
        _save_status(self.data_root, status)
        return status.error_message in _RETRIED

    def _synchronize(self, last_success: datetime | None) -> SkillsSyncStatus:
        started_at = datetime.now(UTC)
        # Always the global answer (no project): a project version of a key never
        # hides the one that belongs in the home.
        projections, invalid = _set_invalid_aside(_fetch_projections(self.config, self.token_store))
        skill_plan, definition_plan = plan_library_sync(self.home, projections)
        plans = (skill_plan, definition_plan)
        kept = kept_paths(self.data_root, plans)
        conflicts = [
            target.path
            for plan in plans
            for target in plan.locally_modified
            if target.path not in kept
        ]
        written: list[Path] = []
        removed: list[Path] = []
        retry: list[Path] = []
        if any(plan.needs_apply for plan in plans):
            journals: list[ProjectionBackup] = []
            changes: list[Change] = []
            try:
                results: list[SkillSyncResult] = []
                if skill_plan.needs_apply:
                    results.append(
                        apply_skill_sync(skill_plan, journal_sink=journals, changes=changes)
                    )
                if definition_plan.needs_apply:
                    results.append(
                        apply_definition_sync(
                            definition_plan, journal_sink=journals, changes=changes
                        )
                    )
                for journal in journals:
                    commit_projection_backup(journal)
            except (SkillSyncBusyError, SkillSyncConflictError):
                _keep_finished(journals)
                raise
            except Exception:
                _undo_after_failure(self.home, changes)
                raise
            for result in results:
                written.extend(result.written)
                removed.extend(result.removed)
                retry.extend(result.retry)
                conflicts.extend(
                    path for path in result.conflicts if path not in conflicts and path not in kept
                )
        edited = {target.path for plan in plans for target in plan.locally_modified}
        edited.update(conflicts)
        hooks = _HookReport()
        complete = not retry
        hook_retry, hook_conflicts, message = self._refresh_hooks(invalid, hooks)
        if hook_retry:
            hooks.state = "postponed"
        retry.extend(hook_retry)
        conflicts.extend(hook_conflicts)
        if invalid and message not in _RETRIED:
            message = f"{_INVALID_ITEMS}; {message}" if message else _INVALID_ITEMS

        added, updated = _written_labels(skill_plan.home, plans, written)
        now = datetime.now(UTC)
        done: dict[ChangeKind, list[Path]] = {
            "removed": removed,
            "added": [self.home / name for name in added],
            "updated": [self.home / name for name in updated],
        }
        record_changes(
            self.data_root,
            [
                RecentChange(kind=kind, stable_key=key, change=change, at=now)
                for change, paths in done.items()
                for kind, key in dict.fromkeys(home_element(self.home, path) for path in paths)
            ],
        )
        if complete:
            keys = {home_element(self.home, path) for path in edited}
            self.report = LibrarySyncReport(
                started_at=started_at,
                state="done",
                conflicts=sorted(
                    {f"{_REPORT_KIND.get(kind, kind)}:{key}" for kind, key in keys}
                    | {f"hook:{key}" for key in hooks.conflicts}
                )[:500],
                to_approve=sorted(f"hook:{key}" for key in hooks.to_approve)[:500],
                invalid=sorted(
                    {item for item in invalid if _REPORTED_KEY.fullmatch(item.partition(":")[2])}
                )[:500],
                hooks=hooks.state,
            )
        if retry:
            message = _FILES_IN_USE
        if conflicts:
            state = SkillSyncStatusState.CONFLICTS
        elif retry:
            state = SkillSyncStatusState.UPDATE_PENDING
            added, updated = [], [path.relative_to(skill_plan.home).as_posix() for path in retry]
        else:
            state = SkillSyncStatusState.UPDATED if written else SkillSyncStatusState.UP_TO_DATE
            last_success = datetime.now(UTC)
        _LOGGER.info(
            "Auto-sync: %s, %d written, %d conflicts, %d to retry",
            state.value,
            len(written),
            len(conflicts),
            len(retry),
        )
        return SkillsSyncStatus(
            state=state,
            last_successful_sync=last_success,
            last_check=datetime.now(UTC),
            added=added,
            updated=updated,
            conflicts=[path.relative_to(skill_plan.home).as_posix() for path in conflicts],
            error_message=message,
            auto_sync_enabled=True,
        )

    def _refresh_hooks(
        self, invalid: list[str], report: _HookReport
    ) -> tuple[tuple[Path, ...], tuple[Path, ...], str | None]:
        """Files to retry, conflicts and message, for hooks approved on this machine only.
        The hooks screen shows the pending consents and the conflicts of current hooks; a
        retired one is no longer there, so its edited script is returned. A failure here
        never blocks the other kinds."""
        try:
            if not manages_hooks(self.home):
                report.state = "unmanaged"
                return (), (), None
            unusable: list[str] = []
            hooks = _run_fetch(
                self.config, self.token_store, lambda c, t: _fetch_hooks(c, t, unusable)
            )
            invalid.extend(f"hook:{key}" for key in unusable)
            result = refresh_approved_hooks(self.home, hooks)
            plan = plan_hook_sync(self.home, hooks)
            report.to_approve = {
                entry.projection.stable_key
                for entry in plan.entries
                if entry.status in ("needs_consent", "disabled")
            }
            report.conflicts = {path.stem for path in result.conflicts} if result else set()
            report.state = "done"
        except (HookSyncConflictError, OSError) as exc:
            _LOGGER.warning("Auto-sync: hooks postponed (%s)", type(exc).__name__)
            return (), (), _FILES_IN_USE if isinstance(exc, OSError) else _POSTPONED
        except (HookSyncError, LocalFeatureError) as exc:
            _LOGGER.warning("Auto-sync: hooks left as they are (%s)", type(exc).__name__)
            offline = isinstance(exc, LocalFeatureError) and exc.error.retryable
            report.state = "postponed" if offline else "failed"
            return (), (), "Hooks could not be checked; they were left as they are"
        if result is None:
            return (), (), None
        gone = {hook.stable_key for hook in hooks if hook.deprecated}
        record_changes(
            self.data_root,
            [
                RecentChange(
                    kind="hook", stable_key=path.stem, change="removed", at=datetime.now(UTC)
                )
                for path in result.deleted
                if path.stem in gone
            ],
        )
        edited = tuple(path for path in result.conflicts if path.stem in gone)
        return result.retry, edited, _ABSENT_HOOKS if result.absent else None


_RUNNERS: dict[tuple[Path, Path], _AutoSyncRunner] = {}


def start_auto_sync(
    config: ClientConfig,
    token_store: TokenStore,
    home: Path,
    data_root: Path,
) -> _AutoSyncRunner:
    """Ask for a synchronization now, from the one runner of this home."""
    runner = _RUNNERS.get((home, data_root))
    if runner is None or runner._stopped:
        runner = _AutoSyncRunner(config, token_store, home, data_root)
        _RUNNERS[(home, data_root)] = runner
    runner.start()
    return runner


def mark_update_pending(
    config: ClientConfig,
    token_store: TokenStore,
    home: Path,
    data_root: Path,
) -> bool:
    """Plan the library sync without writing any projection and record an
    `update_pending` status when the library differs from this machine."""
    plans = _fetch_and_plan_library(config, token_store, home)
    added = [_target_label(plan, target) for plan in plans for target in plan.missing]
    updated = [_target_label(plan, target) for plan in plans for target in plan.outdated]
    if not added and not updated and not any(plan.removals() for plan in plans):
        return False
    previous = _load_status(data_root)
    _save_status(
        data_root,
        SkillsSyncStatus(
            state=SkillSyncStatusState.UPDATE_PENDING,
            last_successful_sync=previous.last_successful_sync if previous else None,
            last_check=datetime.now(UTC),
            added=added,
            updated=updated,
            conflicts=[
                _target_label(plan, target) for plan in plans for target in plan.locally_modified
            ],
            auto_sync_enabled=auto_sync_enabled(config, data_root),
        ),
    )
    return True
