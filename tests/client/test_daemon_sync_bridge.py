"""The synchronization screen (`sync.*`), on a throwaway home and a fake Library."""

from __future__ import annotations

import json
from collections.abc import Callable
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from studio_client.bootstrap import BackupEntry, _write_journal
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryContextItem
from studio_client.daemon import project_projections, skills_bridge, sync_bridge
from studio_client.daemon.hooks_bridge import LibraryHooksBridge
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.project_projections import RepoTarget, sync_projects
from studio_client.daemon.sync_bridge import SyncBridge
from studio_client.drift import hash_text
from studio_client.hook_sync import ProjectHooks
from studio_client.outbox.models import OutboxTable
from studio_client.outbox.store import OutboxStore, connect, transaction
from studio_client.projection_source import ProjectionBundle
from studio_client.repo_projection import sync_repo
from studio_client.tokens import MemoryTokenStore
from studio_contracts.library import LibraryScope
from studio_contracts.local.sync import (
    SyncAutoLinkRequest,
    SyncHookDecisionRequest,
    SyncLegacyActionRequest,
    SyncMigrationApplyRequest,
    SyncMigrationUndoRequest,
    SyncPendingActionRequest,
    SyncResolveRequest,
    SyncRestoreRequest,
    SyncState,
    SyncTarget,
)

from tests.client.test_library_global_sync import item, sync
from tests.client.test_repo_projection import _git

ORIGIN = "https://studio.example"
RULE = ".agents/rules/projet.md"


@pytest.fixture(autouse=True, scope="module")
def _cleanup_transfer_storage() -> None:
    """Only files here: the shared fixture would connect to PostgreSQL and MinIO."""


class _Client:
    """The only server calls left once the Library reads are replaced."""

    note = {"version": 7}

    def __init__(self, *_: object) -> None: ...

    async def __aenter__(self) -> _Client:
        return self

    async def __aexit__(self, *_: object) -> None: ...

    async def list_library_resources(self, *, kind: str, limit: int) -> list[Any]:
        return [
            SimpleNamespace(stable_key="canon", scope=LibraryScope.STUDIO, active_version=2),
            SimpleNamespace(stable_key="mine", scope=LibraryScope.USER, active_version=1),
        ]

    async def _request(self, *_: object) -> Any:
        return SimpleNamespace(json=lambda: self.note)


class _Env:
    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.home = tmp_path / "home"
        self.home.mkdir()
        self.data = tmp_path / "data"
        self.repo = tmp_path / "jeu"
        self.repo.mkdir()
        _git(self.repo, "init", "-q", "-b", "main")
        (self.repo / "README.md").write_text("x\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-qm", "init")
        self.items: list[LibraryContextItem] = [
            item("canon", "rule", "Règle"),
            item("play", "skill", "Jouer"),
        ]
        self.bundle = ProjectionBundle(rules={"projet": ([], "Règle du projet.")})
        self.target = RepoTarget(uuid4(), uuid4(), self.repo)
        self.published: list[tuple[str, str, str, UUID | None]] = []
        self.runtime: Any = None
        tokens = MemoryTokenStore()
        tokens.set_token(ORIGIN, "tok")
        config = ClientConfig(
            api_base_url=f"{ORIGIN}/api/v1", profile_id="main", machine_id=uuid4()
        )

        async def items(
            _client: object, _project: object, *, selection: Any = None, **_: object
        ) -> list[LibraryContextItem]:
            return [
                row
                for row in self.items
                if selection is None or row.stable_key in selection.get(row.library_kind, set())
            ]

        async def bundle(*_: object, **__: object) -> ProjectionBundle:
            return self.bundle

        async def project_items(
            _client: object, _project: UUID, kind: str, name: str
        ) -> list[LibraryContextItem]:
            text = self.bundle.rules[name][1]
            return [replace(item(name, kind, text), scope="project")]

        async def publish(
            _client: object, draft: Any, scope: Any = LibraryScope.USER, project: Any = None
        ) -> None:
            self.published.append((draft.stable_key, draft.text, scope.value, project))
            self.items = [
                replace(row, text=draft.text, version=row.version + 1)
                if row.stable_key == draft.stable_key
                else row
                for row in self.items
            ]

        monkeypatch.setattr(sync_bridge, "StudioApiClient", _Client)
        monkeypatch.setattr(skills_bridge, "StudioApiClient", _Client)
        monkeypatch.setattr(project_projections, "StudioApiClient", _Client)
        monkeypatch.setattr(skills_bridge, "fetch_library_projections", items)
        monkeypatch.setattr("studio_client.migration.fetch_library_projections", items)
        monkeypatch.setattr(
            "studio_client.migration.fetch_hook_projections", lambda *_, **__: _nothing()
        )
        monkeypatch.setattr("studio_client.migration.fetch_projection_bundle", bundle)
        monkeypatch.setattr(sync_bridge, "fetch_projection_bundle", bundle)
        monkeypatch.setattr(project_projections, "fetch_projection_bundle", bundle)
        monkeypatch.setattr(sync_bridge, "_project_items_of", project_items)
        monkeypatch.setattr(skills_bridge, "_publish_override", publish)
        self.config, self.tokens = config, tokens
        self.bridge = SyncBridge(
            config,
            tokens,
            home=lambda: self.home,
            data_root=self.data,
            targets=lambda: [self.target],
            runtime=lambda: self.runtime,
            hooks=LibraryHooksBridge(
                config,
                tokens,
                home=lambda: self.home,
                targets=lambda: [self.target],
                load=lambda: [],
                load_project=lambda _: ProjectHooks(()),
            ),
        )

    def install(self) -> None:
        sync(self.home, *self.items)
        sync_repo(self.repo, self.bundle, home=self.home)

    def state(self, key: str) -> SyncState:
        return next(row.state for row in self.bridge.overview().items if row.stable_key == key)

    def resolve(self, target: SyncTarget, choice: Any) -> Any:
        seen = self.bridge.compare(target)
        return self.bridge.resolve(
            SyncResolveRequest(
                target=target, choice=choice, preview_hash=seen.preview_hash, confirmed=True
            )
        )

    def file(self) -> SyncTarget:
        return SyncTarget(workspace_id=self.target.workspace_id, path=RULE)


