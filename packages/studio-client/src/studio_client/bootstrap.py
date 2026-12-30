"""Local project bundle generator (AI Bootstrap P3, task c691ac49).

The bundle is the Library resolution fetched by the caller
(`projection_source.fetch_projection_bundle`) and projected through the local
adapters, then observed against the working tree and materialized with backups.
The manifest (`.studio/bootstrap.json`, `studio.bootstrap/v1`; the legacy
`.agents/bootstrap.json` is still read) fixes the target harnesses and the
generation policy; the dry-run report conforms to the P1 contract
(`BootstrapDryRunReport`).

This module does no I/O to the server and no resolution: `resolve_full` stays
the only version-truthful path (DEC-0144). A second run of `sync` writes
nothing, and `rollback` restores the exact state before the last `sync` from
its journal.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import shutil
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING

from studio_contracts.bootstrap import (
    BootstrapConflict,
    BootstrapConflictCode,
    BootstrapDryRunReport,
    BootstrapFileReport,
    BootstrapFileState,
    BootstrapHarnessRef,
    BootstrapManifest,
    BootstrapPolicy,
    BootstrapVersionError,
    OnModified,
    bootstrap_manifest_problems,
    bootstrap_version_gate,
    build_dry_run_report,
)
from studio_contracts.initialization import InitializationProjectSpec
from studio_contracts.repositories import normalize_remote_url
from studio_workspaces.git_detection import origin_remote

from studio_client.adapters import (
    MANAGED_MARKER,
    AdapterError,
    get_adapter,
    sanitize_agent_filename,
)
from studio_client.canonical import (
    AGENTS_BEGIN_MARKER,
    AGENTS_END_MARKER,
    CLAUDE_BEGIN_MARKER,
    CLAUDE_END_MARKER,
    agents_md_cites_protocol,
    agents_rules_current_with,
    claude_md_imports_protocol,
    legacy_rules_text,
    merge_agents_rules_with,
    render_agents_rules_block_from,
    render_claude_md_block_from,
    render_claude_rule,
    skill_projections_from,
)
from studio_client.drift import (
    DivergencePlan,
    DivergentFile,
    carries_library_provenance,
    classify_state,
    divergence_state,
)
from studio_client.repo_git import AUTO_SYNC_PAUSED

if TYPE_CHECKING:  # It reads the project hooks, which use the backups of this module.
    from studio_client.projection_source import ProjectionBundle

MANIFEST_RELATIVE_PATH = ".studio/bootstrap.json"
LEGACY_MANIFEST_RELATIVE_PATH = ".agents/bootstrap.json"
AGENTS_MD_PATH = "AGENTS.md"
CLAUDE_MD_PATH = "CLAUDE.md"
BACKUP_RELATIVE_DIR = ".studio-os/backups/bootstrap"
JOURNAL_NAME = "journal.json"
JOURNAL_SCHEMA_VERSION = 1
_RULE_DIR = ".claude/rules"
_SKILL_DIRS = {
    "claude-code": ".claude/skills",
    "codex": ".agents/skills",
    "opencode": ".opencode/skills",
}
HASH_PREFIX = "sha256:"
UNMANAGED_MESSAGE = "unmanaged: not written by Studio OS, needs an explicit choice"


class BootstrapError(RuntimeError):
    """Local bundle generation failure (missing manifest, projection, conflict)."""


@dataclass(frozen=True)
class PlannedFile:
    """One expected output. `block` marks a managed block merged into an
    existing file (`AGENTS.md`, `CLAUDE.md`) rather than a whole-file artifact.
    `incompatible` marks a projection the harness cannot represent (its
    `content` is empty and `message` says why); `observe` reports it as
    `INCOMPATIBLE` without touching the disk, and `sync` never writes it."""

    path: str
    content: str
    kind: str
    block: bool = False
    incompatible: bool = False
    message: str | None = None
    legacy: str | None = None

    @property
    def markers(self) -> tuple[str, str]:
        if self.path == CLAUDE_MD_PATH:
            return CLAUDE_BEGIN_MARKER, CLAUDE_END_MARKER
        return AGENTS_BEGIN_MARKER, AGENTS_END_MARKER


@dataclass(frozen=True)
class BackupEntry:
    """One file a `sync` run touched: `created` (delete to undo) or `replaced`
    (restore `backup` to undo). `after_label` is the label of what the run
    wrote, used to detect a later edit before rolling back."""

    path: str
    action: str
    backup: str | None
    after_label: str


@dataclass(frozen=True)
class BackupJournal:
    """The record of one `sync` run, stored beside its backups. `status` moves
    from `applied` to `rolled_back` so the same run is never undone twice."""

    directory: Path
    created_at: str
    status: str
    entries: list[BackupEntry]


def manifest_path(repo_root: Path | str) -> Path:
    """The manifest to read: the current path, else the legacy one when only it exists."""
    root = Path(repo_root)
    current = root / Path(*MANIFEST_RELATIVE_PATH.split("/"))
    legacy = root / Path(*LEGACY_MANIFEST_RELATIVE_PATH.split("/"))
    return legacy if not current.is_file() and legacy.is_file() else current


def origin_repository(repo_root: Path | str) -> str | None:
    remote = origin_remote(str(repo_root))
    if remote is None:
        return None
    try:
        return normalize_remote_url(remote)
    except ValueError:
        return None


def make_manifest(
    project_slug: str,
    project_name: str,
    harnesses: list[str],
    *,
    description: str | None = None,
    repository: str | None = None,
    on_modified: OnModified = OnModified.REFUSE,
) -> BootstrapManifest:
    return BootstrapManifest(
        project=InitializationProjectSpec(
            slug=project_slug, name=project_name, description=description, repository=repository
        ),
        harnesses=[BootstrapHarnessRef(id=harness) for harness in harnesses],
        policy=BootstrapPolicy(on_modified=on_modified),
    )


def load_manifest(repo_root: Path | str) -> BootstrapManifest:
    root = Path(repo_root)
    path = _safe_target(root, manifest_path(root).relative_to(root).as_posix())
    if not path.is_file():
        raise BootstrapError(
            f"no manifest at {MANIFEST_RELATIVE_PATH}; run `studio-client bootstrap init` first"
        )
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise BootstrapError(f"cannot read {MANIFEST_RELATIVE_PATH}: {exc}") from exc

    try:
        bootstrap_version_gate(data)
    except BootstrapVersionError as exc:
        raise BootstrapError(
            f"{MANIFEST_RELATIVE_PATH} format {exc.received!r} is not supported "
            f"(expected {exc.expected!r}): code={exc.code}, "
            f"action={exc.action}"
        ) from exc

    try:
        manifest = BootstrapManifest.model_validate(data)
    except ValueError as exc:
        raise BootstrapError(f"invalid {MANIFEST_RELATIVE_PATH}: {exc}") from exc
    problems = bootstrap_manifest_problems(manifest)
    if problems:
        rendered = ", ".join(f"{p.code.value}:{p.key}" for p in problems)
        raise BootstrapError(f"inconsistent {MANIFEST_RELATIVE_PATH}: {rendered}")
    return manifest


def write_manifest(
    repo_root: Path | str, manifest: BootstrapManifest, *, overwrite: bool = False
) -> Path:
    path = Path(repo_root) / Path(*MANIFEST_RELATIVE_PATH.split("/"))
    data = manifest.model_dump(mode="json")
    if manifest.project.repository is None:
        del data["project"]["repository"]
    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    _write_text(path, text, overwrite=overwrite)
    return path


def plan_files(
    repo_root: Path | str,
    manifest: BootstrapManifest,
    bundle: ProjectionBundle,
) -> list[PlannedFile]:
    """Deterministic expected output: agent projections per targeted harness,
    then rule projections, then skill projections per targeted harness, then
    the `AGENTS.md` and `CLAUDE.md` managed blocks, all from the Library `bundle`."""
    files: list[PlannedFile] = []
    for ref in manifest.harnesses:
        try:
            adapter = get_adapter(ref.id)
        except AdapterError as exc:
            raise BootstrapError(f"harness {ref.id!r} has no local adapter: {exc.message}") from exc
        for key, resolved in bundle.agents.items():
            try:
                result = adapter.translate(resolved)
            except AdapterError as exc:
                files.append(
                    PlannedFile(
                        path=f"{adapter.managed_dir}/{sanitize_agent_filename(key)}"
                        + getattr(adapter, "agent_suffix", ".md"),
                        content="",
                        kind="agent",
                        incompatible=True,
                        message=f"{ref.id}: {exc.message}",
                    )
                )
                continue
            except (ValueError, OSError) as exc:
                raise BootstrapError(f"cannot project agent {key!r} to {ref.id!r}: {exc}") from exc
            for artifact in result.artifacts:
                files.append(
                    PlannedFile(
                        path=artifact.path.replace("\\", "/"),
                        content=artifact.content,
                        kind="agent",
                    )
                )
    for key, (applies_to, body) in sorted(bundle.rules.items()):
        files.append(
            PlannedFile(
                path=f"{_RULE_DIR}/{key}.md",
                content=render_claude_rule(key, applies_to, body),
                kind="rule",
            )
        )
    projected_skills = skill_projections_from(bundle.skills, bundle.skill_files)
    for ref in manifest.harnesses:
        try:
            skills_dir = _SKILL_DIRS[ref.id]
        except KeyError:
            raise BootstrapError(f"harness {ref.id!r} has no skills target") from None
        prefix = f"{skills_dir}/"
        for relative, content in sorted(projected_skills.items()):
            if relative.startswith(prefix):
                files.append(PlannedFile(path=relative, content=content, kind="skill"))
    root = Path(repo_root)
    files.append(
        PlannedFile(
            path=AGENTS_MD_PATH,
            content=render_agents_rules_block_from(agents_md_cites_protocol(root)),
            kind="block",
            block=True,
            legacy=legacy_rules_text(bundle.rules),
        )
    )
    files.append(
        PlannedFile(
            path=CLAUDE_MD_PATH,
            content=render_claude_md_block_from(claude_md_imports_protocol(root, Path.home())),
            kind="block",
            block=True,
        )
    )
    return files


def observe(
    repo_root: Path | str,
    manifest: BootstrapManifest,
    *,
    planned: list[PlannedFile],
    managed_hashes: Mapping[str, str] | None = None,
) -> BootstrapDryRunReport:
    """Read-only: the current state of every planned file as a P1 report.

    `managed_hashes` maps a planned path to the sha256 of the normalized
    content this tool last generated for it. It defaults to the journal
    store of `repo_root` (`managed_markers`), so a file this tool never
    wrote and that carries no Library provenance is reported `MODIFIED`
    with an `unmanaged_target` conflict: the depot never wins silently.
    `INCOMPATIBLE` planned files are reported as-is, never read from disk."""
    root = Path(repo_root)
    hashes = dict(managed_hashes) if managed_hashes is not None else managed_markers(root)
    reports: list[BootstrapFileReport] = []
    unmanaged: list[str] = []
    for item in planned:
        if item.incompatible:
            reports.append(
                BootstrapFileReport(
                    path=item.path, state=BootstrapFileState.INCOMPATIBLE, message=item.message
                )
            )
            continue
        managed_hash = hashes.get(item.path)
        state = _observe_state(root, item, managed_hash)
        if state is BootstrapFileState.ABSENT:
            reports.append(BootstrapFileReport(path=item.path, state=state))
            continue
        message = None
        if state is BootstrapFileState.MODIFIED and _is_unmanaged(root, item, managed_hash):
            unmanaged.append(item.path)
            message = UNMANAGED_MESSAGE
        reports.append(
            BootstrapFileReport(
                path=item.path,
                state=state,
                origin_version=1,
                content_hash=_label(item.content),
                message=message,
            )
        )
    report = build_dry_run_report(manifest, reports)
    if unmanaged:
        report = report.model_copy(
            update={
                "conflicts": [
                    *report.conflicts,
                    *(
                        BootstrapConflict(
                            code=BootstrapConflictCode.UNMANAGED_TARGET,
                            path=path,
                            message=UNMANAGED_MESSAGE,
                        )
                        for path in unmanaged
                    ),
                ],
                "sync_allowed": False,
            }
        )
    return report


def plan_divergences(
    repo_root: Path | str,
    manifest: BootstrapManifest,
    *,
    planned: list[PlannedFile],
    managed_hashes: Mapping[str, str] | None = None,
) -> DivergencePlan:
    """Read-only: every whole-file projection edited locally, with the managed
    base and the local content. A file that still carries its managed hash is
    `outdated`, not divergent; managed blocks are excluded because their base is
    a merged document rather than a file. Nothing on disk is written."""
    root = Path(repo_root)
    hashes = dict(managed_hashes) if managed_hashes is not None else {}
    files: list[DivergentFile] = []
    for item in planned:
        if item.block or item.incompatible:
            continue
        target = _target(root, item.path)
        if not target.is_file():
            continue
        current = _normalize(target.read_text(encoding="utf-8"))
        desired = _normalize(item.content)
        state = divergence_state(classify_state(current, desired, hashes.get(item.path)))
        if state is None:
            continue
        files.append(
            DivergentFile(path=item.path, kind=item.kind, base=desired, local=current, state=state)
        )
    return DivergencePlan(files=tuple(sorted(files, key=lambda item: item.path)))


def diff_text(
    repo_root: Path | str,
    manifest: BootstrapManifest,
    *,
    planned: list[PlannedFile],
) -> str:
    root = Path(repo_root)
    chunks: list[str] = []
    for item in planned:
        if item.incompatible:
            continue
        target = _target(root, item.path)
        current = _normalize(target.read_text(encoding="utf-8")) if target.is_file() else ""
        expected = _normalize(item.content)
        if item.block:
            if item.path != AGENTS_MD_PATH and expected.rstrip("\n") in current:
                continue
            expected = _merge_block(current, item.content, item.markers, legacy=item.legacy)
        elif current == expected:
            continue
        chunks.append(
            "\n".join(
                difflib.unified_diff(
                    current.splitlines(),
                    expected.splitlines(),
                    fromfile=f"a/{item.path}",
                    tofile=f"b/{item.path}",
                    lineterm="",
                )
            )
        )
    return "\n".join(chunk for chunk in chunks if chunk)


def apply_files(
    repo_root: Path | str,
    manifest: BootstrapManifest,
    report: BootstrapDryRunReport,
    *,
    planned: list[PlannedFile],
    confirm: bool = False,
    overwrite: Collection[str] = (),
) -> list[str]:
    """Write only the files whose state is not `up_to_date`, backing up every
    replaced file and recording a journal so the run can be rolled back.
    Conflicting or needs-confirmation reports are refused. A file this tool
    never wrote is only replaced when its path is named in `overwrite`: a
    blanket confirmation is not a choice about somebody else's file."""
    root = Path(repo_root)
    named = frozenset(overwrite)
    blocking = [
        conflict
        for conflict in report.conflicts
        if conflict.blocking and (conflict.path is None or conflict.path not in named)
    ]
    if blocking:
        codes = ", ".join(sorted({c.code.value for c in blocking}))
        raise BootstrapError(f"sync blocked by conflicts: {codes}")
    if report.needs_confirmation and not confirm:
        raise BootstrapError("policy 'ask': explicit confirmation required (pass confirm=True)")
    by_path = {item.path: item for item in planned}
    pending = [
        f
        for f in report.files
        if f.state is not BootstrapFileState.UP_TO_DATE
        and f.state is not BootstrapFileState.INCOMPATIBLE
    ]
    if not pending:
        return []
    markers = managed_markers(root)
    anonymous = [
        observed.path
        for observed in pending
        if observed.path not in named
        and _is_unmanaged(root, by_path[observed.path], markers.get(observed.path))
    ]
    if anonymous:
        raise BootstrapError(
            "sync blocked by unmanaged files (pass --overwrite for each): "
            + ", ".join(sorted(anonymous))
        )
    for item in planned:
        if item.path == AGENTS_MD_PATH:
            target = _safe_target(root, item.path)
            existing = target.read_text(encoding="utf-8") if target.is_file() else ""
            _merge_block(existing, item.content, item.markers, legacy=item.legacy)
    backup_root = root / Path(*BACKUP_RELATIVE_DIR.split("/")) / _timestamp()
    written: list[str] = []
    entries: list[BackupEntry] = []
    for observed in pending:
        item = by_path[observed.path]
        target = _safe_target(root, item.path)
        replaced = target.exists()
        if replaced:
            _backup(root, item.path, backup_root)
        if item.block:
            existing = target.read_text(encoding="utf-8") if target.is_file() else ""
            content = _merge_block(existing, item.content, item.markers, legacy=item.legacy)
        else:
            content = item.content
        _write_text(target, content)
        entries.append(
            BackupEntry(
                path=item.path,
                action="replaced" if replaced else "created",
                backup=item.path if replaced else None,
                after_label=_label(content),
            )
        )
        written.append(item.path)
    _write_journal(root, backup_root, entries)
    return written


