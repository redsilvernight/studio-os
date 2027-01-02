"""Move a machine from the former Library projection to the layered one (DEC-0528).

The planners of the home and of the repositories already decide what is ours, unmodified
and due. This module turns their plans into one exact list, writes only the list whose
fingerprint was agreed, saves every file first and puts them back on request. It never
approves a hook, never writes a file somebody edited, and follows no link."""

from __future__ import annotations

import json
import os
from collections import Counter
from collections.abc import Callable, Container, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal
from uuid import UUID, uuid4

from studio_contracts.library import LibraryKind
from studio_contracts.local.identity import ProfileRef
from studio_workspaces import RootConfirmationService, WorkspaceStore
from studio_workspaces.daemon_config import WatchPlan
from studio_workspaces.watch_source import WorkspaceWatchEntry

from studio_client import bootstrap
from studio_client.api_client import StudioApiClient
from studio_client.canonical import PROTOCOL_PATH, render_claude_md_block_from
from studio_client.context.library import LibraryContextItem, LibraryReads
from studio_client.daemon.project_projections import RepoTarget, repo_targets
from studio_client.daemon.skills_bridge import (
    _SKILL_LIMIT,
    DefinitionSyncPlan,
    _set_invalid_aside,
    apply_definition_sync,
    fetch_library_projections,
    plan_library_sync,
)
from studio_client.drift import hash_text
from studio_client.errors import StudioApiError
from studio_client.hook_sync import (
    HookProjection,
    HookSyncError,
    fetch_hook_projections,
    plan_hook_sync,
    plan_project_hooks,
)
from studio_client.linked_files import (
    ManagedFile,
    PlannedTarget,
    _hash,
    _prune,
    announce,
    atomic_write,
    is_linked,
    pair_files,
    projection_lock,
    redirected,
)
from studio_client.projection_source import (
    PROTOCOL_RULE_KEY,
    ProjectionBundle,
    fetch_projection_bundle,
)
from studio_client.repo_git import (
    EXCLUDE_BEGIN,
    SETTINGS_PATH,
    RepoGitError,
    exclude_file,
    tracked_files,
)
from studio_client.repo_projection import (
    RepoFile,
    RepoPlan,
    RepoProjectionError,
    _element,
    apply_repo,
    is_current,
    plan_repo,
    settings_change,
)
from studio_client.skill_sync import SkillSyncError, SkillSyncPlan, apply_skill_sync

Action = Literal[
    "créer", "remplacer", "lier", "supprimer", "mettre à jour", "conserver", "doublon", "signaler"
]
WRITES = frozenset({"créer", "remplacer", "lier", "supprimer", "mettre à jour"})
_BACKUPS = (".studio-os", "backups", "migration")
_WRITTEN = "written.jsonl"
_HOME_FOLDERS = (
    *(f".agents/{name}" for name in ("skills", "rules", "definitions")),
    *(f".claude/{name}" for name in ("skills", "rules", "agents", "commands")),
    *(f".codex/{name}" for name in ("skills", "agents", "prompts")),
)
_REPO_FOLDERS = (
    *_HOME_FOLDERS,
    *(f".opencode/{name}" for name in ("skills", "agents", "commands")),
)
_KEPT = {
    "locally_modified": "modifié, ou jamais écrit par Studi'OS",
    "tracked": "suivi par Git : il doit d'abord sortir de l'index",
    "waiting": "le poste ne fournit pas encore cet élément, ou sa version est invalide",
    "obsolete": "absent de la réponse du serveur, ou retiré du projet : gardé",
}


class MigrationError(RuntimeError):
    """Nothing more is written; the message says why."""


@dataclass(frozen=True)
class Step:
    root: str
    path: str
    action: Action
    before: str | None
    """SHA-256 of the bytes on disk, `None` when there is no such file."""
    after: str | None
    """SHA-256 of the bytes to write; `None` for a removal or a journal of ours."""
    reason: str

    @property
    def target(self) -> Path:
        return Path(self.root) / self.path


