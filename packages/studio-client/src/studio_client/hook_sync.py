"""Project effective Studio Library hooks into local harness configurations.

Same pipeline as :mod:`studio_client.skill_sync` (plan -> diff -> apply,
manifest, shared drift taxonomy, atomic writes, backups), with one extra
gate: a hook is executable code, so it is only installed once the user has
consented locally to the exact fingerprint of its canonical content.
"""

from __future__ import annotations

import copy
import difflib
import json
import logging
import os
import re
import sys
from collections.abc import Collection, Iterable, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from pydantic import ValidationError
from studio_contracts.library import HookContent, HookEvent, HookMode, HookOs, HookScript, HookShell

from studio_client.context.library import (
    LibraryContextProvider,
    LibraryEffectiveVersion,
    LibraryReads,
)
from studio_client.drift import SyncState, hash_text
from studio_client.linked_files import (
    ManagedFile,
    Outcome,
    apply_files,
    atomic_write,
    is_settled,
    load_pending,
    observe_state,
    pair_files,
    projection_lock,
    source_path,
    sweep_temporaries,
    write_backup,
)
from studio_client.repo_git import (
    SETTINGS_PATH,
    LocalState,
    TrackedFiles,
    local_state,
    refresh_exclude,
    tracked_files,
)
from studio_client.skill_sync import _STABLE_KEY_RE, _WINDOWS_RESERVED_NAMES

HookStatus = Literal["installed", "needs_consent", "disabled", "no_variant"]
TargetState = SyncState | Literal["obsolete"]
TargetRole = Literal["script", "claude_settings", "opencode_plugin"]

_MANIFEST_SCHEMA_VERSION = 1
_MANIFEST_RELATIVE = (".studio-os", "library-hooks-manifest.json")
_EMPTY_MANIFEST: dict[str, Any] = {
    "hooks": [],
    "opencode_plugin_sha256": None,
    "schema_version": _MANIFEST_SCHEMA_VERSION,
}
_CONSENT_RELATIVE = (".studio", "hook-consent.json")
_DISABLED_RELATIVE = (".studio", "hook-disabled.json")
# Content of each consented hook, so a later change can be shown against it.
_APPROVED_RELATIVE = (".studio", "hook-approved.json")
# Project mode keeps the same three files in `LocalState.shared`: every worktree reads them,
# and nothing a clone or an archive brings can stand for one.
_LOGGER = logging.getLogger("studio_client.hook_sync")
HOOKS_LOCK = "hooks.lock"
# The project command is the one of the versioned settings: found in both files, it runs once.
_CLAUDE_PROJECT_DIR = "$CLAUDE_PROJECT_DIR"
_CLAUDE_SETTINGS_RELATIVE = (".claude", "settings.json")
_PROJECT_SETTINGS_RELATIVE = tuple(SETTINGS_PATH.split("/"))
_CLAUDE_SCRIPTS_RELATIVE = (".claude", "studio-hooks")
_OPENCODE_PLUGIN_RELATIVE = (".config", "opencode", "plugin", "studio-hooks.js")

CLAUDE_EVENTS: dict[HookEvent, str] = {
    HookEvent.SESSION_START: "SessionStart",
    HookEvent.SESSION_END: "SessionEnd",
    HookEvent.USER_PROMPT: "UserPromptSubmit",
    HookEvent.PRE_TOOL: "PreToolUse",
    HookEvent.POST_TOOL: "PostToolUse",
    HookEvent.STOP: "Stop",
    HookEvent.SUBAGENT_STOP: "SubagentStop",
    HookEvent.NOTIFICATION: "Notification",
    HookEvent.PRE_COMPACT: "PreCompact",
}

OPENCODE_EVENTS: dict[HookEvent, str] = {
    HookEvent.PRE_TOOL: "tool.execute.before",
    HookEvent.POST_TOOL: "tool.execute.after",
    HookEvent.SESSION_START: "session.created",
    HookEvent.STOP: "session.idle",
}
_OPENCODE_BLOCKING_EVENTS = frozenset({HookEvent.PRE_TOOL})

_SHELL_EXTENSIONS: dict[HookShell, str] = {
    HookShell.PWSH: "ps1",
    HookShell.BASH: "sh",
    HookShell.SH: "sh",
    HookShell.PYTHON: "py",
    HookShell.NODE: "js",
}
_SHELL_ARGV: dict[HookShell, tuple[str, ...]] = {
    HookShell.PWSH: ("pwsh", "-NoProfile", "-File"),
    HookShell.BASH: ("bash",),
    HookShell.SH: ("sh",),
    HookShell.PYTHON: ("python",),
    HookShell.NODE: ("node",),
}
_SAFE_ARG_RE = re.compile(r"\A[A-Za-z0-9_./:-]+\Z")
# A managed script referenced by a settings command, whatever the path prefix.
_SCRIPT_REF_RE = re.compile(r"""\.claude/studio-hooks/([^/\s"']+)\.(ps1|sh|py|js)(?=["'\s]|$)""")


class HookSyncError(RuntimeError):
    """Base error for invalid or unsafe hook synchronization."""


class HookSyncConflictError(HookSyncError):
    """Raised when a synchronization would overwrite local content."""


@dataclass(frozen=True)
class HookProjection:
    """One effective, active Library hook with its parsed content."""

    stable_key: str
    version: int
    version_origin: str
    scope: str
    title: str
    content: HookContent
    deprecated: bool = False
    """The Library says so explicitly: the only thing that retires an installed hook."""

    @property
    def fingerprint(self) -> str:
        return hook_fingerprint(self.content)


@dataclass(frozen=True)
class ProjectHooks:
    """The hooks one project adds to those of the home."""

    projections: tuple[HookProjection, ...] = ()
    notices: tuple[str, ...] = ()


@dataclass(frozen=True)
class HookFileTarget:
    """Desired state of one file touched by the synchronization."""

    role: TargetRole
    path: Path
    state: TargetState
    current_text: str | None
    current_sha256: str | None
    desired_text: str | None


@dataclass(frozen=True)
class HookPlanEntry:
    """Per-hook decision and the harness projections it yields."""

    projection: HookProjection
    status: HookStatus
    claude_event: str
    script: HookScript | None
    script_path: Path | None
    command: str | None
    opencode_event: str | None
    reports: tuple[str, ...]


