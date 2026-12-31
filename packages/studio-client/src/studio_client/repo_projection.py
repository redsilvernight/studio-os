"""The generated files of one repository: its project elements, nothing shared (DEC-0528).

`.agents/` holds the files, `.claude/` one hard link per file. `AGENTS.md` and `CLAUDE.md`
are written by people and followed by Git: `bootstrap sync` alone touches them. A file Git
follows, or that somebody edited, is reported and left alone."""

from __future__ import annotations

import json
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

from studio_contracts.bootstrap import BootstrapManifest
from studio_contracts.library import LibraryKind

from studio_client import bootstrap
from studio_client.adapters import list_adapters
from studio_client.drift import hash_text
from studio_client.linked_files import (
    Outcome,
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
    sweep_temporaries,
    write_backup,
)
from studio_client.projection_source import PROJECT_SKILL_SUFFIX, ProjectionBundle
from studio_client.repo_git import (
    GENERATED_DIRS,
    SETTINGS_PATH,
    LocalState,
    local_state,
    refresh_exclude,
    tracked_files,
)

RepoFileState = Literal[
    "missing", "outdated", "current", "locally_modified", "tracked", "obsolete", "waiting"
]
_EMPTY: dict[str, Any] = {"schema_version": 1, "files": {}, "settings": {}}


class RepoProjectionError(RuntimeError):
    """The repository layer cannot be planned or written."""


class RepoProjectionBusy(RepoProjectionError):
    """Another process is writing the repositories that share this Git directory."""


@dataclass(frozen=True)
class RepoFile:
    """One generated file. `text` is what it must hold, `None` once it must go."""

    path: Path
    text: str | None
    state: RepoFileState
    current_sha256: str | None


@dataclass(frozen=True)
class RepoPlan:
    root: Path
    home: Path
    state: LocalState
    files: tuple[RepoFile, ...]
    excludes: tuple[str, ...]
    skills_off: tuple[str, ...]
    notices: tuple[str, ...]

    def paths(self, *states: RepoFileState) -> list[str]:
        return sorted(
            item.path.relative_to(self.root).as_posix()
            for item in self.files
            if item.state in states
        )


@dataclass
class RepoResult:
    written: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)
    modified: list[str] = field(default_factory=list)
    """Edited by somebody: kept, replaced only on an explicit agreement."""
    tracked: list[str] = field(default_factory=list)
    """Followed by Git: kept, they leave the index first."""
    retry: list[str] = field(default_factory=list)
    notices: list[str] = field(default_factory=list)


def repo_manifest(root: Path) -> BootstrapManifest:
    if bootstrap.manifest_path(root).is_file():
        return bootstrap.load_manifest(root)
    return bootstrap.make_manifest("library-projection", "Library projection", list_adapters())