@dataclass(frozen=True)
class Checkout:
    root: Path
    bundle: ProjectionBundle


@dataclass(frozen=True)
class MigrationPlan:
    home: Path
    skills: SkillSyncPlan
    definitions: DefinitionSyncPlan
    repos: tuple[tuple[Checkout, RepoPlan], ...]
    """The checkouts with something to write."""
    imports: tuple[tuple[Step, bytes], ...]
    """The `CLAUDE.md` whose generated block imports the protocol the home provides."""
    steps: tuple[Step, ...]

    @property
    def writes(self) -> tuple[Step, ...]:
        return tuple(step for step in self.steps if step.action in WRITES)

    @property
    def fingerprint(self) -> str:
        rows = json.dumps([asdict(step) for step in self.steps], ensure_ascii=False, sort_keys=True)
        return sha256(rows.encode("utf-8")).hexdigest()

    def lines(self) -> list[str]:
        """One line per step: action, file, SHA-256 before and after, reason."""
        lines: list[str] = []
        root = None
        for step in self.steps:
            if step.root != root:
                root = step.root
                lines.append(f"\n[{root}]")
            change = f"{step.before or '-'} -> {step.after or '-'}"
            lines.append(f"{step.action}\t{step.path}\t{change}\t{step.reason}")
        counts = Counter(step.action for step in self.steps)
        lines.append("\n" + ", ".join(f"{name} : {count}" for name, count in counts.items()))
        lines.append(f"Empreinte de la liste : {self.fingerprint}")
        return lines


@dataclass
class MigrationResult:
    backup: Path | None = None
    done: list[Step] = field(default_factory=list)
    left: list[Step] = field(default_factory=list)
    """Agreed steps not carried out: a file in use, or changed in the meantime."""
    notices: list[str] = field(default_factory=list)


@dataclass
class RollbackResult:
    backup: Path
    restored: list[str] = field(default_factory=list)
    kept: list[str] = field(default_factory=list)
    """Changed since the migration: left alone, the saved copy stays in the backup."""
    unreachable: list[str] = field(default_factory=list)


def _digest(path: Path) -> str | None:
    return sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def registered_checkouts(
    registry_dir: Path, profile: ProfileRef
) -> tuple[list[RepoTarget], list[Path]]:
    """Every checkout of the registered workspaces, and the registered folders now gone.

    Unlike the daemon, a workspace nobody watches counts: its copies are loaded too."""
    entries = []
    for config in WorkspaceStore(registry_dir, RootConfirmationService()).list_workspaces(profile):
        paths = [repo.path for repo in config.roots.repo_roots] or [config.roots.workspace_root]
        entries.append(
            WorkspaceWatchEntry(config.workspace_id, config.project_id, WatchPlan(True, paths))
        )
    gone = [Path(path) for entry in entries for path in entry.plan.repo_paths]
    return repo_targets(entries), [path for path in gone if not path.is_dir()]


async def prepare_migration(
    client: StudioApiClient,
    home: Path,
    targets: Sequence[RepoTarget],
    reports: Iterable[tuple[Path, str]] = (),
) -> Callable[[], MigrationPlan]:
    """Reads the Library once; the result recomputes the list from the disk at each call."""
    project_ids = list(dict.fromkeys(target.project_id for target in targets))
    reads = LibraryReads(frozenset(project_ids))
    items, invalid = _set_invalid_aside(
        await fetch_library_projections(client, None, limit=_SKILL_LIMIT, reads=reads)
    )
    unusable: list[str] = []
    hooks = await fetch_hook_projections(client, None, invalid=unusable, reads=reads)
    invalid.extend(f"hook:{key}" for key in unusable)
    bundles: dict[UUID, ProjectionBundle] = {}
    unread: dict[UUID, str] = {}
    for project_id in project_ids:
        try:
            bundles[project_id] = await fetch_projection_bundle(client, project_id, reads)
        except StudioApiError as exc:
            unread[project_id] = exc.error_code or exc.message
    told = [
        *reports,
        *((home, f"version invalide dans la Library, laissée de côté : {k}") for k in invalid),
        *(
            (target.repo_path, f"projet non lu sur le serveur : {unread[target.project_id]}")
            for target in targets
            if target.project_id in unread
        ),
    ]
    checkouts = [
        Checkout(target.repo_path, bundles[target.project_id])
        for target in targets
        if target.project_id in bundles
    ]
    return lambda: plan_migration(home, items, checkouts, hooks=hooks, reports=told)


