"""Application, on this workstation, of an approved suggestion that does not live
in the library (docs/IMPROVEMENT_CONTRACT.md, sections 2 to 4): a closed list of
local settings, and a repository change as a pull request nobody merges here.

What the contract forbids is refused again here, whatever the server approved."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from typing import Any
from uuid import UUID

from pydantic import ValidationError
from studio_contracts.improvement_diff import InvalidDiff, parse_diff, path_refusal
from studio_contracts.improvements import (
    Improvement,
    ImprovementAction,
    ImprovementExecution,
    ImprovementState,
    LocalSettingChange,
    RepositoryPatch,
    is_protected,
)
from studio_contracts.library import HookContent, HookMode, LibraryKind

from studio_client.api_client import StudioApiClient
from studio_client.errors import StudioApiError
from studio_client.hook_sync import (
    HOOKS_LOCK,
    HookProjection,
    HookSyncConflictError,
    HookSyncError,
    apply_hook_sync,
    fetch_hook_projections,
    match_approved,
    plan_hook_sync,
    read_hook_state,
)
from studio_client.linked_files import atomic_write, projection_lock, redirected
from studio_client.outbox import OutboxStore, transaction
from studio_client.repo_git import SAFE_GIT
from studio_client.usage.local.base import as_state, parse_timestamp

logger = logging.getLogger(__name__)

_STATE_KEY = "improvement.apply"
_INTERVAL = timedelta(hours=1)
_QUICK_TRIES = 2
"""A postponed change is tried again an hour later, twice; then once a day."""
_BACKUPS = (".studio-os", "backups", "improvements")
_TRAILER = "Studio-Improvement"
_LINKS = ("120000 ", "160000 ")
"""Modes of a symbolic link and of a submodule."""
_REMOTE = re.compile(
    r"(?:https://(?:[^/@]+@)?github\.com/|git@github\.com:|ssh://git@github\.com/)"
    r"([\w.-]+/[\w.-]+?)(?:\.git)?/?$"
)
_PULL_REQUEST = re.compile(r"https://github\.com/[\w.-]+/[\w.-]+/pull/[1-9]\d*")


class ApplyError(Exception):
    """`reason`: the code the server keeps; details only go to the local log."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class Postponed(ApplyError):
    """Nothing wrong with the change: tried again later."""


# --- Local setting: switch one hook off ------------------------------------------


def _bytes(path: Path) -> bytes | None:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def _digest(data: bytes | None) -> str | None:
    return None if data is None else sha256(data).hexdigest()


_ANY = "any"


def _record_path(home: Path, improvement_id: UUID) -> Path:
    return home.joinpath(*_BACKUPS, f"{improvement_id}.json")


