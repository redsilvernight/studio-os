"""Project effective Studio Library skills into global harness directories."""

from __future__ import annotations

import difflib
import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from studio_contracts.library import skill_file_path_error

from studio_client.context.library import LibraryContextItem, LibraryContextProvider
from studio_client.drift import SyncState, carries_library_provenance, classify_state, hash_text
from studio_client.linked_files import (
    Change,
    ManagedFile,
    apply_files,
    is_settled,
    load_pending,
    observe_state,
    pair_files,
    projection_lock,
    read_local_file,
    redirected,
    source_path,
    write_backup,
)
from studio_client.projection_backups import (
    ProjectionBackup,
    commit_projection_backup,
    prepare_projection_backup,
    settle_projection_backup,
)

_STABLE_KEY_RE = re.compile(r"\A[a-z0-9][a-z0-9._-]{0,199}\Z")
_MANIFEST_SCHEMA_VERSION = 1
OPENCODE_SECTION_HEADING = "## Spécificités OpenCode"
_OPENCODE_SKILLS_DIR = (".config", "opencode", "skills")
_WINDOWS_RESERVED_NAMES = {
    "AUX",
    "CON",
    "NUL",
    "PRN",
    *(f"COM{index}" for index in range(1, 10)),
    *(f"LPT{index}" for index in range(1, 10)),
}
GLOBAL_PROJECTION_SCOPES = frozenset({"platform", "studio", "user"})


class SkillSyncError(RuntimeError):
    """Base error for invalid or unsafe skill synchronization."""


class SkillSyncConflictError(SkillSyncError):
    """Raised when a synchronization would overwrite local content."""


class SkillSyncBusyError(SkillSyncError):
    """Another synchronization is writing the same home; try again later."""


@dataclass(frozen=True)
class SkillTargetPlan:
    """Desired state of one harness copy of a skill."""

    harness: Literal["agents", "claude", "opencode"]
    path: Path
    state: SyncState
    current_text: str | None
    current_sha256: str | None
    desired_text: str | None = None
    rel: str | None = None
    """Path relative to the skill directory for an auxiliary file (None = SKILL.md)."""
    managed: bool = True
    """False when nothing proves Studio OS owns the existing file (no manifest
    hash, no Library provenance marker): a same-key file of the user."""
    raw: bytes | None = None
    """Original bytes of an existing file that is not UTF-8 text (`current_text` is None)."""


@dataclass(frozen=True)
class SkillPlanEntry:
    """Rendered skill and the harness destinations that consume it.

    ``targets`` keeps the two historical destinations; ``opencode`` is only set
    when the plan was built with ``include_opencode=True``."""

    projection: LibraryContextItem
    rendered: str
    sha256: str
    targets: tuple[SkillTargetPlan, SkillTargetPlan]
    opencode: SkillTargetPlan | None = None
    aux: tuple[SkillTargetPlan, ...] = ()
    """Auxiliary files of a multi-file skill, one per harness copy."""
    aux_hashes: tuple[tuple[str, str], ...] = ()
    """(relative path, sha256) of every auxiliary file, recorded in the manifest."""

    @property
    def all_targets(self) -> tuple[SkillTargetPlan, ...]:
        if self.opencode is None:
            return self.targets
        return (*self.targets, self.opencode)

    @property
    def all_files(self) -> tuple[SkillTargetPlan, ...]:
        return (*self.all_targets, *self.aux)