def plan_migration(
    home: Path,
    projections: Sequence[LibraryContextItem],
    checkouts: Iterable[Checkout],
    *,
    hooks: Sequence[HookProjection] = (),
    reports: Iterable[tuple[Path, str]] = (),
) -> MigrationPlan:
    """The exact list, in reading order. Writes nothing.

    `reports` are what the caller could not reach: a moved folder, an unread project."""
    home = home.resolve()
    skills, definitions = plan_library_sync(home, list(projections))
    managed = [*skills.files(), *skills.removals(), *definitions.files(), *definitions.removals()]
    after = {path: item.text is not None for item in managed for path in item.paths}
    targets: list[PlannedTarget] = [
        *(target for entry in skills.entries for target in entry.all_files),
        *skills.retired,
        *(target for entry in definitions.entries for target in entry.all_targets),
        *definitions.retired,
    ]
    steps = _file_steps(home, managed, lambda _: "retiré de la Library")
    steps += _kept_steps(home, targets, after)
    steps += _unknown_steps(home, _HOME_FOLDERS, targets, _recorded_keys(skills, definitions))
    for plan in (skills, definitions):
        if plan.needs_apply:
            steps.append(_state_step(home, plan.manifest_path, "journal des fichiers du poste"))
    old, new = (_names(home, f"{name}/skills", after) for name in (".codex", ".agents"))
    steps += _twice("Codex", home, new, old)
    steps += _home_hook_steps(home, hooks)
    steps += [Step(str(path), ".", "signaler", None, None, why) for path, why in reports]

    repos: list[tuple[Checkout, RepoPlan]] = []
    imports: list[tuple[Step, bytes]] = []
    for checkout in checkouts:
        if checkout.root.resolve() == home:
            why = "dossier personnel enregistré comme dépôt : refusé"
            steps.append(Step(str(home), ".", "signaler", None, None, why))
            continue
        try:
            repo, rows = _plan_checkout(home, checkout, after)
            found, repeated = _protocol_imports(home, repo.root, after)
        except (RepoGitError, bootstrap.BootstrapError, OSError, ValueError) as exc:
            root = str(checkout.root)
            steps.append(Step(root, ".", "signaler", None, None, f"dépôt non lu : {exc}"))
            continue
        steps += [*rows, *(step for step, _ in found), *repeated]
        imports += found
        if not is_current(repo):
            repos.append((checkout, repo))
    return MigrationPlan(home, skills, definitions, tuple(repos), tuple(imports), tuple(steps))


