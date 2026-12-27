from __future__ import annotations

import json
from pathlib import Path

import pytest
from studio_client import cli
from studio_client.config import ClientConfig
from studio_client.follow_check import FollowStatus, check_followed
from studio_client.outbox.store import OutboxStore, connect
from studio_workspaces import register_workspace, write_app_origin

from tests.workspaces.factories import PROFILE, PROJECT_ID


@pytest.fixture
def linked(tmp_path: Path) -> tuple[Path, Path]:
    registry, repo = tmp_path / "registry", tmp_path / "repo"
    registry.mkdir()
    repo.mkdir()
    register_workspace(registry, PROFILE, PROJECT_ID, str(repo))
    return registry, repo


def _observe(registry: Path, repo: Path) -> None:
    (registry / "outbox").mkdir()
    connection = connect(registry / "outbox" / "profile.sqlite3")
    OutboxStore(connection).set_sync_state(
        f"git_watcher:{repo}", {"commit_sha": "abc123", "branch": "dev"}
    )
    connection.commit()
    connection.close()


def test_a_link_alone_does_not_prove_the_folder_is_followed(linked: tuple[Path, Path]) -> None:
    registry, repo = linked
    write_app_origin(registry, PROFILE.server_origin)
    assert check_followed(repo, registry).status is FollowStatus.NOT_OBSERVED

    _observe(registry, repo)
    result = check_followed(repo, registry)
    assert (result.status, result.observed_commit) == (FollowStatus.FOLLOWED, "abc123")


def test_a_link_on_another_origin_is_not_followed(linked: tuple[Path, Path]) -> None:
    registry, repo = linked
    _observe(registry, repo)
    write_app_origin(registry, "https://new.example.test")
    result = check_followed(repo, registry)
    assert (result.status, result.server_origin, result.app_origin) == (
        FollowStatus.OTHER_ORIGIN,
        PROFILE.server_origin,
        "https://new.example.test",
    )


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
