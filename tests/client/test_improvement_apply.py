"""Approved local settings and repository changes, on throwaway profiles and
repositories (docs/IMPROVEMENT_CONTRACT.md, sections 2 to 4)."""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import pytest
from studio_client.daemon import improvement_apply
from studio_client.daemon.improvement_apply import (
    ApplyError,
    ImprovementApplier,
    Postponed,
    Repository,
    disable_hook,
    restore,
    switch_back,
)
from studio_client.errors import StudioApiError
from studio_client.hook_sync import (
    HOOKS_LOCK,
    HookProjection,
    HookSyncConflictError,
    apply_hook_sync,
    plan_hook_sync,
    read_hook_state,
)
from studio_client.linked_files import projection_lock
from studio_client.outbox import OutboxStore, connect
from studio_contracts.improvements import (
    Improvement,
    ImprovementExecution,
    ImprovementState,
    RepositoryPatch,
)

from tests.client.test_hook_sync import _content, _Provider, _seed_settings

ID = UUID(int=7)
KEY = "graph-notice"


def _profile(home: Path, **content: Any) -> tuple[_Provider, tuple[HookProjection, ...]]:
    _seed_settings(home)
    provider = _Provider()
    provider.publish(KEY, 1, _content(**{"mode": "advisory", **content}))
    provider.publish("other", 1, _content("echo other\n", mode="advisory"))
    hooks = provider.projections()
    apply_hook_sync(plan_hook_sync(home, hooks, consent=[KEY, "other"]))
    return provider, hooks


def _files(home: Path) -> dict[str, bytes]:
    return {
        path.relative_to(home).as_posix(): path.read_bytes()
        for path in home.rglob("*")
        if path.is_file() and "backups" not in path.parts and path.suffix != ".lock"
    }


def _reason(error: pytest.ExceptionInfo[ApplyError]) -> str:
    return error.value.reason


# --- Local setting ------------------------------------------------------------------------


def test_a_hook_is_switched_off_then_restored_identical(tmp_path: Path) -> None:
    _, hooks = _profile(tmp_path)
    before = _files(tmp_path)
    script = tmp_path / ".claude" / "studio-hooks" / f"{KEY}.sh"
    source = tmp_path / ".agents" / "studio-hooks" / f"{KEY}.sh"
    linked = source.is_file() and os.path.samefile(script, source)

    disable_hook(tmp_path, ID, KEY, hooks)
    settings = (tmp_path / ".claude" / "settings.json").read_text("utf-8")
    assert KEY not in settings and "other" in settings and "my-own-guard" in settings
    assert not script.exists()
    assert plan_hook_sync(tmp_path, hooks).is_current  # the next pass keeps it off
    disable_hook(tmp_path, ID, KEY, hooks)  # repeated: nothing more

    restore(tmp_path, ID)
    assert _files(tmp_path) == before
    assert not linked or os.path.samefile(script, source)
    assert plan_hook_sync(tmp_path, hooks).is_current


@pytest.mark.parametrize(
    ("key", "content", "reason"),
    [
        ("git-guard", {}, "protected_key"),
        ("Git_Guard", {}, "protected_key"),
        (KEY, {"mode": "blocking"}, "blocking_hook"),
        ("unknown", {}, "hook_not_running"),
    ],
)
def test_a_forbidden_setting_is_refused_even_approved(
    tmp_path: Path, key: str, content: dict[str, Any], reason: str
) -> None:
    _, hooks = _profile(tmp_path, **content)
    before = _files(tmp_path)
    with pytest.raises(ApplyError) as error:
        disable_hook(tmp_path, ID, key, hooks)
    assert _reason(error) == reason
    assert _files(tmp_path) == before


def test_a_blocking_version_still_running_is_refused(tmp_path: Path) -> None:
    provider, _ = _profile(tmp_path, mode="blocking")
    provider.publish(KEY, 2, _content(mode="advisory"))
    with pytest.raises(ApplyError) as error:
        disable_hook(tmp_path, ID, KEY, provider.projections())
    assert _reason(error) == "blocking_hook"


