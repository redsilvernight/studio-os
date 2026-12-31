"""P3 local bundle generator — init/check/diff/sync (no DB, no server).

Uses temporary repositories projected from an in-memory Library bundle, so the
adapters and the managed-block renderer are exercised exactly as in production.
Covers the P3 golden cases: absent before sync, second run writes nothing,
managed modification refused (or confirmed + backed up under `ask`), CRLF is
not drift, the AGENTS.md block preserves user text, the unified diff is
deterministic, and a sync can be rolled back exactly.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from studio_client import cli
from studio_client.adapters.base import AdapterError, AdapterErrorCode
from studio_client.adapters.codex import CodexAdapter
from studio_client.adapters_check import check_adapters
from studio_client.bootstrap import (
    MANIFEST_RELATIVE_PATH,
    BootstrapConflictCode,
    BootstrapError,
    BootstrapFileState,
    PlannedFile,
    apply_files,
    diff_text,
    list_backups,
    load_manifest,
    make_manifest,
    observe,
    plan_files,
    rollback,
)
from studio_client.canonical import (
    AGENTS_BEGIN_MARKER,
    AGENTS_END_MARKER,
    CLAUDE_BEGIN_MARKER,
    CLAUDE_END_MARKER,
)

from tests.library_bundle import sample_bundle


@pytest.fixture(autouse=True)
def _library_bundle(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STUDIO_CLIENT_API_BASE_URL", "https://studio.example")
    monkeypatch.setattr(cli, "_projection_bundle", lambda args, config: sample_bundle())


def _main(argv: list[str]) -> None:
    cli.main([*argv, "--project-id", "00000000-0000-0000-0000-000000000001"])


def _plan(repo: Path, manifest: object) -> list:
    return plan_files(repo, manifest, sample_bundle())  # type: ignore[arg-type]


def _repo(tmp_path: Path) -> Path:
    return tmp_path


def _init(repo: Path, *extra: str) -> None:
    cli.main(
        [
            "bootstrap",
            "init",
            "--project-slug",
            "demo",
            "--project-name",
            "Demo",
            "--harness",
            "claude-code",
            "--repo-root",
            str(repo),
            *extra,
        ]
    )


def test_init_writes_manifest(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    assert (repo / Path(*MANIFEST_RELATIVE_PATH.split("/"))).is_file()
    manifest = load_manifest(repo)
    assert manifest.project.slug == "demo"
    assert [ref.id for ref in manifest.harnesses] == ["claude-code"]


def _write_manifest(raw: object, repo: Path) -> None:
    path = repo / Path(*MANIFEST_RELATIVE_PATH.split("/"))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(raw, indent=2) + "\n", encoding="utf-8")


def test_legacy_manifest_path_is_still_read(tmp_path: Path) -> None:
    raw = {
        "format": "studio.bootstrap/v1",
        "project": {"slug": "legacy", "name": "Legacy"},
        "harnesses": [{"id": "claude-code"}],
    }
    legacy = tmp_path / ".agents" / "bootstrap.json"
    legacy.parent.mkdir()
    legacy.write_text(json.dumps(raw), encoding="utf-8")
    assert load_manifest(tmp_path).project.slug == "legacy"

    _write_manifest({**raw, "project": {"slug": "current", "name": "Current"}}, tmp_path)
    assert load_manifest(tmp_path).project.slug == "current"


def _snapshot_files(repo: Path) -> dict[str, bytes]:
    return {
        path.relative_to(repo).as_posix(): path.read_bytes()
        for path in repo.rglob("*")
        if path.is_file()
    }


@pytest.mark.parametrize("bad_format", ["studio.bootstrap/v0", "studio.bootstrap/v2"])
def test_load_manifest_rejects_bad_format(tmp_path: Path, bad_format: str) -> None:
    repo = _repo(tmp_path)
    _write_manifest(
        {
            "format": bad_format,
            "project": {"slug": "demo", "name": "Demo"},
            "harnesses": [{"id": "claude-code"}],
        },
        repo,
    )
    before = _snapshot_files(repo)
    with pytest.raises(BootstrapError) as excinfo:
        load_manifest(repo)
    exc = excinfo.value
    assert "unsupported_bootstrap_manifest_version" in str(exc)
    assert _snapshot_files(repo) == before


@pytest.mark.parametrize(
    "cmd",
    ["check", "diff", "sync"],
    ids=["check", "diff", "sync"],
)
def test_cli_rejects_bad_format_without_writing(tmp_path: Path, cmd: str) -> None:
    repo = _repo(tmp_path)
    bad = {
        "format": "studio.bootstrap/v0",
        "project": {"slug": "demo", "name": "Demo"},
        "harnesses": [{"id": "claude-code"}],
    }
    _write_manifest(bad, repo)
    before = _snapshot_files(repo)
    with pytest.raises(SystemExit) as excinfo:
        _main(["bootstrap", cmd, "--repo-root", str(repo)])
    assert excinfo.value.code == 1
    assert _snapshot_files(repo) == before


def test_init_refuses_overwrite_without_flag(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    with pytest.raises(SystemExit) as excinfo:
        _init(repo)
    assert excinfo.value.code == 1
    _init(repo, "--overwrite")


def test_init_rejects_unknown_harness(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    repo = _repo(tmp_path)
    with pytest.raises(SystemExit):
        cli.main(
            [
                "bootstrap",
                "init",
                "--project-slug",
                "demo",
                "--project-name",
                "Demo",
                "--harness",
                "nope",
                "--repo-root",
                str(repo),
            ]
        )
    assert "unknown harness" in capsys.readouterr().err


def test_check_absent_then_sync_is_idempotent(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo = _repo(tmp_path)
    _init(repo)

    with pytest.raises(SystemExit) as excinfo:
        _main(["bootstrap", "check", "--repo-root", str(repo)])
    assert excinfo.value.code == 1

    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert "Wrote .claude/agents/studio-tester.md." in capsys.readouterr().out

    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert capsys.readouterr().out.strip() == "Already up to date."

    _main(["bootstrap", "check", "--repo-root", str(repo)])


def test_managed_modification_is_refused_under_refuse_policy(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    target = repo / ".claude" / "agents" / "studio-tester.md"
    edited = target.read_text(encoding="utf-8") + "\nuser edit\n"
    target.write_text(edited, encoding="utf-8")

    with pytest.raises(SystemExit) as excinfo:
        _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert excinfo.value.code == 1
    assert target.read_text(encoding="utf-8") == edited


def test_ask_policy_confirms_and_backs_up(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo, "--on-modified", "ask")
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    target = repo / ".claude" / "agents" / "studio-tester.md"
    target.write_text(target.read_text(encoding="utf-8") + "\nuser edit\n", encoding="utf-8")

    with pytest.raises(SystemExit):
        _main(["bootstrap", "sync", "--repo-root", str(repo)])

    _main(["bootstrap", "sync", "--repo-root", str(repo), "--yes"])
    assert "user edit" not in target.read_text(encoding="utf-8")
    backups = list((repo / ".studio-os" / "backups" / "bootstrap").rglob("studio-tester.md"))
    assert backups and "user edit" in backups[0].read_text(encoding="utf-8")


def test_agents_md_block_preserves_user_content(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    (repo / "AGENTS.md").write_text("# My project\n\nuser notes\n", encoding="utf-8")
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    text = (repo / "AGENTS.md").read_text(encoding="utf-8")
    assert "# My project" in text
    assert "user notes" in text
    assert AGENTS_BEGIN_MARKER in text and AGENTS_END_MARKER in text

    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert (repo / "AGENTS.md").read_text(encoding="utf-8") == text


def test_crlf_on_disk_is_not_drift(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    target = repo / ".claude" / "rules" / "contracts.md"
    crlf = target.read_text(encoding="utf-8").replace("\n", "\r\n")
    target.write_bytes(crlf.encode("utf-8"))

    _main(["bootstrap", "check", "--repo-root", str(repo)])


def test_diff_reports_missing_files(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    with pytest.raises(SystemExit):
        _main(["bootstrap", "diff", "--repo-root", str(repo)])
    out = capsys.readouterr().out
    assert "+++ b/.claude/agents/studio-tester.md" in out


def test_observe_is_read_only(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    before = sorted(p.relative_to(repo).as_posix() for p in repo.rglob("*") if p.is_file())
    manifest = load_manifest(repo)
    report = observe(repo, manifest, planned=_plan(repo, manifest))
    assert report.summary.absent == len(_plan(repo, manifest))
    after = sorted(p.relative_to(repo).as_posix() for p in repo.rglob("*") if p.is_file())
    assert before == after


MINE = "# Mine" + chr(10) * 2 + "user rule" + chr(10)


def test_claude_md_block_preserves_user_content_and_is_idempotent(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    (repo / "CLAUDE.md").write_text(MINE, encoding="utf-8")
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    text = (repo / "CLAUDE.md").read_text(encoding="utf-8")
    assert "user rule" in text
    assert CLAUDE_BEGIN_MARKER in text and CLAUDE_END_MARKER in text
    backups = list((repo / ".studio-os" / "backups" / "bootstrap").rglob("CLAUDE.md"))
    assert backups and backups[0].read_text(encoding="utf-8") == MINE

    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert (repo / "CLAUDE.md").read_text(encoding="utf-8") == text


def test_unbalanced_claude_md_markers_are_refused(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    broken = f"{CLAUDE_BEGIN_MARKER}" + chr(10) + "half" + chr(10)
    (repo / "CLAUDE.md").write_text(broken, encoding="utf-8")
    _init(repo)
    with pytest.raises(SystemExit):
        _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert (repo / "CLAUDE.md").read_text(encoding="utf-8") == broken


def test_diff_is_empty_once_up_to_date(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    capsys.readouterr()

    assert diff_text(repo, load_manifest(repo), planned=_plan(repo, load_manifest(repo))) == ""
    _main(["bootstrap", "diff", "--repo-root", str(repo)])
    assert capsys.readouterr().out.strip() == "no changes"


def test_diff_modified_file_shows_before_and_after(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    target = repo / ".claude" / "rules" / "contracts.md"
    original = target.read_text(encoding="utf-8")
    assert "# Contract Discipline" in original
    edited = original.replace("Contract Discipline", "Contract Discipline EDITED", 1)
    target.write_text(edited, encoding="utf-8")
    capsys.readouterr()

    with pytest.raises(SystemExit) as excinfo:
        _main(["bootstrap", "diff", "--repo-root", str(repo)])
    assert excinfo.value.code == 1
    out = capsys.readouterr().out
    assert "--- a/.claude/rules/contracts.md" in out
    assert "+++ b/.claude/rules/contracts.md" in out
    assert "-# Contract Discipline EDITED" in out
    assert "+# Contract Discipline" in out


def test_diff_block_shows_only_added_block(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo = _repo(tmp_path)
    (repo / "AGENTS.md").write_text("# My project\n\nuser notes\n", encoding="utf-8")
    _init(repo)

    with pytest.raises(SystemExit):
        _main(["bootstrap", "diff", "--repo-root", str(repo)])
    out = capsys.readouterr().out
    assert "--- a/AGENTS.md" in out
    assert "+++ b/AGENTS.md" in out
    assert f"+{AGENTS_BEGIN_MARKER}" in out
    assert "-# My project" not in out


def test_diff_json_carries_report_and_diff(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    manifest = load_manifest(repo)
    capsys.readouterr()

    with pytest.raises(SystemExit):
        _main(["bootstrap", "diff", "--repo-root", str(repo), "--json"])
    payload = json.loads(capsys.readouterr().out)
    assert payload["report"]["summary"]["absent"] == len(_plan(repo, manifest))
    assert "+++ b/.claude/agents/studio-tester.md" in payload["diff"]


def test_rollback_removes_created_files(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert list((repo / ".claude").rglob("*.md"))

    cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])

    assert not any(p.is_file() for p in (repo / ".claude").rglob("*"))
    assert not (repo / "AGENTS.md").exists()
    with pytest.raises(SystemExit) as excinfo:
        _main(["bootstrap", "check", "--repo-root", str(repo)])
    assert excinfo.value.code == 1


def test_rollback_restores_replaced_file_bytes(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo, "--on-modified", "ask")
    target = repo / ".claude" / "rules" / "contracts.md"
    target.parent.mkdir(parents=True, exist_ok=True)
    original = "CUSTOM CONTRACT RULE\r\nsecond line\r\n"
    target.write_bytes(original.encode("utf-8"))

    _main(
        [
            "bootstrap",
            "sync",
            "--repo-root",
            str(repo),
            "--yes",
            "--overwrite",
            ".claude/rules/contracts.md",
        ]
    )
    assert target.read_bytes() != original.encode("utf-8")

    cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])
    assert target.read_bytes() == original.encode("utf-8")


def test_rollback_refuses_when_file_changed_since_sync(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    target = repo / ".claude" / "agents" / "studio-tester.md"
    target.write_text(target.read_text(encoding="utf-8") + "\nedit\n", encoding="utf-8")
    capsys.readouterr()

    with pytest.raises(SystemExit) as excinfo:
        cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])
    assert excinfo.value.code == 1
    assert "refusing to roll back" in capsys.readouterr().err
    assert target.exists()

    cli.main(["bootstrap", "rollback", "--repo-root", str(repo), "--force"])
    assert not target.exists()


def test_rollback_refuses_backup_path_traversal(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo, "--on-modified", "ask")
    target = repo / ".claude" / "rules" / "contracts.md"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("original\n", encoding="utf-8")
    _main(
        [
            "bootstrap",
            "sync",
            "--repo-root",
            str(repo),
            "--yes",
            "--overwrite",
            ".claude/rules/contracts.md",
        ]
    )
    after_sync = target.read_bytes()

    backup_dir = next((repo / ".studio-os" / "backups" / "bootstrap").iterdir())
    journal_path = backup_dir / "journal.json"
    journal = json.loads(journal_path.read_text(encoding="utf-8"))
    replaced = next(entry for entry in journal["entries"] if entry["action"] == "replaced")
    replaced["backup"] = "../../../../../outside-secret.txt"
    journal_path.write_text(json.dumps(journal), encoding="utf-8")
    (tmp_path / "outside-secret.txt").write_text("secret\n", encoding="utf-8")

    with pytest.raises(BootstrapError, match="invalid backup path"):
        rollback(repo)

    assert target.read_bytes() == after_sync


def test_rollback_twice_refuses(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])
    capsys.readouterr()

    with pytest.raises(SystemExit) as excinfo:
        cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])
    assert excinfo.value.code == 1
    assert "already rolled back" in capsys.readouterr().err


def test_rollback_without_backup_fails(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    repo = _repo(tmp_path)
    _init(repo)

    with pytest.raises(SystemExit) as excinfo:
        cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])
    assert excinfo.value.code == 1
    assert "no bootstrap backup" in capsys.readouterr().err


def test_rollback_restores_user_agents_md(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    original = "# My project\n\nuser notes\n"
    (repo / "AGENTS.md").write_bytes(original.encode("utf-8"))
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert AGENTS_BEGIN_MARKER in (repo / "AGENTS.md").read_text(encoding="utf-8")

    cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])
    assert (repo / "AGENTS.md").read_bytes() == original.encode("utf-8")


def test_idempotent_sync_does_not_add_backup(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    assert len(list_backups(repo)) == 1


def test_rollback_list_reports_journal(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    capsys.readouterr()

    cli.main(["bootstrap", "rollback", "--repo-root", str(repo), "--list", "--json"])
    payload = json.loads(capsys.readouterr().out)
    assert len(payload["backups"]) == 1
    assert payload["backups"][0]["status"] == "applied"
    assert payload["backups"][0]["entries"] > 0


def test_skills_sync_writes_verbatim_copies_and_is_idempotent(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    bundle = sample_bundle()
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    capsys.readouterr()

    keys = sorted(bundle.skills)
    assert keys == ["alembic-migration", "contract-change", "studio-task"]
    planned = {item.path for item in _plan(repo, load_manifest(repo)) if item.kind == "skill"}
    expected = {f".claude/skills/{key}/SKILL.md" for key in keys}
    expected |= {
        ".claude/skills/contract-change/references/notes.md",
        ".claude/skills/studio-task/references/completion.md",
        ".claude/skills/studio-task/references/roles.md",
    }
    assert planned == expected
    for key in keys:
        target = repo / ".claude" / "skills" / key / "SKILL.md"
        assert target.read_text(encoding="utf-8") == bundle.skills[key]
    for key, files in bundle.skill_files.items():
        for relative, text in files:
            target = repo / ".claude" / "skills" / key / relative
            assert target.read_text(encoding="utf-8") == text

    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert capsys.readouterr().out.strip() == "Already up to date."


def test_skills_modified_is_refused_under_refuse_policy(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    target = repo / ".claude" / "skills" / "studio-task" / "SKILL.md"
    edited = target.read_text(encoding="utf-8") + "\nuser edit\n"
    target.write_text(edited, encoding="utf-8")

    with pytest.raises(SystemExit) as excinfo:
        _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert excinfo.value.code == 1
    assert target.read_text(encoding="utf-8") == edited


def test_skills_rollback_removes_created_copies(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert list((repo / ".claude" / "skills").rglob("SKILL.md"))

    cli.main(["bootstrap", "rollback", "--repo-root", str(repo)])

    assert not [p for p in (repo / ".claude" / "skills").rglob("*") if p.is_file()]


def test_skills_multi_harness_projects_per_harness(tmp_path: Path) -> None:
    bundle = sample_bundle()
    repo = _repo(tmp_path)
    cli.main(
        [
            "bootstrap",
            "init",
            "--project-slug",
            "demo",
            "--project-name",
            "Demo",
            "--harness",
            "claude-code",
            "--harness",
            "opencode",
            "--repo-root",
            str(repo),
        ]
    )
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    for key, source in bundle.skills.items():
        for base in (".claude", ".opencode"):
            target = repo / base / "skills" / key / "SKILL.md"
            assert target.read_text(encoding="utf-8") == source
    for base in (".claude", ".opencode"):
        for relative in (
            "studio-task/references/completion.md",
            "studio-task/references/roles.md",
        ):
            key, _, name = relative.partition("/")
            text = dict(bundle.skill_files[key])[name]
            assert (repo / base / "skills" / relative).read_text(encoding="utf-8") == text


def test_skills_codex_openai_policy_only_for_flagged_skills(tmp_path: Path) -> None:
    from studio_client.canonical import CODEX_OPENAI_POLICY_TEXT

    repo = _repo(tmp_path)
    cli.main(
        [
            "bootstrap",
            "init",
            "--project-slug",
            "demo",
            "--project-name",
            "Demo",
            "--harness",
            "claude-code",
            "--harness",
            "codex",
            "--repo-root",
            str(repo),
        ]
    )
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    policy = repo / ".agents" / "skills" / "alembic-migration" / "agents" / "openai.yaml"
    assert policy.read_text(encoding="utf-8") == CODEX_OPENAI_POLICY_TEXT
    # No policy for unflagged skills, and never outside `.agents`.
    assert not (repo / ".agents" / "skills" / "studio-task" / "agents" / "openai.yaml").exists()
    assert not (repo / ".claude" / "skills" / "alembic-migration" / "agents").exists()
    # The flag itself stays verbatim in every harness SKILL.md.
    for base in (".claude", ".agents"):
        source = repo / base / "skills" / "alembic-migration" / "SKILL.md"
        assert "disable-model-invocation: true" in source.read_text(encoding="utf-8")


def test_skills_crlf_on_disk_is_not_drift(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    _main(["bootstrap", "sync", "--repo-root", str(repo)])

    target = repo / ".claude" / "skills" / "studio-task" / "SKILL.md"
    crlf = target.read_text(encoding="utf-8").replace("\n", "\r\n")
    target.write_bytes(crlf.encode("utf-8"))

    _main(["bootstrap", "check", "--repo-root", str(repo)])


def test_unmanaged_same_key_file_is_reported_as_conflict(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    _init(repo, "--on-modified", "ask")
    manifest = load_manifest(repo)
    planned = _plan(repo, manifest)
    skill = next(item for item in planned if item.kind == "skill")
    target = repo / Path(*skill.path.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("user-owned content without provenance\n", encoding="utf-8")

    report = observe(repo, manifest, planned=planned)

    by_path = {item.path: item for item in report.files}
    assert by_path[skill.path].state is BootstrapFileState.MODIFIED
    assert (BootstrapConflictCode.UNMANAGED_TARGET, skill.path) in {
        (conflict.code, conflict.path) for conflict in report.conflicts
    }
    assert report.sync_allowed is False


def test_unmanaged_file_is_never_overwritten_without_explicit_overwrite(
    tmp_path: Path,
) -> None:
    repo = _repo(tmp_path)
    _init(repo, "--on-modified", "ask")
    manifest = load_manifest(repo)
    planned = _plan(repo, manifest)
    skill = next(item for item in planned if item.kind == "skill")
    target = repo / Path(*skill.path.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    before = b"user-owned content without provenance\n"
    target.write_bytes(before)
    report = observe(repo, manifest, planned=planned)

    with pytest.raises(BootstrapError, match="unmanaged"):
        apply_files(repo, manifest, report, planned=planned, confirm=True)
    assert target.read_bytes() == before

    written = apply_files(
        repo, manifest, report, planned=planned, confirm=True, overwrite=[skill.path]
    )
    assert skill.path in written
    assert target.read_bytes() != before


def _git_repo(path: Path, remote: str | None) -> Path:
    import subprocess

    subprocess.run(["git", "init", "-q", str(path)], check=True)
    if remote is not None:
        subprocess.run(["git", "-C", str(path), "remote", "add", "origin", remote], check=True)
    return path


def test_init_records_origin_without_credentials(tmp_path: Path) -> None:
    repo = _git_repo(tmp_path, "https://user:secret@github.com/Studio-OS/Demo.git")
    _init(repo)
    text = (repo / Path(*MANIFEST_RELATIVE_PATH.split("/"))).read_text(encoding="utf-8")
    assert "secret" not in text
    assert load_manifest(repo).project.repository == "github.com/studio-os/demo"


def test_init_omits_repository_without_origin(tmp_path: Path) -> None:
    repo = _git_repo(tmp_path, None)
    _init(repo)
    text = (repo / Path(*MANIFEST_RELATIVE_PATH.split("/"))).read_text(encoding="utf-8")
    assert "repository" not in json.loads(text)["project"]


def test_incompatible_target_is_skipped_reported_and_never_fails_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    repo = _repo(tmp_path)
    _init(repo)
    bad = PlannedFile(".codex/agents/x.toml", "", "agent", incompatible=True, message="no codex")
    monkeypatch.setattr(
        "studio_client.bootstrap.plan_files", lambda *args: [*plan_files(*args), bad]
    )

    with pytest.raises(SystemExit):  # the other files are still absent
        _main(["bootstrap", "check", "--repo-root", str(repo)])
    capsys.readouterr()

    _main(["bootstrap", "sync", "--repo-root", str(repo), "--json"])
    result = json.loads(capsys.readouterr().out)
    assert result["skipped"] == [bad.path]
    assert result["written"] and bad.path not in result["written"]
    assert not (repo / bad.path).exists()

    _main(["bootstrap", "sync", "--repo-root", str(repo)])
    assert f"Skipped incompatible {bad.path}  (no codex)" in capsys.readouterr().out

    _main(["bootstrap", "check", "--repo-root", str(repo)])


def test_refused_codex_projection_is_skipped_not_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse(self: object, resolved: object, **kwargs: object) -> object:
        raise AdapterError(AdapterErrorCode.HARNESS_MISMATCH, "wrong harness")

    monkeypatch.setattr(CodexAdapter, "translate", refuse)
    bundle = sample_bundle()

    planned = plan_files(tmp_path, make_manifest("demo", "Demo", ["codex"]), bundle)
    agents = [item.path for item in planned if item.incompatible]
    assert agents and all(path.endswith(".toml") for path in agents)

    result = check_adapters(tmp_path, bundle, adapter_id="codex")
    assert result.failures == ()
    assert len(result.skipped) == len(bundle.agents)