def _plan_checkout(
    home: Path, checkout: Checkout, home_after: Mapping[Path, bool]
) -> tuple[RepoPlan, list[Step]]:
    def at_home(path: Path) -> bool:
        return home_after.get(path, path.is_file())

    bundle = checkout.bundle
    plan, absent = _plan_repo(home, checkout, at_home)
    root, state = plan.root, plan.state
    steps = _repo_file_steps(plan, bundle)
    pairs = _repo_files(plan)
    after = {path: item.text is not None for item in pairs for path in item.paths}
    steps += _kept_steps(root, [*plan.files, *absent], after)
    steps += _unknown_steps(root, _REPO_FOLDERS, plan.files, frozenset())
    if not is_current(plan):
        steps.append(_state_step(home, state.manifest, "journal des fichiers du dépôt"))
        if (exclude := exclude_file(root)) is not None:
            # The common Git directory may be outside the checkout.
            why = "fichiers générés ignorés par Git"
            steps.append(_state_step(exclude.parent.parent, exclude, why))
        if settings_change(plan):
            why = "élément du poste coupé là où le projet a le sien"
            steps.append(_state_step(root, root / SETTINGS_PATH, why))
        if state.paused.is_file():
            steps.append(_state_step(home, state.paused, "fin de la pause d'un retour en arrière"))

    def report(path: str, why: str) -> None:
        steps.append(Step(str(root), path, "signaler", None, None, why))

    for notice in plan.notices:
        report(".", notice)
    ignore = root / ".gitignore"
    if ignore.is_file() and EXCLUDE_BEGIN in ignore.read_text(encoding="utf-8", errors="replace"):
        report(".gitignore", "bloc généré d'un ancien client : à retirer à la main")
    journals = root / bootstrap.BACKUP_RELATIVE_DIR
    if journals.is_dir() and (
        redirected(root, journals) is not None or tracked_files(root, [".studio-os"])
    ):
        report(bootstrap.BACKUP_RELATIVE_DIR, "anciens journaux non lus : lien ou suivis par Git")
    if (root / ".studio" / "hook-consent.json").is_file():
        report(".studio/hook-consent.json", "anciens accords de hooks, qui ne comptent plus")
    try:
        for notice in plan_project_hooks(root, bundle.hooks, home=home)[1]:
            report(".", notice)
    except HookSyncError as exc:
        report(".", f"hooks du projet non lus : {exc}")
    return plan, steps + _duplicates(home, plan, home_after, after)


def _plan_repo(
    home: Path, checkout: Checkout, at_home: Callable[[Path], bool] = Path.is_file
) -> tuple[RepoPlan, list[RepoFile]]:
    """The plan of a checkout, and the copies it would remove only because the answer of the
    server does not name their element: a withdrawal and a partial answer look the same, so
    they stay, recorded as ours for a later synchronization."""
    bundle = checkout.bundle
    plan = plan_repo(checkout.root, bundle, home=home, adopt=True, at_home=at_home)
    named = bundle.shared | _project_elements(bundle)
    absent = [
        item
        for item in plan.files
        if item.state == "obsolete"
        and item.current_sha256
        and _element(item.path.relative_to(plan.root).as_posix()) not in named
    ]
    files = tuple(replace(item, state="waiting") if item in absent else item for item in plan.files)
    return replace(plan, files=files), absent


def _project_elements(bundle: ProjectionBundle) -> frozenset[tuple[str, str]]:
    return frozenset(
        (kind.value, name)
        for kind, names in (
            (LibraryKind.AGENT_DEFINITION, bundle.agents),
            (LibraryKind.RULE, bundle.rules),
            (LibraryKind.SKILL, bundle.skills),
        )
        for name in names
    )


def _repo_files(plan: RepoPlan) -> list[ManagedFile]:
    writable = [item for item in plan.files if item.state not in {"tracked", "waiting"}]
    return pair_files(plan.root, writable, lambda item: item.text)


def _repo_file_steps(plan: RepoPlan, bundle: ProjectionBundle) -> list[Step]:
    def removed(path: Path) -> str:
        if _element(path.relative_to(plan.root).as_posix()) in bundle.shared:
            return "fourni par le poste"
        return "élément du projet : ancien emplacement, ou fichier qu'il n'a plus"

    return _file_steps(plan.root, _repo_files(plan), removed)


def _file_steps(
    root: Path, files: Iterable[ManagedFile], removed: Callable[[Path], str]
) -> list[Step]:
    steps: list[Step] = []
    for item in files:
        data = None if item.text is None else item.text.encode("utf-8")
        blocked = any(redirected(root, path) is not None for path in item.paths)
        for path in item.paths:
            before = _digest(path)
            action: Action
            if blocked:
                action, reason = "conserver", "le chemin passe par un lien, jamais suivi"
            elif data is None:
                if before is None:
                    continue
                action, reason = "supprimer", removed(path)
            elif before is None:
                action, reason = "créer", "élément de la Library absent ici"
            elif _hash(path) != hash_text(item.text or ""):
                action, reason = "remplacer", "écrit par Studi'OS, non modifié, version périmée"
            elif path == item.link and not is_linked(item.source, path):
                action, reason = "lier", "même contenu : devient un lien vers .agents"
            else:
                continue
            digest = sha256(data).hexdigest() if data is not None and not blocked else None
            relative = path.relative_to(root).as_posix()
            steps.append(Step(str(root), relative, action, before, digest, reason))
    return sorted(steps, key=lambda step: step.path)