async def _nothing() -> list[Any]:
    return []


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> _Env:
    return _Env(tmp_path, monkeypatch)


CANON = SyncTarget(kind="rule", stable_key="canon")


def _reason(call: Callable[[], object]) -> str:
    with pytest.raises(LocalFeatureError) as caught:
        call()
    return str(caught.value.error.details["reason"])


def _edit(path: Path, text: str = "ma version\n") -> None:
    path.write_text(text, encoding="utf-8")


def test_the_overview_follows_the_files_and_names_no_path_of_the_machine(env: _Env) -> None:
    assert env.state("canon") is SyncState.MISSING
    env.install()
    seen = env.bridge.overview()
    assert {row.stable_key: row.state for row in seen.items} == {
        "canon": SyncState.CURRENT,
        "play": SyncState.CURRENT,
    }
    assert {row.mode for row in seen.items} <= {"link", "copy"}
    project = seen.projects[0]
    assert (project.name, project.error, project.files) == ("jeu", None, [])
    assert [(row.stable_key, row.kind) for row in project.items] == [("projet", "rule")]
    assert project.checkouts[0].main and project.checkouts[0].current
    assert RULE in project.ignored
    text = seen.model_dump_json()
    assert str(env.home.parent.name) not in text


def test_an_element_of_several_layers_is_listed_once_with_what_it_hides(
    env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def listed(_client: object, *, kind: str, limit: int) -> list[Any]:
        scopes = (LibraryScope.PLATFORM, LibraryScope.STUDIO)
        rows = [SimpleNamespace(stable_key="canon", scope=s, active_version=2) for s in scopes]
        return [*rows, SimpleNamespace(stable_key="play", scope=scopes[0], active_version=1)]

    monkeypatch.setattr(_Client, "list_library_resources", listed)
    seen = [("canon", "studio", "platform"), ("play", "studio", "platform")]
    assert sorted((r.stable_key, r.origin, r.replaces) for r in env.bridge.overview().items) == seen
    env.items = [replace(row, scope="user") for row in env.items]
    seen = [("canon", "user", "studio"), ("play", "user", "platform")]
    assert sorted((r.stable_key, r.origin, r.replaces) for r in env.bridge.overview().items) == seen


def test_keeping_a_file_here_holds_until_the_next_version(env: _Env) -> None:
    env.install()
    path = env.home / ".agents/rules/canon.md"
    _edit(path)
    assert env.state("canon") is SyncState.MODIFIED
    env.resolve(CANON, "here")
    assert env.state("canon") is SyncState.KEPT
    assert "ma version" in path.read_text(encoding="utf-8")
    env.items[0] = item("canon", "rule", "Règle v2", version=2)
    assert env.state("canon") is SyncState.MODIFIED


def test_the_studio_version_replaces_the_edit_and_can_be_undone(env: _Env) -> None:
    env.install()
    path = env.home / ".agents/rules/canon.md"
    _edit(path)
    env.resolve(CANON, "shared")
    assert "Règle" in path.read_text(encoding="utf-8")
    assert env.state("canon") is SyncState.CURRENT
    backup = env.bridge.overview().backups[0]
    done = env.bridge.restore(SyncRestoreRequest(backup_id=backup.backup_id, confirmed=True))
    assert path.read_text(encoding="utf-8") == "ma version\n"
    # The next pass would undo it: automatic synchronization stops, and it is said.
    assert done.notices and not env.bridge.overview().auto_sync


@pytest.mark.parametrize(("choice", "scope"), [("mine", "user"), ("studio", "studio")])
def test_the_local_text_is_published_then_applied(env: _Env, choice: str, scope: str) -> None:
    env.install()
    _edit(env.home / ".agents/rules/canon.md")
    env.resolve(CANON, choice)
    assert [(key, text.strip(), where) for key, text, where, _ in env.published] == [
        ("canon", "ma version", scope)
    ]
    assert env.state("canon") is SyncState.CURRENT


def test_a_choice_on_an_older_comparison_is_refused(env: _Env) -> None:
    env.install()
    path = env.home / ".agents/rules/canon.md"
    _edit(path)
    seen = env.bridge.compare(CANON)
    _edit(path, "encore autre chose\n")
    request = SyncResolveRequest(
        target=CANON, choice="shared", preview_hash=seen.preview_hash, confirmed=True
    )
    assert _reason(lambda: env.bridge.resolve(request)) == "preview_changed"
    assert path.read_text(encoding="utf-8") == "encore autre chose\n"


def test_an_unknown_and_an_unreadable_file_are_told_apart(env: _Env) -> None:
    path = env.home / ".agents/rules/canon.md"
    path.parent.mkdir(parents=True)
    _edit(path)
    assert env.state("canon") is SyncState.UNKNOWN
    path.write_bytes(b"\xff\xfe\x00")
    assert env.state("canon") is SyncState.UNREADABLE
    assert not env.bridge.compare(CANON).publishable
    env.resolve(CANON, "shared")
    assert env.state("canon") is SyncState.CURRENT


def test_a_retired_element_edited_here_can_only_be_kept(env: _Env) -> None:
    env.install()
    _edit(env.home / ".agents/rules/canon.md")
    env.items[0] = replace(env.items[0], deprecated=True)
    assert [row.stable_key for row in env.bridge.overview().retired] == ["canon"]
    assert _reason(lambda: env.resolve(CANON, "shared")) == "refused"
    env.resolve(CANON, "here")
    assert env.bridge.overview().retired == []


def test_an_unattended_removal_is_announced(env: _Env, monkeypatch: pytest.MonkeyPatch) -> None:
    env.install()
    env.items[0] = replace(env.items[0], deprecated=True)
    monkeypatch.setattr(skills_bridge, "_fetch_projections", lambda *_: env.items)
    data_root = env.bridge._data_root
    runner = skills_bridge._AutoSyncRunner(
        env.bridge._config, env.bridge._token_store, env.home, data_root
    )
    assert runner._run() is False
    assert [(row.kind, row.stable_key, row.change) for row in env.bridge.overview().changes] == [
        ("rule", "canon", "removed")
    ]


@pytest.mark.parametrize("choice", ["here", "shared", "mine", "project"])
def test_a_project_conflict_offers_the_same_choices(env: _Env, choice: str) -> None:
    env.install()
    path = env.repo / RULE
    _edit(path)
    seen = env.bridge.compare(env.file())
    assert seen.publishable and "ma version" in seen.diff
    assert env.bridge.overview().projects[0].files[0].state is SyncState.MODIFIED
    if choice in ("mine", "project"):
        # What the server answers once it is published: the local text.
        env.bundle = replace(env.bundle, rules={"projet": ([], "Règle du projet.")})
    env.resolve(env.file(), choice)
    kept = choice == "here"
    assert ("ma version" in path.read_text(encoding="utf-8")) is kept
    scopes = {"mine": ["user"], "project": ["project"]}.get(choice, [])
    assert [row[2] for row in env.published] == scopes
    assert all(row[3] == env.target.project_id for row in env.published)
    files = env.bridge.overview().projects[0].files
    assert {row.state for row in files} == ({SyncState.KEPT} if kept else set())
    if kept:
        # The background pass has nothing to say about it either.
        sync_projects(env.config, env.tokens, [env.target], env.data, home=env.home, write=True)
        assert project_projections.project_projections_status(env.data).updates == []
        env.bundle = replace(env.bundle, rules={"projet": ([], "Nouvelle règle.")})
        assert env.bridge.overview().projects[0].files[0].state is SyncState.MODIFIED


def test_an_unreadable_project_file_is_never_published(env: _Env) -> None:
    env.install()
    (env.repo / RULE).write_bytes(b"\xff\xfe\x00")
    seen = env.bridge.compare(env.file())
    assert seen.state is SyncState.UNREADABLE and not seen.publishable
    assert _reason(lambda: env.resolve(env.file(), "project")) == "file_not_utf8"
    env.resolve(env.file(), "shared")
    assert env.bridge.overview().projects[0].files == []


def test_the_tidying_is_shown_applied_and_undone(env: _Env) -> None:
    env.install()
    old = env.repo / ".claude/rules/canon.md"
    old.parent.mkdir(parents=True, exist_ok=True)
    old.write_text("ancienne copie\n", encoding="utf-8")
    entry = BackupEntry(
        ".claude/rules/canon.md", "created", None, f"sha256:{hash_text('ancienne copie' + chr(10))}"
    )
    _write_journal(env.repo, env.repo / ".studio-os/backups/bootstrap/20260101T000000Z", [entry])
    env.bundle = replace(env.bundle, shared=frozenset({("rule", "canon")}))
    workspace = env.target.workspace_id
    shown = env.bridge.migration_preview(workspace)
    assert shown.writes and not shown.undo_available
    assert str(env.home.parent.name) not in shown.model_dump_json()
    apply = SyncMigrationApplyRequest(
        workspace_id=workspace, fingerprint=shown.fingerprint, confirmed=True
    )
    assert env.bridge.migration_apply(apply).files
    assert not old.exists()
    assert _reason(lambda: env.bridge.migration_apply(apply)) == "migration_refused"
    assert env.bridge.migration_preview(workspace).undo_available
    env.bridge.migration_undo(SyncMigrationUndoRequest(workspace_id=workspace, confirmed=True))
    assert old.exists()


def test_a_refused_note_is_corrected_and_a_conflict_takes_the_server_version(
    env: _Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "outbox.sqlite3"
    note = str(uuid4())
    with closing(connect(path)) as conn, transaction(conn):
        store = OutboxStore(conn)
        for key, method, target, body, error in (
            ("k1", "POST", "", {"title": "Accès", "body": "clé"}, "vault_secret_detected note=x"),
            ("k2", "PATCH", f"/{note}", {"body": "moi", "expected_version": 2}, ""),
        ):
            store.enqueue_mutation(key, "vault_note", method, f"/api/v1/vault/notes{target}", body)
            store.move_to_dead_letter(
                OutboxTable.MUTATIONS, key, error or f"vault_version_conflict note={note}"
            )
    env.runtime = SimpleNamespace(
        outbox_path=path, send_now=lambda: True, missing_repositories=lambda: []
    )
    monkeypatch.setattr(sync_bridge, "inspect_legacy_outbox", lambda: SimpleNamespace(counts={}))
    failed = {row.reason: row for row in env.bridge.pending().sendings}
    assert failed["secret"].content == "clé"
    assert failed["conflict"].note_id == UUID(note)
    for reason, text in (("secret", "sans clé"), ("conflict", None)):
        env.bridge.pending_action(
            SyncPendingActionRequest(
                action="retry", id=failed[reason].id, content=text, confirmed=True
            )
        )
    with closing(connect(path)) as conn:
        rows = [row.payload for row in OutboxStore(conn).list_pending(OutboxTable.MUTATIONS)]
        assert OutboxStore(conn).dead_letters() == []
    assert {"title": "Accès", "body": "sans clé"} in rows
    assert {"body": "moi", "expected_version": 7} in rows
    assert json.dumps(rows)


def test_the_old_queue_needs_its_word_and_the_settings_are_kept(env: _Env) -> None:
    assert (
        _reason(
            lambda: env.bridge.legacy_action(
                SyncLegacyActionRequest(action="discard", confirmation="oui")
            )
        )
        == "refused"
    )
    env.bridge.auto_link(SyncAutoLinkRequest(enabled=True))
    decision = SyncHookDecisionRequest(action="refuse", stable_key="guard", fingerprint="a" * 64)
    env.bridge.hook_decision(decision)
    seen = env.bridge.overview()
    assert seen.auto_link and [row.stable_key for row in seen.hook_refusals] == ["guard"]
    env.bridge.auto_link(SyncAutoLinkRequest(enabled=False))
    env.bridge.hook_decision(SyncHookDecisionRequest(action="reopen", stable_key="guard"))
    seen = env.bridge.overview()
    assert not seen.auto_link and seen.hook_refusals == []


def test_a_folder_that_leads_elsewhere_is_reported_not_written(env: _Env, tmp_path: Path) -> None:
    import subprocess

    elsewhere = tmp_path / "ailleurs"
    elsewhere.mkdir()
    (env.home / ".agents").mkdir()
    link = env.home / ".agents" / "rules"
    try:
        link.symlink_to(elsewhere, target_is_directory=True)
    except OSError:
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(elsewhere)], check=True)
    assert env.state("canon") is SyncState.REDIRECTED
    assert list(elsewhere.iterdir()) == []