@dataclass(frozen=True)
class SkillSyncPlan:
    """A deterministic, side-effect-free synchronization plan."""

    home: Path
    entries: tuple[SkillPlanEntry, ...]
    manifest_path: Path
    manifest_text: str
    retired: tuple[SkillTargetPlan, ...] = ()
    """Managed copies no longer wanted: removed on apply, unless ``locally_modified``."""
    manifest_before: str | None = None

    def files(self, *, overwrite: bool = False) -> list[ManagedFile]:
        """The files a pass may write; a pair holding a local edit is left out."""
        desired: list[tuple[SkillTargetPlan, str]] = []
        for entry in self.entries:
            # A same-key skill Studio OS never wrote: not even its auxiliary files.
            foreign = not overwrite and any(
                target.state == "locally_modified" and not target.managed
                for target in entry.targets
            )
            desired.extend(
                (target, _desired_text(entry, target))
                for target in entry.all_files
                if not foreign or target.harness == "opencode"
            )
        texts = {target.path: text for target, text in desired}
        return pair_files(
            self.home,
            [target for target, _ in desired],
            lambda target: texts[target.path],
            overwrite=overwrite,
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
    def current(self) -> tuple[SkillTargetPlan, ...]:
        return self._targets_with_state("current")

    @property
    def missing(self) -> tuple[SkillTargetPlan, ...]:
        return self._targets_with_state("missing")

    @property
    def drifted(self) -> tuple[SkillTargetPlan, ...]:
        return tuple(
            target
            for entry in self.entries
            for target in entry.all_files
            if target.state in {"outdated", "locally_modified"}
        )

    @property
    def outdated(self) -> tuple[SkillTargetPlan, ...]:
        return self._targets_with_state("outdated")

    @property
    def locally_modified(self) -> tuple[SkillTargetPlan, ...]:
        return (*self._targets_with_state("locally_modified"), *self.retired_conflicts)

    @property
    def retired_conflicts(self) -> tuple[SkillTargetPlan, ...]:
        """Edited copies of what the Library retired: never removed, even on overwrite."""
        return tuple(target for target in self.retired if target.state == "locally_modified")

    @property
    def unmanaged(self) -> tuple[SkillTargetPlan, ...]:
        """Same-key files Studio OS never wrote, kept out of every write."""
        return tuple(
            target
            for entry in self.entries
            for target in entry.all_files
            if not target.managed and target.state != "current"
        )

    def _targets_with_state(self, state: SyncState) -> tuple[SkillTargetPlan, ...]:
        return tuple(
            target for entry in self.entries for target in entry.all_files if target.state == state
        )


@dataclass(frozen=True)
class SkillSyncResult:
    """Files written and backups created by an applied plan."""

    written: tuple[Path, ...]
    backups: tuple[Path, ...]
    manifest_path: Path
    removed: tuple[Path, ...] = ()
    conflicts: tuple[Path, ...] = ()
    """Locally modified targets left untouched (only when ``overwrite`` is False), and
    files refused because a parent folder is a symlink or a junction."""
    retry: tuple[Path, ...] = ()
    """Files in use, left for the next pass."""


async def fetch_skill_projections(
    api: Any,
    project_id: UUID | None,
    limit: int = 500,
) -> tuple[LibraryContextItem, ...]:
    """Fetch effective skills visible to the caller for global projection.

    Deprecated rows are kept so ``plan_skill_sync`` can retire their managed copies."""

    result = await LibraryContextProvider(api).fetch(
        project_id,
        limit=limit,
        kinds=("skill",),
    )
    return tuple(
        sorted(
            (item for item in result.items if item.scope in GLOBAL_PROJECTION_SCOPES),
            key=lambda item: item.stable_key,
        )
    )


def check_skill(projection: LibraryContextItem) -> None:
    """Raise ``SkillSyncError`` when this skill cannot be written safely."""
    _validate_projection(projection)
    _validate_files(projection.files)


def render_skill(projection: LibraryContextItem, *, allow_project: bool = False) -> str:
    """Render a Library skill as a harness-compatible ``SKILL.md``."""

    _validate_projection(projection, allow_project=allow_project)
    description = " ".join((projection.description or "").split())
    if not description:
        description = " ".join(projection.title.split())
    body = projection.text.replace("\r\n", "\n").replace("\r", "\n").strip()
    flag = "disable-model-invocation: true\n" if projection.disable_model_invocation else ""
    provenance = (
        "<!-- studio-os-library: "
        f"stable_key={projection.stable_key}; version={projection.version}; "
        f"version_origin={projection.version_origin}; scope={projection.scope} -->"
    )
    rendered = (
        "---\n"
        f"name: {json.dumps(projection.stable_key, ensure_ascii=False)}\n"
        f"description: {json.dumps(description, ensure_ascii=False)}\n"
        f"{flag}"
        "---\n\n"
        f"{provenance}\n"
    )
    if body:
        rendered += f"\n{body}\n"
    return rendered


def plan_skill_sync(
    home: Path | str,
    projections: Sequence[LibraryContextItem],
    *,
    include_opencode: bool = False,
    allow_project: bool = False,
) -> SkillSyncPlan:
    """Inspect global skill targets without changing the filesystem.

    Deprecated projections are never projected; their managed copies are listed in
    ``retired`` and removed on apply, unless edited locally: those are conflicts."""

    root = Path(home).expanduser().resolve()
    manifest_path = root / ".studio-os" / "library-skills-manifest.json"
    manifest_before = manifest_path.read_text(encoding="utf-8") if manifest_path.is_file() else None
    managed_hashes = _load_managed_hashes(manifest_path)
    opencode_hashes = _load_managed_hashes(manifest_path, target="opencode")
    managed_files = _load_managed_files(manifest_path)
    pending = load_pending(manifest_path)
    entries: list[SkillPlanEntry] = []
    retired: list[SkillTargetPlan] = []
    seen: set[str] = set()
    for projection in sorted(projections, key=lambda item: item.stable_key):
        _validate_projection(projection, allow_project=allow_project)
        if projection.stable_key in seen:
            raise SkillSyncError(f"duplicate skill stable_key: {projection.stable_key!r}")
        seen.add(projection.stable_key)
        rendered = render_skill(projection, allow_project=allow_project)
        _validate_files(projection.files)
        previous_files = managed_files.get(projection.stable_key, {})
        if projection.deprecated:
            retired.extend(
                _plan_removed_files(
                    root,
                    projection.stable_key,
                    previous_files,
                    frozenset(),
                    pending,
                    include_opencode=include_opencode,
                )
            )
            retired.extend(
                _plan_retired_targets(
                    root,
                    projection.stable_key,
                    rendered,
                    managed_hashes.get(projection.stable_key),
                    opencode_hashes.get(projection.stable_key) if include_opencode else None,
                    pending,
                    include_opencode=include_opencode,
                )
            )
            continue
        desired_hash = _sha256(rendered)
        targets = (
            _plan_target(
                root,
                projection.stable_key,
                "agents",
                rendered,
                managed_hashes.get(projection.stable_key),
                pending,
            ),
            _plan_target(
                root,
                projection.stable_key,
                "claude",
                rendered,
                managed_hashes.get(projection.stable_key),
                pending,
            ),
        )
        opencode = (
            _plan_opencode_target(
                root,
                projection.stable_key,
                rendered,
                opencode_hashes.get(projection.stable_key),
                pending,
            )
            if include_opencode
            else None
        )
        aux = _plan_aux_targets(
            root,
            projection.stable_key,
            projection.files,
            previous_files,
            pending,
            include_opencode=include_opencode,
        )
        retired.extend(
            _plan_removed_files(
                root,
                projection.stable_key,
                previous_files,
                frozenset(path for path, _ in projection.files),
                pending,
                include_opencode=include_opencode,
            )
        )
        entries.append(
            SkillPlanEntry(
                projection=projection,
                rendered=rendered,
                sha256=desired_hash,
                targets=targets,
                opencode=opencode,
                aux=aux,
                aux_hashes=tuple((path, _sha256(text)) for path, text in projection.files),
            )
        )

    previous = _previous_rows(manifest_before)
    manifest: dict[str, Any] = {
        "schema_version": _MANIFEST_SCHEMA_VERSION,
        "skills": [
            {
                "scope": entry.projection.scope,
                "sha256": entry.sha256,
                "stable_key": entry.projection.stable_key,
                **_opencode_hash(entry, previous),
                **({"files": dict(entry.aux_hashes)} if entry.aux_hashes else {}),
                "version": entry.projection.version,
                "version_origin": entry.projection.version_origin,
            }
            for entry in entries
        ]
        # Not in the answer is not retired: its files stay, so does their record.
        + [row for key, row in previous.items() if key not in seen],
    }
    manifest["skills"].sort(key=lambda row: row["stable_key"])
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    return SkillSyncPlan(
        home=root,
        entries=tuple(entries),
        manifest_path=manifest_path,
        manifest_text=manifest_text,
        retired=tuple(retired),
        manifest_before=manifest_before,
    )


def plan_skill_uninstall(
    home: Path | str,
    stable_keys: Sequence[str],
    *,
    include_opencode: bool = True,
) -> SkillSyncPlan:
    """Plan the local removal of managed skills (SKILL.md and auxiliary files).

    Only unmodified copies recorded in the manifest are removed; modified, unmanaged
    or unlisted files stay. The manifest rows of the removed keys are dropped.
    Library data is untouched: this is local uninstall, not deprecation."""

    root = Path(home).expanduser().resolve()
    manifest_path = root / ".studio-os" / "library-skills-manifest.json"
    before = manifest_path.read_text(encoding="utf-8") if manifest_path.is_file() else None
    payload: dict[str, Any] = (
        json.loads(before) if before else {"schema_version": _MANIFEST_SCHEMA_VERSION}
    )
    rows = [r for r in payload.get("skills", []) if isinstance(r, dict)]
    managed = {r["stable_key"]: r for r in rows if isinstance(r.get("stable_key"), str)}
    managed_hashes = _load_managed_hashes(manifest_path)
    opencode_hashes = _load_managed_hashes(manifest_path, target="opencode")
    managed_files = _load_managed_files(manifest_path)
    pending = load_pending(manifest_path)
    retired: list[SkillTargetPlan] = []
    for key in stable_keys:
        if key not in managed:
            raise SkillSyncError(f"skill {key!r} is not managed in this home")
        retired.extend(
            _plan_retired_targets(
                root,
                key,
                None,
                managed_hashes.get(key),
                opencode_hashes.get(key),
                pending,
                include_opencode=include_opencode,
            )
        )
        retired.extend(
            _plan_removed_files(
                root,
                key,
                managed_files.get(key, {}),
                frozenset(),
                pending,
                include_opencode=include_opencode,
            )
        )
    payload["skills"] = [r for r in rows if r["stable_key"] not in set(stable_keys)]
    return SkillSyncPlan(
        home=root,
        entries=(),
        manifest_path=manifest_path,
        manifest_text=json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        retired=tuple(target for target in retired if target.state != "locally_modified"),
        manifest_before=before,
    )


def diff_skill_plan(plan: SkillSyncPlan) -> str:
    """Return deterministic unified diffs for missing and drifted targets."""

    chunks: list[str] = []
    for entry in plan.entries:
        seen: set[tuple[str | None, str]] = set()
        for target in entry.all_files:
            if target.state == "current":
                continue
            desired = _desired_text(entry, target)
            relative = target.path.relative_to(plan.home).as_posix()
            if target.current_text is not None:
                if (target.current_text, desired) in seen:
                    chunks.append(f"Same change in {relative}\n")
                    continue
                seen.add((target.current_text, desired))
            chunks.append(file_diff(relative, target.current_text, desired, target.raw))
    return "".join(chunks)


def file_diff(relative: str, current: str | None, desired: str, raw: bytes | None) -> str:
    """Unified diff of one target; an existing non-UTF-8 file is named, never decoded."""
    if raw is not None:
        return f"Binary files {relative} and {relative} differ\n"
    lines = difflib.unified_diff(
        [] if current is None else current.splitlines(keepends=True),
        desired.splitlines(keepends=True),
        fromfile="/dev/null" if current is None else relative,
        tofile=relative,
    )
    return "".join(line if line.endswith("\n") else f"{line}\n" for line in lines)


def apply_skill_sync(
    plan: SkillSyncPlan,
    *,
    overwrite: bool = False,
    selected_keys: set[str] | None = None,
    journal_sink: list[ProjectionBackup] | None = None,
    changes: list[Change] | None = None,
) -> SkillSyncResult:
    """Apply a plan atomically per file, backing up authorized overwrites.

    ``changes`` receives what was really replaced, even when this call raises."""

    with projection_lock(plan.home, SkillSyncBusyError):
        return _apply_skill_sync(plan, overwrite, selected_keys, journal_sink, changes)


def _apply_skill_sync(
    plan: SkillSyncPlan,
    overwrite: bool,
    selected_keys: set[str] | None,
    journal_sink: list[ProjectionBackup] | None,
    changes: list[Change] | None,
) -> SkillSyncResult:
    if selected_keys is not None:
        known = {entry.projection.stable_key for entry in plan.entries}
        if selected_keys - known:
            raise SkillSyncError("unknown skill selection")
        if not selected_keys:
            return SkillSyncResult(
                written=(), backups=(), manifest_path=plan.manifest_path, removed=()
            )
        manifest = json.loads(plan.manifest_text)
        previous_text = (
            plan.manifest_path.read_text(encoding="utf-8") if plan.manifest_path.is_file() else None
        )
        previous = json.loads(previous_text) if previous_text is not None else {}
        if not isinstance(previous, dict) or not isinstance(previous.get("skills", []), list):
            raise SkillSyncError("invalid existing skill manifest")
        manifest["skills"] = [
            row
            for row in previous.get("skills", [])
            if isinstance(row, dict) and row.get("stable_key") not in selected_keys
        ] + [row for row in manifest["skills"] if row["stable_key"] in selected_keys]
        manifest["skills"].sort(key=lambda row: row["stable_key"])
        plan = replace(
            plan,
            entries=tuple(
                entry for entry in plan.entries if entry.projection.stable_key in selected_keys
            ),
            retired=(),
            manifest_before=previous_text,
            manifest_text=json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        )
    conflicts = tuple(target for target in plan.locally_modified)
    skipped = plan.retired_conflicts if overwrite else conflicts
    files = [
        *plan.files(overwrite=overwrite),
        *plan.removals(),
    ]
    _verify_plan_is_fresh(plan)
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
    _verify_plan_is_fresh(plan)

    backup_root: Path | None = None
    backups: list[Path] = []
    if conflicts and overwrite:
        timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S.%fZ")
        backup_root = plan.home / ".studio-os" / "backups" / "skills" / timestamp
        for entry in plan.entries:
            for target in entry.all_files:
                if target.state != "locally_modified":
                    continue
                original = target.current_text if target.raw is None else target.raw
                if original is None:
                    continue
                backup_path = _backup_path(
                    backup_root,
                    entry.projection.stable_key,
                    target.harness,
                    target.rel,
                )
                write_backup(plan.home, backup_path, original, SkillSyncError)
                backups.append(backup_path)

    sources = frozenset(item.source for item in files)
    outcome = apply_files(
        plan.home,
        plan.manifest_path,
        files,
        before=plan.manifest_before,
        empty={"schema_version": _MANIFEST_SCHEMA_VERSION, "skills": []},
        final=lambda unsettled: _final_manifest(plan, sources - unsettled),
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


def _previous_rows(manifest: str | None) -> dict[str, dict[str, Any]]:
    try:
        payload = json.loads(manifest) if manifest is not None else {}
    except json.JSONDecodeError:
        return {}
    rows = payload.get("skills") if isinstance(payload, dict) else None
    return {
        row["stable_key"]: row
        for row in (rows if isinstance(rows, list) else [])
        if isinstance(row, dict) and isinstance(row.get("stable_key"), str)
    }


def _opencode_hash(entry: SkillPlanEntry, previous: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """The OpenCode copy keeps its own record when this pass does not handle it."""
    if entry.opencode is not None:
        return {"target_sha256": {"opencode": entry.sha256}}
    row = previous.get(entry.projection.stable_key, {})
    return {"target_sha256": row["target_sha256"]} if "target_sha256" in row else {}


def _final_manifest(plan: SkillSyncPlan, settled: frozenset[Path]) -> dict[str, Any]:
    """The planned manifest, keeping the previous record of each file left untouched."""
    payload: dict[str, Any] = json.loads(plan.manifest_text)
    previous = _previous_rows(plan.manifest_before)
    entries = {entry.projection.stable_key: entry for entry in plan.entries}
    left = [
        t
        for t in plan.retired
        if t.state == "locally_modified" or not {t.path, source_path(plan.home, t.path)} & settled
    ]
    rows: list[dict[str, Any]] = []
    for row in payload["skills"]:
        key = row["stable_key"]
        if (entry := entries.get(key)) is None:
            rows.append(row)
            continue
        before = previous.get(key)
        if entry.targets[0].path not in settled:
            if before is None:
                continue
            row = {**row, **{k: before[k] for k in ("sha256", "version") if k in before}}
        old_files = (before or {}).get("files")
        files = dict(old_files) if isinstance(old_files, dict) else {}
        kept = {
            target.rel: files[target.rel]
            for target in left
            if target.rel in files and _skill_key(plan.home, target.path) == key
        }
        for target in entry.aux:
            if target.harness != "agents" or target.rel is None:
                continue
            if target.path in settled:
                kept[target.rel] = row["files"][target.rel]
            elif target.rel in files:
                kept[target.rel] = files[target.rel]
        row = {k: v for k, v in row.items() if k != "files"} | ({"files": kept} if kept else {})
        if entry.opencode is not None and entry.opencode.path not in settled:
            row.pop("target_sha256", None)
            if before is not None and "target_sha256" in before:
                row["target_sha256"] = before["target_sha256"]
        rows.append(row)
    listed = {row["stable_key"] for row in payload["skills"]}
    for target in left:
        key = _skill_key(plan.home, target.path)
        if key not in listed and key in previous:
            rows.append(previous[key])
            listed.add(key)
    payload["skills"] = sorted(rows, key=lambda row: str(row["stable_key"]))
    return payload


def _skill_key(home: Path, path: Path) -> str:
    parts = path.relative_to(home).parts
    return parts[parts.index("skills") + 1]


def _validate_projection(projection: LibraryContextItem, *, allow_project: bool = False) -> None:
    key = projection.stable_key
    windows_stem = key.split(".", 1)[0].upper()
    if (
        not _STABLE_KEY_RE.fullmatch(key)
        or key in {".", ".."}
        or ".." in key
        or key.endswith(".")
        or windows_stem in _WINDOWS_RESERVED_NAMES
    ):
        raise SkillSyncError(f"unsafe skill stable_key: {key!r}")
    if projection.library_kind != "skill":
        raise SkillSyncError(f"expected a skill projection, got {projection.library_kind!r}")
    if projection.scope not in GLOBAL_PROJECTION_SCOPES and not (
        allow_project and projection.scope == "project"
    ):
        raise SkillSyncError(
            f"refusing to project non-global skill {key!r} with scope {projection.scope!r}"
        )
    if projection.version <= 0:
        raise SkillSyncError(f"invalid skill version for {key!r}: {projection.version}")


def _desired_text(entry: SkillPlanEntry, target: SkillTargetPlan) -> str:
    return entry.rendered if target.desired_text is None else target.desired_text


def split_opencode_section(text: str) -> tuple[str, str | None]:
    """Split a SKILL.md into its canonical part and its OpenCode addendum."""

    lines = text.splitlines(keepends=True)
    for index, line in enumerate(lines):
        if line.rstrip("\r\n") == OPENCODE_SECTION_HEADING:
            base = "".join(lines[:index]).rstrip("\n") + "\n"
            return base, "".join(lines[index:]).rstrip("\n") + "\n"
    return text, None


def render_opencode_skill(canonical: str, addendum: str | None) -> str:
    """Canonical skill followed by the OpenCode addendum, deterministically."""

    base, _ = split_opencode_section(canonical)
    if addendum is None:
        return base
    return f"{base.rstrip(chr(10))}\n\n{addendum.rstrip(chr(10))}\n"


def _plan_opencode_target(
    home: Path,
    stable_key: str,
    rendered: str,
    managed_hash: str | None,
    pending: Mapping[str, frozenset[str]],
) -> SkillTargetPlan:
    path = home.joinpath(*_OPENCODE_SKILLS_DIR, stable_key, "SKILL.md")
    if not path.exists():
        return SkillTargetPlan("opencode", path, "missing", None, None, rendered)
    if not path.is_file():
        raise SkillSyncError(f"skill target is not a regular file: {path}")
    current, raw, current_hash = read_local_file(path)
    if current is None:
        return SkillTargetPlan(
            "opencode",
            path,
            "locally_modified",
            None,
            current_hash,
            rendered,
            managed=_is_managed(None, managed_hash),
            raw=raw,
        )
    current_base, addendum = split_opencode_section(current)
    desired = render_opencode_skill(rendered, addendum)
    state = classify_state(current_base, rendered, managed_hash)
    if state == "locally_modified" and current_hash in _pending_for(home, path, pending):
        state = "outdated"
    if state == "current" and current != desired:
        state = "outdated"
    return SkillTargetPlan(
        "opencode",
        path,
        state,
        current,
        current_hash,
        desired,
        managed=_is_managed(current, managed_hash),
    )


def _plan_target(
    home: Path,
    stable_key: str,
    harness: Literal["agents", "claude"],
    rendered: str,
    managed_hash: str | None,
    pending: Mapping[str, frozenset[str]],
) -> SkillTargetPlan:
    path = home / f".{harness}" / "skills" / stable_key / "SKILL.md"
    return _plan_file(home, harness, path, rendered, managed_hash, pending)


def _plan_file(
    home: Path,
    harness: Literal["agents", "claude", "opencode"],
    path: Path,
    rendered: str,
    managed_hash: str | None,
    pending: Mapping[str, frozenset[str]],
    rel: str | None = None,
) -> SkillTargetPlan:
    """One file of a skill; ``rel`` names an auxiliary file, else it is SKILL.md."""
    desired = None if rel is None else rendered
    through = redirected(home, path) is not None
    if not path.exists():
        state: SyncState = "locally_modified" if through else "missing"
        return SkillTargetPlan(harness, path, state, None, None, desired, rel, managed=not through)
    if not path.is_file():
        raise SkillSyncError(f"skill target is not a regular file: {path}")
    current, raw, current_hash = read_local_file(path)
    known = _pending_for(home, path, pending)
    return SkillTargetPlan(
        harness,
        path,
        "locally_modified"
        if through
        else observe_state(current, current_hash, rendered, managed_hash, known),
        current,
        current_hash,
        desired,
        rel,
        managed=not through and (current_hash in known or _is_managed(current, managed_hash)),
        raw=raw,
    )


def _pending_for(home: Path, path: Path, pending: Mapping[str, frozenset[str]]) -> frozenset[str]:
    return pending.get(source_path(home, path).relative_to(home).as_posix(), frozenset())


def _plan_retired_targets(
    home: Path,
    stable_key: str,
    rendered: str | None,
    managed_hash: str | None,
    opencode_hash: str | None,
    pending: Mapping[str, frozenset[str]],
    *,
    include_opencode: bool,
) -> list[SkillTargetPlan]:
    """Managed copies of a deprecated skill, ``locally_modified`` when edited here."""

    paths: list[tuple[Literal["agents", "claude", "opencode"], Path, str | None]] = [
        ("agents", home / ".agents" / "skills" / stable_key / "SKILL.md", managed_hash),
        ("claude", home / ".claude" / "skills" / stable_key / "SKILL.md", managed_hash),
    ]
    if include_opencode:
        paths.append(
            (
                "opencode",
                home.joinpath(*_OPENCODE_SKILLS_DIR, stable_key, "SKILL.md"),
                opencode_hash,
            )
        )
    retired: list[SkillTargetPlan] = []
    for harness, path, digest in paths:
        if not path.is_file() or redirected(home, path) is not None:
            continue
        current, raw, current_hash = read_local_file(path)
        section = harness == "opencode" and split_opencode_section(current or "")[1] is not None
        known = {digest, *_pending_for(home, path, pending)}
        if not section and (current_hash in known or (current is not None and current == rendered)):
            state: SyncState = "outdated"
        elif digest is not None:
            state = "locally_modified"
        else:
            continue
        retired.append(SkillTargetPlan(harness, path, state, current, current_hash, raw=raw))
    return retired


def _load_managed_hashes(manifest_path: Path, target: str | None = None) -> dict[str, str]:
    if not manifest_path.is_file():
        return {}
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    if not isinstance(payload, dict) or payload.get("schema_version") != _MANIFEST_SCHEMA_VERSION:
        return {}
    rows = payload.get("skills")
    if not isinstance(rows, list):
        return {}
    hashes: dict[str, str] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        stable_key = row.get("stable_key")
        digest = row.get("sha256")
        per_target = row.get("target_sha256")
        if target is not None and isinstance(per_target, dict):
            digest = per_target.get(target, digest)
        if isinstance(stable_key, str) and isinstance(digest, str):
            hashes[stable_key] = digest
    return hashes


def _verify_plan_is_fresh(plan: SkillSyncPlan) -> None:
    if plan.manifest_path.exists() and not plan.manifest_path.is_file():
        raise SkillSyncConflictError("skill manifest changed since planning")
    manifest = (
        plan.manifest_path.read_text(encoding="utf-8") if plan.manifest_path.is_file() else None
    )
    if manifest != plan.manifest_before:
        raise SkillSyncConflictError("skill manifest changed since planning")
    targets = [target for entry in plan.entries for target in entry.all_files]
    for target in [*targets, *plan.retired]:
        if target.path.exists():
            if not target.path.is_file():
                raise SkillSyncConflictError(f"skill target changed since planning: {target.path}")
            current_hash = read_local_file(target.path)[2]
        else:
            current_hash = None
        if current_hash != target.current_sha256:
            raise SkillSyncConflictError(f"skill target changed since planning: {target.path}")


def _backup_path(
    backup_root: Path,
    stable_key: str,
    harness: Literal["agents", "claude", "opencode"],
    rel: str | None = None,
) -> Path:
    key_root = backup_root / stable_key
    name = rel or "SKILL.md"
    if harness == "agents":
        return key_root / name
    return key_root / harness / name


def _validate_files(files: Sequence[tuple[str, str]]) -> None:
    for path, _ in files:
        error = skill_file_path_error(path)
        if error:
            raise SkillSyncError(f"unsafe auxiliary skill file {path!r}: {error}")


def _skill_dirs(
    home: Path, stable_key: str, *, include_opencode: bool
) -> tuple[tuple[Literal["agents", "claude", "opencode"], Path], ...]:
    dirs: list[tuple[Literal["agents", "claude", "opencode"], Path]] = [
        ("agents", home / ".agents" / "skills" / stable_key),
        ("claude", home / ".claude" / "skills" / stable_key),
    ]
    if include_opencode:
        dirs.append(("opencode", home.joinpath(*_OPENCODE_SKILLS_DIR, stable_key)))
    return tuple(dirs)


def _plan_aux_targets(
    home: Path,
    stable_key: str,
    files: Sequence[tuple[str, str]],
    managed: dict[str, str],
    pending: Mapping[str, frozenset[str]],
    *,
    include_opencode: bool,
) -> tuple[SkillTargetPlan, ...]:
    targets: list[SkillTargetPlan] = []
    for harness, base in _skill_dirs(home, stable_key, include_opencode=include_opencode):
        for rel, text in files:
            path = base.joinpath(*rel.split("/"))
            targets.append(_plan_file(home, harness, path, text, managed.get(rel), pending, rel))
    return tuple(targets)


def _is_managed(current: str | None, managed_hash: str | None) -> bool:
    if managed_hash is not None:
        return True
    return current is not None and carries_library_provenance(current)


def _plan_removed_files(
    home: Path,
    stable_key: str,
    managed: dict[str, str],
    keep: frozenset[str],
    pending: Mapping[str, frozenset[str]],
    *,
    include_opencode: bool,
) -> list[SkillTargetPlan]:
    """Managed auxiliary files no longer wanted, ``locally_modified`` when edited here."""

    removed: list[SkillTargetPlan] = []
    for harness, base in _skill_dirs(home, stable_key, include_opencode=include_opencode):
        for rel, digest in sorted(managed.items()):
            if rel in keep or skill_file_path_error(rel):
                continue
            path = base.joinpath(*rel.split("/"))
            if not path.is_file() or redirected(home, path) is not None:
                continue
            current, raw, current_hash = read_local_file(path)
            ours = current_hash in {digest, *_pending_for(home, path, pending)}
            state: SyncState = "outdated" if ours else "locally_modified"
            removed.append(
                SkillTargetPlan(harness, path, state, current, current_hash, None, rel, raw=raw)
            )
    return removed


def _load_managed_files(manifest_path: Path) -> dict[str, dict[str, str]]:
    if not manifest_path.is_file():
        return {}
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    rows = payload.get("skills") if isinstance(payload, dict) else None
    result: dict[str, dict[str, str]] = {}
    for row in rows if isinstance(rows, list) else []:
        files = row.get("files") if isinstance(row, dict) else None
        if isinstance(files, dict) and isinstance(row.get("stable_key"), str):
            result[row["stable_key"]] = {
                k: v for k, v in files.items() if isinstance(k, str) and isinstance(v, str)
            }
    return result


_sha256 = hash_text