def plan_repo(
    root: Path,
    bundle: ProjectionBundle,
    *,
    home: Path | None = None,
    adopt: bool = False,
    at_home: Callable[[Path], bool] = Path.is_file,
) -> RepoPlan:
    """Compare the repository with its project layer; writes nothing.

    `adopt` takes the journals of former synchronizations as proof of what we wrote. They
    are in the repository, so somebody else may have written them: only an explicit
    synchronization reads them, and never when Git follows them.

    `at_home` says whether the home holds a file: a migration answers for the home it is
    about to write."""
    root = root.resolve()
    home = (home or Path.home()).resolve()
    state = local_state(root, home)
    manifest_path = state.manifest
    journals = bootstrap.BACKUP_RELATIVE_DIR
    adopt = (
        adopt
        and redirected(root, root / journals) is None
        and not tracked_files(root, [journals.split("/")[0]])
    )
    recorded: dict[str, str] = _rows(_payload(manifest_path), "files")
    adopted = {
        path: digest
        for path, digest in (bootstrap.managed_markers(root) if adopt else {}).items()
        if _is_generated_path(path)
    }
    known = {**adopted, **recorded}
    pending = load_pending(manifest_path)
    tracked = tracked_files(root)
    notices = list(bundle.notices)

    desired: dict[str, str] = {}
    for planned in bootstrap.plan_files(root, repo_manifest(root), bundle):
        if planned.block or planned.incompatible:
            continue
        if not _is_generated_path(planned.path):
            notices.append(f"« {planned.path} » : chemin refusé, le fichier n'est pas installé.")
            continue
        text = planned.content.replace("\r\n", "\n")
        desired[planned.path] = text
        desired[_source(root, planned.path)] = text

    files = [
        _observe(root, path, text, known.get(path), pending, path in tracked)
        for path, text in sorted(desired.items())
    ]
    waiting: set[str] = set()
    # An unknown copy of a shared element has no recorded hash: it needs an agreement.
    copies = dict.fromkeys(_shared_copies(root, bundle), "")
    for path, digest in sorted({**copies, **known}.items()):
        if path in desired:
            continue
        item = _observe_obsolete(root, path, digest, pending, path in tracked)
        if item.current_sha256 is None and path not in recorded:
            continue
        if item.state == "obsolete" and item.current_sha256 and _element(path) in bundle.invalid:
            files.append(replace(item, state="waiting"))
            continue
        absent_at_home = _missing_at_home(path, bundle, home, at_home)
        if item.state == "obsolete" and item.current_sha256 and absent_at_home is not None:
            waiting.add(absent_at_home)
            item = replace(item, state="waiting")
        files.append(item)
    if waiting:
        notices.append(
            f"Gardés dans le dépôt, car le poste ne les fournit pas : {', '.join(sorted(waiting))}."
        )
    return RepoPlan(
        root,
        home,
        state,
        tuple(files),
        tuple(
            (home / ".claude" / "rules" / f"{key}.md").as_posix() for key in bundle.rule_overrides
        ),
        bundle.skill_overrides,
        tuple(notices),
    )


def apply_repo(plan: RepoPlan, *, overwrite: Iterable[str] = ()) -> RepoResult:
    """Write the plan. `overwrite` names the edited files the user agreed to replace; they
    are saved in the home of the user first (`LocalState.new_backup`)."""
    root = plan.root
    chosen = {_source(root, path) for path in overwrite}
    ours = plan.paths("missing", "outdated", "current", "obsolete", "waiting")
    agreed = chosen & {_source(root, path) for path in plan.paths("locally_modified")}
    if not plan.state.manifest.is_file() and not ours and not agreed:
        # Nothing of ours here: the repository gets no manifest and no folder. Only the
        # backups `bootstrap sync` may have just written there are ignored.
        if (root / ".studio-os").is_dir():
            with projection_lock(plan.state.shared, RepoProjectionBusy):
                refresh_exclude(root, plan.home)
        return RepoResult(
            modified=_edited(plan), tracked=plan.paths("tracked"), notices=list(plan.notices)
        )
    with projection_lock(plan.state.shared, RepoProjectionBusy):
        sweep_temporaries(root, [root / SETTINGS_PATH, *(item.path for item in plan.files)])
        # Ignored before they exist: `git status` never shows them.
        refresh_exclude(root, plan.home, plan.paths("missing", "outdated", "current"))
        outcome = _apply_files(plan, chosen)
        notices = [*plan.notices, *_apply_settings(plan, outcome)]
        hidden = refresh_exclude(root, plan.home)
    if hidden:
        notices.append(
            f"Git ne montre plus ces fichiers écrits à la main : {', '.join(hidden)}. "
            "Un autre worktree reçoit des fichiers générés du même nom."
        )
    return RepoResult(
        written=[_rel(root, path) for path in outcome.written],
        removed=[_rel(root, path) for path in outcome.removed],
        modified=sorted({*_edited(plan, chosen), *(_rel(root, path) for path in outcome.refused)}),
        tracked=plan.paths("tracked"),
        retry=[_rel(root, path) for path in outcome.retry],
        notices=notices,
    )


