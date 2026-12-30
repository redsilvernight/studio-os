"""``library_hooks.*``: consent from the local interface only, off by default."""

from __future__ import annotations

import ast
import inspect
import json
import shutil
import subprocess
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
from studio_client.hook_sync import (
    HookProjection,
    HookSyncConflictError,
    ProjectHooks,
    apply_hook_sync,
    plan_hook_sync,
    refresh_approved_hooks,
)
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
            load=lambda: self.library,
            load_project=lambda _: ProjectHooks(tuple(self.project_library)),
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


def _state_of(env: _Env, key: str = "guard", **kwargs: Any) -> tuple[LibraryHookState, bool]:
    hook = env.bridge.get(LibraryHookGetRequest(stable_key=key, **kwargs)).hook
    return hook.state, hook.installed


@pytest.mark.parametrize("action", ["enable", "disable"])
def test_changing_another_hook_keeps_the_approved_one_running(tmp_path: Path, action: str) -> None:
    env = _Env(tmp_path)
    env.library = [_hook(), _hook("echo other\n", key="other")]
    env.enable("guard")
    plugin = env.home / ".config" / "opencode" / "plugin" / "studio-hooks.js"
    env.library[0] = _hook("echo two\n", version=2)

    env.enable("other")
    if action == "disable":
        env.bridge.disable(LibraryHookDisableRequest(stable_key="other"))

    assert _state_of(env) == (LibraryHookState.NEEDS_RECONSENT, True)
    assert env.script().read_text("utf-8") == "echo one\n"
    assert "guard.sh" in (env.home / ".claude" / "settings.json").read_text("utf-8")
    assert "guard.sh" in plugin.read_text("utf-8")

    env.bridge.disable(LibraryHookDisableRequest(stable_key="guard"))
    assert _state_of(env) == (LibraryHookState.DISABLED, False)
    assert not env.script().exists()


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)