def rollback(
    repo_root: Path | str,
    *,
    backup_id: str | None = None,
    force: bool = False,
) -> list[str]:
    """Undo a previous `sync`: restore every replaced file byte for byte and
    delete every created file. Refuses when a file changed since that run
    (unless `force`), so a local edit is never clobbered silently. Validation
    runs over every entry before anything is written, so a refusal leaves the
    working tree untouched. The journal is marked `rolled_back`, making a second
    rollback of the same run an explicit error. The automatic synchronization of
    this repository is paused until the next explicit one."""
    root = Path(repo_root)
    journal = _read_journal(_find_backup_dir(root, backup_id))
    if journal.status == "rolled_back":
        raise BootstrapError(f"backup {journal.directory.name} was already rolled back")
    planned: list[tuple[str, Path, BackupEntry]] = []
    for entry in journal.entries:
        target = _safe_target(root, entry.path)
        _check_rollback_entry(journal.directory, target, entry, force=force)
        planned.append((entry.path, target, entry))
    # First: the automatic pass must not put back what is being undone.
    _write_text(_safe_target(root, AUTO_SYNC_PAUSED), "")
    undone: list[str] = []
    for path, target, entry in planned:
        if entry.action == "created":
            if target.exists():
                target.unlink()
                undone.append(path)
        else:
            if entry.backup is None:
                raise BootstrapError(f"backup file missing for {entry.path}")
            target.parent.mkdir(parents=True, exist_ok=True)
            source = _rollback_backup_source(journal.directory, entry.backup, entry.path)
            shutil.copy2(source, target)
            undone.append(path)
    _write_journal(
        root,
        journal.directory,
        journal.entries,
        status="rolled_back",
        created_at=journal.created_at,
    )
    return undone