def _edited(plan: RepoPlan, agreed: Iterable[str] = ()) -> list[str]:
    """The edited files, named once: an edit reaches both names of a linked file."""
    paths = set(plan.paths("locally_modified"))
    return sorted(
        path
        for path in paths
        if (source := _source(plan.root, path)) not in agreed
        and (path == source or source not in paths)
    )


def sync_repo(
    root: Path,
    bundle: ProjectionBundle,
    *,
    home: Path | None = None,
    overwrite: Iterable[str] = (),
) -> RepoResult:
    """The explicit synchronization: it also ends the pause a rollback left."""
    plan = plan_repo(root, bundle, home=home, adopt=True)
    result = apply_repo(plan, overwrite=overwrite)
    plan.state.paused.unlink(missing_ok=True)
    return result


def is_current(plan: RepoPlan) -> bool:
    """Nothing to write: a pass would change neither the files nor the settings."""
    root = plan.root
    writable = [item for item in plan.files if item.state not in {"tracked", "waiting"}]
    if any(item.state in {"missing", "outdated", "obsolete"} for item in writable):
        return False
    pairs = pair_files(root, writable, lambda item: item.text)
    if not is_settled(pairs, load_pending(plan.state.manifest), root):
        return False
    old = _managed_settings(_payload(plan.state.manifest))
    change = _plan_settings(plan, old)
    return change.after == change.before and change.managed == old


def _apply_files(plan: RepoPlan, overwrite: set[str]) -> Outcome:
    root = plan.root
    manifest_path = plan.state.manifest
    targets: list[RepoFile] = []
    backup_root = plan.state.new_backup()
    for item in plan.files:
        relative = _rel(root, item.path)
        if item.state in {"tracked", "waiting"}:
            continue
        if item.state == "locally_modified" and _source(root, relative) in overwrite:
            saved = backup_root / relative
            write_backup(plan.home.resolve(), saved, item.path.read_bytes(), RepoProjectionError)
            item = replace(item, state="obsolete" if item.text is None else "outdated")
        targets.append(item)
    before = manifest_path.read_text(encoding="utf-8") if manifest_path.is_file() else None
    previous = _rows(_payload(manifest_path), "files")
    files = pair_files(root, targets, lambda item: item.text)

    def final(unsettled: frozenset[Path]) -> Mapping[str, Any]:
        rows = dict(previous)
        for pair in files:
            for path in pair.paths:
                if pair.source in unsettled:
                    continue
                if pair.text is None:
                    rows.pop(_rel(root, path), None)
                else:
                    rows[_rel(root, path)] = hash_text(pair.text)
        for item in plan.files:
            relative = _rel(root, item.path)
            if item.state == "waiting" and item.current_sha256 is not None:
                rows[relative] = item.current_sha256
        payload = _payload(manifest_path)
        return {**_EMPTY, "files": rows, "settings": payload.get("settings") or {}}

    return apply_files(root, manifest_path, files, before=before, empty=_EMPTY, final=final)


@dataclass(frozen=True)
class _SettingsChange:
    before: dict[str, Any]
    after: dict[str, Any]
    managed: dict[str, list[str]]
    notices: tuple[str, ...] = ()


def _managed_settings(payload: Mapping[str, Any]) -> dict[str, list[str]]:
    rows = payload.get("settings")
    if not isinstance(rows, dict):
        return {}
    return {
        name: value
        for name, value in rows.items()
        if isinstance(value, list) and value and all(isinstance(item, str) for item in value)
    }


def settings_change(plan: RepoPlan) -> bool:
    """Whether the settings change once the files of the plan are written."""
    after = {
        item.path: item.text is not None
        for item in plan.files
        if item.state in {"missing", "obsolete"}
    }
    old = _managed_settings(_payload(plan.state.manifest))
    change = _plan_settings(plan, old, lambda path: after.get(path, path.is_file()))
    return change.after != change.before