def _state_step(root: Path, path: Path, reason: str) -> Step:
    relative = path.relative_to(root).as_posix()
    return Step(str(root), relative, "mettre à jour", _digest(path), None, reason)


def _kept_steps(
    root: Path, targets: Iterable[PlannedTarget], planned: Mapping[Path, bool]
) -> list[Step]:
    """The targets no writer takes, each with its reason."""
    steps = {}
    for target in targets:
        digest = None if target.path in planned else _digest(target.path)
        if digest is not None:
            reason = _KEPT.get(target.state, "son autre nom, ou son skill, a été modifié")
            relative = target.path.relative_to(root).as_posix()
            steps[relative] = Step(str(root), relative, "conserver", digest, digest, reason)
    return [steps[path] for path in sorted(steps)]


def _recorded_keys(skills: SkillSyncPlan, definitions: DefinitionSyncPlan) -> frozenset[str]:
    keys = set()
    for plan, name in ((skills, "skills"), (definitions, "items")):
        for row in json.loads(plan.manifest_before or "{}").get(name, []):
            keys.add(str(row.get("stable_key")))
    return frozenset(keys)


def _unknown_steps(
    root: Path,
    folders: Iterable[str],
    targets: Iterable[PlannedTarget],
    recorded: frozenset[str],
) -> list[Step]:
    """What Studio OS does not know next to its files: one line per element, or per file
    inside a folder it shares with us."""
    planned = {target.path for target in targets}
    parents = {parent for path in planned for parent in path.parents}
    steps = []

    def keep(path: Path, reason: str) -> None:
        digest = None if path.is_symlink() else _digest(path)
        relative = path.relative_to(root).as_posix()
        steps.append(Step(str(root), relative, "conserver", digest, digest, reason))

    for folder in folders:
        directory = root / folder
        if redirected(root, directory) is not None:
            keep(directory, "le chemin passe par un lien, jamais suivi")
            continue
        for entry in sorted(directory.iterdir()) if directory.is_dir() else ():
            if entry in planned:
                continue
            if entry.is_symlink() or os.path.isjunction(entry):
                keep(entry, "lien, jamais suivi")
            elif entry not in parents:
                known = (entry.name if entry.is_dir() else entry.stem) in recorded
                keep(
                    entry,
                    "écrit par Studi'OS, mais absent de la réponse de la Library"
                    if known
                    else "personnel, ou inconnu de Studi'OS",
                )
            else:
                for parent, _, names in os.walk(entry):
                    for path in sorted(Path(parent) / name for name in names):
                        if path not in planned:
                            keep(path, "personnel, dans un dossier de Studi'OS")
    return steps


def _home_hook_steps(home: Path, hooks: Sequence[HookProjection]) -> list[Step]:
    try:
        plan = plan_hook_sync(home, hooks)
    except HookSyncError as exc:
        return [Step(str(home), ".", "signaler", None, None, f"hooks du poste non lus : {exc}")]
    steps = [
        Step(str(home), ".", "signaler", None, None, f"hook du poste à approuver : {key}")
        for key in sorted(entry.projection.stable_key for entry in plan.needs_consent)
    ]
    if hooks and not plan.is_current:
        why = "hooks du poste à mettre à jour : `studio-client hooks sync`"
        steps.append(Step(str(home), ".", "signaler", None, None, why))
    return steps