def list_backups(repo_root: Path | str) -> list[BackupJournal]:
    """Every readable sync journal under the backup directory, newest first."""
    journals: list[BackupJournal] = []
    for directory in _backup_dirs(Path(repo_root)):
        try:
            journals.append(_read_journal(directory))
        except BootstrapError:
            continue
    return journals


def sync(
    repo_root: Path | str,
    manifest: BootstrapManifest,
    bundle: ProjectionBundle,
    *,
    confirm: bool = False,
) -> tuple[BootstrapDryRunReport, list[str]]:
    root = Path(repo_root)
    planned = plan_files(root, manifest, bundle)
    report = observe(root, manifest, planned=planned)
    written = apply_files(root, manifest, report, planned=planned, confirm=confirm)
    return report, written


def managed_markers(repo_root: Path | str) -> dict[str, str]:
    """Planned path -> sha256 of the content the latest applied sync wrote.

    The backup journals are the only record of what this tool generated in a
    repository; a path absent from them has no provenance."""
    markers: dict[str, str] = {}
    for directory in reversed(_backup_dirs(Path(repo_root))):
        try:
            journal = _read_journal(directory)
        except BootstrapError:
            continue
        if journal.status == "rolled_back":
            continue
        for entry in journal.entries:
            if entry.action in {"created", "replaced"}:
                markers[entry.path] = entry.after_label.removeprefix(HASH_PREFIX)
    return markers