@dataclass(frozen=True)
class HookSyncPlan:
    """A deterministic, side-effect-free synchronization plan."""

    home: Path
    entries: tuple[HookPlanEntry, ...]
    removed: tuple[str, ...]
    files: tuple[HookFileTarget, ...]
    manifest_path: Path
    manifest: dict[str, Any]
    """Rows once every file is written; the engine adds its own journal keys."""
    state_files: tuple[tuple[Path, str | None, str], ...]
    manifest_previous: str | None = None
    retained: tuple[str, ...] = ()
    """Keys awaiting a new consent whose previously installed version still runs."""
    absent: tuple[str, ...] = ()
    """Installed keys the Library answer does not mention: left as they are, reported."""
    user_home: Path | None = None
    """Project mode: the home that holds the decisions about the checkout ``home``."""

    @property
    def project(self) -> bool:
        return self.user_home is not None

    @property
    def pending(self) -> tuple[HookFileTarget, ...]:
        return tuple(target for target in self.files if target.state != "current")

    @property
    def locally_modified(self) -> tuple[HookFileTarget, ...]:
        return tuple(target for target in self.files if target.state == "locally_modified")

    @property
    def needs_consent(self) -> tuple[HookPlanEntry, ...]:
        return tuple(entry for entry in self.entries if entry.status == "needs_consent")

    @property
    def is_current(self) -> bool:
        recorded = _load_json(self.manifest_path) or _EMPTY_MANIFEST
        manifest_current = all(recorded.get(key) == self.manifest[key] for key in self.manifest)
        states_current = all(current == desired for _, current, desired in self.state_files)
        settled = is_settled(self.script_files(), load_pending(self.manifest_path), self.home)
        return not self.pending and manifest_current and states_current and settled

    def script_files(self, forced: Collection[Path] = ()) -> list[ManagedFile]:
        """Scripts to write or remove, an edited one only when its source is ``forced``."""
        scripts = [
            replace(target, state="outdated")
            if source_path(self.home, target.path) in forced
            else target
            for target in self.files
            if target.role == "script"
        ]
        return pair_files(self.home, scripts, lambda target: target.desired_text)


@dataclass(frozen=True)
class HookSyncResult:
    written: tuple[Path, ...]
    deleted: tuple[Path, ...]
    backups: tuple[Path, ...]
    manifest_path: Path
    conflicts: tuple[Path, ...] = ()
    """Locally modified targets left untouched (only when ``overwrite`` is False)."""
    retry: tuple[Path, ...] = ()
    """Files in use: the next synchronization finishes them."""
    absent: tuple[str, ...] = ()
    """Installed hooks the Library answer does not mention, left as they are."""


@dataclass(frozen=True)
class ActiveHook:
    """What the harness files of a root actually hold for one managed script."""

    occurrences: tuple[tuple[str, dict[str, Any]], ...]
    """`(event, settings group reduced to the one hook)` referencing the script."""
    script: Path | None
    """The referenced script file, when it exists."""
    plugin_row: dict[str, Any] | None = None


@dataclass(frozen=True)
class HookLocalState:
    """What this machine knows about the hooks of one root (home or checkout)."""

    consents: dict[str, str]
    disabled: set[str]
    approved: dict[str, dict[str, Any]]
    """Per key: `{"version", "title", "content": HookContent JSON}` as consented."""
    rows: dict[str, dict[str, Any]]
    """Manifest rows of what the last synchronization installed."""
    active: dict[str, ActiveHook]
    """Read from the settings, plugin and scripts themselves, consented or not."""
    plugin_altered: str | None = None
    """Text of an OpenCode plugin that is not what Studi'OS generates."""


def read_hook_state(home: Path | str, *, user_home: Path | None = None) -> HookLocalState:
    """``user_home`` as in :func:`plan_hook_sync`."""
    root = Path(home).expanduser().resolve()
    project = user_home is not None
    local = local_state(root, user_home) if user_home is not None else None
    consent_path, disabled_path, approved_path = _state_paths(root, local)
    manifest = _load_manifest(_manifest_path(root, local))
    # OpenCode only loads the plugin of the home, never of a checkout.
    plugin = None if project else _read_text(root.joinpath(*_OPENCODE_PLUGIN_RELATIVE))
    plugin_rows = _plugin_rows(plugin)
    altered = plugin is not None and plugin != render_opencode_plugin(
        (), list(plugin_rows.values())
    )
    return HookLocalState(
        consents=_load_consents(consent_path),
        disabled=_load_disabled(disabled_path),
        approved=_load_approved(approved_path),
        rows={row["stable_key"]: row for row in manifest["hooks"]},
        active=_active_hooks(root, plugin_rows, project),
        plugin_altered=plugin if altered else None,
    )


def _manifest_path(root: Path, local: LocalState | None) -> Path:
    return root.joinpath(*_MANIFEST_RELATIVE) if local is None else local.hooks_manifest


def _state_paths(root: Path, local: LocalState | None) -> tuple[Path, Path, Path]:
    """Where the consents, the refusals and the approved contents of ``root`` are kept."""
    names = (_CONSENT_RELATIVE, _DISABLED_RELATIVE, _APPROVED_RELATIVE)
    if local is not None:
        consent, disabled, approved = (local.shared / name for _, name in names)
    else:
        consent, disabled, approved = (root.joinpath(*parts) for parts in names)
    return consent, disabled, approved


def _plugin_rows(text: str | None) -> dict[str, dict[str, Any]]:
    match = re.search(r"^const HOOKS = (.*?);$", text or "", re.MULTILINE | re.DOTALL)
    if match is None:
        return {}
    try:
        return {str(row["stable_key"]): row for row in json.loads(match.group(1))}
    except (ValueError, KeyError, TypeError):
        return {}


def _active_hooks(
    root: Path, plugin_rows: dict[str, dict[str, Any]], project: bool = False
) -> dict[str, ActiveHook]:
    groups_by_file = []
    for parts in (*([_PROJECT_SETTINGS_RELATIVE] if project else []), _CLAUDE_SETTINGS_RELATIVE):
        settings = _load_json(root.joinpath(*parts))
        hooks = settings.get("hooks") if isinstance(settings, dict) else None
        groups_by_file.append(hooks if isinstance(hooks, dict) else {})
    occurrences: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    scripts: dict[str, Path] = {}

    def referenced(text: str) -> list[str]:
        keys: list[str] = []
        for key, extension in _SCRIPT_REF_RE.findall(text.replace("\\", "/")):
            if not _STABLE_KEY_RE.fullmatch(key):
                continue
            keys.append(key)
            path = root.joinpath(*_CLAUDE_SCRIPTS_RELATIVE, f"{key}.{extension}")
            if path.is_file():
                scripts.setdefault(key, path)
        return keys

    for hooks in groups_by_file:
        # The same entry in both project files runs once: it counts once.
        before = {key: list(found) for key, found in occurrences.items()}
        for event, groups in hooks.items():
            for group in groups if isinstance(groups, list) else ():
                inner = group.get("hooks") if isinstance(group, dict) else None
                for hook in inner if isinstance(inner, list) else ():
                    command = hook.get("command") if isinstance(hook, dict) else None
                    if not isinstance(command, str):
                        continue
                    found = (event, {**group, "hooks": [hook]})
                    for key in dict.fromkeys(referenced(command)):
                        if found not in before.get(key, ()):
                            occurrences.setdefault(key, []).append(found)
    for row in plugin_rows.values():
        argv = row.get("argv")
        if isinstance(argv, list):
            referenced(" ".join(map(str, argv)))
    return {
        key: ActiveHook(tuple(occurrences.get(key, ())), scripts.get(key), plugin_rows.get(key))
        for key in {*occurrences, *plugin_rows}
    }