def _names(root: Path, folder: str, after: Mapping[Path, bool]) -> dict[str, Path]:
    """The elements of a folder a harness reads, once the list is applied."""
    directory = root / folder
    depth = len(directory.parts)
    found = set(directory.iterdir()) if directory.is_dir() else set()
    found |= {directory / path.parts[depth] for path in after if path.is_relative_to(directory)}
    main = {entry: entry / "SKILL.md" if folder.endswith("skills") else entry for entry in found}
    return {entry.name: path for entry, path in main.items() if after.get(path, path.is_file())}


def _twice(
    harness: str,
    root: Path,
    first: Mapping[str, Path],
    second: Mapping[str, Path],
    replacing: Container[Path] = (),
) -> list[Step]:
    """What `second`, under `root`, repeats. A project version written to replace the
    shared one (`replacing`) is not a duplicate."""
    steps = []
    for name in sorted(first.keys() & second.keys()):
        path = second[name]
        if path not in replacing:
            digest, relative = _digest(path), path.relative_to(root).as_posix()
            why = f"{harness} le trouve aussi dans {first[name].as_posix()}"
            steps.append(Step(str(root), relative, "doublon", digest, digest, why))
    return steps


def _duplicates(
    home: Path, plan: RepoPlan, home_after: Mapping[Path, bool], repo_after: Mapping[Path, bool]
) -> list[Step]:
    """Elements a harness would load from both places once the list is applied."""
    root = plan.root
    wanted = {item.path for item in plan.files if item.text is not None}

    def at_home(folder: str) -> dict[str, Path]:
        return _names(home, folder, home_after)

    def here(folder: str) -> dict[str, Path]:
        return _names(root, folder, repo_after)

    steps: list[Step] = []
    for folder in (".claude/rules", ".claude/agents", ".claude/skills"):
        steps += _twice("Claude Code", root, at_home(folder), here(folder), wanted)
    shared = at_home(".codex/skills") | at_home(".agents/skills")
    skills = here(".agents/skills")
    steps += _twice("Codex", root, shared, skills, wanted)
    steps += _twice("Codex", root, shared | skills, here(".codex/skills"))
    steps += _twice("Codex", root, at_home(".codex/agents"), here(".codex/agents"), wanted)
    return steps


def _protocol_imports(
    home: Path, root: Path, home_after: Mapping[Path, bool]
) -> tuple[list[tuple[Step, bytes]], list[Step]]:
    """The imports of the protocol that repeat the home: those to remove, those to report.

    Only a generated block nobody edited, in a file Git does not track, is rewritten."""
    protocol = _home_protocol(home)
    if not home_after.get(protocol, protocol.is_file()):
        return [], []
    removed: list[tuple[Step, bytes]] = []
    reported: list[Step] = []
    for name in ("CLAUDE.md", ".claude/CLAUDE.md"):
        path = root / name
        if not path.is_file():
            continue
        data = left = path.read_bytes()
        digest = sha256(data).hexdigest()
        if redirected(root, path) is None and not tracked_files(root, [name]):
            for newline in ("\n", "\r\n"):
                old, new = (
                    render_claude_md_block_from(imported).rstrip().replace("\n", newline).encode()
                    for imported in (True, False)
                )
                left = left.replace(old, new)
        if left != data:
            why = "bloc de Studi'OS : le poste fournit déjà le protocole importé"
            after = sha256(left).hexdigest()
            removed.append((Step(str(root), name, "remplacer", digest, after, why), left))
        if f"@{PROTOCOL_PATH}".encode() in map(bytes.strip, left.splitlines()):
            why = "importe le protocole que le poste fournit : import à retirer à la main"
            reported.append(Step(str(root), name, "doublon", digest, digest, why))
    return removed, reported


def _home_protocol(home: Path) -> Path:
    return home / ".claude" / "rules" / f"{PROTOCOL_RULE_KEY}.md"