def _is_unmanaged(root: Path, item: PlannedFile, managed_hash: str | None) -> bool:
    """An existing, differing target nothing proves Studio OS owns."""
    if item.block or managed_hash is not None:
        return False
    target = _target(root, item.path)
    if not target.is_file():
        return False
    text = target.read_text(encoding="utf-8")
    return not (carries_library_provenance(text) or MANAGED_MARKER in text)


def _observe_state(
    root: Path, item: PlannedFile, managed_hash: str | None = None
) -> BootstrapFileState:
    target = _target(root, item.path)
    if item.block:
        if not target.is_file():
            return BootstrapFileState.ABSENT
        text = _normalize(target.read_text(encoding="utf-8"))
        if item.path == AGENTS_MD_PATH:
            if not re.search(r"<!-- (?:BEGIN|END) [^\n]*RULES", text) and (
                "# Claude rules imported for Codex" not in text
            ):
                return BootstrapFileState.ABSENT
            return (
                BootstrapFileState.UP_TO_DATE
                if agents_rules_current_with(item.content, item.legacy or "", text)
                else BootstrapFileState.MODIFIED
            )
        if _normalize(item.content).rstrip("\n") in text:
            return BootstrapFileState.UP_TO_DATE
        begin, end = item.markers
        if begin in text and end in text:
            return BootstrapFileState.MODIFIED
        return BootstrapFileState.ABSENT
    if not target.is_file():
        return BootstrapFileState.ABSENT
    current = _normalize(target.read_text(encoding="utf-8"))
    desired = _normalize(item.content)
    state = classify_state(current, desired, managed_hash)
    if state == "missing":
        return BootstrapFileState.ABSENT
    if state == "current":
        return BootstrapFileState.UP_TO_DATE
    if state == "outdated":
        return BootstrapFileState.OBSOLETE
    return BootstrapFileState.MODIFIED


