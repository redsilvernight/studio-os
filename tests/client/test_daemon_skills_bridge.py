"""`skills.check`: read-only Library skill state over the daemon bridge."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from studio_client.config import ClientConfig
from studio_client.context.library import LibraryContextItem
from studio_client.daemon import skills_bridge
from studio_client.daemon.local_features import LocalFeatureError
from studio_client.daemon.service import BridgeService, DaemonController
from studio_client.errors import (
    AuthenticationError,
    ConflictError,
    RateLimitError,
    StudioApiError,
)
from studio_client.projection_backups import restore_projection_backup
from studio_client.skill_sync import apply_skill_sync, plan_skill_sync
from studio_client.tokens import MemoryTokenStore
from studio_contracts.library import (
    LibraryKind,
    LibraryResource,
    LibraryScope,
    LibraryStatus,
    LibraryVersion,
    LibraryVersionBatchItem,
    LibraryVersionBatchResult,
    SkillContent,
)
from studio_contracts.local.bridge import BridgeRequest
from studio_contracts.local.handshake import HandshakeRequest
from studio_contracts.local.skills import (
    SkillResolution,
    SkillsApplyRequest,
    SkillsCheckResult,
    SkillsConfigureRequest,
)


def test_targeted_choices_preserve_other_skills_and_their_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    projections = [_projection(key) for key in ("delegate", "graphify", "studio-task")]
    apply_skill_sync(plan_skill_sync(home, projections))
    for key in ("delegate", "graphify", "studio-task"):
        (home / ".agents" / "skills" / key / "SKILL.md").write_text(
            f"Local {key}\n", encoding="utf-8"
        )
    _patch_fetch(monkeypatch, projections)
    controller = _controller(tmp_path / "data", home)
    preview = controller.skills_preview()
    assert all(entry.preview_hash and entry.diff for entry in preview.skills)
    tokens = {entry.stable_key: entry.preview_hash for entry in preview.skills}
    before = _snapshot(home)
    manifest_before = json.loads((home / ".studio-os" / "library-skills-manifest.json").read_text())
    result = controller.skills_apply(
        SkillsApplyRequest(
            confirm=True,
            resolutions=[
                SkillResolution(
                    stable_key="delegate", choice="library", preview_hash=tokens["delegate"]
                ),
                SkillResolution(
                    stable_key="graphify", choice="local", preview_hash=tokens["graphify"]
                ),
            ],
        )
    )
    assert {Path(path).read_text() for path in result.backups} == {"Local delegate\n"}
    assert all("delegate" in path for path in result.written)
    assert set(result.conflicts) == {
        f"{harness}/skills/{key}/SKILL.md"
        for harness in (".agents", ".claude")
        for key in ("graphify", "studio-task")
    }
    after = _snapshot(home)
    for name, content in before.items():
        if "graphify" in name or "studio-task" in name:
            assert after[name] == content
    manifest_after = json.loads((home / ".studio-os" / "library-skills-manifest.json").read_text())
    assert [row for row in manifest_after["skills"] if row["stable_key"] != "delegate"] == [
        row for row in manifest_before["skills"] if row["stable_key"] != "delegate"
    ]
    status = controller.skills_status()
    assert status.state == "conflicts"
    assert status.last_successful_sync is None


def test_keep_only_does_not_write_skills_or_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    apply_skill_sync(plan_skill_sync(home, [_projection("delegate")]))
    (home / ".agents" / "skills" / "delegate" / "SKILL.md").write_text("Local\n", encoding="utf-8")
    _patch_fetch(monkeypatch, [_projection("delegate")])
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash
    before = _snapshot(home)
    result = controller.skills_apply(
        SkillsApplyRequest(
            confirm=True,
            resolutions=[
                SkillResolution(stable_key="delegate", choice="local", preview_hash=token)
            ],
        )
    )
    assert result.written == result.backups == []
    assert _snapshot(home) == before
    assert result.conflicts == [
        ".agents/skills/delegate/SKILL.md",
        ".claude/skills/delegate/SKILL.md",
    ]
    assert controller.skills_status().last_successful_sync is None


@pytest.mark.parametrize("change", ["local", "library", "unknown"])
def test_targeted_apply_rejects_stale_or_unknown_choices_without_writing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    home = tmp_path / "home"
    _patch_fetch(monkeypatch, [_projection("delegate")])
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash
    if change == "local":
        target = home / ".agents" / "skills" / "delegate" / "SKILL.md"
        target.parent.mkdir(parents=True)
        target.write_text("Edited after preview", encoding="utf-8")
    elif change == "library":
        _patch_fetch(monkeypatch, [_projection("delegate", version=4)])
    before = _snapshot(home)
    with pytest.raises(LocalFeatureError) as exc:
        controller.skills_apply(
            SkillsApplyRequest(
                confirm=True,
                resolutions=[
                    SkillResolution(
                        stable_key="unknown" if change == "unknown" else "delegate",
                        choice="library",
                        preview_hash=token,
                    )
                ],
            )
        )
    assert exc.value.error.code.value == "invalid_request"
    assert _snapshot(home) == before


def test_resolution_request_rejects_empty_duplicates_and_global_overwrite() -> None:
    resolution = SkillResolution(stable_key="delegate", choice="library", preview_hash="a" * 64)
    for payload in (
        {"resolutions": []},
        {"resolutions": [resolution, resolution]},
        {"overwrite": True, "resolutions": [resolution]},
    ):
        with pytest.raises(ValueError):
            SkillsApplyRequest(confirm=True, **payload)


def test_resolution_preview_is_gated_for_older_desktop_readers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_fetch(monkeypatch, [_projection("delegate")])
    controller = _controller(tmp_path / "data", tmp_path / "home")
    controller.skills_configure(SkillsConfigureRequest(auto_sync=False))
    service = BridgeService(controller)
    _negotiate(service, ["daemon.control", "skills.read", "skills.apply"])
    legacy = service.handle_line(_line("skills.preview", {}))
    assert "preview_hash" not in legacy["payload"]["skills"][0]
    token = controller.skills_preview().skills[0].preview_hash
    request = {
        "confirm": True,
        "resolutions": [{"stable_key": "delegate", "choice": "library", "preview_hash": token}],
    }
    denied = service.handle_line(_line("skills.apply", request))
    assert denied["error"]["code"] == "capability_missing"
    _negotiate(service, ["daemon.control", "skills.read", "skills.apply", "skills.resolve"])
    modern = service.handle_line(_line("skills.preview", {}))
    assert modern["payload"]["skills"][0]["preview_hash"] == token
    assert service.handle_line(_line("skills.apply", request))["kind"] == "response"


ORIGIN = "https://studio.example"


def _projection(key: str = "studio-git-flow", version: int = 3) -> LibraryContextItem:
    return LibraryContextItem(
        library_kind="skill",
        stable_key=key,
        version=version,
        version_origin="active",
        scope="studio",
        title="Studio Git Flow",
        text="# Git flow\n\nSECRET-BODY-MARKER",
        content_schema="studio.library.skill/v1",
    )


def _controller(tmp_path: Path, home: Path, token: str | None = "tok") -> DaemonController:
    store = MemoryTokenStore()
    if token:
        store.set_token(ORIGIN, token)
    config = ClientConfig(api_base_url=f"{ORIGIN}/api/v1", profile_id="main", machine_id=uuid4())
    return DaemonController(config, data_root=tmp_path, token_store=store, skills_home=lambda: home)


def _patch_fetch(monkeypatch: pytest.MonkeyPatch, result) -> None:
    async def fake(config, token_store, selection=None):
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(skills_bridge, "_fetch_skills_only", fake)
    monkeypatch.setattr(skills_bridge, "_fetch", fake)


def _snapshot(root: Path) -> dict[str, bytes]:
    return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def _line(command: str, payload: dict) -> str:
    return BridgeRequest.model_validate(
        {
            "message_id": f"msg-{uuid4().hex[:16]}",
            "correlation_id": f"corr-{uuid4().hex[:16]}",
            "sent_at": "2026-09-21T00:00:00Z",
            "command": command,
            "payload": payload,
        }
    ).model_dump_json()


def _negotiate(service: BridgeService, capabilities: list[str]) -> dict:
    payload = HandshakeRequest.model_validate(
        {
            "peer": {
                "role": "desktop",
                "protocol": {
                    "minimum": {"major": 1, "minor": 0},
                    "maximum": {"major": 1, "minor": 0},
                },
                "component_version": "0.1.0",
                "capabilities": capabilities,
                "required_capabilities": ["daemon.control"],
            }
        }
    )
    return service.handle_line(_line("runtime.handshake", payload.model_dump(mode="json")))


def test_all_missing_then_in_sync_after_apply(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    projections = [_projection()]
    _patch_fetch(monkeypatch, projections)
    controller = _controller(tmp_path, home)

    before = controller.skills_check()
    assert (before.missing, before.current, before.in_sync) == (2, 0, False)
    assert _snapshot(home) == {}

    apply_skill_sync(plan_skill_sync(home, projections))
    written = _snapshot(home)
    after = controller.skills_check()
    assert (after.missing, after.current, after.in_sync) == (0, 2, True)
    assert _snapshot(home) == written


def test_locally_modified_and_outdated_reported(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    apply_skill_sync(plan_skill_sync(home, [_projection(version=3)]))
    target = home / ".claude" / "skills" / "studio-git-flow" / "SKILL.md"
    target.write_text(target.read_text(encoding="utf-8") + "\nlocal edit\n", encoding="utf-8")
    _patch_fetch(monkeypatch, [_projection(version=3)])
    result = _controller(tmp_path, home).skills_check()
    assert result.locally_modified == 2 and not result.in_sync

    _patch_fetch(monkeypatch, [_projection(version=4)])
    result = _controller(tmp_path, home).skills_check()
    assert result.outdated + result.locally_modified >= 1 and not result.in_sync


def _multi(version: int = 3, files=(("refs/a.md", "A\n"), ("refs/b.md", "B\n"))):
    return replace(_projection(version=version), files=tuple(files))


def _claude_state(result) -> str:
    return next(t.state.value for t in result.skills[0].targets if t.harness.value == "assistant")


def test_auxiliary_file_drift_is_reported_like_apply_sees_it(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    skill_dir = home / ".claude" / "skills" / "studio-git-flow"
    _patch_fetch(monkeypatch, [_multi()])
    controller = _controller(tmp_path, home)
    apply_skill_sync(plan_skill_sync(home, [_multi()]))

    clean = controller.skills_check()
    assert clean.in_sync and _claude_state(clean) == "current"
    apply_skill_sync(plan_skill_sync(home, [_multi()]))
    assert controller.skills_check().in_sync

    aux = skill_dir / "refs" / "a.md"
    aux.write_text("local\n", encoding="utf-8")
    modified = controller.skills_check()
    assert not modified.in_sync and modified.locally_modified == 2
    assert _claude_state(modified) == "locally_modified"

    (home / ".agents" / aux.relative_to(home / ".claude")).write_text("A\n", encoding="utf-8")
    aux.unlink()
    removed = controller.skills_check()
    assert not removed.in_sync and removed.missing == 1 and _claude_state(removed) == "missing"

    aux.write_text("A\n", encoding="utf-8")
    assert controller.skills_check().in_sync

    extra = skill_dir / "refs" / "mine.md"
    extra.write_text("unmanaged\n", encoding="utf-8")
    assert controller.skills_check().in_sync
    apply_skill_sync(plan_skill_sync(home, [_multi()]))
    assert extra.read_text(encoding="utf-8") == "unmanaged\n"


def test_legacy_single_file_skill_state_unchanged(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(monkeypatch, [_projection()])
    apply_skill_sync(plan_skill_sync(home, [_projection()]))
    result = _controller(tmp_path, home).skills_check()
    assert result.in_sync and _claude_state(result) == "current"
    main = home / ".claude" / "skills" / "studio-git-flow" / "SKILL.md"
    main.write_text(main.read_text(encoding="utf-8") + "x", encoding="utf-8")
    assert _claude_state(_controller(tmp_path, home).skills_check()) == "locally_modified"


def test_served_over_bridge_without_path_or_content(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(monkeypatch, [_projection()])
    service = BridgeService(_controller(tmp_path, home))
    _negotiate(service, ["daemon.control", "skills.read"])
    answer = service.handle_line(_line("skills.check", {}))
    assert answer["kind"] == "response", answer
    raw = json.dumps(answer, default=str)
    assert "SECRET-BODY-MARKER" not in raw
    assert str(tmp_path) not in raw and "SKILL.md" not in raw
    SkillsCheckResult.model_validate(answer["payload"])


def test_denied_without_capability(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(monkeypatch, [_projection()])
    service = BridgeService(_controller(tmp_path, home))
    _negotiate(service, ["daemon.control"])
    answer = service.handle_line(_line("skills.check", {}))
    assert answer["kind"] != "response", answer


def test_handshake_offers_skills_read(tmp_path: Path) -> None:
    service = BridgeService(_controller(tmp_path, tmp_path))
    answer = _negotiate(service, ["daemon.control", "skills.read"])
    assert "skills.read" in json.dumps(answer)


def test_token_absent(tmp_path: Path) -> None:
    with pytest.raises(LocalFeatureError) as err:
        _controller(tmp_path, tmp_path, token=None).skills_check()
    assert err.value.error.code.value == "secret_absent"


@pytest.mark.parametrize(
    ("exc", "code", "retryable"),
    [
        (AuthenticationError(401, "unauthorized", "no"), "secret_revoked", False),
        (StudioApiError(503, "down", "down"), "internal_error", True),
    ],
)
def test_upstream_errors_are_mapped(tmp_path: Path, monkeypatch, exc, code, retryable) -> None:
    _patch_fetch(monkeypatch, exc)
    with pytest.raises(LocalFeatureError) as err:
        _controller(tmp_path, tmp_path).skills_check()
    assert err.value.error.code.value == code
    assert err.value.error.retryable is retryable
    assert str(tmp_path) not in err.value.error.message


def test_rate_limit_is_readable_retryable_and_leaves_home_untouched(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    apply_skill_sync(plan_skill_sync(home, [_projection("delegate")]))
    before = _snapshot(home)
    limited = RateLimitError(429, None, "slow down")
    limited.retry_after = 90
    _patch_fetch(monkeypatch, limited)
    controller = _controller(tmp_path / "data", home)
    with pytest.raises(LocalFeatureError) as err:
        controller.skills_check()
    assert err.value.error.retryable is True
    assert "rate limiting" in err.value.error.message and "90s" in err.value.error.message
    with pytest.raises(LocalFeatureError):
        controller.skills_preview()
    assert _snapshot(home) == before


def test_targeted_apply_replay_is_idempotent(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    projections = [_projection(key) for key in ("delegate", "graphify")]
    _patch_fetch(monkeypatch, projections)
    controller = _controller(tmp_path / "data", home)
    token = {e.stable_key: e.preview_hash for e in controller.skills_preview().skills}
    request = SkillsApplyRequest(
        confirm=True,
        resolutions=[
            SkillResolution(stable_key="delegate", choice="library", preview_hash=token["delegate"])
        ],
    )
    controller.skills_apply(request)
    after_first = _snapshot(home)
    assert not any("graphify" in name for name in after_first)
    with pytest.raises(LocalFeatureError):
        controller.skills_apply(request)
    assert _snapshot(home) == after_first
    fresh = {e.stable_key: e.preview_hash for e in controller.skills_preview().skills}
    replay = controller.skills_apply(
        SkillsApplyRequest(
            confirm=True,
            resolutions=[
                SkillResolution(
                    stable_key="delegate", choice="library", preview_hash=fresh["delegate"]
                )
            ],
        )
    )
    assert replay.written == []
    assert _snapshot(home) == after_first


def test_skills_check_does_not_use_definition_endpoint(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()

    async def skills_only(_api, _project_id, limit: int = 100):
        return (_projection(),)

    async def definitions_fail(*_args, **_kwargs):
        raise RuntimeError("agent_definition endpoint unavailable")

    monkeypatch.setattr(skills_bridge, "fetch_skill_projections", skills_only)
    monkeypatch.setattr(skills_bridge, "fetch_library_projections", definitions_fail)
    checked = _controller(tmp_path, home).skills_check()

    assert [entry.stable_key for entry in checked.skills] == ["studio-git-flow"]


def _definition(
    key: str = "studio-protocol", kind: str = "rule", text: str = "# Rule\n\nLibrary body\n"
) -> LibraryContextItem:
    return LibraryContextItem(
        library_kind=kind,
        stable_key=key,
        version=2,
        version_origin="active",
        scope="studio",
        title=key,
        text=text,
        content_schema=f"studio.library.{kind}/v1",
    )


def _definitions_home(tmp_path: Path) -> tuple[Path, list[LibraryContextItem]]:
    home = tmp_path / "home"
    projections = [_projection(), _definition(), _definition("reviewer", "agent_definition")]
    skill_plan, definition_plan = skills_bridge.plan_library_sync(home, projections)
    apply_skill_sync(skill_plan)
    skills_bridge.apply_definition_sync(definition_plan)
    for relative in (".agents/rules/studio-protocol.md", ".claude/agents/reviewer.md"):
        (home / relative).write_text("Local edit\n", encoding="utf-8")
    return home, projections


def test_preview_lists_rule_and_agent_conflicts_with_diff(tmp_path: Path, monkeypatch) -> None:
    home, projections = _definitions_home(tmp_path)
    _patch_fetch(monkeypatch, projections)
    preview = _controller(tmp_path / "data", home).skills_preview()

    by_kind = {(entry.kind.value, entry.stable_key): entry for entry in preview.skills}
    assert set(by_kind) == {
        ("skill", "studio-git-flow"),
        ("rule", "studio-protocol"),
        ("agent", "reviewer"),
    }
    rule = by_kind[("rule", "studio-protocol")]
    assert "locally_modified" in {target.state for target in rule.targets}
    assert "-Local edit" in rule.diff and ".agents/rules/studio-protocol.md" in rule.diff
    assert preview.locally_modified == 0


def test_targeted_rule_choice_backs_up_and_keeps_other_definitions(
    tmp_path: Path, monkeypatch
) -> None:
    home, projections = _definitions_home(tmp_path)
    _patch_fetch(monkeypatch, projections)
    controller = _controller(tmp_path / "data", home)
    preview = controller.skills_preview()
    tokens = {(entry.kind.value, entry.stable_key): entry.preview_hash for entry in preview.skills}
    manifest_path = home / ".studio-os" / "library-definitions-manifest.json"
    manifest_before = json.loads(manifest_path.read_text())

    result = controller.skills_apply(
        SkillsApplyRequest(
            confirm=True,
            resolutions=[
                SkillResolution(
                    kind="rule",
                    stable_key="studio-protocol",
                    choice="library",
                    preview_hash=tokens[("rule", "studio-protocol")],
                ),
            ],
        )
    )

    rule_path = home / ".agents" / "rules" / "studio-protocol.md"
    assert "Library body" in rule_path.read_text(encoding="utf-8")
    assert [Path(p).read_text() for p in result.backups] == ["Local edit\n"] * 2
    assert (home / ".claude" / "agents" / "reviewer.md").read_text() == "Local edit\n"
    assert result.conflicts == [".agents/definitions/reviewer.md", ".claude/agents/reviewer.md"]
    manifest_after = json.loads(manifest_path.read_text())
    assert [row for row in manifest_after["items"] if row["kind"] == "agent"] == [
        row for row in manifest_before["items"] if row["kind"] == "agent"
    ]
    assert controller.skills_status().state == "conflicts"


def test_definition_resolutions_require_capability(tmp_path: Path, monkeypatch) -> None:
    home, projections = _definitions_home(tmp_path)
    _patch_fetch(monkeypatch, projections)
    controller = _controller(tmp_path / "data", home)
    controller.skills_configure(SkillsConfigureRequest(auto_sync=False))
    service = BridgeService(controller)
    base = ["daemon.control", "skills.read", "skills.apply", "skills.resolve"]
    _negotiate(service, base)
    legacy = service.handle_line(_line("skills.preview", {}))["payload"]["skills"]
    assert [entry["stable_key"] for entry in legacy] == ["studio-git-flow"]
    assert all("kind" not in entry for entry in legacy)
    token = next(
        entry.preview_hash
        for entry in controller.skills_preview().skills
        if entry.stable_key == "studio-protocol"
    )
    request = {
        "confirm": True,
        "resolutions": [
            {
                "kind": "rule",
                "stable_key": "studio-protocol",
                "choice": "library",
                "preview_hash": token,
            }
        ],
    }
    denied = service.handle_line(_line("skills.apply", request))
    assert denied["error"]["code"] == "capability_missing"
    _negotiate(service, [*base, "skills.definitions"])
    modern = service.handle_line(_line("skills.preview", {}))["payload"]["skills"]
    assert {entry["kind"] for entry in modern} == {"skill", "rule", "agent"}
    assert service.handle_line(_line("skills.apply", request))["kind"] == "response"


def test_publish_choice_requires_capability(tmp_path: Path, monkeypatch) -> None:
    home, _ = _modified_home(tmp_path)
    _patch_fetch(monkeypatch, [_projection()])
    service = BridgeService(_controller(tmp_path / "data", home))
    base = ["daemon.control", "skills.read", "skills.apply", "skills.resolve"]
    _negotiate(service, base)
    request = {
        "confirm": True,
        "resolutions": [
            {"stable_key": "studio-git-flow", "choice": "publish", "preview_hash": "a" * 64}
        ],
    }
    denied = service.handle_line(_line("skills.apply", request))
    assert denied["error"]["code"] == "capability_missing"
    _negotiate(service, [*base, "skills.publish"])
    answer = service.handle_line(_line("skills.apply", request))
    assert answer.get("error", {}).get("code") != "capability_missing"


def _modified_home(tmp_path: Path) -> tuple[Path, Path]:
    home = tmp_path / "home"
    home.mkdir()
    apply_skill_sync(plan_skill_sync(home, [_projection()]))
    target = home / ".claude" / "skills" / "studio-git-flow" / "SKILL.md"
    target.write_text(target.read_text(encoding="utf-8") + "\nlocal edit\n", encoding="utf-8")
    return home, target


def test_apply_skips_conflicts_without_overwrite(tmp_path: Path, monkeypatch) -> None:
    home, target = _modified_home(tmp_path)
    _patch_fetch(monkeypatch, [_projection()])
    controller = _controller(tmp_path, home)
    result = controller.skills_apply(SkillsApplyRequest(confirm=True))
    assert "local edit" in target.read_text(encoding="utf-8")
    assert result.conflicts != []
    assert controller.skills_status().state.value == "conflicts"


def test_apply_overwrite_backs_up_and_resolves_conflicts(tmp_path: Path, monkeypatch) -> None:
    home, target = _modified_home(tmp_path)
    _patch_fetch(monkeypatch, [_projection()])
    controller = _controller(tmp_path, home)
    result = controller.skills_apply(SkillsApplyRequest(confirm=True, overwrite=True))
    assert result.conflicts == [] and result.backups
    assert "local edit" not in target.read_text(encoding="utf-8")
    assert controller.skills_status().state.value == "updated"


def _user_projection(text: str, version: int = 1) -> LibraryContextItem:
    return LibraryContextItem(
        library_kind="skill",
        stable_key="studio-git-flow",
        version=version,
        version_origin="active",
        scope="user",
        title="Studio Git Flow",
        text=text,
        content_schema="studio.library.skill/v1",
    )


def test_publish_choice_publishes_the_local_edit_then_applies_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P51b criteria 1 and 3: one confirmation publishes the local file as the
    caller's own active version, applies it, and leaves no conflict behind."""
    home, target = _modified_home(tmp_path)
    _patch_fetch(monkeypatch, [_projection()])
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash
    published: list = []

    async def fake_publish(config, token_store, drafts):
        published.extend(drafts)
        # The Library now resolves the caller's own `user` version.
        _patch_fetch(monkeypatch, [_user_projection(drafts[0].text)])
        return ()

    monkeypatch.setattr(skills_bridge, "_publish_overrides", fake_publish)
    result = controller.skills_apply(
        SkillsApplyRequest(
            confirm=True,
            resolutions=[
                SkillResolution(stable_key="studio-git-flow", choice="publish", preview_hash=token)
            ],
        )
    )

    assert [draft.kind for draft in published] == ["skill"]
    assert published[0].text == "# Git flow\n\nSECRET-BODY-MARKER\n\nlocal edit"
    assert result.conflicts == []
    applied = target.read_text(encoding="utf-8")
    assert "local edit" in applied and "scope=user" in applied
    manifest = json.loads((home / ".studio-os" / "library-skills-manifest.json").read_text())
    assert manifest["skills"][0]["scope"] == "user"
    assert controller.skills_status().state.value == "updated"