def _plan_settings(
    plan: RepoPlan,
    old: dict[str, list[str]],
    present: Callable[[Path], bool] = Path.is_file,
) -> _SettingsChange:
    """Our entries of `settings.local.json` equal to the overrides, and only ours.

    The home element is switched off only once the project one is really there."""
    rules, skills_dir = plan.root / ".claude" / "rules", plan.root / ".claude" / "skills"
    excludes = [path for path in plan.excludes if present(rules / Path(path).name)]
    skills_off = [
        key
        for key in plan.skills_off
        if present(skills_dir / f"{key}{PROJECT_SKILL_SUFFIX}" / "SKILL.md")
    ]
    if not old and not excludes and not skills_off:
        return _SettingsChange({}, {}, {})

    def refused(reason: str) -> _SettingsChange:
        return _SettingsChange({}, {}, old, (f"{SETTINGS_PATH} {reason}",))

    path = plan.root / SETTINGS_PATH
    if tracked_files(plan.root, [SETTINGS_PATH]) or redirected(plan.root, path) is not None:
        return refused("est suivi par Git ou est un lien : les réglages ne sont pas posés.")
    try:
        before = _read_settings(path)
        listed, overrides = before.get("claudeMdExcludes", []), before.get("skillOverrides", {})
        if not isinstance(listed, list) or not isinstance(overrides, dict):
            raise ValueError("unexpected type")
    except (ValueError, AttributeError):
        return refused("est illisible : corrigez-le, les réglages ne sont pas posés.")

    theirs = [item for item in listed if item not in old.get("claudeMdExcludes", [])]
    added = [item for item in excludes if item not in theirs]
    ours = old.get("skillOverrides", [])
    kept = {key: value for key, value in overrides.items() if key not in ours or value != "off"}
    off = [key for key in skills_off if key not in kept]
    after = dict(before)
    for name, value in (
        ("claudeMdExcludes", [*theirs, *added]),
        ("skillOverrides", {**kept, **dict.fromkeys(off, "off")}),
    ):
        if value:
            after[name] = value
        elif name in old:
            after.pop(name, None)
    managed = {"claudeMdExcludes": sorted(added), "skillOverrides": sorted(off)}
    return _SettingsChange(
        before,
        after,
        {name: rows for name, rows in managed.items() if rows},
        tuple(
            f"Votre réglage garde /{key} actif ici, à côté de /{key}{PROJECT_SKILL_SUFFIX}."
            for key in skills_off
            if kept.get(key, "off") != "off"
        ),
    )


def _read_settings(path: Path) -> Any:
    """What the file holds, `None` when it is not JSON."""
    try:
        return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    except ValueError:
        return None


def _apply_settings(plan: RepoPlan, outcome: Outcome) -> tuple[str, ...]:
    manifest_path = plan.state.manifest
    payload = json.loads(outcome.manifest_text)
    old = _managed_settings(payload)
    change = _plan_settings(plan, old)
    if change.after != change.before:
        # Recorded before they are written: an interrupted pass never turns one of our
        # entries into a personal setting nobody removes.
        both = {
            name: sorted({*old.get(name, []), *change.managed.get(name, [])})
            for name in {*old, *change.managed}
        }
        _record(manifest_path, payload, both)
        path = plan.root / SETTINGS_PATH
        # Somebody may have saved it since it was read: the next pass starts from theirs.
        if _read_settings(path) != change.before:
            outcome.retry.append(path)
            return change.notices
        if change.after:
            atomic_write(path, json.dumps(change.after, ensure_ascii=False, indent=2) + "\n")
        else:
            path.unlink(missing_ok=True)
        outcome.written.append(path)
    _record(manifest_path, payload, change.managed)
    return change.notices


def _record(manifest_path: Path, payload: dict[str, Any], managed: dict[str, list[str]]) -> None:
    payload["settings"] = managed
    text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    if manifest_path.read_text(encoding="utf-8") != text:
        atomic_write(manifest_path, text)