def disable_hook(
    home: Path, improvement_id: UUID, key: str, hooks: Sequence[HookProjection]
) -> None:
    """Same engine as the hooks screen. Every file is saved first, byte for byte;
    a file edited by hand, or moved meanwhile, stops everything."""
    home = home.expanduser().resolve()
    if is_protected(LibraryKind.HOOK, key):
        raise ApplyError("protected_key")
    record = _record_path(home, improvement_id)
    state = read_hook_state(home)
    if key in state.disabled and record.is_file():  # a pass cut before it told the server
        if key in state.active:
            apply_hook_sync(plan_hook_sync(home, hooks, disable=(key,)))
        return
    current = plan_hook_sync(home, hooks)
    entry = next((item for item in current.entries if item.projection.stable_key == key), None)
    if entry is None or key not in state.active:
        raise ApplyError("hook_not_running")
    # What runs may be an older version than the one of the library.
    approved = state.approved.get(key, {}).get("content", {})
    if HookMode.BLOCKING in (entry.projection.content.mode, approved.get("mode")):
        raise ApplyError("blocking_hook")
    running = entry.projection
    if entry.status != "installed":
        try:
            running = replace(running, content=HookContent.model_validate(approved))
        except ValidationError as exc:
            raise ApplyError("file_modified") from exc
    if (
        current.locally_modified
        or state.plugin_altered is not None
        # The engine leaves an edited command alone, but would then remove it.
        or match_approved(home, state, running) == "differs"
    ):
        raise ApplyError("file_modified")
    if not current.is_current:
        raise Postponed("sync_pending")  # its own pass first: one change at a time

    plan = plan_hook_sync(home, hooks, disable=(key,))
    wanted: dict[Path, str | None] = {
        target.path: target.desired_text for target in plan.pending
    } | {path: after for path, before, after in plan.state_files if before != after}
    expected = {
        path: None if text is None else _digest(text.encode("utf-8"))
        for path, text in wanted.items()
    } | {plan.manifest_path: _ANY}
    if any(redirected(home, path) is not None for path in expected):
        raise ApplyError("redirected_path")
    before = {path: _bytes(path) for path in expected}
    links = _linked_groups([path for path, data in before.items() if data is not None])
    consent = state.consents.get(key)
    _write_record(record, home, before, expected, links, consent)
    try:
        apply_hook_sync(plan)
        after = read_hook_state(home)
        if key not in after.disabled or key in after.active:
            raise ApplyError("not_applied")
    except HookSyncConflictError:  # raised before any writing: nothing to put back
        record.unlink(missing_ok=True)
        raise
    except (ApplyError, HookSyncError, OSError) as exc:
        with projection_lock(home, HookSyncConflictError, HOOKS_LOCK):
            # Only what this pass wrote goes back: an edit saved meanwhile stays.
            _put_back(
                {
                    path: data
                    for path, data in before.items()
                    if expected[path] in (_ANY, _digest(_bytes(path)))
                },
                links,
            )
        record.unlink(missing_ok=True)
        raise exc if isinstance(exc, ApplyError) else ApplyError("file_modified") from exc
    expected[plan.manifest_path] = _digest(_bytes(plan.manifest_path))
    _write_record(record, home, before, expected, links, consent)


def _linked_groups(paths: Sequence[Path]) -> list[list[Path]]:
    groups: dict[tuple[int, int], list[Path]] = {}
    for path in paths:
        stat = path.stat()
        groups.setdefault((stat.st_dev, stat.st_ino), []).append(path)
    return [group for group in groups.values() if len(group) > 1]


def _write_record(
    record: Path,
    home: Path,
    before: Mapping[Path, bytes | None],
    expected: Mapping[Path, str | None],
    links: Sequence[Sequence[Path]],
    consent: str | None,
) -> None:
    files = {
        path.relative_to(home).as_posix(): {
            "before": None if data is None else base64.b64encode(data).decode(),
            "after": expected[path],
        }
        for path, data in before.items()
    }
    names = [[path.relative_to(home).as_posix() for path in group] for group in links]
    atomic_write(record, json.dumps({"files": files, "links": names, "consent": consent}))


def _put_back(files: Mapping[Path, bytes | None], links: Sequence[Sequence[Path]]) -> None:
    for path, data in files.items():
        if data is None:
            path.unlink(missing_ok=True)
        elif _bytes(path) != data:
            atomic_write(path, data)
    for first, *others in links:
        for other in others:
            if first.is_file() and other.is_file() and not os.path.samefile(first, other):
                other.unlink()
                os.link(first, other)


def restore(home: Path, improvement_id: UUID) -> None:
    """Every file as it was, byte for byte. If one changed since, nothing moves."""
    home = home.expanduser().resolve()
    record = _record_path(home, improvement_id)
    try:
        saved = json.loads(record.read_text(encoding="utf-8"))
        files = {
            home / name: None if item["before"] is None else base64.b64decode(item["before"])
            for name, item in saved["files"].items()
        }
        expected = {home / name: item["after"] for name, item in saved["files"].items()}
        links = [[home / name for name in group] for group in saved["links"]]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ApplyError("no_backup") from exc
    with projection_lock(home, HookSyncConflictError, HOOKS_LOCK):
        for path, data in files.items():
            if redirected(home, path) is not None:
                raise ApplyError("redirected_path")
            found = _digest(_bytes(path))
            if expected[path] != _ANY and found not in (expected[path], _digest(data)):
                raise ApplyError("file_modified")
        _put_back(files, links)
    record.unlink()