def test_publish_choice_leaves_no_conflict_on_the_next_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P51b criterion 3: the recorded sync base is the published version."""
    home, _target = _modified_home(tmp_path)
    _patch_fetch(monkeypatch, [_projection()])
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash

    async def fake_publish(config, token_store, drafts):
        _patch_fetch(monkeypatch, [_user_projection(drafts[0].text)])
        return ()

    monkeypatch.setattr(skills_bridge, "_publish_overrides", fake_publish)
    controller.skills_apply(
        SkillsApplyRequest(
            confirm=True,
            resolutions=[
                SkillResolution(stable_key="studio-git-flow", choice="publish", preview_hash=token)
            ],
        )
    )

    checked = controller.skills_check()
    assert checked.in_sync and checked.locally_modified == 0
    assert not controller.skills_preview().skills[0].diff


def test_publish_choice_creates_a_private_user_scope_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P51b criterion 2: the version is published in `user` scope, derived from
    the common — no other user's Library listing can contain it."""
    common = LibraryResource(
        id=uuid4(),
        kind=LibraryKind.SKILL,
        stable_key="studio-git-flow",
        scope=LibraryScope.STUDIO,
        status=LibraryStatus.ACTIVE,
        active_version=3,
        version=9,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    base = LibraryVersion(
        id=uuid4(),
        resource_id=common.id,
        version=3,
        title="Studio Git Flow",
        content={
            "content_schema": "studio.library.skill/v1",
            "text": "common body",
            "files": [],
        },
        created_at=datetime.now(UTC),
    )
    created: list = []

    class FakeApi:
        async def list_library_resources(self, *, kind=None, scope=None, **kwargs):
            return [common] if scope == "studio" else []

        async def batch_library_versions(self, refs):
            return LibraryVersionBatchResult(
                items=[
                    LibraryVersionBatchItem(
                        resource_id=resource_id, version=version, status="ok", detail=base
                    )
                    for resource_id, version in refs
                ]
            )

        async def create_library_resource(self, payload, *, idempotency_key):
            created.append(payload)
            return common

        async def get_library_resource(self, resource_id):
            return common

        async def activate_library_version(self, resource_id, payload, *, idempotency_key):
            return common

    draft = skills_bridge.OverrideDraft(
        kind="skill",
        stable_key="studio-git-flow",
        title="Studio Git Flow",
        description=None,
        text="my local body",
        projection=_projection(),
    )
    asyncio.run(skills_bridge._publish_override(FakeApi(), draft))

    assert len(created) == 1
    assert created[0].scope is LibraryScope.USER
    assert created[0].content["text"] == "my local body"
    assert created[0].derived_from.resource_id == common.id
    assert created[0].derived_from.version == 3
    # No version was added to the common resource itself.
    assert created[0].stable_key == common.stable_key


def test_publish_choice_requires_a_locally_modified_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    _patch_fetch(monkeypatch, [_projection()])
    apply_skill_sync(plan_skill_sync(home, [_projection()]))
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash
    with pytest.raises(LocalFeatureError) as exc:
        controller.skills_apply(
            SkillsApplyRequest(
                confirm=True,
                resolutions=[
                    SkillResolution(
                        stable_key="studio-git-flow", choice="publish", preview_hash=token
                    )
                ],
            )
        )
    assert exc.value.error.code.value == "invalid_request"


def _aux_conflict_home(tmp_path: Path) -> tuple[Path, Path]:
    home = tmp_path / "home"
    apply_skill_sync(plan_skill_sync(home, [_multi()]))
    aux = home / ".claude" / "skills" / "studio-git-flow" / "refs" / "a.md"
    aux.write_text("local\n", encoding="utf-8")
    return home, aux


def _resolve(controller: DaemonController, choice: str, token: str | None):
    return controller.skills_apply(
        SkillsApplyRequest(
            confirm=True,
            resolutions=[
                SkillResolution(stable_key="studio-git-flow", choice=choice, preview_hash=token)
            ],
        )
    )


def test_auxiliary_only_conflict_is_listed_and_resolvable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, aux = _aux_conflict_home(tmp_path)
    _patch_fetch(monkeypatch, [_multi()])
    controller = _controller(tmp_path / "data", home)

    preview = controller.skills_preview()
    assert _claude_state(preview) == "locally_modified"
    assert "refs/a.md" in preview.skills[0].diff

    result = _resolve(controller, "library", preview.skills[0].preview_hash)
    assert result.conflicts == [] and len(result.backups) == 2
    assert Path(result.backups[0]).read_text(encoding="utf-8") == "local\n"
    assert aux.read_text(encoding="utf-8") == "A\n"
    assert _claude_state(controller.skills_preview()) == "current"


def test_preview_names_every_copy_sharing_the_same_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, _ = _aux_conflict_home(tmp_path)
    shared = "skills/studio-git-flow/refs/a.md"
    (home / ".agents" / shared).write_text("local", encoding="utf-8")
    (home / ".claude" / shared).write_text("local", encoding="utf-8")
    _patch_fetch(monkeypatch, [_multi()])
    diff = _controller(tmp_path / "data", home).skills_preview().skills[0].diff
    assert diff.splitlines()[-3:] == ["-local", "+A", f"Same change in .claude/{shared}"]


def test_auxiliary_edit_after_preview_invalidates_the_choice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, aux = _aux_conflict_home(tmp_path)
    _patch_fetch(monkeypatch, [_multi()])
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash
    aux.write_text("edited after preview\n", encoding="utf-8")
    with pytest.raises(LocalFeatureError) as exc:
        _resolve(controller, "library", token)
    assert exc.value.error.code.value == "invalid_request"
    assert aux.read_text(encoding="utf-8") == "edited after preview\n"


def test_failed_apply_restores_auxiliary_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, aux = _aux_conflict_home(tmp_path)
    _patch_fetch(monkeypatch, [_multi()])
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash

    def fail(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(skills_bridge, "apply_definition_sync", fail)
    with pytest.raises(LocalFeatureError):
        _resolve(controller, "library", token)
    assert aux.read_text(encoding="utf-8") == "local\n"


@pytest.mark.parametrize("main_edited", [False, True])
def test_publish_choice_includes_modified_auxiliary_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, main_edited: bool
) -> None:
    home, aux = _aux_conflict_home(tmp_path)
    if main_edited:
        main = aux.parents[1] / "SKILL.md"
        main.write_text(main.read_text(encoding="utf-8") + "\nlocal edit\n", encoding="utf-8")
    _patch_fetch(monkeypatch, [_multi()])
    controller = _controller(tmp_path / "data", home)
    published: list[dict] = []

    async def fake_publish(config, token_store, drafts):
        base = {
            "content_schema": "studio.library.skill/v1",
            "text": "common body",
            "files": [{"path": "refs/a.md", "text": "A\n", "sha256": "0" * 64}],
        }
        content = skills_bridge._override_content(drafts[0], base)
        published.append(SkillContent.model_validate(content).model_dump())
        files = tuple((file["path"], file["text"]) for file in content["files"])
        _patch_fetch(monkeypatch, [replace(_user_projection(content["text"]), files=files)])
        return ()

    monkeypatch.setattr(skills_bridge, "_publish_overrides", fake_publish)
    result = _resolve(controller, "publish", controller.skills_preview().skills[0].preview_hash)

    assert result.conflicts == []
    assert [(f["path"], f["text"]) for f in published[0]["files"]] == [
        ("refs/a.md", "local\n"),
        ("refs/b.md", "B\n"),
    ]
    assert published[0]["text"].startswith("# Git flow\n\nSECRET-BODY-MARKER")
    assert ("local edit" in published[0]["text"]) is main_edited
    assert aux.read_text(encoding="utf-8") == "local\n"
    assert controller.skills_check().in_sync


def _publish_draft(home: Path, projection) -> skills_bridge.OverrideDraft:
    resolution = SkillResolution(
        stable_key="studio-git-flow", choice="publish", preview_hash="0" * 64
    )
    (draft,) = skills_bridge.override_drafts(
        plan_skill_sync(home, [projection]),
        skills_bridge.plan_definition_sync(home, []),
        [resolution],
    )
    return draft


def test_publish_is_refused_when_the_main_file_was_emptied(tmp_path: Path) -> None:
    home, aux = _aux_conflict_home(tmp_path)
    for harness in (".agents", ".claude"):
        main = home / harness / "skills" / "studio-git-flow" / "SKILL.md"
        main.write_text("", encoding="utf-8")
    with pytest.raises(LocalFeatureError) as exc:
        _publish_draft(home, _multi())
    assert exc.value.error.code.value == "invalid_request"


def _refused(call) -> dict:
    with pytest.raises(LocalFeatureError) as exc:
        call()
    assert exc.value.error.code.value == "invalid_request"
    assert exc.value.error.retryable is False
    return exc.value.error.details


def test_publish_is_refused_when_auxiliary_copies_differ(tmp_path: Path) -> None:
    home, _ = _aux_conflict_home(tmp_path)
    agents = home / ".agents" / "skills" / "studio-git-flow" / "refs" / "a.md"
    agents.unlink()  # an editor that replaces the file breaks the link
    agents.write_text("agents copy\n", encoding="utf-8")
    assert _refused(lambda: _publish_draft(home, _multi())) == {
        "reason": "copies_differ",
        "kind": "skill",
        "stable_key": "studio-git-flow",
        "file": ".agents/skills/studio-git-flow/refs/a.md",
        "other_file": ".claude/skills/studio-git-flow/refs/a.md",
    }
    agents.write_text("local\n", encoding="utf-8")
    assert dict(_publish_draft(home, _multi()).projection.files)["refs/a.md"] == "local\n"


@pytest.mark.parametrize("other", ["another body\n", ""])
def test_publish_is_refused_when_main_copies_differ(tmp_path: Path, other: str) -> None:
    home, _ = _aux_conflict_home(tmp_path)
    for harness, text in ((".agents", other), (".claude", "my body\n")):
        copy = home / harness / "skills" / "studio-git-flow" / "SKILL.md"
        copy.unlink()
        copy.write_text(text, encoding="utf-8")
    details = _refused(lambda: _publish_draft(home, _multi()))
    assert details["reason"] == "copies_differ"
    assert details["file"] == ".agents/skills/studio-git-flow/SKILL.md"
    assert details["other_file"] == ".claude/skills/studio-git-flow/SKILL.md"


_LATIN1 = b"caf\xe9 \xff\r\n"


@pytest.mark.parametrize("name", ["refs/a.md", "SKILL.md"])
def test_unreadable_skill_file_is_named_and_does_not_block_the_others(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    home = tmp_path / "home"
    projections = [_multi(), _projection("delegate")]
    apply_skill_sync(plan_skill_sync(home, projections))
    label = f".claude/skills/studio-git-flow/{name}"
    unreadable = home / label
    unreadable.unlink()  # broken link: only this copy is unreadable
    unreadable.write_bytes(_LATIN1)
    (home / ".agents" / "skills" / "delegate" / "SKILL.md").unlink()
    _patch_fetch(monkeypatch, projections)
    controller = _controller(tmp_path / "data", home)

    preview = controller.skills_preview()
    blocked = next(e for e in preview.skills if e.stable_key == "studio-git-flow")
    assert f"Binary files {label} and {label} differ\n" in blocked.diff
    assert "\ufffd" not in blocked.diff

    result = controller.skills_apply(SkillsApplyRequest(confirm=True))
    assert result.conflicts == [label]
    assert result.added == [".agents/skills/delegate/SKILL.md"]
    assert unreadable.read_bytes() == _LATIN1

    monkeypatch.setattr(
        skills_bridge, "_publish_overrides", lambda *a: pytest.fail("nothing may be published")
    )
    token = next(
        e.preview_hash
        for e in controller.skills_preview().skills
        if e.stable_key == "studio-git-flow"
    )
    assert _refused(lambda: _resolve(controller, "publish", token)) == {
        "reason": "file_not_utf8",
        "kind": "skill",
        "stable_key": "studio-git-flow",
        "file": label,
    }
    assert unreadable.read_bytes() == _LATIN1

    result = _resolve(controller, "library", token)
    assert result.conflicts == []
    assert Path(result.backups[0]).read_bytes() == _LATIN1
    assert unreadable.read_bytes() != _LATIN1
    assert label in restore_projection_backup(home)
    assert unreadable.read_bytes() == _LATIN1


def test_unreadable_file_edited_after_preview_invalidates_the_choice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, aux = _aux_conflict_home(tmp_path)
    aux.write_bytes(_LATIN1)
    _patch_fetch(monkeypatch, [_multi()])
    controller = _controller(tmp_path / "data", home)
    token = controller.skills_preview().skills[0].preview_hash
    aux.write_bytes(b"\xfe other")
    assert _refused(lambda: _resolve(controller, "library", token)) == {"reason": "preview_changed"}
    assert aux.read_bytes() == b"\xfe other"


def test_unreadable_definition_is_named_and_restorable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, definitions = _definitions_home(tmp_path)
    rule = next(item for item in definitions if item.library_kind == "rule")
    label = f".claude/rules/{rule.stable_key}.md"
    target = home / label
    target.unlink()  # broken link: only this copy is unreadable
    target.write_bytes(_LATIN1)
    _patch_fetch(monkeypatch, definitions)
    controller = _controller(tmp_path / "data", home)

    entry = next(e for e in controller.skills_preview().skills if e.kind.value == "rule")
    assert f"Binary files {label} and {label} differ\n" in entry.diff

    def resolve(choice: str):
        return controller.skills_apply(
            SkillsApplyRequest(
                confirm=True,
                resolutions=[
                    SkillResolution(
                        kind="rule",
                        stable_key=rule.stable_key,
                        choice=choice,
                        preview_hash=entry.preview_hash,
                    )
                ],
            )
        )

    details = _refused(lambda: resolve("publish"))
    assert (details["reason"], details["file"]) == ("file_not_utf8", label)
    assert _LATIN1 in [Path(path).read_bytes() for path in resolve("library").backups]
    assert target.read_bytes() != _LATIN1
    restore_projection_backup(home)
    assert target.read_bytes() == _LATIN1


def test_too_long_auxiliary_file_is_refused_before_any_publication(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    projections = [_projection("delegate"), _multi()]
    apply_skill_sync(plan_skill_sync(home, projections))
    for harness in (".agents", ".claude"):
        (home / harness / "skills" / "delegate" / "SKILL.md").write_text("Mine\n", "utf-8")
        (home / harness / "skills" / "studio-git-flow" / "refs" / "a.md").write_text(
            "x" * 65_537, encoding="utf-8"
        )
    _patch_fetch(monkeypatch, projections)
    controller = _controller(tmp_path / "data", home)
    published: list[str] = []

    async def fake_publish(client, draft):
        published.append(draft.stable_key)

    monkeypatch.setattr(skills_bridge, "_publish_override", fake_publish)
    resolutions = [
        SkillResolution(stable_key=e.stable_key, choice="publish", preview_hash=e.preview_hash)
        for e in sorted(controller.skills_preview().skills, key=lambda e: e.stable_key)
    ]
    assert [r.stable_key for r in resolutions] == ["delegate", "studio-git-flow"]
    details = _refused(
        lambda: controller.skills_apply(SkillsApplyRequest(confirm=True, resolutions=resolutions))
    )
    assert details == {
        "reason": "content_too_long",
        "kind": "skill",
        "stable_key": "studio-git-flow",
        "file": "refs/a.md",
        "limit": 65_536,
    }
    assert published == []


def test_publish_enforces_main_and_total_length_limits(tmp_path: Path) -> None:
    home, _ = _aux_conflict_home(tmp_path)
    files = tuple((f"refs/{index}.md", "x" * 60_000) for index in range(9))
    details = _refused(lambda: _publish_draft(home, _multi(files=(*files, ("refs/a.md", "A\n")))))
    assert (details["reason"], details["limit"]) == ("content_too_long", 524_288)
    assert "file" not in details

    for harness in (".agents", ".claude"):
        main = home / harness / "skills" / "studio-git-flow" / "SKILL.md"
        main.write_text("x" * 65_537, encoding="utf-8")
    details = _refused(lambda: _publish_draft(home, _multi()))
    assert (details["file"], details["limit"]) == ("SKILL.md", 65_536)


def test_publish_uses_the_effective_files_not_the_common_ones(tmp_path: Path) -> None:
    home, _ = _aux_conflict_home(tmp_path)
    base = {
        "content_schema": "studio.library.skill/v1",
        "text": "common body",
        "files": [{"path": "refs/common.md", "text": "C\n", "sha256": "0" * 64}],
    }
    content = skills_bridge._override_content(_publish_draft(home, _multi()), base)
    assert [file["path"] for file in content["files"]] == ["refs/a.md", "refs/b.md"]


def test_configure_disables_and_persists_the_setting(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _patch_fetch(monkeypatch, [_projection()])
    controller = _controller(tmp_path, home)
    status = controller.skills_configure(SkillsConfigureRequest(auto_sync=False))
    assert status.state.value == "disabled" and not status.auto_sync_enabled
    assert controller.skills_status().state.value == "disabled"
    assert not skills_bridge.auto_sync_enabled(controller.config, tmp_path)
    skills_bridge.start_auto_sync(controller.config, controller._token_store, home, tmp_path)
    assert _snapshot(home) == {}
    runner = skills_bridge._AutoSyncRunner(
        controller.config, controller._token_store, home, tmp_path
    )

    def start(*_args: object) -> skills_bridge._AutoSyncRunner:
        runner.start()
        return runner

    monkeypatch.setattr(skills_bridge, "start_auto_sync", start)
    status = controller.skills_configure(SkillsConfigureRequest(auto_sync=True))
    assert status.state.value == "in_progress"
    assert skills_bridge.auto_sync_enabled(controller.config, tmp_path)
    assert runner._thread is not None
    runner.stop()
    runner._thread.join(timeout=5)
    assert not runner._thread.is_alive()


@pytest.mark.parametrize("race", [None, "before", "during"])
def test_a_publication_activates_only_over_the_version_that_was_shown(race: str | None) -> None:
    def row(version: int) -> LibraryResource:
        return LibraryResource(
            id=resource_id,
            kind=LibraryKind.SKILL,
            stable_key="studio-git-flow",
            scope=LibraryScope.USER,
            status=LibraryStatus.ACTIVE,
            active_version=3,
            version=version,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
        )

    resource_id = uuid4()
    calls: list[Any] = []

    class FakeApi:
        async def list_library_resources(self, **_: Any) -> list[Any]:
            return []

        async def batch_library_versions(self, _refs: Any) -> Any:
            return SimpleNamespace(items=[])

        async def get_library_resource(self, _id: Any) -> LibraryResource:
            return row(6 if race == "before" else 5)

        async def create_library_version(self, *_: Any, **__: Any) -> Any:
            calls.append("draft")
            return SimpleNamespace(version=4)

        async def activate_library_version(self, _id: Any, payload: Any, **_: Any) -> None:
            calls.append(payload.expected_resource_version)
            if race == "during":
                raise ConflictError(409, "version_conflict", "newer")

    draft = skills_bridge.OverrideDraft(
        kind="skill",
        stable_key="studio-git-flow",
        title="Studio Git Flow",
        description=None,
        text="my local body",
        projection=_projection(),
    )
    publish = skills_bridge._publish_override(
        FakeApi(),  # type: ignore[arg-type]
        draft,
        seen={LibraryScope.USER: row(5)},
    )
    if race is None:
        asyncio.run(publish)
    else:
        with pytest.raises(LocalFeatureError) as refused:
            asyncio.run(publish)
        assert refused.value.error.details == {"reason": "preview_changed"}
    # The new draft counts as one change of the version that was shown.
    assert calls == ([] if race == "before" else ["draft", 6])
