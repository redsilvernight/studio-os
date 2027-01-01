"""The bench of the improvement system: isolation, budget and verdict, without any model."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest
from studio_client.usage.local import improvement_account as account

from scripts import improvement_bench as bench

STUDIO, OTHER = "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"
LATER = "the solution, committed later"


def _git(repo: Path, *args: str) -> str:
    author = ("-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null")
    done = subprocess.run(["git", *author, *args], cwd=repo, capture_output=True, check=True)
    return done.stdout.decode().strip()


@pytest.fixture
def source(tmp_path: Path) -> tuple[Path, str]:
    """A repository with a remote, its own hooks, and the solution in a later commit."""
    repo = tmp_path / "source"
    (repo / ".claude").mkdir(parents=True)
    (repo / ".claude" / "settings.json").write_text('{"hooks": {}}')
    (repo / ".mcp.json").write_text("{}")
    (repo / "code.py").write_text("raise SystemExit(1)\n")
    _git(repo, "init", "--quiet")
    _git(repo, "remote", "add", "origin", "https://example.test/production.git")
    _git(repo, "add", "--all", "--force")
    _git(repo, "commit", "--quiet", "-m", "base")
    base = _git(repo, "rev-parse", "HEAD")
    (repo / "code.py").write_text("raise SystemExit(0)\n")
    _git(repo, "commit", "--quiet", "--all", "-m", LATER)
    return repo, base


def _case(folder: Path, name: str = "one", **data: Any) -> bench.Case:
    (folder / name).mkdir(parents=True)
    content = {"studio_id": STUDIO, "reserved": False, "repo": "source", "max_usd": 2} | data
    content |= {"timeout_s": 60, "checks": [{"name": "code", "argv": ["{python}", "code.py"]}]}
    (folder / name / "case.json").write_text(json.dumps(content))
    (folder / name / "brief.md").write_text("Fix code.py")
    return bench.Case(folder / name, content)


def test_a_case_serves_its_studio_only(tmp_path: Path) -> None:
    _case(tmp_path, "mine")
    _case(tmp_path, "theirs", studio_id=OTHER)
    assert [case.id for case in bench.load_cases(STUDIO, tmp_path)] == ["mine"]
    with pytest.raises(bench.BenchError):
        bench.select(bench.load_cases(STUDIO, tmp_path), ["theirs"], final=True)


def test_the_reserved_case_waits_for_the_final_control(tmp_path: Path) -> None:
    cases = [_case(tmp_path, "open"), _case(tmp_path, "kept", reserved=True)]
    assert [case.id for case in bench.select(cases, [], final=False)] == ["open"]
    assert [case.id for case in bench.select(cases, [], final=True)] == ["open", "kept"]
    with pytest.raises(bench.BenchError):
        bench.select(cases, ["kept"], final=False)


def test_five_cases_with_one_reserved_and_no_absolute_path() -> None:
    cases = bench.load_cases(STUDIO)
    assert {case.data["kind"] for case in cases} == {
        "correction",
        "ecran",
        "api",
        "asset",
        "review",
    }
    assert any(case.data["reserved"] for case in cases)
    for case in cases:
        text = (case.folder / "case.json").read_text("utf-8") + (
            case.folder / "brief.md"
        ).read_text("utf-8")
        assert ":/" not in text and ":\\" not in text, case.id


def test_the_workspace_has_no_remote_no_later_commit_and_only_the_tested_definitions(
    tmp_path: Path, source: tuple[Path, str]
) -> None:
    repo, base = source
    version = tmp_path / "version"
    (version / "rules").mkdir(parents=True)
    (version / "rules" / "core.md").write_text("tested")
    case = _case(tmp_path / "cases", base=base)
    with bench.workspace(case, {"source": str(repo)}, version) as space:
        assert _git(space.repo, "remote") == ""
        assert LATER not in _git(space.repo, "log", "--all", "--format=%s")
        assert not (space.repo / ".git" / "FETCH_HEAD").exists()
        assert not (space.repo / ".mcp.json").exists()
        assert [p.name for p in (space.repo / ".claude").rglob("*") if p.is_file()] == ["core.md"]
        assert _git(space.repo, "status", "--porcelain") == ""
        assert bench.run_checks(space) == {"code": False}
        root = space.root
    assert not root.exists()


def test_a_case_proves_something_only_if_the_solution_changes_its_checks(
    tmp_path: Path, source: tuple[Path, str]
) -> None:
    repo, base = source
    solution = _git(repo, "rev-parse", "HEAD")
    good = _case(tmp_path, "good", base=base, solution=solution, solution_files=["code.py"])
    empty = _case(tmp_path, "empty", base=base, solution=solution)
    assert bench.check_case(good, {"source": str(repo)}) == []
    assert bench.check_case(empty, {"source": str(repo)}) == ["code fails with the solution"]


def test_the_code_of_the_repository_sees_no_secret_and_no_network(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("STUDIO_TOKEN", "secret")
    monkeypatch.setenv("GITHUB_TOKEN", "secret")
    env = bench.code_environment(tmp_path)
    assert "secret" not in env.values()
    assert env["HOME"] == env["USERPROFILE"] == env["APPDATA"] == str(tmp_path)
    assert env["HTTPS_PROXY"] == bench.NOWHERE


def test_the_harness_gets_no_server_no_setting_and_a_ceiling(tmp_path: Path) -> None:
    command = bench.claude_command("claude", _case(tmp_path), "m", "s")
    options = dict(zip(command, command[1:], strict=False))
    assert "--strict-mcp-config" in command and "--mcp-config" not in command
    assert options["--setting-sources"] == "project"
    assert options["--allowedTools"] == "Bash(bench-check)"
    assert options["--permission-prompts"] == "none"
    assert options["--max-budget-usd"] == "2"
    assert "--no-session-persistence" in command
    assert not {"WebFetch", "WebSearch", "PowerShell"} & set(options["--tools"].split(","))


# --- One attempt ------------------------------------------------------------------


@pytest.fixture
def attempt(
    tmp_path: Path, source: tuple[Path, str], monkeypatch: pytest.MonkeyPatch
) -> tuple[bench.Case, dict[str, str], Path]:
    monkeypatch.setattr(bench, "default_config_path", lambda: tmp_path / "data" / "config.toml")
    monkeypatch.setattr(bench.shutil, "which", lambda name, **_: name)
    (tmp_path / "version").mkdir()
    return (
        _case(tmp_path / "cases", base=source[1]),
        {"source": str(source[0])},
        tmp_path / "version",
    )


def _spent(tmp_path: Path) -> tuple[str, int]:
    with account.open_account(tmp_path / "data") as store:
        period = account.account_view(store, bench.datetime.now(bench.UTC)).periods[0]
    return period.spent_usd, period.unknown_costs


def test_an_attempt_is_counted_before_it_starts_then_at_its_real_cost(
    tmp_path: Path, attempt: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    def ask(space: bench.Workspace, command: list[str]) -> dict[str, Any]:
        assert _spent(tmp_path) == ("2.00", 0)
        (space.repo / "code.py").write_text("raise SystemExit(0)\n")
        return {"total_cost_usd": 0.5, "subtype": "success", "permission_denials": [{}]}

    monkeypatch.setattr(bench, "_ask", ask)
    played = bench.play(*attempt, "m", tmp_path / "kept")
    assert (played["cost_usd"], played["checks"], played["refused_calls"]) == (
        0.5,
        {"code": True},
        1,
    )
    assert _spent(tmp_path) == ("0.50", 0)
    assert b"SystemExit(0)" in (tmp_path / "kept" / "change.patch").read_bytes()


def test_an_unknown_cost_stays_unknown_and_blocks_the_next_attempt(
    tmp_path: Path, attempt: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(bench, "_ask", lambda *_: {})
    assert bench.play(*attempt, "m", tmp_path / "kept")["cost_usd"] is None
    assert _spent(tmp_path) == ("0.00", 1)
    with pytest.raises(bench.BenchError, match="refuses"):
        bench.play(*attempt, "m", tmp_path / "again")


def test_a_harness_that_cannot_work_is_not_a_failed_attempt(
    tmp_path: Path, attempt: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    answer = {"terminal_reason": "api_error", "total_cost_usd": 0, "result": "login expired"}
    monkeypatch.setattr(bench, "_ask", lambda *_: answer)
    with pytest.raises(bench.BenchError, match="login expired"):
        bench.play(*attempt, "m", tmp_path / "kept")
    assert not (tmp_path / "kept").exists()


@pytest.mark.skipif(os.name != "nt" and not Path("/bin/sh").exists(), reason="needs a shell")
def test_bench_check_runs_the_public_checks(tmp_path: Path, source: tuple[Path, str]) -> None:
    case = _case(tmp_path / "c", base=source[1], agent_checks=[["{python}", "code.py"]])
    with bench.workspace(case, {"source": str(source[0])}, None) as space:
        bench._bench_check(space)
        assert bench.agent_check(space.root) == 1
        (space.repo / "code.py").write_text("raise SystemExit(0)\n")
        assert bench.agent_check(space.root) == 0


def test_a_review_must_name_the_defect_in_its_file(tmp_path: Path) -> None:
    (tmp_path / "repo").mkdir()
    space = bench.Workspace(tmp_path, _case(tmp_path / "cases"), tmp_path)
    check = {"file": "api.ts", "pattern": "abort|annul"}
    answers = {
        "not json": False,
        '{"file": "api.ts"}': False,
        '[{"file": "other.ts", "problem": "abort ignored"}]': False,
        '[{"file": "src/api.ts", "problem": "style"}]': False,
        '[{"file": "src\\\\api.ts", "problem": "Appel annulé ignoré"}]': True,
    }
    for answer, expected in answers.items():
        (space.repo / "review.json").write_text(answer, encoding="utf-8")
        assert bench._finding(space, check) is expected, answer


# --- Verdict ----------------------------------------------------------------------


def _passes(*costs: float | None, ok: bool | list[bool] = True) -> list[dict[str, Any]]:
    oks = ok if isinstance(ok, list) else [ok] * len(costs)
    return [
        {"a": {"cost_usd": cost, "checks": {"c": good}}}
        for cost, good in zip(costs, oks, strict=True)
    ]


@pytest.mark.parametrize(
    ("current", "candidate", "human", "expected"),
    [
        (_passes(1.0, 1.2), _passes(0.7, 0.7), {}, ("better", "costs_less")),
        (_passes(1.0, 1.2), _passes(1.0, 1.0), {}, ("inconclusive", "within_natural_variation")),
        (_passes(1.0, 1.2), _passes(1.5, 1.5), {}, ("worse", "costs_more")),
        (_passes(1.0), _passes(0.5), {}, ("inconclusive", "variation_not_measured")),
        (_passes(1.0, None), _passes(0.5), {}, ("inconclusive", "unknown_cost")),
        (_passes(1.0, 1.0), _passes(0.5, 0.5, ok=[True, False]), {}, ("worse", "checks_lost")),
        (_passes(1, 1.01, ok=False), _passes(1.04, 1.04), {}, ("better", "quality_gained")),
        (_passes(1, 1.01, ok=False), _passes(1.08, 1.08), {}, ("worse", "costs_more")),
        # A gain of quality within 5 % cannot be read through a larger variation.
        (
            _passes(1, 1.2, ok=False),
            _passes(1.1, 1.1),
            {},
            ("inconclusive", "within_natural_variation"),
        ),
        # A check that flips between identical passes proves no gain.
        (
            _passes(1, 1, ok=[True, False]),
            _passes(1, 1),
            {},
            ("inconclusive", "within_natural_variation"),
        ),
        (
            _passes(1.0, 1.0),
            _passes(0.5, 0.5),
            {"a": None},
            ("inconclusive", "human_judgement_missing"),
        ),
        (_passes(1.0, 1.0), _passes(0.5, 0.5), {"a": "equal"}, ("better", "costs_less")),
        (
            _passes(1.0, 1.0),
            _passes(0.5, 0.5),
            {"a": "current"},
            ("worse", "human_prefers_current"),
        ),
    ],
)
def test_verdict(
    current: Any, candidate: Any, human: dict[str, str | None], expected: tuple[str, str]
) -> None:
    found = bench.verdict(current, candidate, human)
    assert (found["verdict"], found["reason"]) == expected
    assert {"cost", "checks", "human"} <= set(found)


def test_opposite_gaps_of_two_cases_never_cancel_out() -> None:
    passes = [
        {"a": {"cost_usd": 1.0}, "b": {"cost_usd": 2.0}},
        {"a": {"cost_usd": 2.0}, "b": {"cost_usd": 1.0}},
    ]
    assert bench.variation(passes) == pytest.approx(2 / 3)


def _run(folder: Path, cost: float, studio: str = STUDIO) -> Path:
    report = {"studio_id": studio, "model": "m", "claude_version": "1", "cases": ["a"]}
    report |= {"definitions": "d", "passes": _passes(cost, cost)}  # type: ignore[dict-item]
    bench._write(folder / "report.json", report)
    (folder / "pass-1" / "a" / "renders").mkdir(parents=True)
    (folder / "pass-1" / "a" / "renders" / "x.png").write_bytes(str(cost).encode())
    return folder


def test_the_human_judges_two_anonymous_renders(tmp_path: Path) -> None:
    current, candidate = _run(tmp_path / "one", 1.0), _run(tmp_path / "two", 0.5)
    target = tmp_path / "comparison"
    assert bench.compare(current, candidate, target)["reason"] == "human_judgement_missing"
    shown = {
        letter: (target / "blind" / "a" / letter / "x.png").read_bytes() for letter in ("A", "B")
    }
    assert set(shown.values()) == {b"1.0", b"0.5"}
    chosen = next(letter for letter, content in shown.items() if content == b"1.0")
    assert bench.main(["judge", str(target), "a", chosen]) == 0
    assert bench.compare(current, candidate, target)["human"] == {"a": "current"}


def test_two_studios_are_never_compared(tmp_path: Path) -> None:
    with pytest.raises(bench.BenchError, match="studio_id"):
        bench.compare(_run(tmp_path / "1", 1), _run(tmp_path / "2", 1, OTHER), tmp_path / "3")