def test_an_edited_script_is_not_overwritten(tmp_path: Path) -> None:
    _, hooks = _profile(tmp_path)
    script = tmp_path / ".claude" / "studio-hooks" / f"{KEY}.sh"
    script.write_text("echo mine\n", "utf-8")
    before = _files(tmp_path)
    with pytest.raises(ApplyError) as error:
        disable_hook(tmp_path, ID, KEY, hooks)
    assert _reason(error) == "file_modified"
    assert _files(tmp_path) == before


def test_a_file_saved_during_the_application_keeps_its_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, hooks = _profile(tmp_path)
    settings = tmp_path / ".claude" / "settings.json"
    before = _files(tmp_path)

    def late(plan: Any) -> Any:
        settings.write_text('{"model": "mine"}', "utf-8")
        return apply_hook_sync(plan)

    monkeypatch.setattr(improvement_apply, "apply_hook_sync", late)
    with pytest.raises(HookSyncConflictError):  # read again at the next pass
        disable_hook(tmp_path, ID, KEY, hooks)
    assert _files(tmp_path) == {**before, ".claude/settings.json": b'{"model": "mine"}'}


def test_a_choice_made_meanwhile_is_never_undone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, hooks = _profile(tmp_path)

    def late(plan: Any) -> Any:
        apply_hook_sync(plan_hook_sync(tmp_path, hooks, disable=[KEY]))
        return apply_hook_sync(plan)

    monkeypatch.setattr(improvement_apply, "apply_hook_sync", late)
    with pytest.raises(HookSyncConflictError):
        disable_hook(tmp_path, ID, KEY, hooks)
    state = read_hook_state(tmp_path)
    assert KEY in state.disabled and KEY not in state.active
    assert not list((tmp_path / ".studio-os" / "backups" / "improvements").glob("*.json"))


def test_a_command_edited_by_hand_is_kept(tmp_path: Path) -> None:
    _, hooks = _profile(tmp_path)
    settings = tmp_path / ".claude" / "settings.json"
    edited = re.sub(
        rf"({KEY}\.sh[^,\n]*?)(\\?\"?\",?\n)", r"\1 --mine\2", settings.read_text("utf-8")
    )
    assert edited.count("--mine") == 1
    json.loads(edited)
    settings.write_text(edited, "utf-8")
    before = _files(tmp_path)
    with pytest.raises(ApplyError) as error:
        disable_hook(tmp_path, ID, KEY, hooks)
    assert _reason(error) == "file_modified" and _files(tmp_path) == before


def test_a_failure_half_way_leaves_nothing_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, hooks = _profile(tmp_path)
    before = _files(tmp_path)

    def broken(plan: Any) -> Any:
        apply_hook_sync(plan)
        raise OSError("disk full")

    monkeypatch.setattr(improvement_apply, "apply_hook_sync", broken)
    with pytest.raises(ApplyError):
        disable_hook(tmp_path, ID, KEY, hooks)
    assert _files(tmp_path) == before


def test_restoring_never_drops_a_later_edit(tmp_path: Path) -> None:
    _, hooks = _profile(tmp_path)
    disable_hook(tmp_path, ID, KEY, hooks)
    settings = tmp_path / ".claude" / "settings.json"
    settings.write_text(settings.read_text("utf-8").replace("opus", "sonnet"), "utf-8")
    edited = _files(tmp_path)
    with pytest.raises(ApplyError) as error:
        restore(tmp_path, ID)
    assert _reason(error) == "file_modified"
    assert _files(tmp_path) == edited


# --- Repository ------------------------------------------------------------------------------


URL = "https://github.com/studio/game/pull/12"
DIFF = """diff --git a/docs/guide.md b/docs/guide.md
--- a/docs/guide.md
+++ b/docs/guide.md
@@ -1,2 +1,2 @@
 Un.
-Deux.
+Trois.
"""


def _git(root: Path, *args: str) -> str:
    done = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=True)
    return done.stdout.strip()


