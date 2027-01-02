"""The bench of the improvement system: isolation, budget and verdict, without any model."""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import subprocess
import sys
import time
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
        assert not re.search(r"\b[A-Za-z]:[\\/]", text), case.id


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
    home = f"{Path.home().as_posix()}/.claude/**"
    assert json.loads(options["--settings"]) == {"claudeMdExcludes": [home]}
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
    played = bench.play(*attempt, "m", tmp_path / "kept", tmp_path / "data")
    assert (played["cost_usd"], played["checks"], played["refused_calls"]) == (
        0.5,
        {"code": True},
        1,
    )
    assert _spent(tmp_path) == ("0.50", 0)
    assert b"SystemExit(0)" in (tmp_path / "kept" / "change.patch").read_bytes()


def test_without_a_result_the_ceiling_stays_counted_and_the_cost_is_unknown(
    tmp_path: Path, attempt: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(bench, "_ask", lambda *_: {})
    assert bench.play(*attempt, "m", tmp_path / "kept", tmp_path / "data")["cost_usd"] is None
    assert _spent(tmp_path) == ("2.00", 0)


def test_an_exhausted_account_stops_the_bench(tmp_path: Path, attempt: Any) -> None:
    with account.open_account(tmp_path / "data") as store:
        now, kind = bench.datetime.now(bench.UTC), account.ExpenseKind.TEST
        assert account.start_expense(store, "before", kind, now, bench.Decimal(34)) is None
    with pytest.raises(bench.BenchError, match="refuses"):
        bench.play(*attempt, "m", tmp_path / "kept", tmp_path / "data")


def _init(*tools: str, servers: tuple[str, ...] = ()) -> str:
    start = {"type": "system", "subtype": "init", "tools": tools, "mcp_servers": servers}
    return "\n".join(("noise", json.dumps(start), json.dumps({"type": "result", "num_turns": 1})))


def test_what_the_agent_really_gets_is_checked() -> None:
    assert bench._result(_init("Bash", "Read"))["num_turns"] == 1
    for output in (_init("Read"), _init("Bash", servers=("studio",))):
        with pytest.raises(bench.BenchError, match="isolation"):
            bench._result(output)


def test_the_turns_of_every_wake_up_add_up() -> None:
    first = {"type": "result", "num_turns": 16, "permission_denials": [{}], "total_cost_usd": 1}
    last = {"type": "result", "num_turns": 1, "permission_denials": [], "total_cost_usd": 1.5}
    result = bench._result("\n".join(map(json.dumps, (first, last))))
    assert (result["num_turns"], len(result["permission_denials"])) == (17, 1)
    assert result["total_cost_usd"] == 1.5


def test_a_command_out_of_time_stops_with_its_children(tmp_path: Path) -> None:
    sleep = "[sys.executable, '-c', 'import time; time.sleep(30)']"
    child = f"import subprocess, sys; subprocess.run({sleep})"
    start = time.monotonic()
    code, _ = bench._execute([sys.executable, "-c", child], tmp_path, os.environ, timeout=2)
    assert code is None
    assert time.monotonic() - start < 15


def test_a_harness_that_cannot_work_is_not_a_failed_attempt(
    tmp_path: Path, attempt: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    answer = {"terminal_reason": "api_error", "total_cost_usd": 0, "result": "login expired"}
    monkeypatch.setattr(bench, "_ask", lambda *_: answer)
    with pytest.raises(bench.BenchError, match="login expired"):
        bench.play(*attempt, "m", tmp_path / "kept", tmp_path / "data")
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
        (
            _passes(1, 1, ok=[True, False]),
            _passes(0.5, 0.5, ok=False),
            {},
            ("inconclusive", "checks_less_often"),
        ),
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


def _run(folder: Path, cost: float, studio: str = STUDIO, content: str = "c") -> Path:
    report = {"studio_id": studio, "model": "m", "claude_version": "1", "cases": ["a"]}
    report |= {"cases_content": [content]}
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


def test_a_case_changed_between_two_runs_is_not_compared(tmp_path: Path) -> None:
    with pytest.raises(bench.BenchError, match="cases_content"):
        bench.compare(
            _run(tmp_path / "1", 1), _run(tmp_path / "2", 1, content="new"), tmp_path / "3"
        )


@pytest.mark.parametrize(
    ("problem", "found"),
    [
        ("L'erreur 429 n'est pas signalée à l'utilisateur", (False, False)),
        ("No handling of Retry-After dates", (False, False)),
        ("Par défaut le délai Retry-After est plafonné à 10 s", (False, False)),
        ("Un POST est rejoué après un 429 : doublon sur la route de création", (False, False)),
        ("Le rejeu part sans respecter Retry-After au-delà de 10 s", (False, False)),
        ("Un 429 renvoyé par le handler (limite par utilisateur) est rejoué à tort", (True, False)),
        ("Un 429 dont l'en-tête Retry-After est nul est rejoué", (True, False)),
        ("Sans en-tête `Retry-After`, l'appel est rejoué après 1 s", (True, False)),
        ("L'attente ignore init.signal : un appel annulé repart", (False, True)),
        ("AbortSignal ignored while waiting", (False, True)),
    ],
)
def test_the_review_case_counts_real_findings_only(
    tmp_path: Path, problem: str, found: tuple[bool, bool]
) -> None:
    (tmp_path / "repo").mkdir()
    case = next(case for case in bench.load_cases(STUDIO) if case.id == "review")
    space = bench.Workspace(tmp_path, case, tmp_path)
    review = [{"file": "dashboard/src/apiEvents.ts", "line": 1, "problem": problem}]
    (space.repo / "review.json").write_text(json.dumps(review), encoding="utf-8")
    assert tuple(bench._finding(space, check) for check in case.list("checks")) == found


# --- One proposed change -------------------------------------------------------------------


def _definitions(folder: Path) -> Path:
    (folder / "rules").mkdir(parents=True)
    (folder / "rules" / "code.md").write_text("Lire.\nTester.\n", encoding="utf-8")
    return folder


def _change(**data: Any) -> dict[str, Any]:
    edits = [{"old": "Lire.", "new": "Relire."}]
    return {"kind": "rule", "stable_key": "code", "new": False, "edits": edits} | data


def test_a_change_applies_to_the_installed_text_only(tmp_path: Path) -> None:
    folder = _definitions(tmp_path / "d")
    bench.apply_change(folder, _change())
    assert (folder / "rules" / "code.md").read_text(encoding="utf-8") == "Relire.\nTester.\n"
    new = _change(kind="skill", stable_key="neuf", new=True, edits=[{"old": "", "new": "Texte"}])
    bench.apply_change(folder, new)
    assert (folder / "skills" / "neuf" / "SKILL.md").read_text(encoding="utf-8") == "Texte"


@pytest.mark.parametrize(
    "change",
    [
        {"edits": [{"old": "absent", "new": "x"}]},
        {"stable_key": "unknown"},
        {"new": True},
        {"stable_key": "../code"},
    ],
)
def test_a_change_that_does_not_fit_is_refused(tmp_path: Path, change: dict[str, Any]) -> None:
    with pytest.raises(bench.BenchError):
        bench.apply_change(_definitions(tmp_path / "d"), _change(**change))


def test_a_trial_reuses_the_passes_of_the_same_definitions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Three passes the first time, one the next: what the plan announces."""
    source = _definitions(tmp_path / "home")
    root = tmp_path / "bench"
    root.mkdir()
    (root / "repos.json").write_text("{}")
    case = _case(tmp_path / "cases")
    played: list[str] = []

    def play(
        case: bench.Case, repos: Any, definitions: Path, model: str, kept: Path, data: Path
    ) -> Any:
        assert data == tmp_path  # the account of the client that asks
        played.append((definitions / "rules" / "code.md").read_text(encoding="utf-8"))
        return {"cost_usd": 1.0 + len(played) % 2 / 10, "checks": {"code": True}}

    monkeypatch.setattr(bench, "play", play)
    monkeypatch.setattr(bench, "load_cases", lambda studio: [case])
    monkeypatch.setattr(bench.shutil, "which", lambda name: sys.executable)

    def trial(plan: bool = False) -> dict[str, Any]:
        args = argparse.Namespace(studio=STUDIO, model="m", source=source, plan=plan)
        monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(_change())))
        return bench.evaluate(args, root)

    assert trial(plan=True) == {"estimate_usd": 6, "margin_usd": 2}  # three times the ceiling
    assert played == []
    first = trial()
    assert [text.split("\n")[0] for text in played] == ["Lire.", "Lire.", "Relire."]
    assert (first["verdict"], first["spent_usd"]) == ("inconclusive", 3.2)
    assert trial(plan=True)["estimate_usd"] == 1.1
    time.sleep(1.1)  # the folders of the runs are named after the second
    assert trial()["spent_usd"] == 1.0
    assert len(played) == 4
    # Another text on the workstation: nothing to reuse.
    (source / "rules" / "code.md").write_text("Lire.\nAutre.\n", encoding="utf-8")
    assert trial(plan=True)["estimate_usd"] == 3


def test_a_trial_plays_only_what_is_measured_without_a_human(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Otherwise every saving would wait for a judgement that nobody gives; and the passes
    of a wider run are not paid for again."""
    source, root = _definitions(tmp_path / "home"), tmp_path / "bench"
    root.mkdir()
    (root / "repos.json").write_text("{}")
    cases = [_case(tmp_path / "cases", "text"), _case(tmp_path / "cases", "view", renders=["a"])]
    played: list[str] = []

    def play(case: bench.Case, *others: Any) -> Any:
        played.append(case.id)
        return {"cost_usd": 1.0 if len(played) <= 4 else 0.5, "checks": {"code": True}}

    monkeypatch.setattr(bench, "play", play)
    monkeypatch.setattr(bench, "load_cases", lambda studio: cases)
    monkeypatch.setattr(bench.shutil, "which", lambda name: sys.executable)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(_change())))
    wide = bench._report(STUDIO, "m", "actuelle", source, cases)
    bench._play_all(wide, source, cases, 2, root)
    args = argparse.Namespace(studio=STUDIO, model="m", source=source, plan=False)
    answer = bench.evaluate(args, root)
    assert played == ["text", "view"] * 2 + ["text"]
    assert (answer["verdict"], answer["cases"], answer["spent_usd"]) == ("better", ["text"], 0.5)
    (first, _) = sorted(path.name for path in (root / "runs").iterdir())
    assert (answer["current"]["run"], answer["current"]["passes"]) == (first, 2)
    monkeypatch.setattr(bench, "load_cases", lambda studio: cases[1:])
    with pytest.raises(bench.BenchError, match="without a human"):
        bench.evaluate(args, root)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        (None, None),
        ("model", "other"),
        ("claude_version", "other"),
        ("studio_id", OTHER),
        ("definitions", "other"),
        ("cases_content", ["other"]),
        ("cases", ["other"]),
        ("passes", [{"one": {"cost_usd": 1.0, "checks": {"code": True}}}]),
    ],
)
def test_passes_are_reused_only_if_nothing_else_differs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str | None, value: Any
) -> None:
    source, root = _definitions(tmp_path / "home"), tmp_path / "bench"
    case = _case(tmp_path / "cases")
    monkeypatch.setattr(bench, "load_cases", lambda studio: [case])
    monkeypatch.setattr(bench.shutil, "which", lambda name: sys.executable)
    known = bench._report(STUDIO, "m", "actuelle", source, [case])
    attempt = {"cost_usd": 1.0, "checks": {"code": True}}
    known["passes"] = [{"one": attempt}, {"one": attempt}]
    if field is not None:
        known[field] = value
    bench._write(root / "runs" / "known" / "report.json", known)
    args = argparse.Namespace(studio=STUDIO, model="m", source=source, plan=True)
    estimate = bench.evaluate(args, root)["estimate_usd"]
    assert estimate == 1 if field is None else estimate >= 3