def _observe(
    root: Path,
    relative: str,
    text: str,
    managed: str | None,
    pending: Mapping[str, frozenset[str]],
    tracked: bool,
) -> RepoFile:
    path = root / relative
    if not path.is_file():
        return RepoFile(path, text, "tracked" if tracked else "missing", None)
    current, _, digest = read_local_file(path)
    if tracked:
        return RepoFile(path, text, "tracked", digest)
    ours = pending.get(_source(root, relative), frozenset())
    return RepoFile(path, text, observe_state(current, digest, text, managed, ours), digest)


def _observe_obsolete(
    root: Path,
    relative: str,
    managed: str,
    pending: Mapping[str, frozenset[str]],
    tracked: bool,
) -> RepoFile:
    path = root / relative
    digest = read_local_file(path)[2] if path.is_file() else None
    ours = {None, managed, *pending.get(_source(root, relative), ())}
    if tracked:
        return RepoFile(path, None, "tracked", digest)
    return RepoFile(path, None, "obsolete" if digest in ours else "locally_modified", digest)


_KINDS = {
    "agents": LibraryKind.AGENT_DEFINITION,
    "definitions": LibraryKind.AGENT_DEFINITION,
    "rules": LibraryKind.RULE,
    "skills": LibraryKind.SKILL,
}


def _element(path: str) -> tuple[str, str] | None:
    """`(kind, name)` of the Library element a generated file belongs to."""
    group, name = path.split("/")[1:3]
    kind = _KINDS.get(group)
    if kind is None:
        return None
    return kind.value, name if group == "skills" else name.rsplit(".", 1)[0]


def _missing_at_home(
    path: str, bundle: ProjectionBundle, home: Path, at_home: Callable[[Path], bool]
) -> str | None:
    """The name of a shared element the harness would not find in the home yet.

    Removing the repository copy first would leave the session without it."""
    folder, group, name = path.split("/")[:3]
    element = _element(path)
    if element is None or element not in bundle.shared:
        return None
    key = element[1]
    suffix = Path(key) / "SKILL.md" if group == "skills" else Path(name)
    if folder == ".opencode":
        found = home / ".config" / "opencode" / group / suffix
    elif folder == ".codex" and group == "agents":
        found = home / ".codex" / "agents" / name
    elif folder in {".codex", ".agents"} and group == "skills":
        found = home / ".agents" / "skills" / suffix
    else:
        claude = {"definitions": "agents"}.get(group, group)
        found = home / ".claude" / claude / suffix
    return None if at_home(found) else key


def _shared_copies(root: Path, bundle: ProjectionBundle) -> Iterable[str]:
    """Copies of shared elements left in the repository, whoever wrote them."""
    for kind, key in bundle.shared:
        if not _is_generated_path(f".agents/x/{key}"):
            continue
        if kind == LibraryKind.SKILL.value:
            for folder in GENERATED_DIRS:
                directory = root / folder / "skills" / key
                if redirected(root, directory) is None and directory.is_dir():
                    yield from (_rel(root, item) for item in directory.rglob("*") if item.is_file())
            continue
        names = (
            (f".claude/rules/{key}.md",)
            if kind == LibraryKind.RULE.value
            else (
                f".claude/agents/{key}.md",
                f".codex/agents/{key}.toml",
                f".opencode/agents/{key}.md",
            )
        )
        yield from (name for name in names if (root / name).is_file())


def _is_generated_path(path: str) -> bool:
    parts = path.split("/")
    return (
        len(parts) > 2
        and parts[0] in GENERATED_DIRS
        and not any(part in {"", ".", ".."} or part.endswith((".", " ")) for part in parts)
        and not any(char in path for char in '\\:*?"<>|\n\r\0')
    )


def _source(root: Path, relative: str) -> str:
    return _rel(root, source_path(root, root / relative))


def _rel(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


def _payload(path: Path) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def _rows(payload: Mapping[str, Any], name: str) -> dict[str, str]:
    rows = payload.get(name)
    if not isinstance(rows, dict):
        return {}
    return {
        path: digest
        for path, digest in rows.items()
        if isinstance(digest, str) and _is_generated_path(path)
    }