def apply_migration(
    home: Path, replan: Callable[[], MigrationPlan], fingerprint: str
) -> MigrationResult:
    """Write the agreed list, and nothing else.

    An interruption leaves a journal and files that are all ours, before or after: a new
    plan lists the rest, `rollback_migration` puts everything back."""
    with projection_lock(home.resolve(), MigrationError, name="migration.lock"):
        plan = replan()
        if plan.fingerprint != fingerprint:
            raise MigrationError("La liste a changé depuis l'accord : relisez la nouvelle.")
        result = MigrationResult()
        if not plan.writes:
            return result
        result.backup, journal = _back_up(plan)
        try:
            _write(plan, result, result.backup, journal)
        except OSError as exc:
            raise MigrationError(
                f"Arrêt après le début des écritures : {exc}. Sauvegarde : {result.backup}. "
                "Pour terminer : `studio-client library migrate`. "
                "Pour tout remettre : `studio-client library migrate-rollback`."
            ) from exc
        return result


def _write(
    plan: MigrationPlan, result: MigrationResult, backup: Path, journal: dict[str, Any]
) -> None:
    with _recorded_writes(plan, backup):
        try:
            if plan.skills.needs_apply:
                apply_skill_sync(plan.skills)
            if plan.definitions.needs_apply:
                apply_definition_sync(plan.definitions)
        except SkillSyncError as exc:
            result.notices.append(f"Poste incomplet : {exc}")
        for checkout, repo in plan.repos:
            _apply_checkout(plan.home, checkout, repo, result)
        # Without the rule at home, the import is the only copy a session reads.
        for step, data in plan.imports if _home_protocol(plan.home).is_file() else ():
            if _digest(step.target) == step.before:
                try:
                    atomic_write(step.target, data)
                except OSError as exc:
                    result.notices.append(f"{step.target} : {exc}")
    written = _written(backup)
    for step, entry in zip(plan.writes, journal["entries"], strict=True):
        now = _digest(step.target)
        if step.action == "mettre à jour" and (now is None or (str(step.target), now) in written):
            entry["after"] = now
        linked = step.action != "lier" or step.target.stat().st_nlink > 1
        settled = step.action == "mettre à jour" or (now == step.after and linked)
        (result.done if settled else result.left).append(step)
    _save_journal(backup, {**journal, "status": "applied"})


@contextmanager
def _recorded_writes(plan: MigrationPlan, backup: Path) -> Iterator[None]:
    """Record each content of a journaled file before it is in place: after an interruption,
    any other content is an edit. What is merged with an edit made meanwhile is not ours."""
    known = {
        str(step.target): {None, step.before}
        for step in plan.writes
        if step.action == "mettre à jour"
    }

    def record(path: Path, data: bytes) -> None:
        digests = known.get(str(path))
        if digests is None or _digest(path) not in digests:
            return
        digest = sha256(data).hexdigest()
        digests.add(digest)
        with (backup / _WRITTEN).open("a", encoding="utf-8") as stream:
            stream.write("\n" + json.dumps([str(path), digest]) + "\n")
            stream.flush()
            os.fsync(stream.fileno())

    token = announce.set(record)
    try:
        yield
    finally:
        announce.reset(token)


def _written(backup: Path) -> set[tuple[str, str]]:
    path = backup / _WRITTEN
    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    found = set()
    for line in text.splitlines():
        # A line cut short announces a content that never reached its file.
        with suppress(ValueError):
            if line:
                name, digest = json.loads(line)
                found.add((name, digest))
    return found


def _apply_checkout(
    home: Path, checkout: Checkout, agreed: RepoPlan, result: MigrationResult
) -> None:
    """Planned again now that the home is written: a difference means it is not ready."""
    root = agreed.root
    try:
        plan, _ = _plan_repo(home, checkout)
        if _repo_file_steps(plan, checkout.bundle) != _repo_file_steps(agreed, checkout.bundle):
            result.notices.append(f"{root} : laissé tel quel, le poste ou le dépôt a changé.")
            return
        applied = apply_repo(plan)
        plan.state.paused.unlink(missing_ok=True)
    except (RepoGitError, RepoProjectionError, bootstrap.BootstrapError, OSError) as exc:
        result.notices.append(f"{root} : {exc}")
        return
    result.notices += [f"{root} : fichier utilisé, {path}" for path in applied.retry]