def switch_back(
    home: Path, improvement_id: UUID, key: str, hooks: Sequence[HookProjection]
) -> None:
    """Byte for byte when nothing else changed. Otherwise the hook alone is
    switched on again, and the later edits stay: only the exact version its owner
    had approved, never a newer one."""
    try:
        return restore(home, improvement_id)
    except ApplyError as exc:
        if exc.reason not in ("file_modified", "no_backup"):
            raise
        failure = exc
    home = home.expanduser().resolve()
    record = _record_path(home, improvement_id)
    state = read_hook_state(home)
    if key not in state.disabled and key in state.active:
        # Its owner already did it, or a previous pass, cut before telling.
        record.unlink(missing_ok=True)
        return
    if failure.reason == "no_backup":
        raise failure
    consent = json.loads(record.read_text(encoding="utf-8")).get("consent")
    current = next((hook for hook in hooks if hook.stable_key == key and not hook.deprecated), None)
    if current is None or consent is None or current.fingerprint != consent:
        raise ApplyError("hook_changed")
    plan = plan_hook_sync(home, hooks, consent=(key,))
    if plan.locally_modified or state.plugin_altered is not None:
        raise ApplyError("file_modified")
    apply_hook_sync(plan)
    record.unlink()


# --- Repository: a pull request, never a merge -----------------------------------------


Run = Callable[[Sequence[str], Path, Mapping[str, str], bytes | None], tuple[int, bytes]]