class _GitHub:
    """Real Git against a local bare repository; only GitHub itself is played."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []
        self.pull_request = ""
        self.head = ""
        self.creates = True
        self.state = "OPEN"
        self.signed_in = True

    def __call__(
        self, args: Sequence[str], cwd: Path, env: Mapping[str, str], text: bytes | None
    ) -> tuple[int, bytes]:
        if "gh" in Path(args[0]).stem.lower().split("."):
            call = list(args[1:])
            self.calls.append(call)
            if call[0] == "auth":
                return (0 if self.signed_in else 1), b""
            if call[:2] == ["pr", "create"]:
                if not self.creates:
                    return 1, b""
                self.pull_request = URL
                branch = call[call.index("--head") + 1]
                self.head = _git(cwd, "ls-remote", "origin", f"refs/heads/{branch}").split()[0]
                return 0, f"{URL}\n".encode()
            if call[1] == "view":
                return 0, self.state.encode()
            return 0, self.pull_request.encode() if self.head and self.head in call[-1] else b""
        if list(args[-3:]) == ["remote", "get-url", "origin"]:
            return 0, b"https://github.com/studio/game.git\n"
        return improvement_apply._run(args, cwd, env, text)


@pytest.fixture
def checkout(tmp_path: Path) -> Path:
    origin, root = tmp_path / "origin.git", tmp_path / "game"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "dev", str(origin)], check=True)
    subprocess.run(["git", "clone", "-q", str(origin), str(root)], check=True)
    for name, value in (
        ("user.name", "t"),
        ("user.email", "t@example.test"),
        ("core.autocrlf", "false"),
    ):
        _git(root, "config", name, value)
    _git(root, "checkout", "-q", "-B", "dev")
    (root / "docs").mkdir()
    (root / "docs" / "guide.md").write_bytes(b"Un.\nDeux.\n")
    (root / "other.txt").write_bytes(b"x\n")
    _git(root, "add", ".")
    _git(root, "commit", "-q", "-m", "base")
    _git(root, "push", "-q", "origin", "dev")
    return root


def _row(change: Mapping[str, Any], **fields: Any) -> Improvement:
    now = datetime.now(UTC)
    return Improvement.model_validate(
        {
            "id": ID,
            "version": 2,
            "created_at": now,
            "updated_at": now,
            "state_changed_at": now,
            "scope": "project",
            "project_id": UUID(int=1),
            "state": "approved",
            "action": change["action"],
            "cause": "error:a",
            "title": "--Corriger le guide",
            "summary": "Une ligne fausse.",
            "risk": "low",
            "change": change,
            **fields,
        }
    )


def _patch(root: Path, **fields: Any) -> tuple[Improvement, RepositoryPatch]:
    change = {
        "action": "repository_pr",
        "branch": "task/guide",
        "base_commit": _git(root, "rev-parse", "dev"),
        "diff": DIFF,
        **fields,
    }
    return _row(change), RepositoryPatch.model_validate(change)


def test_the_test_repository_receives_a_pull_request_never_merged(checkout: Path) -> None:
    github = _GitHub()
    (checkout / "other.txt").write_text("work in progress", "utf-8")
    before = (_git(checkout, "status", "--porcelain"), _git(checkout, "branch", "-a"))
    row, change = _patch(checkout)
    repository = Repository(checkout, github)
    assert repository.open_pull_request(row, change) == URL

    assert (_git(checkout, "status", "--porcelain"), before[1].split()[:2]) == (
        before[0],
        _git(checkout, "branch").split(),
    )
    _git(checkout, "fetch", "-q", "origin")
    assert _git(checkout, "show", "origin/task/guide:docs/guide.md") == "Un.\nTrois."
    assert _git(checkout, "diff", "--name-only", "origin/dev", "origin/task/guide") == (
        "docs/guide.md"
    )
    assert _git(checkout, "show", "origin/dev:docs/guide.md") == "Un.\nDeux."
    created = next(call for call in github.calls if call[:2] == ["pr", "create"])
    assert created[created.index("--base") + 1] == "dev"
    assert "--title=--Corriger le guide" in created
    assert not any("merge" in call for call in github.calls)

    # Cut before the server was told: the same branch and request are taken again.
    assert repository.open_pull_request(row, change) == URL
    assert sum(call[:2] == ["pr", "create"] for call in github.calls) == 1


def test_a_corrected_diff_never_takes_the_earlier_branch(checkout: Path) -> None:
    github = _GitHub()
    github.creates = False
    with pytest.raises(ApplyError) as error:
        Repository(checkout, github).open_pull_request(*_patch(checkout))
    assert _reason(error) == "pull_request_failed"
    github.creates = True
    corrected = _patch(checkout, diff=DIFF.replace("Trois.", "Corrige."))
    with pytest.raises(ApplyError) as error:
        Repository(checkout, github).open_pull_request(*corrected)
    assert _reason(error) == "branch_exists" and not github.pull_request

    # Its branch deleted, a closed request of the earlier diff is not taken for it.
    Repository(checkout, github).open_pull_request(*_patch(checkout))
    github.state = "CLOSED"
    _git(checkout, "push", "-q", "origin", ":refs/heads/task/guide")
    Repository(checkout, github).open_pull_request(*corrected)
    assert sum(call[:2] == ["pr", "create"] for call in github.calls) == 3
    _git(checkout, "fetch", "-q", "origin")
    assert _git(checkout, "show", "origin/task/guide:docs/guide.md") == "Un.\nCorrige."


def test_a_project_in_a_folder_of_its_repository(checkout: Path) -> None:
    folder = Repository(checkout / "docs", _GitHub())
    assert folder.open_pull_request(*_patch(checkout)) == URL
    late = _patch(checkout, branch="task/late")
    (checkout / "docs" / "guide.md").write_bytes(b"Zero.\nUn.\nDeux.\n")
    _git(checkout, "commit", "-q", "-am", "meanwhile")
    _git(checkout, "push", "-q", "origin", "dev")
    with pytest.raises(ApplyError) as error:
        folder.open_pull_request(*late)
    assert _reason(error) == "file_modified"


def test_a_link_is_never_turned_elsewhere(checkout: Path) -> None:
    target = subprocess.run(
        ["git", "hash-object", "-w", "--stdin"],
        cwd=checkout,
        input=b"docs/guide.md",
        capture_output=True,
        check=True,
    )
    entry = f"120000,{target.stdout.decode().strip()},link"
    _git(checkout, "update-index", "--add", "--cacheinfo", entry)
    _git(checkout, "commit", "-q", "-m", "link")
    _git(checkout, "push", "-q", "origin", "dev")
    end = "\\ No newline at end of file\n"
    diff = (
        "diff --git a/link b/link\n--- a/link\n+++ b/link\n@@ -1 +1 @@\n"
        f"-docs/guide.md\n{end}+.github/x\n{end}"
    )
    with pytest.raises(ApplyError) as error:
        Repository(checkout, _GitHub()).open_pull_request(*_patch(checkout, diff=diff))
    assert _reason(error) == "forbidden_path"


@pytest.mark.parametrize(
    ("fields", "reason"),
    [
        ({"diff": DIFF.replace("docs/guide.md", "CLAUDE.md")}, "forbidden_path"),
        ({"diff": DIFF.replace("docs/guide.md", ".github/workflows/ci.yml")}, "forbidden_path"),
        ({"diff": DIFF + "GIT binary patch\n"}, "unreadable_diff"),
        ({"base_commit": "0" * 40}, "unknown_base"),
        ({"diff": DIFF.replace("-Deux.", "-Autre.")}, "patch_rejected"),
    ],
)
def test_a_refused_patch_pushes_nothing(
    checkout: Path, fields: dict[str, Any], reason: str
) -> None:
    row, change = _patch(checkout, **fields)
    with pytest.raises(ApplyError) as error:
        Repository(checkout, _GitHub()).open_pull_request(row, change)
    assert _reason(error) == reason
    assert _git(checkout, "ls-remote", "origin", "refs/heads/task/*") == ""


def test_a_file_changed_since_stops_the_pull_request(checkout: Path) -> None:
    row, change = _patch(checkout)
    (checkout / "docs" / "guide.md").write_bytes(b"Un.\nDeux.\nPlus.\n")
    _git(checkout, "commit", "-q", "-am", "meanwhile")
    _git(checkout, "push", "-q", "origin", "dev")
    with pytest.raises(ApplyError) as error:
        Repository(checkout, _GitHub()).open_pull_request(row, change)
    assert _reason(error) == "file_modified"


def test_the_branch_of_someone_else_is_left_alone(checkout: Path) -> None:
    _git(checkout, "push", "-q", "origin", "dev:refs/heads/task/guide")
    theirs = _git(checkout, "rev-parse", "dev")
    row, change = _patch(checkout)
    with pytest.raises(ApplyError) as error:
        Repository(checkout, _GitHub()).open_pull_request(row, change)
    assert _reason(error) == "branch_exists"
    assert _git(checkout, "ls-remote", "origin", "refs/heads/task/guide").startswith(theirs)


def test_without_network_it_is_postponed_and_without_sign_in_it_fails(checkout: Path) -> None:
    row, change = _patch(checkout)
    github = _GitHub()
    github.signed_in = False
    with pytest.raises(ApplyError) as error:
        Repository(checkout, github).open_pull_request(row, change)
    assert _reason(error) == "github_unavailable" and not isinstance(error.value, Postponed)
    _git(checkout, "remote", "set-url", "origin", str(checkout / "missing"))
    with pytest.raises(Postponed):
        Repository(checkout, github).open_pull_request(row, change)


# --- Follow-up ---------------------------------------------------------------------------------


class _Server:
    def __init__(self, *rows: Improvement) -> None:
        self.rows = {row.id: row for row in rows}
        self.told: list[tuple[str, str | None]] = []
        self.requests = 0

    def for_studio(self, studio_id: UUID) -> _Server:
        return self

    async def list_improvements(
        self, state: ImprovementState, *, with_reverts: bool = False
    ) -> list[Improvement]:
        self.requests += 1
        return [
            row
            for row in self.rows.values()
            if row.state is state or (with_reverts and row.revert_requested_at)
        ]

    async def get_improvement(self, row_id: UUID) -> Improvement:
        self.requests += 1
        return self.rows[row_id]

    async def execute_improvement(self, row_id: UUID, data: ImprovementExecution) -> Improvement:
        row = self.rows[row_id]
        if row.version != data.expected_version:
            raise StudioApiError(status_code=409, error_code="version_conflict", message="")
        self.told.append((data.status, data.reason))
        update: dict[str, Any] = {"version": row.version + 1}
        if row.revert_requested_at:
            if data.status in ("applied", "failed"):
                update["revert_requested_at"] = None
            if data.status == "applied":
                update["state"] = ImprovementState.REVERTED
            if data.pull_request_url:
                update["revert_pull_request_url"] = data.pull_request_url
            self.rows[row_id] = row.model_copy(update=update)
            return self.rows[row_id]
        if data.status in ("applied", "failed"):
            update["state"] = ImprovementState(data.status)
        if data.pull_request_url:
            update["pull_request_url"] = data.pull_request_url
        self.rows[row_id] = row.model_copy(update=update)
        return self.rows[row_id]


class _Poste:
    def __init__(self, folder: Path, server: _Server, root: Path | None = None) -> None:
        self.machine_id = uuid4()
        self.now = datetime(2027, 1, 2, 12, tzinfo=UTC)
        self.github = _GitHub()
        self.applier = ImprovementApplier(
            OutboxStore(connect(folder / "outbox.db")),
            server,  # type: ignore[arg-type]
            self.machine_id,
            studios=lambda: [str(UUID(int=9))],
            checkout=lambda _: root,
            home=lambda: folder / "home",
            repository=lambda path: Repository(path, self.github),
            clock=lambda: self.now,
        )

    def hour(self) -> None:
        self.now += timedelta(hours=1)
        asyncio.run(self.applier.run())


def _setting(machine_id: UUID, **fields: Any) -> Improvement:
    change = {
        "action": "local_setting",
        "hook_key": KEY,
        "setting": "disable",
        "machine_id": str(machine_id),
        **fields,
    }
    return _row(change, scope="user", project_id=None)


def test_only_the_named_workstation_applies_a_setting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _, hooks = _profile(home)

    async def fetch(*_: Any, **__: Any) -> Sequence[HookProjection]:
        return hooks

    monkeypatch.setattr(improvement_apply, "fetch_hook_projections", fetch)
    server = _Server()
    poste = _Poste(tmp_path, server)
    server.rows[ID] = _setting(uuid4())
    before = _files(home)
    poste.hour()
    poste.hour()
    assert server.told == [] and _files(home) == before
    assert server.requests == 3  # two listings; the change of another one is read once

    server.rows[ID] = _setting(poste.machine_id).model_copy(update={"version": 8})
    asyncio.run(poste.applier.run())
    assert server.told == []  # one listing an hour
    poste.hour()
    assert server.told == [("started", None), ("applied", None)]
    assert server.rows[ID].state is ImprovementState.APPLIED
    assert not (home / ".claude" / "studio-hooks" / f"{KEY}.sh").exists()


def test_a_refusal_is_told_by_its_code(tmp_path: Path) -> None:
    server = _Server()
    poste = _Poste(tmp_path, server)
    server.rows[ID] = _setting(poste.machine_id, setting="restrict")
    poste.hour()
    assert server.told == [("started", None), ("failed", "unsupported_setting")]


@pytest.mark.parametrize(
    ("state", "end"),
    [("MERGED", ("applied", None)), ("CLOSED", ("failed", "pull_request_closed"))],
)
def test_a_repository_change_is_applied_once_merged_by_a_person(
    tmp_path: Path, checkout: Path, state: str, end: tuple[str, str | None]
) -> None:
    row, _ = _patch(checkout)
    server = _Server(row)
    poste = _Poste(tmp_path, server, checkout)
    poste.hour()
    assert server.told == [("started", None), ("pull_request", None)]
    assert (server.rows[ID].state, server.rows[ID].pull_request_url) == ("approved", URL)
    asked = server.requests
    poste.hour()
    assert len(server.told) == 2 and server.requests == asked + 1
    poste.github.state = state
    poste.hour()
    assert server.told[2:] == [end]


def test_a_postponed_change_is_tried_again(tmp_path: Path, checkout: Path) -> None:
    url = _git(checkout, "remote", "get-url", "origin")
    row, _ = _patch(checkout)
    server = _Server(row)
    poste = _Poste(tmp_path, server, checkout)
    _git(checkout, "remote", "set-url", "origin", str(tmp_path / "missing"))
    poste.hour()
    assert server.told == [("started", None)]
    _git(checkout, "remote", "set-url", "origin", url)
    poste.hour()
    assert server.told[-1] == ("pull_request", None)


def test_a_change_postponed_all_day_stays_under_the_limit(tmp_path: Path, checkout: Path) -> None:
    row, _ = _patch(checkout)
    server = _Server(row)
    poste = _Poste(tmp_path, server, checkout)
    _git(checkout, "remote", "set-url", "origin", str(tmp_path / "missing"))
    for _ in range(24):
        poste.hour()
    assert server.requests + len(server.told) <= 30  # 24 listings, then 3 tries
    assert set(server.told) == {("started", None)}


def test_a_server_failing_after_the_reservation_stays_under_the_limit(
    tmp_path: Path, checkout: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    row, _ = _patch(checkout)
    server = _Server(row)
    poste = _Poste(tmp_path, server, checkout)
    accept = server.execute_improvement

    async def down(row_id: UUID, data: ImprovementExecution) -> Improvement:
        if data.status == "pull_request":
            raise StudioApiError(status_code=503, error_code="down", message="")
        return await accept(row_id, data)

    monkeypatch.setattr(server, "execute_improvement", down)
    for _ in range(24):
        poste.hour()
    assert server.told == [("started", None)] * 3


def test_a_synchronization_in_progress_only_postpones(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _, hooks = _profile(home)

    async def fetch(*_: Any, **__: Any) -> Sequence[HookProjection]:
        return hooks

    monkeypatch.setattr(improvement_apply, "fetch_hook_projections", fetch)
    server = _Server()
    poste = _Poste(tmp_path, server)
    server.rows[ID] = _setting(poste.machine_id)
    with projection_lock(home, HookSyncConflictError, HOOKS_LOCK):
        poste.hour()
    assert server.told == [("started", None)]
    poste.hour()
    assert server.told[-1] == ("applied", None)


def test_the_record_holds_no_absolute_path(tmp_path: Path) -> None:
    _, hooks = _profile(tmp_path)
    disable_hook(tmp_path, ID, KEY, hooks)
    record = tmp_path / ".studio-os" / "backups" / "improvements" / f"{ID}.json"
    names = json.loads(record.read_text("utf-8"))["files"]
    assert ".claude/settings.json" in names and not any(Path(name).is_absolute() for name in names)


# --- Way back ------------------------------------------------------------------------------


def test_a_setting_goes_back_even_when_another_hook_moved_since(tmp_path: Path) -> None:
    provider, hooks = _profile(tmp_path)
    disable_hook(tmp_path, ID, KEY, hooks)
    settings = tmp_path / ".claude" / "settings.json"
    kept = json.loads(settings.read_text("utf-8"))
    kept["theirs"] = "kept"
    settings.write_text(json.dumps(kept), "utf-8")

    switch_back(tmp_path, ID, KEY, provider.projections())
    after = settings.read_text("utf-8")
    assert KEY in after and json.loads(after)["theirs"] == "kept"
    assert (tmp_path / ".claude" / "studio-hooks" / f"{KEY}.sh").exists()


def test_a_way_back_cut_before_telling_is_not_a_failure(tmp_path: Path) -> None:
    _, hooks = _profile(tmp_path)
    before = _files(tmp_path)
    with pytest.raises(ApplyError) as error:
        switch_back(tmp_path, ID, "unknown", hooks)
    assert _reason(error) == "no_backup"
    disable_hook(tmp_path, ID, KEY, hooks)
    switch_back(tmp_path, ID, KEY, hooks)
    switch_back(tmp_path, ID, KEY, hooks)
    assert _files(tmp_path) == before


def test_a_version_never_approved_is_not_switched_on(tmp_path: Path) -> None:
    provider, hooks = _profile(tmp_path)
    disable_hook(tmp_path, ID, KEY, hooks)
    settings = tmp_path / ".claude" / "settings.json"
    kept = json.loads(settings.read_text("utf-8"))
    settings.write_text(json.dumps({**kept, "theirs": 1}), "utf-8")
    provider.publish(KEY, 2, _content("echo newer\n", mode="advisory"))
    before = _files(tmp_path)
    with pytest.raises(ApplyError) as error:
        switch_back(tmp_path, ID, KEY, provider.projections())
    assert _reason(error) == "hook_changed" and _files(tmp_path) == before


def test_a_repository_change_is_cancelled_by_a_request_never_merged(
    tmp_path: Path, checkout: Path
) -> None:
    row, change = _patch(checkout)
    github = _GitHub()
    Repository(checkout, github).open_pull_request(row, change)
    _git(checkout, "fetch", "-q", "origin")
    _git(checkout, "merge", "-q", "--ff-only", "origin/task/guide")
    (checkout / "docs" / "later.md").write_bytes(b"x\n")
    _git(checkout, "add", ".")
    _git(checkout, "commit", "-q", "-m", "later")
    _git(checkout, "push", "-q", "origin", "dev")

    asked = row.model_copy(
        update={
            "state": ImprovementState.APPLIED,
            "revert_requested_at": datetime.now(UTC),
            "pull_request_url": URL,
        }
    )
    server = _Server(asked)
    poste = _Poste(tmp_path, server, checkout)
    poste.hour()
    assert server.told == [("started", None), ("pull_request", None)]
    _git(checkout, "fetch", "-q", "origin")
    branch = f"origin/task/annuler-{ID}"
    assert _git(checkout, "show", f"{branch}:docs/guide.md") == "Un.\nDeux."
    assert _git(checkout, "diff", "--name-only", "origin/dev", branch) == "docs/guide.md"
    assert not any("merge" in call for call in poste.github.calls)
    poste.github.state = "MERGED"
    poste.hour()
    assert server.rows[ID].state is ImprovementState.REVERTED


def test_lines_changed_since_stop_the_cancellation(checkout: Path) -> None:
    row, change = _patch(checkout)  # never merged: nothing to take back
    with pytest.raises(ApplyError) as error:
        Repository(checkout, _GitHub()).open_pull_request(row, change, cancel=True)
    assert _reason(error) == "patch_rejected"