def _back_up(plan: MigrationPlan) -> tuple[Path, dict[str, Any]]:
    """Copy every file about to change, read each copy again, then open the journal."""
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    directory = plan.home.joinpath(*_BACKUPS, f"{stamp}-{uuid4().hex[:8]}")
    if redirected(plan.home, directory) is not None:
        raise MigrationError(f"{directory} passe par un lien : aucune sauvegarde possible.")
    entries = []
    for number, step in enumerate(plan.writes):
        saved = None
        if step.before is not None:
            saved = f"files/{number}"
            atomic_write(directory / saved, step.target.read_bytes())
            if _digest(directory / saved) != step.before:
                raise MigrationError(f"{step.target} a changé pendant la sauvegarde.")
        row = {name: getattr(step, name) for name in ("root", "path", "action", "before", "after")}
        entries.append({**row, "saved": saved})
    journal = {
        "status": "prepared",
        "fingerprint": plan.fingerprint,
        "paused": [str(repo.state.paused) for _, repo in plan.repos],
        "entries": entries,
    }
    _save_journal(directory, journal)
    return directory, journal


def _save_journal(directory: Path, journal: Mapping[str, Any]) -> None:
    text = json.dumps(journal, ensure_ascii=False, indent=2) + "\n"
    atomic_write(directory / "journal.json", text)


def latest_migration(home: Path) -> tuple[Path, dict[str, Any]] | None:
    """The folder and the journal of the latest migration not undone yet."""
    for path in sorted(home.joinpath(*_BACKUPS).glob("*/journal.json"), reverse=True):
        journal = json.loads(path.read_text(encoding="utf-8"))
        if journal["status"] != "rolled_back":
            return path.parent, journal
    return None


def rollback_migration(home: Path) -> RollbackResult:
    """Undo the latest migration not undone yet; run again for the one before.

    Every saved copy is checked first. A file whose content is neither the old one nor the
    one we wrote belongs to somebody: it stays."""
    home = home.resolve()
    with projection_lock(home, MigrationError, name="migration.lock"):
        found = latest_migration(home)
        if found is None:
            raise MigrationError("Aucune migration à annuler.")
        directory, journal = found
        for entry in journal["entries"]:
            if entry["saved"] and _digest(directory / entry["saved"]) != entry["before"]:
                raise MigrationError(f"Copie abîmée : {directory / entry['saved']}.")
        result = RollbackResult(directory)
        # First: a locked file may stop the rest, and nothing must write again meanwhile.
        for paused in map(Path, journal["paused"]):
            atomic_write(paused, "")
        written = _written(directory)
        # Worktrees share one exclusion file, listed once for each.
        entries = {(entry["root"], entry["path"]): entry for entry in journal["entries"]}
        # The harness names before the contents, the journals of the projections last.
        order = sorted(entries.values(), key=lambda entry: entry["action"] == "mettre à jour")
        for entry in order:
            _put_back(directory, entry, written, result)
        if not result.unreachable:
            _save_journal(directory, {**journal, "status": "rolled_back"})
        return result


def _put_back(
    directory: Path, entry: Mapping[str, Any], written: set[tuple[str, str]], result: RollbackResult
) -> None:
    root = Path(entry["root"])
    path = root / entry["path"]
    if not root.is_dir():
        result.unreachable.append(str(path))
        return
    if ".." in path.parts or redirected(root, path) is not None:
        result.kept.append(str(path))
        return
    now = _digest(path)
    linked = entry["action"] == "lier" and now is not None and path.stat().st_nlink > 1
    if now == entry["before"] and not linked:
        return
    if now not in {entry["before"], entry["after"]} and (str(path), now) not in written:
        result.kept.append(str(path))
        return
    if entry["saved"] is None:
        path.unlink(missing_ok=True)
        if entry["action"] != "mettre à jour":
            _prune(root, path.parent)
    else:
        atomic_write(path, (directory / entry["saved"]).read_bytes())
    result.restored.append(str(path))
