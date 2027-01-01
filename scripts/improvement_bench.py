"""P03-banc — replay real past tasks to compare two versions of the library definitions.

Protocol, isolation and limits: `benchmarks/improvement/README.md`.

    check-cases  no model: every case fails on its base and passes with its real solution
    snapshot     keep the definitions of this workstation (rules, skills, agents) as a version
    run          play the cases of one studio with one version, several passes
    compare      current against candidate: cost, checks and human judgement, apart
    judge        record the human choice between the two anonymous renders of a case

A pass runs in a throwaway clone that holds the frozen commit only: no remote, no later
history, no MCP server, no secret in its environment. Reports stay on the workstation.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

from studio_client.config import default_config_path
from studio_client.harness.probe import launch_environment
from studio_client.usage.local.improvement_account import (
    ExpenseKind,
    open_account,
    record_expense,
    start_expense,
)

CASES = Path(__file__).resolve().parents[1] / "benchmarks" / "improvement" / "cases"
DEFINITIONS = ("rules", "skills", "agents")
HEAVY = shutil.ignore_patterns("node_modules", ".venv", ".git", "__pycache__", ".media")
PROJECTIONS = (".claude", ".codex", ".agents", ".opencode", ".mcp.json")
MODEL = "claude-opus-5-6"
TOOLS = "Read,Edit,Write,Glob,Grep,Bash,Skill,Agent"
MAX_OVERCOST = 0.05  # contract, D6
NOWHERE = "http://127.0.0.1:9"
CHECK_TIMEOUT = 300


class BenchError(Exception):
    """Nothing can be concluded: the bench stops and says why."""


# --- Cases ----------------------------------------------------------------------


@dataclass(frozen=True)
class Case:
    folder: Path
    data: dict[str, Any]

    @property
    def id(self) -> str:
        return self.folder.name

    def list(self, name: str) -> list[Any]:
        return list(self.data.get(name, ()))


def load_cases(studio: str, folder: Path = CASES) -> list[Case]:
    """The cases of `studio` and of no other: a case proves nothing elsewhere."""
    found = [
        Case(path.parent, json.loads(path.read_text(encoding="utf-8")))
        for path in sorted(folder.glob("*/case.json"))
    ]
    mine = [case for case in found if case.data["studio_id"] == studio]
    if not mine:
        raise BenchError(f"no case belongs to the studio {studio}")
    return mine


def select(cases: Sequence[Case], names: Sequence[str], final: bool) -> list[Case]:
    """Reserved cases only play the final control, never while a change is tuned."""
    unknown = set(names) - {case.id for case in cases}
    if unknown:
        raise BenchError(f"unknown case in this studio: {', '.join(sorted(unknown))}")
    chosen = [case for case in cases if not names or case.id in names]
    reserved = [case.id for case in chosen if case.data["reserved"]]
    if final:
        return chosen
    if names and reserved:
        raise BenchError(f"reserved for the final control (--final): {', '.join(reserved)}")
    return [case for case in chosen if not case.data["reserved"]]


# --- Throwaway workspace ------------------------------------------------------------


def _git(repo: Path, *args: str) -> bytes:
    command = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", *args]
    done = subprocess.run(command, cwd=repo, capture_output=True, check=False)
    if done.returncode:
        raise BenchError(f"git {args[0]}: {done.stderr.decode(errors='replace').strip()}")
    return done.stdout


def _remove(folder: Path) -> None:
    def writable(function: Callable[..., Any], path: str, _: BaseException) -> None:
        os.chmod(path, stat.S_IWRITE)
        function(path)

    shutil.rmtree(folder, onexc=writable)


def code_environment(home: Path) -> dict[str, str]:
    """For the code of the repository, the agent's included: an empty home, so no
    credential file, and proxies that lead nowhere."""
    env: dict[str, str] = launch_environment(os.environ)
    for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"):
        env[name] = str(home)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env[name] = NOWHERE
    return env | {"NO_PROXY": "127.0.0.1,localhost", "PYTHONUTF8": "1", "CI": "1"}


@dataclass(frozen=True)
class Workspace:
    root: Path
    case: Case
    source: Path

    @property
    def repo(self) -> Path:
        return self.root / "repo"

    def command(self, argv: Sequence[str]) -> list[str]:
        values = {"{python}": sys.executable, "{case}": str(self.case.folder)}
        for name, value in values.items():
            argv = [part.replace(name, value) for part in argv]
        # On Windows npm and npx are .cmd files, which need their full name.
        return [shutil.which(argv[0]) or argv[0], *argv[1:]]

    def run(self, argv: Sequence[str], **options: Any) -> subprocess.CompletedProcess[str]:
        home = self.root / "home"
        home.mkdir(exist_ok=True)
        env = code_environment(home)
        paths = [str(self.repo / path) for path in self.case.list("python_path")]
        if paths:
            env["PYTHONPATH"] = os.pathsep.join(paths)
        return subprocess.run(
            self.command(argv),
            cwd=self.repo / self.case.data.get("cwd", "."),
            env=env,
            stdin=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=CHECK_TIMEOUT,
            check=False,
            **options,
        )

    def from_solution(self, paths: Sequence[str]) -> None:
        for path in paths:
            content = _git(self.source, "show", f"{self.case.data['solution']}:{path}")
            (self.repo / path).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / path).write_bytes(content)


@contextmanager
def workspace(
    case: Case, repos: Mapping[str, str], definitions: Path | None
) -> Iterator[Workspace]:
    """The frozen commit alone, without remote: nothing to push to, and no
    later commit to read the solution from."""
    name = case.data["repo"]
    if name not in repos:
        raise BenchError(f"repos.json gives no path for the repository {name}")
    root = Path(tempfile.mkdtemp(prefix="imp-bench-"))
    space = Workspace(root, case, Path(repos[name]))
    try:
        space.repo.mkdir()
        _git(space.repo, "init", "--quiet")
        depth = case.data.get("depth", 1)
        origin = space.source.resolve().as_uri()
        _git(space.repo, "fetch", "--quiet", f"--depth={depth}", origin, case.data["base"])
        _git(space.repo, "checkout", "--quiet", "--detach", "FETCH_HEAD")
        (space.repo / ".git" / "FETCH_HEAD").unlink()
        for projection in PROJECTIONS:
            path = space.repo / projection
            if path.is_dir():
                _remove(path)
            else:
                path.unlink(missing_ok=True)
        if definitions is not None:
            for kind in DEFINITIONS:
                if (definitions / kind).is_dir():
                    shutil.copytree(definitions / kind, space.repo / ".claude" / kind)
        _git(space.repo, "add", "--all", "--force", ".")
        author = ("-c", "user.name=bench", "-c", "user.email=bench@localhost")
        _git(space.repo, *author, "commit", "--quiet", "--allow-empty", "-m", "bench")
        for argv in case.list("setup"):  # dependencies, before the pass: real home and network
            done = subprocess.run(
                space.command(argv),
                cwd=space.repo / case.data.get("cwd", "."),
                env=launch_environment(os.environ),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                check=False,
            )
            if done.returncode:
                raise BenchError(f"{case.id}: setup failed: {' '.join(argv)}")
        yield space
    finally:
        _remove(root)


# --- Checks -----------------------------------------------------------------------


def _finding(space: Workspace, check: Mapping[str, Any]) -> bool:
    """A review names the known defect: right file, and one of the expected words."""
    try:
        found = json.loads((space.repo / "review.json").read_text(encoding="utf-8"))
        return any(
            str(item["file"]).replace("\\", "/").endswith(check["file"])
            and re.search(check["pattern"], str(item["problem"]), re.IGNORECASE)
            for item in found
        )
    except (OSError, ValueError, TypeError, KeyError):
        return False


def run_checks(space: Workspace) -> dict[str, bool]:
    """After the pass: the real tests replace whatever the agent wrote there."""
    space.from_solution(space.case.list("hidden"))
    results = {}
    for check in space.case.list("checks"):
        if "argv" not in check:
            results[check["name"]] = _finding(space, check)
            continue
        try:
            done = space.run(check["argv"], capture_output=True)
            results[check["name"]] = done.returncode == 0
        except subprocess.TimeoutExpired:
            results[check["name"]] = False
    return results


def keep_renders(space: Workspace, target: Path) -> None:
    for argv in space.case.list("render"):
        try:
            space.run(argv, capture_output=True)
        except subprocess.TimeoutExpired:
            return
    for pattern in space.case.list("renders"):
        for path in space.repo.glob(pattern):
            target.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target / path.name)


def check_case(case: Case, repos: Mapping[str, str]) -> list[str]:
    """Why this case proves nothing; empty when it does."""
    with workspace(case, repos, None) as space:
        already = {check["name"] for check in case.list("checks") if check.get("already")}
        problems = [
            f"{name} {'passes' if ok else 'fails'} before any work"
            for name, ok in run_checks(space).items()
            if ok != (name in already)
        ]
        space.from_solution(case.list("solution_files"))
        if (case.folder / "solution").is_dir():
            shutil.copytree(case.folder / "solution", space.repo, dirs_exist_ok=True)
        problems += [
            f"{name} fails with the solution" for name, ok in run_checks(space).items() if not ok
        ]
        for argv in case.list("agent_checks"):
            if space.run(argv, capture_output=True).returncode:
                problems.append(f"agent check fails with the solution: {' '.join(argv)}")
        if case.list("renders"):
            keep_renders(space, space.root / "renders")
            if not (space.root / "renders").is_dir():
                problems.append("the solution gives no render")
    return problems


# --- One pass of one case --------------------------------------------------------------


def claude_command(executable: str, case: Case, model: str, session: str) -> list[str]:
    """Only the definitions of the clone: neither the user's settings, hooks and
    memory, nor any MCP server. What is not allowed here is refused, not asked."""
    return [
        executable,
        "--print",
        *("--model", model),
        *("--session-id", session),
        *("--setting-sources", "project"),
        "--strict-mcp-config",
        *("--tools", TOOLS),
        *("--permission-mode", "acceptEdits"),
        *("--permission-prompts", "none"),
        *("--allowedTools", "Bash(bench-check)"),
        "--no-session-persistence",
        *("--max-budget-usd", str(case.data["max_usd"])),
        *("--output-format", "json"),
    ]


def _bench_check(space: Workspace) -> Path:
    """The one command that runs code during a pass: the public checks of the case."""
    folder = space.root / "bin"
    folder.mkdir()
    (space.root / "agent.json").write_text(
        json.dumps({"case": str(space.case.folder), "source": str(space.source)}), encoding="utf-8"
    )
    parts = [Path(part).as_posix() for part in (sys.executable, __file__)]
    script = f'#!/bin/sh\nexec "{parts[0]}" "{parts[1]}" agent-check "{space.root.as_posix()}"\n'
    (folder / "bench-check").write_text(script, encoding="utf-8", newline="\n")
    (folder / "bench-check").chmod(0o755)
    return folder


def agent_check(root: Path) -> int:
    given = json.loads((root / "agent.json").read_text(encoding="utf-8"))
    folder = Path(given["case"])
    case = Case(folder, json.loads((folder / "case.json").read_text(encoding="utf-8")))
    space = Workspace(root, case, Path(given["source"]))
    return max((space.run(argv).returncode != 0 for argv in case.list("agent_checks")), default=0)


def _result(output: str) -> dict[str, Any]:
    for line in reversed(output.splitlines()):
        try:
            document = json.loads(line)
        except ValueError:
            continue
        if isinstance(document, dict) and document.get("type") == "result":
            return document
    return {}


def _ask(space: Workspace, command: list[str]) -> dict[str, Any]:
    env = launch_environment(os.environ)
    path = next((name for name in env if name.upper() == "PATH"), "PATH")
    env[path] = f"{_bench_check(space)}{os.pathsep}{env.get(path, '')}"
    process = subprocess.Popen(
        command,
        cwd=space.repo,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    brief = (space.case.folder / "brief.md").read_text(encoding="utf-8")
    try:
        output, _ = process.communicate(brief, timeout=space.case.data["timeout_s"])
    except subprocess.TimeoutExpired:
        if sys.platform == "win32":  # the .cmd launcher would leave its child alive
            tree = ["taskkill", "/F", "/T", "/PID", str(process.pid)]
            subprocess.run(tree, capture_output=True, check=False)
        process.kill()
        output, _ = process.communicate()
    return _result(output)


def play(
    case: Case, repos: Mapping[str, str], definitions: Path, model: str, kept: Path
) -> dict[str, Any]:
    """One attempt, counted before it starts and measured after: an attempt that
    crashes keeps its estimate, an unknown cost stays unknown."""
    executable = shutil.which("claude")
    if executable is None:
        raise BenchError("Claude Code is not installed")
    with workspace(case, repos, definitions) as space:
        session, now = str(uuid.uuid4()), datetime.now(UTC)
        expense = f"bench-{session}"
        with open_account(default_config_path().parent) as store:
            estimate = Decimal(str(case.data["max_usd"]))
            refusal = start_expense(store, expense, ExpenseKind.TEST, now, estimate)
        if refusal is not None:
            raise BenchError(f"the improvement account refuses this expense: {refusal}")
        result = _ask(space, claude_command(executable, case, model, session))
        cost = result.get("total_cost_usd")
        with open_account(default_config_path().parent) as store:
            measured = None if cost is None else Decimal(str(cost))
            record_expense(store, expense, ExpenseKind.TEST, now, measured)
        if result.get("terminal_reason") == "api_error":
            raise BenchError(f"Claude Code could not work: {result.get('result')}")
        kept.mkdir(parents=True)
        _git(space.repo, "add", "--all")
        (kept / "change.patch").write_bytes(_git(space.repo, "diff", "--cached", "--binary"))
        (kept / "answer.md").write_text(str(result.get("result", "")), encoding="utf-8")
        keep_renders(space, kept / "renders")
        return {
            "cost_usd": cost,
            "ended": result.get("subtype", "no_result"),
            "turns": result.get("num_turns"),
            "seconds": round(result.get("duration_ms", 0) / 1000),
            "refused_calls": len(result.get("permission_denials", ())),
            "checks": run_checks(space),
        }


# --- Comparison ---------------------------------------------------------------------


Passes = Sequence[Mapping[str, Mapping[str, Any]]]
"""One mapping per pass: case id to attempt."""


def variation(passes: Passes) -> float | None:
    """Natural variation of the cost between identical passes, as a share of it.
    The gaps of the cases add up, so that two opposite gaps never cancel out."""
    if len(passes) < 2 or any(a["cost_usd"] is None for one in passes for a in one.values()):
        return None
    costs = [[one[case]["cost_usd"] for one in passes] for case in passes[0]]
    total = sum(sum(values) / len(values) for values in costs)
    return sum(max(values) - min(values) for values in costs) / total if total else None


def _mean_cost(passes: Passes) -> float | None:
    costs = [attempt["cost_usd"] for one in passes for attempt in one.values()]
    return None if None in costs else sum(costs) / len(passes)


def _checks(passes: Passes) -> dict[str, list[bool]]:
    return {
        f"{case}: {name}": [one[case]["checks"][name] for one in passes]
        for case, attempt in passes[0].items()
        for name in attempt["checks"]
    }


def verdict(current: Passes, candidate: Passes, human: Mapping[str, str | None]) -> dict[str, Any]:
    """`better`, `worse` or `inconclusive`, with its reason. `human` gives for each
    case judged by eye `current`, `candidate`, `equal`, or None while it waits."""
    before, after = _checks(current), _checks(candidate)
    lost = sorted(name for name in before if all(before[name]) and not all(after[name]))
    gained = sorted(name for name in before if not any(before[name]) and all(after[name]))
    unstable = sorted(n for n in before for runs in (before[n], after[n]) if len(set(runs)) > 1)
    costs = (_mean_cost(current), _mean_cost(candidate))
    noises = [variation(current)] + ([variation(candidate)] if len(candidate) > 1 else [])
    known = [noise for noise in noises if noise is not None]
    noise = max(known) if len(known) == len(noises) else None
    gap = None if None in costs or not costs[0] else costs[1] / costs[0] - 1  # type: ignore[operator]

    def decide() -> tuple[str, str]:
        if lost:
            return "worse", "checks_lost"
        if "current" in human.values():
            return "worse", "human_prefers_current"
        if gap is None:
            return "inconclusive", "unknown_cost"
        if noise is None:
            return "inconclusive", "variation_not_measured"
        if gap > max(noise, MAX_OVERCOST if gained else 0):
            return "worse", "costs_more"
        if gap >= -noise and not (gained and gap <= MAX_OVERCOST and noise <= MAX_OVERCOST):
            return "inconclusive", "within_natural_variation"
        if None in human.values():
            return "inconclusive", "human_judgement_missing"
        return "better", "quality_gained" if gained else "costs_less"

    outcome, reason = decide()
    return {
        "verdict": outcome,
        "reason": reason,
        "cost": {
            "current_usd": costs[0],
            "candidate_usd": costs[1],
            "gap": gap,
            "variation": noise,
        },
        "checks": {"gained": gained, "lost": lost, "unstable": sorted(set(unstable))},
        "human": dict(human),
    }


def _write(path: Path, document: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _read(path: Path) -> Any:
    if not path.is_file():
        raise BenchError(f"missing file: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def compare(current: Path, candidate: Path, target: Path) -> dict[str, Any]:
    """Keeps the report in `target`, with the renders under anonymous names."""
    one, two = (_read(path / "report.json") for path in (current, candidate))
    for name in ("studio_id", "model", "claude_version", "cases"):
        if one[name] != two[name]:
            raise BenchError(f"these two runs differ by their {name}: nothing to compare")
    key_file, judged = target / "key.json", target / "judgement.json"
    if not key_file.is_file():
        key: dict[str, dict[str, str]] = {}
        for case in one["cases"]:
            renders = [path / "pass-1" / case / "renders" for path in (current, candidate)]
            if not any(path.is_dir() for path in renders):
                continue
            order = ["current", "candidate"]
            random.shuffle(order)
            key[case] = dict(zip("AB", order, strict=True))
            for letter, version in key[case].items():
                shown = target / "blind" / case / letter
                shown.mkdir(parents=True)
                source = renders[version == "candidate"]
                if source.is_dir():
                    shutil.copytree(source, shown, dirs_exist_ok=True)
        _write(key_file, key)
    key, choices = _read(key_file), _read(judged) if judged.is_file() else {}
    human = {
        case: key[case].get(choices[case], "equal") if case in choices else None for case in key
    }
    report = {
        "studio_id": one["studio_id"],
        "cases": one["cases"],
        "current": {"definitions": one["definitions"], "passes": len(one["passes"])},
        "candidate": {"definitions": two["definitions"], "passes": len(two["passes"])},
        **verdict(one["passes"], two["passes"], human),
    }
    _write(target / "comparison.json", report)
    return report


# --- Commands -----------------------------------------------------------------------


def fingerprint(folder: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(path for path in folder.rglob("*") if path.is_file()):
        digest.update(path.relative_to(folder).as_posix().encode() + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def snapshot(source: Path, target: Path) -> str:
    if target.exists():
        raise BenchError(f"this version already exists: {target}")
    for kind in DEFINITIONS:
        if (source / kind).is_dir():
            shutil.copytree(source / kind, target / kind, ignore=HEAVY)
    return fingerprint(target)


def run(args: argparse.Namespace, root: Path) -> None:
    definitions = root / "versions" / args.version
    if not definitions.is_dir():
        raise BenchError(f"unknown version {args.version}: create it with `snapshot`")
    cases = select(load_cases(args.studio), args.case, args.final)
    claude = shutil.which("claude")
    if claude is None:
        raise BenchError("Claude Code is not installed")
    version = subprocess.run([claude, "--version"], capture_output=True, text=True, check=True)
    target = root / "runs" / f"{datetime.now(UTC):%Y%m%dT%H%M%SZ}-{args.version}"
    report: dict[str, Any] = {
        "studio_id": args.studio,
        "model": args.model,
        "claude_version": version.stdout.strip(),
        "version": args.version,
        "definitions": fingerprint(definitions),
        "cases": [case.id for case in cases],
        "passes": [],
    }
    repos = _read(root / "repos.json")
    for number in range(1, args.passes + 1):
        attempts: dict[str, Any] = {}
        for case in cases:
            kept = target / f"pass-{number}" / case.id
            attempts[case.id] = play(case, repos, definitions, args.model, kept)
            print(f"pass {number} {case.id}: {json.dumps(attempts[case.id])}", flush=True)
        report["passes"].append(attempts)
        _write(target / "report.json", report)  # a later failure keeps the complete passes
    print(json.dumps({"run": str(target), "variation": variation(report["passes"])}))


def main(argv: Sequence[str] | None = None) -> int:
    root = default_config_path().parent / "improvement-bench"
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("check-cases", "run"):
        command = commands.add_parser(name)
        command.add_argument("--studio", required=True)
        command.add_argument("--case", nargs="*", default=[])
    command.add_argument("--version", required=True)
    command.add_argument("--passes", type=int, default=2)
    command.add_argument("--model", default=MODEL)
    command.add_argument("--final", action="store_true", help="play the reserved cases too")
    command = commands.add_parser("snapshot")
    command.add_argument("name")
    command.add_argument("--source", type=Path, default=Path.home() / ".claude")
    command = commands.add_parser("compare")
    command.add_argument("current", type=Path)
    command.add_argument("candidate", type=Path)
    command.add_argument("target", type=Path)
    command = commands.add_parser("judge")
    command.add_argument("target", type=Path)
    command.add_argument("case")
    command.add_argument("choice", choices=("A", "B", "equal"))
    commands.add_parser("agent-check").add_argument("root", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.command == "agent-check":
            return agent_check(args.root)
        if args.command == "run":
            run(args, root)
        elif args.command == "check-cases":
            repos, failed = _read(root / "repos.json"), False
            for case in select(load_cases(args.studio), args.case, final=True):
                problems = check_case(case, repos)
                failed = failed or bool(problems)
                print(f"{case.id}: {'; '.join(problems) or 'ok'}", flush=True)
            return int(failed)
        elif args.command == "snapshot":
            print(snapshot(args.source, root / "versions" / args.name))
        elif args.command == "compare":
            print(json.dumps(compare(args.current, args.candidate, args.target), indent=2))
        else:
            if args.case not in _read(args.target / "key.json"):
                raise BenchError(f"no render to judge for {args.case}")
            judged = args.target / "judgement.json"
            _write(judged, (_read(judged) if judged.is_file() else {}) | {args.case: args.choice})
    except BenchError as error:
        print(f"bench: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