def _merge_block(
    existing: str,
    block: str,
    markers: tuple[str, str],
    *,
    legacy: str | None = None,
) -> str:
    if markers[0] == AGENTS_BEGIN_MARKER and legacy is not None:
        try:
            return merge_agents_rules_with(block, legacy, existing)
        except ValueError as exc:
            raise BootstrapError(str(exc)) from exc
    begin, end_marker = markers
    existing = _normalize(existing)
    expected = _normalize(block)
    if (begin in existing) != (end_marker in existing):
        raise BootstrapError(f"unbalanced managed block markers ({begin}); fix the file by hand")
    if begin in existing:
        start = existing.index(begin)
        end = existing.index(end_marker) + len(end_marker)
        tail = existing[end:]
        if tail.startswith("\n"):
            tail = tail[1:]
        merged = existing[:start] + expected + tail
        return merged if merged.endswith("\n") else merged + "\n"
    if existing and not existing.endswith("\n"):
        existing += "\n"
    separator = "\n" if existing.strip() else ""
    return existing + separator + expected


def _target(root: Path, relative: str) -> Path:
    return root / Path(*relative.split("/"))


def _safe_target(root: Path, relative: str) -> Path:
    """A write target confined to the repository: a symlinked parent that
    escapes the root is refused, never followed."""
    target = _target(root, relative)
    return _confined_path(root, target, label=relative)