def _run(
    args: Sequence[str], cwd: Path, env: Mapping[str, str], text: bytes | None
) -> tuple[int, bytes]:
    try:
        done = subprocess.run(
            args,
            cwd=cwd,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GH_PROMPT_DISABLED": "1", **env},
            input=b"" if text is None else text,
            capture_output=True,
            timeout=300,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        logger.warning("improvement: %s did not answer (%s)", args[0], type(exc).__name__)
        return 1, b""
    return done.returncode, done.stdout


@dataclass(frozen=True)
class Repository:
    """The checkout of a person is only read: the commit is built in a temporary
    index, then pushed. No branch, file or stash of theirs moves."""

    root: Path
    run: Run = _run

    def git(
        self, *args: str, env: Mapping[str, str] | None = None, text: bytes | None = None
    ) -> str | None:
        code, out = self.run([*SAFE_GIT, "--literal-pathspecs", *args], self.root, env or {}, text)
        if code != 0:  # the command only: its output may hold an address with a token
            logger.info("improvement: git %s ended with code %s", args[0], code)
            return None
        return out.decode("utf-8", errors="surrogateescape")

    def gh(self, *args: str) -> str | None:
        code, out = self.run([shutil.which("gh") or "gh", *args], self.root, {}, None)
        if code != 0:
            logger.info("improvement: gh %s ended with code %s", " ".join(args[:2]), code)
            return None
        return out.decode("utf-8", errors="replace")

    def slug(self) -> str:
        found = _REMOTE.match((self.git("remote", "get-url", "origin") or "").strip())
        if found is None:
            raise ApplyError("unsupported_remote")
        return found[1]

    def open_pull_request(
        self, row: Improvement, change: RepositoryPatch, *, cancel: bool = False
    ) -> str:
        """Safe to repeat: the branch already pushed for this very diff is taken again.
        `cancel`: the same change, backwards, for a person to merge."""
        branch = f"task/annuler-{row.id}" if cancel else change.branch
        paths = _patched_paths(change)
        slug = self.slug()
        top = (self.git("rev-parse", "--show-toplevel") or "").strip()
        if top and Path(top) != self.root:
            # A project may be a folder of its repository; the paths start from the top.
            return replace(self, root=Path(top)).open_pull_request(row, change, cancel=cancel)
        if self.git("fetch", "--quiet", "--no-write-fetch-head", "origin") is None:
            raise Postponed("fetch_failed")
        # The network answers: a refusal is then a missing program or sign-in.
        if self.gh("auth", "status", "--hostname", "github.com") is None:
            raise ApplyError("github_unavailable")
        target = self._target()
        listed = self.git("ls-remote", "origin", f"refs/heads/{branch}")
        if listed is None:
            raise Postponed("fetch_failed")
        if listed.strip():
            commit = listed.split()[0]
            self._check_ours(commit, _trailer(row, change, cancel))
        else:
            commit = self._commit(row, change, paths, f"refs/remotes/origin/{target}", cancel)
            # Never forced: a branch created meanwhile makes the push fail.
            pushed = f"{commit}:refs/heads/{branch}"
            if self.git("push", "--quiet", "origin", pushed) is None:
                raise ApplyError("push_failed")
        known = self.gh(
            *("pr", "list", "--repo", slug, "--head", branch),
            *("--state", "all", "--json", "url,headRefOid,isCrossRepository", "--jq"),
            # Neither the request of a fork nor that of an earlier diff.
            f'[.[] | select(.headRefOid == "{commit}" and (.isCrossRepository | not))]'
            "[0].url // empty",
        )
        if known is None:
            raise Postponed("github_unavailable")
        created = known.strip() or self.gh(
            *("pr", "create", "--repo", slug, "--base", target, "--head", branch),
            *(f"--title={_title(row, cancel)}", f"--body={_description(row, cancel)}"),
        )
        found = _PULL_REQUEST.search(created or "")
        if found is None:
            raise ApplyError("pull_request_failed")
        return found[0]

    def pull_request_state(self, url: str) -> str | None:
        """`OPEN`, `MERGED`, `CLOSED`, or `None` when unknown."""
        answer = self.gh("pr", "view", url, "--json", "state", "--jq", ".state")
        return answer.strip() if answer else None

    def _target(self) -> str:
        if self.git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/dev") is not None:
            return "dev"
        head = self.git("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
        name = (head or "").strip().removeprefix("refs/remotes/origin/")
        if not name:
            raise ApplyError("no_target_branch")
        return name

    def _check_ours(self, commit: str, trailer: str) -> None:
        fetched = self.git("fetch", "--quiet", "--no-write-fetch-head", "origin", commit)
        if fetched is None:
            raise Postponed("fetch_failed")
        message = self.git("show", "--no-patch", "--format=%B", commit) or ""
        if trailer not in message.splitlines():
            raise ApplyError("branch_exists")

    def _commit(
        self,
        row: Improvement,
        change: RepositoryPatch,
        paths: Sequence[str],
        tip: str,
        cancel: bool,
    ) -> str:
        current = self.git("ls-tree", "-z", tip, "--", *paths)
        if not cancel:  # backwards, Git itself refuses lines that changed since
            base = self.git("ls-tree", "-z", change.base_commit, "--", *paths)
            if base is None:
                raise ApplyError("unknown_base")
            if base != current:
                raise ApplyError("file_modified")
        if any(item.startswith(_LINKS) for item in (current or "").split("\0")):
            raise ApplyError("forbidden_path")  # a link could be turned to a refused path
        with tempfile.TemporaryDirectory(prefix="studio-improvement-") as folder:
            env = {"GIT_INDEX_FILE": str(Path(folder) / "index")}
            patch = change.diff if change.diff.endswith("\n") else change.diff + "\n"
            if self.git("read-tree", tip, env=env) is None:
                raise ApplyError("unknown_base")
            applied = self.git(
                *("apply", "--cached", "--whitespace=nowarn"),
                *(("--reverse", "-") if cancel else ("-",)),
                env=env,
                text=patch.encode("utf-8"),
            )
            tree = self.git("write-tree", env=env) if applied is not None else None
        if tree is None:
            raise ApplyError("patch_rejected")
        tree = tree.strip()
        changed = self.git("diff-tree", "-r", "-z", "--no-renames", "--name-only", tip, tree)
        names = [name for name in (changed or "").split("\0") if name]
        if not names or not set(names) <= set(paths):
            raise ApplyError("patch_rejected")
        message = f"{_title(row, cancel)}\n\n{row.summary}\n\n{_trailer(row, change, cancel)}\n"
        commit = self.git("commit-tree", tree, "-p", tip, "-F", "-", text=message.encode("utf-8"))
        if commit is None:
            raise ApplyError("commit_failed")
        return commit.strip()


def _patched_paths(change: RepositoryPatch) -> list[str]:
    try:
        paths = sorted(parse_diff(change.diff).paths)
    except InvalidDiff as exc:
        raise ApplyError("unreadable_diff") from exc
    for path in paths:
        if (reason := path_refusal(path)) is not None:
            raise ApplyError(reason)
    return paths


def _title(row: Improvement, cancel: bool) -> str:
    return f"Annuler : {row.title}" if cancel else row.title


def _trailer(row: Improvement, change: RepositoryPatch, cancel: bool) -> str:
    digest = sha256(change.diff.encode("utf-8")).hexdigest()
    return f"{_TRAILER}{'-Revert' if cancel else ''}: {row.id} {digest}"


def _description(row: Improvement, cancel: bool) -> str:
    if cancel:
        return (
            f"Annule {row.pull_request_url or 'le changement'}, à la demande d'une personne "
            "dans Studi'OS, qui ne fusionne jamais : reviews habituelles."
        )
    evidence = row.evidence
    lines = [row.summary, ""]
    if evidence is not None:
        lines.append(
            f"Preuve : {evidence.occurrences} fois dans {evidence.sessions} sessions, "
            f"sur {evidence.window_days} jours."
        )
    gain = row.expected_gain_usd_30d
    lines += [
        f"Gain attendu sur 30 jours : {'inconnu' if gain is None else f'{gain} $'}.",
        "",
        "Suggestion validée dans Studi'OS, qui ne fusionne jamais : reviews habituelles.",
    ]
    return "\n".join(lines)


# --- Follow-up -------------------------------------------------------------------------


class ImprovementApplier:
    """One listing an hour at most, all studios together, after a usage scan."""

    def __init__(
        self,
        store: OutboxStore,
        client: StudioApiClient,
        machine_id: UUID,
        *,
        studios: Callable[[], Sequence[str]],
        checkout: Callable[[UUID], Path | None],
        home: Callable[[], Path] = Path.home,
        repository: Callable[[Path], Repository] = Repository,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._store = store
        self._client = client
        self._machine_id = machine_id
        self._studios = studios
        self._checkout = checkout
        self._home = home
        self._repository = repository
        self._clock = clock

    async def run(self) -> None:
        now = self._clock()
        state = as_state(self._store.get_sync_state(_STATE_KEY))
        asked = parse_timestamp(state.get("asked_at"))
        studios = self._studios()
        if not studios or (asked is not None and now - asked < _INTERVAL * len(studios)):
            return
        seen: dict[str, Any] = dict(as_state(state.get("seen")))
        self._keep(now, seen)  # an error also waits for its turn
        listed: set[str] = set()
        for studio in studios:
            client = self._client.for_studio(UUID(studio))
            try:
                rows = await client.list_improvements(ImprovementState.APPROVED, with_reverts=True)
            except StudioApiError as exc:
                logger.info("improvement application postponed: %s", type(exc).__name__)
                return
            listed.update(str(row.id) for row in rows)
            for row in rows:
                if row.action not in (
                    ImprovementAction.LOCAL_SETTING,
                    ImprovementAction.REPOSITORY_PR,
                ):
                    continue
                # Read once by version: another workstation applies most of them.
                known = as_state(seen.get(str(row.id)))
                retry_at = parse_timestamp(known.get("retry_at"))
                if (
                    known.get("version") == row.version
                    and "pull_request" not in known
                    and (retry_at is None or now < retry_at)
                ):
                    continue
                if known.get("version") != row.version:
                    known = {}  # decided again since: its tries start over
                try:
                    seen[str(row.id)] = await self._follow(client, row.id, row.version, known)
                except StudioApiError as exc:
                    logger.info("improvement %s postponed: %s", row.id, type(exc).__name__)
                    if "pull_request" not in known:
                        seen[str(row.id)] = self._later(row.version, known)
                self._keep(now, seen)
        self._keep(now, {key: value for key, value in seen.items() if key in listed})

    def _keep(self, now: datetime, seen: Mapping[str, Any]) -> None:
        with transaction(self._store.connection):
            self._store.set_sync_state(
                _STATE_KEY, {"asked_at": now.isoformat(), "seen": dict(seen)}
            )

    def _later(self, version: int, known: Mapping[str, Any]) -> dict[str, Any]:
        tries = int(known.get("tries") or 0) + 1
        wait = _INTERVAL if tries <= _QUICK_TRIES else timedelta(days=1)
        return {
            "version": version,
            "tries": tries,
            "retry_at": (self._clock() + wait).isoformat(),
        }

    async def _follow(
        self, client: StudioApiClient, row_id: UUID, version: int, known: Mapping[str, Any]
    ) -> dict[str, Any]:
        url = known.get("pull_request") if known.get("version") == version else None
        if url is not None:
            root = self._checkout(UUID(known["project"]))
            return await self._watch(client, row_id, known, root) if root else dict(known)
        row = await client.get_improvement(row_id)
        skipped = {"version": row.version}
        change = row.change
        if isinstance(change, LocalSettingChange):
            if change.machine_id != self._machine_id:
                return skipped
            root = None
        elif isinstance(change, RepositoryPatch) and row.project_id is not None:
            root = self._checkout(row.project_id)
            if root is None:
                return skipped
        else:
            return skipped
        try:
            # Reserved on the version just read: anything decided since is refused.
            row = await self._tell(client, row, "started")
        except StudioApiError as exc:
            if exc.status_code in (403, 409):
                return skipped
            raise
        cancel = row.revert_requested_at is not None
        if row.state is not ImprovementState.APPROVED and not cancel:
            return {"version": row.version}
        try:
            if isinstance(change, LocalSettingChange):
                await self._switch(row.id, change, back=cancel)
                row = await self._tell(client, row, "applied")
                return {"version": row.version}
            assert root is not None and isinstance(change, RepositoryPatch)
            opened = row.revert_pull_request_url if cancel else row.pull_request_url
            url = opened or await asyncio.to_thread(
                self._repository(root).open_pull_request, row, change, cancel=cancel
            )
        except Postponed as exc:
            logger.info("improvement %s postponed: %s", row.id, exc.reason)
            return self._later(row.version, known)
        except ApplyError as exc:
            logger.warning("improvement %s not applied: %s", row.id, exc.reason)
            row = await self._tell(client, row, "failed", reason=exc.reason)
            return {"version": row.version}
        if opened is None:
            row = await self._tell(client, row, "pull_request", pull_request_url=url)
        return {"version": row.version, "pull_request": url, "project": str(row.project_id)}

    async def _switch(self, row_id: UUID, change: LocalSettingChange, *, back: bool) -> None:
        if change.setting != "disable":
            raise ApplyError("unsupported_setting")
        try:
            # As the synchronization reads them, whatever the studio of the suggestion.
            hooks = await fetch_hook_projections(self._client, None, invalid=[])
            act = switch_back if back else disable_hook
            await asyncio.to_thread(act, self._home(), row_id, change.hook_key, hooks)
        except HookSyncConflictError as exc:
            raise Postponed("sync_busy") from exc
        except (HookSyncError, OSError) as exc:
            logger.warning("improvement: hook files unreadable (%s)", type(exc).__name__)
            raise ApplyError("write_failed") from exc

    async def _watch(
        self, client: StudioApiClient, row_id: UUID, known: Mapping[str, Any], root: Path
    ) -> dict[str, Any]:
        state = await asyncio.to_thread(
            self._repository(root).pull_request_state, known["pull_request"]
        )
        if state not in ("MERGED", "CLOSED"):
            return dict(known)
        row = await client.get_improvement(row_id)
        if state == "MERGED":
            row = await self._tell(client, row, "applied")
        else:
            row = await self._tell(client, row, "failed", reason="pull_request_closed")
        return {"version": row.version}

    async def _tell(
        self, client: StudioApiClient, row: Improvement, status: str, **fields: Any
    ) -> Improvement:
        return await client.execute_improvement(
            row.id,
            ImprovementExecution.model_validate(
                {"expected_version": row.version, "status": status, **fields}
            ),
        )
