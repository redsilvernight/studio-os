from __future__ import annotations

import json
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import pytest
from studio_client import cli
from studio_client.config import ClientConfig
from studio_client.daemon.runtime import InstanceLock
from studio_client.follow_check import FollowStatus, check_followed
from studio_client.outbox.store import OutboxStore, connect, partitioned_outbox_path
from studio_contracts.local.daemon_control import instance_lock_key
from studio_contracts.local.identity import IdentityBinding, ProfileRef
from studio_workspaces import register_workspace, write_app_origin

from tests.workspaces.factories import PROFILE, PROJECT_ID, make_config

NEW_PROFILE = PROFILE.model_copy(update={"server_origin": "https://new.example.test"})


def _git(repo: Path, *args: str) -> str:
    identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"]
    done = subprocess.run(
        ["git", "-C", str(repo), *identity, *args], check=True, capture_output=True, text=True
    )
    return done.stdout.strip()


@pytest.fixture
def linked(tmp_path: Path) -> tuple[Path, Path]:
    registry, repo = tmp_path / "registry", tmp_path / "repo"
    registry.mkdir()
    repo.mkdir()
    _git(repo, "init", "-q")
    _git(repo, "commit", "-q", "--allow-empty", "-m", "one")
    register_workspace(registry, PROFILE, PROJECT_ID, str(repo))
    write_app_origin(registry, PROFILE.server_origin)
    return registry, repo


@contextmanager
def _daemon(registry: Path, profile: ProfileRef = PROFILE) -> Iterator[None]:
    lock = InstanceLock(registry / "locks" / f"{instance_lock_key(profile)}.lock")
    assert lock.acquire()
    try:
        yield
    finally:
        lock.release()


def _observe(registry: Path, repo: Path, commit: str) -> None:
    binding = IdentityBinding(
        server_origin=PROFILE.server_origin, profile_id=PROFILE.profile_id, machine_id=uuid4()
    )
    connection = connect(partitioned_outbox_path(binding, root=registry / "outbox"))
    store = OutboxStore(connection)
    store.bind_identity(binding)
    store.set_sync_state(f"git_watcher:{repo}", {"commit_sha": commit, "branch": "dev"})
    connection.commit()
    connection.close()


def test_followed_needs_a_running_daemon_and_the_current_commit(
    linked: tuple[Path, Path],
) -> None:
    registry, repo = linked
    head = _git(repo, "rev-parse", "HEAD")
    with _daemon(registry):
        assert check_followed(repo, registry).status is FollowStatus.NOT_OBSERVED
        _observe(registry, repo, head)
        result = check_followed(repo, registry)
        assert (result.status, result.observed_commit) == (FollowStatus.FOLLOWED, head)
    assert check_followed(repo, registry).status is FollowStatus.DAEMON_STOPPED

    _git(repo, "commit", "-q", "--allow-empty", "-m", "two")
    with _daemon(registry):
        assert check_followed(repo, registry).status is FollowStatus.NOT_OBSERVED


def test_what_a_former_origin_observed_proves_nothing(linked: tuple[Path, Path]) -> None:
    registry, repo = linked
    _observe(registry, repo, _git(repo, "rev-parse", "HEAD"))
    write_app_origin(registry, NEW_PROFILE.server_origin)
    result = check_followed(repo, registry)
    assert (result.status, result.app_origin) == (
        FollowStatus.OTHER_ORIGIN,
        NEW_PROFILE.server_origin,
    )

    register_workspace(registry, NEW_PROFILE, PROJECT_ID, str(repo))
    with _daemon(registry, NEW_PROFILE):
        assert check_followed(repo, registry).status is FollowStatus.NOT_OBSERVED


def test_the_root_of_a_link_is_checked_through_its_repositories(tmp_path: Path) -> None:
    registry, root, repo = tmp_path / "registry", tmp_path / "root", tmp_path / "root" / "game"
    repo.mkdir(parents=True)
    _git(repo, "init", "-q")
    _git(repo, "commit", "-q", "--allow-empty", "-m", "one")
    config = make_config(uuid4(), str(root), [("game", str(repo))])
    (registry / "workspaces").mkdir(parents=True)
    path = registry / "workspaces" / f"{config.workspace_id}.json"
    path.write_text(config.model_dump_json(), encoding="utf-8")
    _observe(registry, repo, _git(repo, "rev-parse", "HEAD"))
    with _daemon(registry):
        assert check_followed(root, registry).status is FollowStatus.FOLLOWED
        assert check_followed(repo, registry).status is FollowStatus.FOLLOWED


def test_the_command_fails_for_an_unlinked_folder(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(SystemExit) as stopped:
        cli.main(
            ["workspaces", "check", "--path", str(tmp_path), "--registry-dir", str(tmp_path)]
            + ["--json"]
        )
    assert stopped.value.code == 1
    assert json.loads(capsys.readouterr().out)["status"] == "not_linked"


def test_the_client_falls_back_to_the_app_origin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("STUDIO_CLIENT_CONFIG_FILE", str(tmp_path / "config.toml"))
    monkeypatch.delenv("STUDIO_CLIENT_API_BASE_URL", raising=False)
    write_app_origin(tmp_path, "https://app.example.test")
    assert ClientConfig().api_base_url == "https://app.example.test"

    (tmp_path / "config.toml").write_text('api_base_url = "https://mine.example.test"\n')
    assert ClientConfig().api_base_url == "https://mine.example.test"