HookMatch = Literal["match", "missing", "differs"]


def match_approved(
    home: Path | str,
    state: HookLocalState,
    projection: HookProjection,
    *,
    project: bool = False,
) -> HookMatch:
    """Compare what is installed with the approved `projection`: `differs` when
    something else than it would run, `missing` when part of it is gone."""

    root = Path(home).expanduser().resolve()
    key = projection.stable_key
    expected = _plan_entry(
        root, projection, {key: projection.fingerprint}, set(), current_hook_os(), project
    )
    active = state.active.get(key) or ActiveHook((), None)
    altered = state.plugin_altered
    if altered is not None and (expected.opencode_event is not None or key in altered):
        return "differs"
    if expected.script is None or expected.script_path is None:
        return "differs" if active.occurrences or active.plugin_row else "missing"
    wanted = [(expected.claude_event, _claude_group(expected))]
    if len(active.occurrences) > 1 or any(item not in wanted for item in active.occurrences):
        return "differs"
    row = None
    if expected.opencode_event is not None:
        row = _plugin_row(
            key,
            projection.content,
            expected.script.shell,
            expected.script_path,
            expected.opencode_event,
        )
    if active.plugin_row is not None and active.plugin_row != row:
        return "differs"
    # A script that is not even UTF-8 must read as different, not fail the listing.
    path = expected.script_path
    text = path.read_text(encoding="utf-8", errors="replace") if path.is_file() else None
    runs = bool(active.occurrences or active.plugin_row)
    if runs and text is not None and text != _render_script(expected.script):
        return "differs"
    if not active.occurrences or text is None or active.plugin_row != row:
        return "missing"
    return "match"


