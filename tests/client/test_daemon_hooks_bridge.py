"""``library_hooks.*``: consent from the local interface only, off by default."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
import studio_client
from pydantic import ValidationError
from studio_client.config import ClientConfig
from studio_client.daemon.hooks_bridge import LibraryHooksBridge
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.project_projections import RepoTarget
from studio_client.daemon.service import BridgeService, DaemonController
from studio_client.hook_sync import HookProjection
from studio_client.tokens import MemoryTokenStore
from studio_contracts.library import HookContent
from studio_contracts.local.common import LocalErrorCode
from studio_contracts.local.library_hooks import (
    LibraryHookChange,
    LibraryHookDisableRequest,
    LibraryHookEnableRequest,
    LibraryHookGetRequest,
    LibraryHookState,
)

ORIGIN = "https://studio.example"


def _hook(
    body: str = "echo one\n", *, version: int = 1, scope: str = "studio", key: str = "guard"
) -> HookProjection:
    content = HookContent.model_validate(
        {
            "content_schema": "studio.library.hook/v1",
            "event": "pre_tool",
            "matcher": "Bash",
            "scripts": [{"os": "any", "shell": "bash", "body": body}],
        }
    )
    return HookProjection(key, version, "active", scope, "Guard", content)


class _Env:
    def __init__(self, tmp_path: Path) -> None:
        self.home = tmp_path / "home"
        self.repo = tmp_path / "repo"
        self.home.mkdir()
        self.repo.mkdir()
        self.workspace_id = uuid4()
        self.project_id = uuid4()
        self.library = [_hook()]
        self.project_library = [_hook(scope="project", key="local-guard")]
        self.bridge = LibraryHooksBridge(
            ClientConfig(api_base_url=ORIGIN),
            MemoryTokenStore(),
            home=lambda: self.home,
            targets=lambda: (RepoTarget(self.workspace_id, self.project_id, self.repo),),
            load=lambda project: self.library + (self.project_library if project else []),
        )

    def script(self) -> Path:
        return self.home / ".claude" / "studio-hooks" / "guard.sh"

    def enable(self, key: str = "guard", **kwargs: Any) -> Any:
        detail = self.bridge.get(LibraryHookGetRequest(stable_key=key, **kwargs))
        return self.bridge.enable(
            LibraryHookEnableRequest(
                stable_key=key, fingerprint=detail.hook.fingerprint, confirmed=True, **kwargs
            )
        )


def test_list_is_off_by_default_and_writes_nothing(tmp_path: Path) -> None:
    env = _Env(tmp_path)

    hooks = env.bridge.list().hooks

    assert [(h.stable_key, h.origin, h.workspace_id, h.state, h.installed) for h in hooks] == [
        ("guard", "studio", None, LibraryHookState.DISABLED, False),
        ("local-guard", "project", env.workspace_id, LibraryHookState.DISABLED, False),
    ]
    assert list(env.home.iterdir()) == [] and list(env.repo.iterdir()) == []


def test_enable_installs_and_disable_removes(tmp_path: Path) -> None:
    env = _Env(tmp_path)

    enabled = env.enable()
    assert enabled.hook.state is LibraryHookState.ENABLED and enabled.hook.installed
    assert env.script().read_text(encoding="utf-8") == "echo one\n"

    env.script().write_text("echo edited\n", encoding="utf-8")
    disabled = env.bridge.disable(LibraryHookDisableRequest(stable_key="guard"))

    assert disabled.hook.state is LibraryHookState.DISABLED and not disabled.hook.installed
    assert disabled.backups_created
    assert not env.script().exists()
    settings = json.loads((env.home / ".claude" / "settings.json").read_text("utf-8"))
    assert "guard.sh" not in json.dumps(settings)


def test_project_hook_installs_in_its_checkout(tmp_path: Path) -> None:
    env = _Env(tmp_path)

    result = env.enable("local-guard", workspace_id=env.workspace_id)

    assert result.hook.installed
    assert (env.repo / ".claude" / "studio-hooks" / "local-guard.sh").is_file()
    assert not env.script().exists()


def test_changed_script_asks_again_and_shows_old_and_new(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    old = env.enable().hook.fingerprint
    env.library = [_hook("echo two\n", version=2)]

    detail = env.bridge.get(LibraryHookGetRequest(stable_key="guard"))

    assert detail.hook.state is LibraryHookState.NEEDS_RECONSENT
    assert detail.hook.installed and detail.hook.approved_version == 1
    assert detail.approved is not None and detail.approved.source is not None
    assert detail.source is not None
    assert (detail.approved.source.body, detail.source.body) == ("echo one\n", "echo two\n")
    assert detail.changes == [LibraryHookChange.SCRIPT]
    # An approval given for the old content does not cover the new one.
    with pytest.raises(LocalFeatureError) as caught:
        env.bridge.enable(
            LibraryHookEnableRequest(stable_key="guard", fingerprint=old, confirmed=True)
        )
    assert caught.value.error.code is LocalErrorCode.PLAN_EXPIRED
    assert env.script().read_text(encoding="utf-8") == "echo one\n"

    assert env.enable().hook.state is LibraryHookState.ENABLED
    assert env.script().read_text(encoding="utf-8") == "echo two\n"


def test_enable_replaces_a_foreign_script_instead_of_running_it(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    env.script().parent.mkdir(parents=True)
    env.script().write_text("echo foreign\n", encoding="utf-8")

    assert env.enable().backups_created
    assert env.script().read_text(encoding="utf-8") == "echo one\n"


def test_enable_requires_an_explicit_confirmation() -> None:
    with pytest.raises(ValidationError):
        LibraryHookEnableRequest.model_validate({"stable_key": "guard", "fingerprint": "0" * 64})


def _line(command: str, payload: dict[str, Any]) -> str:
    return json.dumps(
        {
            "protocol": "studio.local/v1",
            "kind": "request",
            "message_id": "m-1",
            "correlation_id": "c-1",
            "sent_at": "2026-01-01T00:00:00Z",
            "command": command,
            "payload": payload,
        }
    )


def test_bridge_refuses_activation_without_the_negotiated_capability(tmp_path: Path) -> None:
    controller = DaemonController(
        ClientConfig(api_base_url=ORIGIN),
        data_root=tmp_path,
        token_store=MemoryTokenStore(),
        skills_home=lambda: tmp_path,
    )
    answer = BridgeService(controller).handle_line(
        _line(
            "library_hooks.enable",
            {"stable_key": "guard", "fingerprint": "0" * 64, "confirmed": True},
        )
    )
    assert answer["kind"] == "error"
    assert answer["error"]["code"] == "capability_missing"


def test_no_remote_path_can_reach_hook_consent() -> None:
    """Consent is reachable from the CLI and the local bridge only: launches,
    Library events and sync loops never import the hook engine or its bridge."""
    root = Path(studio_client.__file__).parent
    sources = {p.relative_to(root).as_posix(): p.read_text("utf-8") for p in root.rglob("*.py")}

    def users(*needles: str) -> set[str]:
        return {name for name, text in sources.items() if any(n in text for n in needles)}

    assert users("studio_client.hook_sync import", "import hook_sync") == {
        "cli.py",
        "daemon/hooks_bridge.py",
    }
    assert users("daemon.hooks_bridge import", "import hooks_bridge") == {"daemon/service.py"}
    assert users("library_hooks.enable(") == {"daemon/service.py"}