def _confined_path(root: Path, path: Path, *, label: str) -> Path:
    """Resolve existing symlink/junction components and keep the result below root."""
    try:
        path.resolve(strict=False).relative_to(root.resolve())
    except ValueError:
        raise BootstrapError(f"refusing to write outside the repository: {label}") from None
    return path


def backup_root_for(root: Path) -> Path:
    return root / Path(*BACKUP_RELATIVE_DIR.split("/")) / _timestamp()


def backup_file(root: Path, relative: str, backup_root: Path) -> Path:
    return _backup(root, relative, backup_root)


def _backup(root: Path, relative: str, backup_root: Path) -> Path:
    destination = _confined_path(
        root,
        backup_root / Path(*relative.split("/")),
        label=f"backup for {relative}",
    )
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(_target(root, relative), destination)
    return destination


def _backup_dirs(root: Path) -> list[Path]:
    base = root / Path(*BACKUP_RELATIVE_DIR.split("/"))
    if not base.is_dir():
        return []
    return sorted(
        (child for child in base.iterdir() if child.is_dir()),
        key=lambda child: child.name,
        reverse=True,
    )


def _find_backup_dir(root: Path, backup_id: str | None) -> Path:
    if backup_id is not None and ("/" in backup_id or "\\" in backup_id or ".." in backup_id):
        raise BootstrapError(f"invalid backup id {backup_id!r}")
    directories = _backup_dirs(root)
    if backup_id is not None:
        for directory in directories:
            if directory.name == backup_id:
                return directory
        raise BootstrapError(f"no bootstrap backup with id {backup_id!r}")
    for directory in directories:
        if (directory / JOURNAL_NAME).is_file():
            return directory
    raise BootstrapError(
        "no bootstrap backup to roll back; run `studio-client bootstrap sync` first"
    )