def hook_fingerprint(content: HookContent) -> str:
    """sha256 of the canonical JSON of a hook content (consent key)."""

    canonical = json.dumps(
        content.model_dump(mode="json"),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hash_text(canonical)


def hook_projection(row: LibraryEffectiveVersion) -> HookProjection:
    """The hook of one Library row; ``HookSyncError`` when its content is unusable."""
    try:
        content = HookContent.model_validate(dict(row.version_row.content))
    except ValidationError as exc:
        raise HookSyncError(
            f"library hook/{row.resource.stable_key} v{row.version} violates studio.library.hook/v1"
        ) from exc
    projection = HookProjection(
        stable_key=row.resource.stable_key,
        version=row.version,
        version_origin=row.version_origin,
        scope=str(row.resource.scope),
        title=row.version_row.title,
        content=content,
        deprecated=str(getattr(row.resource, "status", "active")) == "deprecated",
    )
    _validate_projection(projection)
    return projection


async def fetch_hook_projections(
    api: Any,
    project_id: UUID | None,
    limit: int = 500,
    *,
    invalid: list[str] | None = None,
    reads: LibraryReads | None = None,
) -> tuple[HookProjection, ...]:
    """Fetch effective active hooks, and the deprecated ones marked as such.

    A faulty hook raises, unless ``invalid`` is given: its key goes there and the others
    are returned."""

    rows = await LibraryContextProvider(api, reads).fetch_effective_versions(
        project_id, kind="hook", limit=limit
    )
    projections: list[HookProjection] = []
    for row in rows:
        status = str(getattr(row.resource, "status", "active"))
        if status not in ("active", "deprecated"):
            continue
        try:
            projection = hook_projection(row)
        except HookSyncError as exc:
            if invalid is None:
                raise
            _LOGGER.warning("hook left out: %s", exc)
            invalid.append(row.resource.stable_key)
        else:
            projections.append(projection)
    return tuple(sorted(projections, key=lambda item: item.stable_key))


def current_hook_os() -> HookOs:
    if sys.platform.startswith("win"):
        return HookOs.WINDOWS
    if sys.platform == "darwin":
        return HookOs.MACOS
    return HookOs.LINUX


def select_script(content: HookContent, os_name: HookOs) -> HookScript | None:
    """Exact OS variant first, then `any`; `None` when nothing fits."""

    for wanted in (os_name, HookOs.ANY):
        for script in content.scripts:
            if script.os == wanted:
                return script
    return None


def plan_hook_sync(
    home: Path | str,
    projections: Sequence[HookProjection],
    *,
    consent: Iterable[str] = (),
    disable: Iterable[str] = (),
    os_name: HookOs | None = None,
    user_home: Path | None = None,
) -> HookSyncPlan:
    """Inspect hook targets and local consent without changing the filesystem.

    ``user_home`` makes ``home`` a project checkout: the entries go to
    ``.claude/settings.local.json``, the decisions are read in the home of the user,
    OpenCode is reported as not supported. A hook whose consent is unknown
    here, or that the settings Git follows still call, stays. A script Git follows is
    written only for a hook named in ``consent`` or ``disable``.

    An installed hook goes away when its projection is ``deprecated`` or its key is in
    ``disable``. One that is merely absent (unreadable version, partial answer) stays.
    """

    root = Path(home).expanduser().resolve()
    target_os = os_name or current_hook_os()
    by_key: dict[str, HookProjection] = {}
    deprecated: set[str] = set()
    for projection in sorted(projections, key=lambda item: item.stable_key):
        _validate_projection(projection)
        if projection.stable_key in by_key or projection.stable_key in deprecated:
            raise HookSyncError(f"duplicate hook stable_key: {projection.stable_key!r}")
        if projection.deprecated:
            deprecated.add(projection.stable_key)
        else:
            by_key[projection.stable_key] = projection

    project = user_home is not None
    local = local_state(root, user_home) if user_home is not None else None
    consent_path, disabled_path, approved_path = _state_paths(root, local)
    tracked = tracked_files(root) if project else TrackedFiles()
    consent, disable = tuple(consent), tuple(disable)
    consents = _load_consents(consent_path)
    disabled = _load_disabled(disabled_path)
    for key in consent:
        if key not in by_key:
            raise HookSyncError(f"cannot consent to unknown or inactive hook: {key!r}")
        consents[key] = by_key[key].fingerprint
        disabled.discard(key)
    for key in disable:
        disabled.add(key)
        consents.pop(key, None)

    approved = {k: v for k, v in _load_approved(approved_path).items() if k in consents}
    for key, projection in by_key.items():
        if consents.get(key) == projection.fingerprint:
            approved[key] = {
                "content": projection.content.model_dump(mode="json"),
                "title": projection.title,
                "version": projection.version,
            }

    manifest_path = _manifest_path(root, local)
    manifest_previous = _read_text(manifest_path)
    manifest = _load_manifest(manifest_path)
    previous_rows = {row["stable_key"]: row for row in manifest["hooks"]}

    entries = [
        _plan_entry(root, projection, consents, disabled, target_os, project)
        for projection in by_key.values()
    ]
    installed = [entry for entry in entries if entry.status == "installed"]
    # A changed hook awaiting a new approval keeps running its approved content:
    # its script, command and plugin entry stay until it is approved or disabled.
    retained: list[dict[str, Any]] = []
    retained_keys: set[str] = set()
    for entry in entries:
        key = entry.projection.stable_key
        if entry.status != "needs_consent" or not (project or key in consents):
            continue
        before = _approved_projection(entry.projection, approved.get(key), consents.get(key))
        kept = before and _plan_entry(root, before, consents, disabled, target_os, project)
        if kept and kept.status == "installed":
            installed.append(kept)
        elif key in previous_rows:  # no usable approval record: leave it as it is
            retained.append(previous_rows[key])
        else:
            continue
        retained_keys.add(key)
    installed.sort(key=lambda entry: entry.projection.stable_key)
    if project:  # the settings Git follows still call these: their script stays with them
        deprecated -= _active_hooks(root, {}).keys()
    absent = previous_rows.keys() - by_key.keys() - deprecated - disabled
    retained.extend(previous_rows[key] for key in sorted(absent))
    retained_keys |= absent
    removed = tuple(
        sorted(previous_rows.keys() - {e.projection.stable_key for e in installed} - retained_keys)
    )

    pending = load_pending(manifest_path)
    managed_hashes: dict[Path, set[str]] = {}

    def names(script: Path) -> tuple[Path, ...]:
        """The script is one file with two names, except where Git follows it."""
        if script.relative_to(root).as_posix() in tracked:
            return (script,)
        return (source_path(root, script), script)

    for row in previous_rows.values():
        script_path = _resolve_managed(root, row.get("script"))
        for path in names(script_path) if script_path is not None else ():
            managed_hashes.setdefault(path, set()).add(str(row.get("sha256")))

    def known(path: Path) -> set[str]:
        journal = pending.get(names(path)[0].relative_to(root).as_posix(), frozenset())
        return managed_hashes.get(path, set()) | journal

    files: list[HookFileTarget] = []
    desired_scripts: set[Path] = set()
    for row in retained:
        script_path = _resolve_managed(root, row.get("script"))
        if script_path is not None:
            desired_scripts.update(names(script_path))
    for entry in installed:
        assert entry.script is not None and entry.script_path is not None
        for path in names(entry.script_path):
            desired_scripts.add(path)
            files.append(_plan_file("script", path, _render_script(entry.script), known(path)))
    obsolete = {path: False for path in managed_hashes}
    # Disabling also removes a script that came without a manifest (versioned files).
    obsolete |= {
        path: True
        for key in disable
        if _STABLE_KEY_RE.fullmatch(key)
        for extension in sorted(set(_SHELL_EXTENSIONS.values()))
        for path in names(root.joinpath(*_CLAUDE_SCRIPTS_RELATIVE, f"{key}.{extension}"))
    }
    for path, asked in obsolete.items():
        if path not in desired_scripts and path.is_file():
            files.append(_plan_deletion("script", path, None if asked else known(path)))

    named = set(consent) | set(disable)
    files = [
        replace(target, state="locally_modified")
        if target.state != "current"
        and target.path.stem not in named
        and target.path.relative_to(root).as_posix() in tracked
        else target
        for target in files
    ]

    managed_commands = {
        str(row["command"])
        for key, row in previous_rows.items()
        if row not in retained and isinstance(row.get("command"), str)
    } | {entry.command for entry in installed if entry.command}
    active = _active_hooks(
        root, _plugin_rows(_read_text(root.joinpath(*_OPENCODE_PLUGIN_RELATIVE))), project
    )
    managed_commands |= {
        str(group["hooks"][0]["command"])
        for key in named & active.keys()
        for _, group in active[key].occurrences
    }
    # Nothing is added next to, or on top of, a script or a command edited by hand:
    # that takes an explicit agreement (``consent``).
    edited = {t.path for t in files if t.state == "locally_modified"}
    untouched: set[str] = set()
    for entry in installed:
        key = entry.projection.stable_key
        found = active[key].occurrences if key in active else ()
        if key not in named and (
            any(group["hooks"][0]["command"] not in managed_commands for _, group in found)
            or (not found and entry.script_path in edited)
        ):
            untouched.add(key)
    managed_commands -= {e.command for e in installed if e.projection.stable_key in untouched}
    settings_target = _plan_claude_settings(
        root,
        [e for e in installed if e.projection.stable_key not in untouched],
        managed_commands,
        _PROJECT_SETTINGS_RELATIVE if project else _CLAUDE_SETTINGS_RELATIVE,
    )
    if settings_target is not None:
        if settings_target.state != "current" and SETTINGS_PATH in tracked:
            raise HookSyncError(f"{SETTINGS_PATH} is followed by Git: it is left alone")
        files.append(settings_target)
    if project:
        # Read even without a refusal: an unreadable file may already run a hook. A refusal
        # also stops the entry the repository carries in its own settings.
        refused = {
            str(group["hooks"][0]["command"])
            for key in set(disable) & active.keys()
            for _, group in active[key].occurrences
        }
        versioned = _plan_claude_settings(root, [], refused, _CLAUDE_SETTINGS_RELATIVE)
        if versioned is not None and versioned.state != "current":
            files.append(versioned)

    plugin_path = root.joinpath(*_OPENCODE_PLUGIN_RELATIVE)
    opencode_entries = [
        entry
        for entry in installed
        if entry.opencode_event is not None
        and (entry.projection.stable_key not in untouched or entry.projection.stable_key in active)
    ]
    plugin_hash = manifest.get("opencode_plugin_sha256")
    plugin_text: str | None = None
    kept_plugin = _retained_plugin_rows(retained, plugin_path, plugin_hash)
    if opencode_entries or kept_plugin:
        plugin_text = render_opencode_plugin(opencode_entries, kept_plugin)
        files.append(
            _plan_file(
                "opencode_plugin",
                plugin_path,
                plugin_text,
                {plugin_hash, *pending.get("/".join(_OPENCODE_PLUGIN_RELATIVE), ())},
            )
        )
    elif plugin_path.is_file() and (
        isinstance(plugin_hash, str)
        or any(key in (_read_text(plugin_path) or "") for key in disable)
    ):
        files.append(
            _plan_deletion("opencode_plugin", plugin_path, None if disable else {str(plugin_hash)})
        )

    manifest_payload = _manifest_payload(root, installed, plugin_text, retained)
    state_files = (
        (consent_path, _read_text(consent_path), _render_json(dict(sorted(consents.items())))),
        (disabled_path, _read_text(disabled_path), _render_json(sorted(disabled))),
        (approved_path, _read_text(approved_path), _render_json(approved)),
    )
    return HookSyncPlan(
        home=root,
        entries=tuple(entries),
        removed=removed,
        files=tuple(files),
        manifest_path=manifest_path,
        manifest=manifest_payload,
        manifest_previous=manifest_previous,
        retained=tuple(sorted(retained_keys - absent)),
        absent=tuple(sorted(absent)),
        user_home=user_home,
        state_files=tuple(
            (path, current, desired)
            for path, current, desired in state_files
            if current is not None or desired.strip() not in {"{}", "[]"}
        ),
    )


def diff_hook_plan(plan: HookSyncPlan) -> str:
    """Deterministic unified diffs of every file the plan would change."""

    chunks: list[str] = []
    for target in plan.files:
        if target.state == "current":
            continue
        relative = target.path.relative_to(plan.home).as_posix()
        current_lines = (
            [] if target.current_text is None else target.current_text.splitlines(keepends=True)
        )
        desired_lines = (
            [] if target.desired_text is None else target.desired_text.splitlines(keepends=True)
        )
        chunks.extend(
            difflib.unified_diff(
                current_lines,
                desired_lines,
                fromfile="/dev/null" if target.state == "missing" else relative,
                tofile="/dev/null" if target.state == "obsolete" else relative,
                lineterm="\n",
            )
        )
    return "".join(chunks)


def apply_hook_sync(
    plan: HookSyncPlan, *, overwrite: bool = False, overwrite_paths: Collection[Path] = ()
) -> HookSyncResult:
    """Apply a plan: back up, write atomically, delete obsolete, persist state.

    Locally modified targets are skipped (never overwritten) unless ``overwrite``
    is True or they are named in ``overwrite_paths``; skipped ones are reported in
    ``result.conflicts``.
    """

    forced = {
        source_path(plan.home, target.path)
        for target in plan.locally_modified
        if overwrite or target.path in overwrite_paths
    }
    if plan.user_home is None:
        with projection_lock(plan.home, HookSyncConflictError, HOOKS_LOCK):
            _verify_plan_is_fresh(plan)
            return _write_plan(plan, forced)
    # Shared with the other generated files of every worktree of this repository.
    with projection_lock(local_state(plan.home, plan.user_home).shared, HookSyncConflictError):
        _verify_plan_is_fresh(plan)
        sweep_temporaries(plan.home, [target.path for target in plan.files])
        scripts = [t.path for t in plan.files if t.role == "script" and t.desired_text is not None]
        refresh_exclude(
            plan.home, plan.user_home, [path.relative_to(plan.home).as_posix() for path in scripts]
        )
        try:
            return _write_plan(plan, forced)
        finally:
            refresh_exclude(plan.home, plan.user_home)


def manages_hooks(home: Path) -> bool:
    """This machine approved or installed at least one hook in this root."""
    known = (_CONSENT_RELATIVE, _MANIFEST_RELATIVE)
    return any(home.joinpath(*parts).is_file() for parts in known)


def refresh_approved_hooks(
    home: Path | str, projections: Sequence[HookProjection]
) -> HookSyncResult | None:
    """The unattended pass over the home: repairs, updates and retires what this machine
    already approved. It takes no consent, so it can never grant one.

    ``None`` when there is nothing to do nor to report."""
    root = Path(home).expanduser().resolve()
    if not manages_hooks(root):
        return None
    plan = plan_hook_sync(root, projections)
    if plan.absent:
        _LOGGER.warning("hooks absent from the Library answer, left as is: %s", plan.absent)
    if not plan.is_current:
        return replace(apply_hook_sync(plan), absent=plan.absent)
    if plan.absent:
        return HookSyncResult((), (), (), plan.manifest_path, absent=plan.absent)
    return None


def plan_project_hooks(
    root: Path,
    hooks: ProjectHooks,
    *,
    home: Path,
    consent: Iterable[str] = (),
    disable: Iterable[str] = (),
) -> tuple[HookSyncPlan, tuple[str, ...]]:
    """The hooks of one checkout, and what they need from their owner in plain words.

    A shared hook this machine already runs keeps its key: the project one of the same key
    is not installed next to it, unless it was approved here before."""
    root = root.resolve()
    decided = _load_consents(_state_paths(root, local_state(root, home))[0])
    shared = {
        str(row["stable_key"])
        for row in _load_manifest(home.joinpath(*_MANIFEST_RELATIVE))["hooks"]
        if row.get("scope") != "user"
    } - decided.keys()
    plan = plan_hook_sync(
        root,
        [item for item in hooks.projections if item.deprecated or item.stable_key not in shared],
        consent=consent,
        disable=disable,
        user_home=home,
    )
    notices = list(hooks.notices)
    for item in hooks.projections:
        if item.stable_key in shared and not item.deprecated:
            notices.append(
                f"Protection du projet inactive : « {item.stable_key} » est déjà installée "
                "pour tout le poste."
            )
    waiting = [entry.projection.stable_key for entry in plan.needs_consent]
    if waiting:
        notices.append(f"Protections du projet à approuver : {', '.join(sorted(waiting))}.")
    gone = sorted(set(plan.absent) - shared)
    if gone:
        notices.append(
            f"Protections gardées, car la bibliothèque ne les a pas listées : {', '.join(gone)}."
        )
    unsupported = [e.projection.stable_key for e in plan.entries if e.status == "no_variant"]
    if unsupported:
        notices.append(
            f"Protections sans version pour ce système : {', '.join(sorted(unsupported))}."
        )
    return plan, tuple(notices)


def _write_plan(plan: HookSyncPlan, forced: Collection[Path]) -> HookSyncResult:
    home = plan.home
    scripts = plan.script_files(forced)
    merged = [
        ManagedFile(
            target.path,
            target.desired_text,
            seen=frozenset([target.current_sha256] if target.current_sha256 else ()),
        )
        for target in plan.pending
        if target.role != "script" and (target.state != "locally_modified" or target.path in forced)
    ]
    # What runs always has its script: scripts first, then what calls them; a script
    # is only removed once nothing calls it any more.
    writes = [item for item in (*scripts, *merged) if item.text is not None]
    removals = [item for item in (*merged, *scripts) if item.text is None]
    touched = {path for item in (*writes, *removals) for path in item.paths}

    base = home if plan.user_home is None else plan.user_home.resolve()
    if plan.user_home is not None:
        backup_root = local_state(home, plan.user_home).new_backup()
    else:
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S.%fZ")
        backup_root = home / ".studio-os" / "backups" / "hooks" / stamp
    backups: dict[Path, Path] = {}
    for target in plan.pending:
        if (
            target.path in touched
            and target.current_text is not None
            and (target.role == "claude_settings" or target.state != "outdated")
        ):
            backups[target.path] = backup_root / target.path.relative_to(home)
            write_backup(base, backups[target.path], target.current_text, HookSyncError)

    # The decision first: an interrupted installation is then finished by the next pass.
    for path, current, desired in plan.state_files:
        if current != desired:
            atomic_write(path, desired)

    settings = {target.path for target in plan.files if target.role == "claude_settings"}
    previous = _load_manifest(plan.manifest_path)
    outcome = Outcome(manifest_text=plan.manifest_previous or "")
    unsettled: set[Path] = set()
    for batch in (writes, removals):
        if batch is removals and settings & unsettled:
            unsettled.update(item.source for item in removals)
            break
        held = {*unsettled, *(item.source for item in removals if batch is writes)}
        done = apply_files(
            home,
            plan.manifest_path,
            batch,
            before=outcome.manifest_text or None,
            empty=_EMPTY_MANIFEST,
            final=partial(_settled_manifest, plan, previous, held),
        )
        unsettled |= done.unsettled
        outcome.written += done.written
        outcome.removed += done.removed
        outcome.refused += done.refused
        outcome.retry += done.retry
        outcome.manifest_text = done.manifest_text

    changed = {*outcome.written, *outcome.removed}
    for original, backup in backups.items():
        if original not in changed:
            backup.unlink()
    left = [t.path for t in plan.locally_modified if t.path not in changed]
    return HookSyncResult(
        written=tuple(outcome.written),
        deleted=tuple(outcome.removed),
        backups=tuple(backup for original, backup in backups.items() if original in changed),
        manifest_path=plan.manifest_path,
        conflicts=tuple(dict.fromkeys([*left, *outcome.refused])),
        retry=tuple(outcome.retry),
    )


def _settled_manifest(
    plan: HookSyncPlan, previous: dict[str, Any], held: Collection[Path], failed: Collection[Path]
) -> dict[str, Any]:
    """The planned rows, except what is still recorded for the files left as they were."""
    unsettled = {*held, *failed}
    home = plan.home
    before = {row["stable_key"]: row for row in previous["hooks"]}
    settings_failed = any(t.role == "claude_settings" and t.path in unsettled for t in plan.files)
    edited = {t.path for t in plan.locally_modified}

    def stays(row: dict[str, Any], blocked: Collection[Path]) -> bool:
        script = _resolve_managed(home, row.get("script"))
        return script is not None and (script in blocked or source_path(home, script) in blocked)

    rows = []
    for row in plan.manifest["hooks"]:
        old = before.pop(row["stable_key"], None)
        if old is not None and old.get("script") == row["script"]:
            if stays(row, {*unsettled, *edited}):
                row = row | {k: old.get(k) for k in ("fingerprint", "sha256", "version")}
            if settings_failed:
                row = row | {"command": old.get("command")}
        rows.append(row)
    # A retired hook no longer runs, but its edited script stays known: a visible conflict.
    rows += [row for row in before.values() if settings_failed or stays(row, {*unsettled, *edited})]
    plugin = home.joinpath(*_OPENCODE_PLUGIN_RELATIVE)
    kept = previous if plugin in {*unsettled, *edited} else plan.manifest
    return {
        **plan.manifest,
        "hooks": sorted(rows, key=lambda row: str(row["stable_key"])),
        "opencode_plugin_sha256": kept["opencode_plugin_sha256"],
    }


def _approved_projection(
    projection: HookProjection, record: dict[str, Any] | None, consent: str | None
) -> HookProjection | None:
    """The content approved on this machine, when its record matches the consent."""
    try:
        before = replace(
            projection,
            content=HookContent.model_validate((record or {})["content"]),
            version=int((record or {})["version"]),
        )
    except (KeyError, TypeError, ValueError):
        return None
    return before if before.fingerprint == consent else None


def _retained_plugin_rows(
    retained: Sequence[dict[str, Any]], plugin_path: Path, plugin_hash: object
) -> list[dict[str, Any]]:
    """Plugin entries of the hooks left as they are, read back while it is unmodified."""
    current = _read_text(plugin_path)
    if current is None or hash_text(current) != plugin_hash:
        return []
    rows = _plugin_rows(current)
    return [rows[row["stable_key"]] for row in retained if row["stable_key"] in rows]


def _plugin_row(
    key: str, content: HookContent, shell: HookShell, path: Path, event: str
) -> dict[str, Any]:
    return {
        "argv": [*_SHELL_ARGV[shell], path.as_posix()],
        "blocking": content.mode is HookMode.BLOCKING,
        "event": event,
        "matcher": content.matcher,
        "stable_key": key,
        "timeout_ms": content.timeout_seconds * 1000,
    }


def render_opencode_plugin(
    entries: Sequence[HookPlanEntry], retained: Sequence[dict[str, Any]] = ()
) -> str:
    """Generated OpenCode plugin dispatching hook events to local scripts."""

    hooks = [
        _plugin_row(
            entry.projection.stable_key,
            entry.projection.content,
            entry.script.shell,
            entry.script_path,
            str(entry.opencode_event),
        )
        for entry in entries
        if entry.script is not None and entry.script_path is not None
    ]
    hooks = sorted([*hooks, *retained], key=lambda item: item["stable_key"])
    payload = json.dumps(hooks, ensure_ascii=False, indent=2, sort_keys=True)
    return (
        "// Generated by `studio-client hooks-library sync`. Do not edit: changes are\n"
        "// detected as local drift and never silently overwritten.\n"
        'import { spawnSync } from "node:child_process";\n'
        "\n"
        f"const HOOKS = {payload};\n"
        "\n"
        "function run(hook, payload) {\n"
        "  const result = spawnSync(hook.argv[0], hook.argv.slice(1), {\n"
        "    input: JSON.stringify(payload ?? {}),\n"
        '    encoding: "utf-8",\n'
        "    timeout: hook.timeout_ms,\n"
        "  });\n"
        "  if (hook.blocking && (result.error || result.status !== 0)) {\n"
        "    throw new Error(\n"
        '      `studio hook ${hook.stable_key} blocked: ${(result.stderr || "").trim()}`,\n'
        "    );\n"
        "  }\n"
        "}\n"
        "\n"
        "function matches(hook, tool) {\n"
        '  return !hook.matcher || new RegExp(`^(?:${hook.matcher})$`).test(tool ?? "");\n'
        "}\n"
        "\n"
        "export const StudioHooks = async () => ({\n"
        '  "tool.execute.before": async (input, output) => {\n'
        "    for (const hook of HOOKS) {\n"
        '      if (hook.event === "tool.execute.before" && matches(hook, input.tool)) {\n'
        "        run(hook, { input, args: output.args });\n"
        "      }\n"
        "    }\n"
        "  },\n"
        '  "tool.execute.after": async (input, output) => {\n'
        "    for (const hook of HOOKS) {\n"
        '      if (hook.event === "tool.execute.after" && matches(hook, input.tool)) {\n'
        "        run(hook, { input, output });\n"
        "      }\n"
        "    }\n"
        "  },\n"
        "  event: async ({ event }) => {\n"
        "    for (const hook of HOOKS) {\n"
        "      if (hook.event === event.type) run(hook, { event });\n"
        "    }\n"
        "  },\n"
        "});\n"
    )


def _plan_entry(
    root: Path,
    projection: HookProjection,
    consents: dict[str, str],
    disabled: set[str],
    target_os: HookOs,
    project: bool = False,
) -> HookPlanEntry:
    content = projection.content
    claude_event = CLAUDE_EVENTS[content.event]
    reports: list[str] = ["codex:not_supported"]
    opencode_event = OPENCODE_EVENTS.get(content.event)
    if project:
        # shortcut: no project-level OpenCode plugin yet (it would need a
        # machine-neutral script path); add one when a project needs it.
        reports.append("opencode:project_not_supported")
        opencode_event = None
    elif opencode_event is None:
        reports.append(f"opencode:event_not_expressible:{content.event.value}")
    elif content.mode is HookMode.BLOCKING and content.event not in _OPENCODE_BLOCKING_EVENTS:
        reports.append(f"opencode:blocking_not_expressible:{content.event.value}")
        opencode_event = None
    script = select_script(content, target_os)
    status: HookStatus
    if projection.stable_key in disabled:
        status = "disabled"
    elif consents.get(projection.stable_key) != projection.fingerprint:
        status = "needs_consent"
    elif script is None:
        status = "no_variant"
        reports.append(f"no_variant:{target_os.value}")
    else:
        status = "installed"
    if status != "installed" or script is None:
        return HookPlanEntry(
            projection, status, claude_event, None, None, None, None, tuple(reports)
        )
    script_path = root.joinpath(
        *_CLAUDE_SCRIPTS_RELATIVE,
        f"{projection.stable_key}.{_SHELL_EXTENSIONS[script.shell]}",
    )
    return HookPlanEntry(
        projection=projection,
        status=status,
        claude_event=claude_event,
        script=script,
        script_path=script_path,
        command=_command(
            script.shell,
            f"{_CLAUDE_PROJECT_DIR}/{script_path.relative_to(root).as_posix()}"
            if project
            else script_path.as_posix(),
        ),
        opencode_event=opencode_event,
        reports=tuple(reports),
    )


def _command(shell: HookShell, script_path: str) -> str:
    parts = [*_SHELL_ARGV[shell], script_path]
    return " ".join(part if _SAFE_ARG_RE.fullmatch(part) else f'"{part}"' for part in parts)


def _render_script(script: HookScript) -> str:
    body = script.body.replace("\r\n", "\n").replace("\r", "\n")
    return body if body.endswith("\n") else f"{body}\n"


def _claude_group(entry: HookPlanEntry) -> dict[str, Any]:
    group: dict[str, Any] = {}
    if entry.projection.content.matcher is not None:
        group["matcher"] = entry.projection.content.matcher
    group["hooks"] = [
        {
            "type": "command",
            "command": entry.command,
            "timeout": entry.projection.content.timeout_seconds,
        }
    ]
    return group


def merge_claude_hooks(
    settings: dict[str, Any],
    desired: dict[str, list[dict[str, Any]]],
    managed_commands: set[str],
) -> dict[str, Any]:
    """Replace managed hook groups in a Claude Code settings mapping.

    A hook is managed only if its command is traced in the manifest (or is
    about to be); every other entry is preserved verbatim and in place."""

    merged = copy.deepcopy(settings)
    hooks = merged.get("hooks")
    if hooks is None:
        hooks = {}
    if not isinstance(hooks, dict):
        raise HookSyncError("Claude settings `hooks` is not an object; refusing to merge")
    result: dict[str, Any] = {}
    for event in [*hooks.keys(), *(name for name in sorted(desired) if name not in hooks)]:
        groups = hooks.get(event, [])
        if not isinstance(groups, list):
            raise HookSyncError(f"Claude settings hooks.{event} is not a list; refusing to merge")
        unmanaged: list[Any] = []
        managed_present: list[Any] = []
        stripped = False
        for group in groups:
            inner = group.get("hooks") if isinstance(group, dict) else None
            if not isinstance(inner, list):
                unmanaged.append(group)
                continue
            keep = [
                hook
                for hook in inner
                if not (isinstance(hook, dict) and hook.get("command") in managed_commands)
            ]
            if len(keep) == len(inner):
                unmanaged.append(group)
            elif keep:
                unmanaged.append({**group, "hooks": keep})
                stripped = True
            else:
                managed_present.append(group)
        wanted = desired.get(event, [])
        if not stripped and managed_present == wanted:
            if groups or event in hooks:
                result[event] = groups
            continue
        combined = unmanaged + wanted
        if combined:
            result[event] = combined
    if result or "hooks" in merged:
        merged["hooks"] = result
    return merged


def _plan_claude_settings(
    root: Path,
    installed: Sequence[HookPlanEntry],
    managed_commands: set[str],
    relative: Sequence[str],
) -> HookFileTarget | None:
    path = root.joinpath(*relative)
    current_text = _read_text(path)
    if current_text is None:
        settings: dict[str, Any] = {}
    else:
        try:
            parsed = json.loads(current_text)
        except json.JSONDecodeError as exc:
            raise HookSyncError(f"Claude settings is not valid JSON: {path}") from exc
        if not isinstance(parsed, dict):
            raise HookSyncError(f"Claude settings is not a JSON object: {path}")
        settings = parsed
    desired: dict[str, list[dict[str, Any]]] = {}
    for entry in sorted(installed, key=lambda item: item.projection.stable_key):
        desired.setdefault(entry.claude_event, []).append(_claude_group(entry))
    merged = merge_claude_hooks(settings, desired, managed_commands)
    if merged == settings:
        if current_text is None:
            return None
        return HookFileTarget(
            "claude_settings", path, "current", current_text, hash_text(current_text), current_text
        )
    desired_text = json.dumps(merged, ensure_ascii=False, indent=2) + "\n"
    state: TargetState = "missing" if current_text is None else "outdated"
    return HookFileTarget(
        "claude_settings",
        path,
        state,
        current_text,
        None if current_text is None else hash_text(current_text),
        desired_text,
    )


def _plan_file(
    role: TargetRole,
    path: Path,
    desired: str,
    managed: Collection[object],
) -> HookFileTarget:
    if path.exists() and not path.is_file():
        raise HookSyncError(f"hook target is not a regular file: {path}")
    current = _read_text(path)
    if current is None:
        return HookFileTarget(role, path, "missing", None, None, desired)
    digest = hash_text(current)
    state = observe_state(current, digest, desired, None, (str(item) for item in managed))
    return HookFileTarget(role, path, state, current, digest, desired)


def _plan_deletion(
    role: TargetRole, path: Path, managed: Collection[str] | None = None
) -> HookFileTarget:
    """``managed`` lists the only contents that may go; ``None`` removes any, backed up."""
    current = _read_text(path) or ""
    digest = hash_text(current)
    state: TargetState = "obsolete" if managed is None or digest in managed else "locally_modified"
    return HookFileTarget(role, path, state, current, digest, None)


def _manifest_payload(
    root: Path,
    installed: Sequence[HookPlanEntry],
    plugin_text: str | None,
    retained: Sequence[dict[str, Any]] = (),
) -> dict[str, Any]:
    rows = list(retained)
    for entry in installed:
        assert entry.script is not None and entry.script_path is not None
        rows.append(
            {
                "claude_event": entry.claude_event,
                "command": entry.command,
                "fingerprint": entry.projection.fingerprint,
                "opencode_event": entry.opencode_event,
                "scope": entry.projection.scope,
                "script": entry.script_path.relative_to(root).as_posix(),
                "sha256": hash_text(_render_script(entry.script)),
                "stable_key": entry.projection.stable_key,
                "version": entry.projection.version,
                "version_origin": entry.projection.version_origin,
            }
        )
    return {
        "hooks": sorted(rows, key=lambda row: str(row["stable_key"])),
        "opencode_plugin_sha256": None if plugin_text is None else hash_text(plugin_text),
        "schema_version": _MANIFEST_SCHEMA_VERSION,
    }


def _load_manifest(path: Path) -> dict[str, Any]:
    empty = dict(_EMPTY_MANIFEST)
    payload = _load_json(path)
    if not isinstance(payload, dict) or payload.get("schema_version") != _MANIFEST_SCHEMA_VERSION:
        return empty
    rows = payload.get("hooks")
    if not isinstance(rows, list):
        return empty
    return {
        "hooks": [
            row for row in rows if isinstance(row, dict) and isinstance(row.get("stable_key"), str)
        ],
        "opencode_plugin_sha256": payload.get("opencode_plugin_sha256"),
    }


def _load_consents(path: Path) -> dict[str, str]:
    payload = _load_json(path)
    if not isinstance(payload, dict):
        return {}
    return {
        key: value
        for key, value in payload.items()
        if isinstance(key, str) and isinstance(value, str)
    }


def _load_disabled(path: Path) -> set[str]:
    payload = _load_json(path)
    if not isinstance(payload, list):
        return set()
    return {key for key in payload if isinstance(key, str)}


def _load_approved(path: Path) -> dict[str, dict[str, Any]]:
    payload = _load_json(path)
    if not isinstance(payload, dict):
        return {}
    return {key: value for key, value in payload.items() if isinstance(value, dict)}


def _load_json(path: Path) -> Any:
    text = _read_text(path)
    if text is None:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def _resolve_managed(root: Path, relative: object) -> Path | None:
    """Manifest script paths are only trusted inside the managed scripts dir."""

    if not isinstance(relative, str):
        return None
    candidate = Path(os.path.normpath(root / relative))
    return candidate if candidate.parent == root.joinpath(*_CLAUDE_SCRIPTS_RELATIVE) else None


def _validate_projection(projection: HookProjection) -> None:
    key = projection.stable_key
    if (
        not _STABLE_KEY_RE.fullmatch(key)
        or ".." in key
        or key.endswith(".")
        or key.split(".", 1)[0].upper() in _WINDOWS_RESERVED_NAMES
    ):
        raise HookSyncError(f"unsafe hook stable_key: {key!r}")
    if projection.version <= 0:
        raise HookSyncError(f"invalid hook version for {key!r}: {projection.version}")


def _verify_plan_is_fresh(plan: HookSyncPlan) -> None:
    # A consent or refusal recorded since planning must never be written over.
    recorded = [(path, current) for path, current, _ in plan.state_files]
    for path, current in [*recorded, (plan.manifest_path, plan.manifest_previous)]:
        if _read_text(path) != current:
            raise HookSyncConflictError(f"hook state changed since planning: {path}")
    for target in plan.files:
        current = _read_text(target.path)
        current_hash = None if current is None else hash_text(current)
        if current_hash != target.current_sha256:
            raise HookSyncConflictError(f"hook target changed since planning: {target.path}")


def _read_text(path: Path) -> str | None:
    if not path.is_file():
        return None
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise HookSyncError(f"hook target is not valid UTF-8: {path}") from exc


def _render_json(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