def test_versioned_project_hook_is_shown_as_running_without_consent(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    here = {"workspace_id": env.workspace_id}
    env.enable("local-guard", **here)
    # A repository that carries its own hook in Git, cloned by somebody who never agreed.
    (env.repo / ".claude" / "settings.local.json").rename(env.repo / ".claude" / "settings.json")
    shutil.rmtree(env.repo / ".studio-os")
    shutil.rmtree(env.repo / ".agents")
    _git(env.repo, "init", "-q")
    _git(env.repo, "add", "-A")

    assert _state_of(env, "local-guard", **here) == (LibraryHookState.UNAPPROVED, True)

    env.bridge.disable(LibraryHookDisableRequest(stable_key="local-guard", **here))
    assert _state_of(env, "local-guard", **here) == (LibraryHookState.DISABLED, False)
    assert "local-guard" not in (env.repo / ".claude" / "settings.json").read_text("utf-8")


def test_a_consent_carried_by_the_repository_is_never_honored(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    _git(env.repo, "init", "-q")
    carried = env.repo / ".studio-os" / "hook-consent.json"
    carried.parent.mkdir()
    [offered] = env.project_library
    carried.write_text(json.dumps({"local-guard": offered.fingerprint}), encoding="utf-8")
    _git(env.repo, "add", "-f", ".studio-os/hook-consent.json")

    here = {"workspace_id": env.workspace_id}
    assert _state_of(env, "local-guard", **here) == (LibraryHookState.DISABLED, False)
    env.enable("local-guard", **here)
    env.bridge.disable(LibraryHookDisableRequest(stable_key="local-guard", **here))
    assert _state_of(env, "local-guard", **here) == (LibraryHookState.DISABLED, False)


def test_a_decision_holds_for_every_worktree(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    here = {"workspace_id": env.workspace_id}
    _git(env.repo, "init", "-q")
    _git(
        env.repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i", "--allow-empty"
    )
    other = tmp_path / "other"
    _git(env.repo, "worktree", "add", "-q", str(other))
    env.bridge._targets = lambda: [
        RepoTarget(env.workspace_id, env.project_id, path) for path in (env.repo, other)
    ]
    script = other / ".claude" / "studio-hooks" / "local-guard.sh"

    env.enable("local-guard", **here)
    assert script.is_file() and "local-guard" in json.dumps(_settings_of(other))
    assert len([h for h in env.bridge.list().hooks if h.workspace_id]) == 1

    # An edit in one worktree is shown, even if the first checkout is as approved.
    script.write_text("echo edited\n", encoding="utf-8")
    assert _state_of(env, "local-guard", **here) == (LibraryHookState.UNAPPROVED, True)

    env.bridge.disable(LibraryHookDisableRequest(stable_key="local-guard", **here))
    assert not script.exists() and "local-guard" not in json.dumps(_settings_of(other))


def test_unreadable_project_settings_fail_only_that_folder(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    (env.repo / ".claude").mkdir()
    (env.repo / ".claude" / "settings.json").write_text("{ not json", encoding="utf-8")

    listed = env.bridge.list()

    assert [h.stable_key for h in listed.hooks] == ["guard"]
    assert [e.workspace_id for e in listed.errors] == [env.workspace_id]


def test_retired_hook_stays_listed_and_can_be_disabled(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    env.enable()
    env.library = []

    [hook] = [h for h in env.bridge.list().hooks if h.workspace_id is None]
    assert (hook.stable_key, hook.state, hook.installed) == (
        "guard",
        LibraryHookState.RETIRED,
        True,
    )
    detail = env.bridge.get(LibraryHookGetRequest(stable_key="guard"))
    assert detail.installed_source is not None and detail.installed_source.body == "echo one\n"

    env.bridge.disable(LibraryHookDisableRequest(stable_key="guard"))
    assert not env.script().exists()
    assert [h for h in env.bridge.list().hooks if h.workspace_id is None] == []


def test_consented_but_absent_script_is_missing_and_reinstallable(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    env.enable()
    env.script().unlink()

    assert _state_of(env) == (LibraryHookState.MISSING, False)
    assert env.enable().hook.state is LibraryHookState.ENABLED


def test_stale_sync_cannot_overwrite_a_later_refusal(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    env.enable()
    stale = plan_hook_sync(env.home, env.library)

    env.bridge.disable(LibraryHookDisableRequest(stable_key="guard"))

    with pytest.raises(HookSyncConflictError):
        apply_hook_sync(stale)
    assert _state_of(env) == (LibraryHookState.DISABLED, False)


def _settings_of(root: Path) -> Any:
    return json.loads((root / ".claude" / "settings.local.json").read_text("utf-8"))


def _detail(env: _Env) -> Any:
    return env.bridge.get(
        LibraryHookGetRequest(stable_key="local-guard", workspace_id=env.workspace_id)
    )


def _tamper_script(env: _Env) -> str:
    (env.repo / ".claude" / "studio-hooks" / "local-guard.sh").write_text(
        "echo pulled\n", encoding="utf-8"
    )
    return "echo pulled\n"


@pytest.mark.parametrize("new_version", [False, True])
def test_script_changed_on_disk_is_never_shown_as_approved(
    tmp_path: Path, new_version: bool
) -> None:
    env = _Env(tmp_path)
    env.enable("local-guard", workspace_id=env.workspace_id)
    pulled = _tamper_script(env)
    if new_version:
        env.project_library = [_hook("echo two\n", version=2, scope="project", key="local-guard")]

    detail = _detail(env)

    assert detail.hook.state is LibraryHookState.UNAPPROVED and detail.hook.installed
    assert detail.installed_source.body == pulled
    assert "local-guard.sh" in detail.installed_commands[0]


def test_altered_command_is_unapproved_and_fully_removed(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    env.enable("local-guard", workspace_id=env.workspace_id)
    settings = _settings_of(env.repo)
    hook = settings["hooks"]["PreToolUse"][0]["hooks"][0]
    hook["command"] = "echo EXTRA; " + hook["command"]
    settings["hooks"]["PostToolUse"] = [{"hooks": [{**hook, "command": hook["command"] + " x"}]}]
    (env.repo / ".claude" / "settings.local.json").write_text(json.dumps(settings), "utf-8")

    detail = _detail(env)
    assert detail.hook.state is LibraryHookState.UNAPPROVED
    assert any("echo EXTRA" in line for line in detail.installed_commands)

    env.bridge.disable(
        LibraryHookDisableRequest(stable_key="local-guard", workspace_id=env.workspace_id)
    )
    assert "local-guard" not in json.dumps(_settings_of(env.repo))


def test_opencode_plugin_is_held_to_the_same_rule(tmp_path: Path) -> None:
    env = _Env(tmp_path)
    env.enable()
    plugin = env.home / ".config" / "opencode" / "plugin" / "studio-hooks.js"
    generated = plugin.read_text("utf-8")
    (env.home / ".claude" / "settings.json").write_text("{}", encoding="utf-8")
    assert _state_of(env) == (LibraryHookState.MISSING, True)

    plugin.write_text(generated + "console.log('extra');\n", encoding="utf-8")
    assert _state_of(env) == (LibraryHookState.UNAPPROVED, True)

    assert env.enable().hook.state is LibraryHookState.ENABLED
    assert plugin.read_text("utf-8") == generated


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
    """Consent is reachable from the CLI and the local bridge only: the automatic
    synchronizations never pass a decision to the hook engine."""
    root = Path(studio_client.__file__).parent
    sources = {p.relative_to(root).as_posix(): p.read_text("utf-8") for p in root.rglob("*.py")}

    def users(*needles: str) -> set[str]:
        return {name for name, text in sources.items() if any(n in text for n in needles)}

    assert users("studio_client.hook_sync import", "import hook_sync") == {
        "cli.py",
        "daemon/hooks_bridge.py",
        "daemon/project_projections.py",
        "daemon/skills_bridge.py",
        "projection_source.py",
    }
    unattended = sources["daemon/skills_bridge.py"]
    imported = unattended.split("from studio_client.hook_sync import (", 1)[1].split(")", 1)[0]
    assert {name.strip() for name in imported.split(",") if name.strip()} == {
        "HookProjection",
        "HookSyncConflictError",
        "HookSyncError",
        "fetch_hook_projections",
        "manages_hooks",
        "refresh_approved_hooks",
    }
    assert "consent" not in inspect.signature(refresh_approved_hooks).parameters
    project = ast.parse(sources["daemon/project_projections.py"])
    calls = [n for n in ast.walk(project) if isinstance(n, ast.Call)]
    [planned] = [c for c in calls if getattr(c.func, "id", "") == "plan_project_hooks"]
    assert [keyword.arg for keyword in planned.keywords] == ["home"]
    assert users("plan_project_hooks(") == {
        "cli.py",
        "daemon/hooks_bridge.py",
        "daemon/project_projections.py",
        "hook_sync.py",
    }
    source = sources["projection_source.py"]
    assert "consent" not in source and "apply_hook_sync" not in source
    assert users("daemon.hooks_bridge import", "import hooks_bridge") == {"daemon/service.py"}
    assert users("library_hooks.enable(") == {"daemon/service.py"}