def _write_journal(
    root: Path,
    directory: Path,
    entries: list[BackupEntry],
    *,
    status: str = "applied",
    created_at: str | None = None,
) -> None:
    directory = _confined_path(root, directory, label="bootstrap backup journal")
    directory.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema_version": JOURNAL_SCHEMA_VERSION,
        "created_at": created_at or datetime.now(UTC).isoformat(),
        "status": status,
        "entries": [
            {
                "path": entry.path,
                "action": entry.action,
                "backup": entry.backup,
                "after_label": entry.after_label,
            }
            for entry in entries
        ],
    }
    (directory / JOURNAL_NAME).write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


def _read_journal(directory: Path) -> BackupJournal:
    path = directory / JOURNAL_NAME
    if not path.is_file():
        raise BootstrapError(f"backup {directory.name} has no journal; cannot roll back")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise BootstrapError(f"cannot read backup journal {path}: {exc}") from exc
    if not isinstance(data, dict) or data.get("schema_version") != JOURNAL_SCHEMA_VERSION:
        raise BootstrapError(f"unsupported backup journal in {directory.name}")
    rows = data.get("entries")
    if not isinstance(rows, list):
        raise BootstrapError(f"malformed backup journal in {directory.name}")
    try:
        entries = [
            BackupEntry(
                path=str(row["path"]),
                action=str(row["action"]),
                backup=str(row["backup"]) if row.get("backup") is not None else None,
                after_label=str(row["after_label"]),
            )
            for row in rows
        ]
    except (KeyError, TypeError, AttributeError) as exc:
        raise BootstrapError(f"malformed backup journal in {directory.name}") from exc
    return BackupJournal(
        directory=directory,
        created_at=str(data.get("created_at", "")),
        status=str(data.get("status", "applied")),
        entries=entries,
    )


def _check_rollback_entry(
    directory: Path, target: Path, entry: BackupEntry, *, force: bool
) -> None:
    if entry.action not in ("created", "replaced"):
        raise BootstrapError(f"unknown rollback action {entry.action!r} for {entry.path}")
    if entry.action == "replaced":
        if entry.backup is None:
            raise BootstrapError(f"backup file missing for {entry.path}")
        backup = _rollback_backup_source(directory, entry.backup, entry.path)
        if not backup.is_file():
            raise BootstrapError(f"backup file missing for {entry.path}")
    if target.exists() and not target.is_file():
        raise BootstrapError(f"refusing to roll back a non-file target: {entry.path}")
    if target.is_file() and not force:
        current = _label(target.read_text(encoding="utf-8"))
        if current != entry.after_label:
            raise BootstrapError(
                f"{entry.path} changed since the backup; refusing to roll back "
                "(pass --force to override)"
            )


def _rollback_backup_source(directory: Path, relative: str, target: str) -> Path:
    candidate = directory / Path(*relative.split("/"))
    if (
        not relative
        or "\\" in relative
        or Path(relative).is_absolute()
        or any(part in ("", ".", "..") for part in relative.split("/"))
    ):
        raise BootstrapError(f"invalid backup path for {target}")
    try:
        candidate.resolve(strict=True).relative_to(directory.resolve(strict=True))
    except (OSError, ValueError):
        raise BootstrapError(f"invalid backup path for {target}") from None
    if candidate.is_symlink():
        raise BootstrapError(f"invalid backup path for {target}")
    return candidate


def _write_text(path: Path, text: str, *, overwrite: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and not overwrite:
        raise BootstrapError(f"refusing to overwrite existing {path}")
    tmp = path.parent / f".{path.name}.studio-tmp"
    try:
        with tmp.open("w", encoding="utf-8", newline="") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        tmp.replace(path)
    except OSError as exc:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise BootstrapError(f"failed writing {path}: {exc}") from exc


def _normalize(text: str) -> str:
    return text.replace("\r\n", "\n")


def _label(content: str) -> str:
    return HASH_PREFIX + hashlib.sha256(_normalize(content).encode("utf-8")).hexdigest()


def _timestamp() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
