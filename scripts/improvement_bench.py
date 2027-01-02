"""P03-banc — replay real past tasks to compare two versions of the library definitions.

Protocol, isolation and limits: `benchmarks/improvement/README.md`.

    check-cases  no model: every case fails on its base and passes with its real solution
    snapshot     keep the definitions of this workstation (rules, skills, agents) as a version
    run          play the cases of one studio with one version, several passes
    compare      current against candidate: cost, checks and human judgement, apart
    evaluate     one proposed text against the definitions of this workstation (analyst)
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
import signal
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


def _execute(
    argv: Sequence[str],
    cwd: Path,
    env: Mapping[str, str],
    timeout: float,
    given: str = "",
    shown: bool = False,
) -> tuple[int | None, str]:
    """Exit code and output; no code when the time is over, the whole tree being
    stopped: on Windows a .cmd launcher leaves its child alive."""
    process = subprocess.Popen(
        argv,
        cwd=cwd,
        env=env,
        stdin=subprocess.PIPE,
        stdout=None if shown else subprocess.PIPE,
        stderr=None if shown else subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=sys.platform != "win32",
    )
    try:
        output, _ = process.communicate(given, timeout=timeout)
        return process.returncode, output or ""
    except subprocess.TimeoutExpired:
        _kill(process)
        output, _ = process.communicate()
        return None, output or ""
    except BaseException:  # the bench itself is being stopped
        _kill(process)
        raise


def _kill(process: subprocess.Popen[str]) -> None:
    if sys.platform == "win32":
        tree = ["taskkill", "/F", "/T", "/PID", str(process.pid)]
        subprocess.run(tree, capture_output=True, check=False)
    else:
        os.killpg(process.pid, 9)
    process.kill()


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

    def run(self, argv: Sequence[str], shown: bool = False) -> bool:
        """Whether this command of the case succeeds, in time."""
        home = self.root / "home"
        home.mkdir(exist_ok=True)
        env = code_environment(home)
        paths = [str(self.repo / path) for path in self.case.list("python_path")]
        if paths:
            env["PYTHONPATH"] = os.pathsep.join(paths)
        folder = self.repo / self.case.data.get("cwd", ".")
        code, _ = _execute(self.command(argv), folder, env, CHECK_TIMEOUT, shown=shown)
        return code == 0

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
            folder = space.repo / case.data.get("cwd", ".")
            env = launch_environment(os.environ)
            if _execute(space.command(argv), folder, env, CHECK_TIMEOUT)[0] != 0:
                raise BenchError(f"{case.id}: setup failed: {' '.join(argv)}")
        yield space
    finally:
        try:
            _remove(root)
        except OSError as error:  # a result already paid for is worth more than a clean disk
            print(f"bench: {root} is left behind: {error}", file=sys.stderr)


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
    for path in space.case.list("restored"):
        _git(space.repo, "checkout", "--quiet", "HEAD", "--", path)
    space.from_solution(space.case.list("hidden"))
    results = {}
    for check in space.case.list("checks"):
        found = space.run(check["argv"]) if "argv" in check else _finding(space, check)
        results[check["name"]] = found
    return results


def keep_renders(space: Workspace, target: Path) -> None:
    for argv in space.case.list("render"):
        space.run(argv)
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
            if not space.run(argv):
                problems.append(f"agent check fails with the solution: {' '.join(argv)}")
        if case.list("renders"):
            keep_renders(space, space.root / "renders")
            if not (space.root / "renders").is_dir():
                problems.append("the solution gives no render")
    return problems


# --- One pass of one case --------------------------------------------------------------


def _git_bash() -> str | None:
    """Claude Code drops its Bash tool, silently, when it does not find Git Bash:
    always the case when the bench itself starts from Git Bash."""
    folders = Path(shutil.which("git") or "git").resolve().parents
    return next((str(f / "bin/bash.exe") for f in folders if (f / "bin/bash.exe").is_file()), None)


def claude_command(executable: str, case: Case, model: str, session: str) -> list[str]:
    """Only the definitions of the clone: neither the user's settings, hooks and
    memory, nor any MCP server. What is not allowed here is refused, not asked."""
    # The clone is under the home folder, whose own rules would be read on the way up.
    settings = {"claudeMdExcludes": [f"{Path.home().as_posix()}/.claude/**"]}
    return [
        executable,
        "--print",
        *("--model", model),
        *("--session-id", session),
        *("--setting-sources", "project"),
        *("--settings", json.dumps(settings)),
        "--strict-mcp-config",
        *("--tools", TOOLS),
        *("--permission-mode", "acceptEdits"),
        *("--permission-prompts", "none"),
        *("--allowedTools", "Bash(bench-check)"),
        "--no-session-persistence",
        *("--max-budget-usd", str(case.data["max_usd"])),
        *("--output-format", "stream-json"),
        "--verbose",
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
    return int(not all([space.run(argv, shown=True) for argv in case.list("agent_checks")]))


def _documents(output: str) -> Iterator[dict[str, Any]]:
    for line in output.splitlines():
        try:
            document = json.loads(line)
        except ValueError:
            continue
        if isinstance(document, dict):
            yield document


def _result(output: str) -> dict[str, Any]:
    """The last result, if what was really given to the agent is what was asked."""
    result: dict[str, Any] = {}
    for document in _documents(output):
        if document.get("type") == "result":
            # One result per wake-up after a subagent: only the cost is cumulative.
            for name, empty in (("num_turns", 0), ("duration_ms", 0), ("permission_denials", [])):
                document[name] = result.get(name, empty) + document.get(name, empty)
            result = document
        elif document.get("subtype") == "init":
            tools, servers = document.get("tools", []), document.get("mcp_servers", [])
            if "Bash" not in tools or servers:
                raise BenchError(f"wrong isolation: tools {tools}, MCP servers {servers}")
    return result


def _ask(space: Workspace, command: list[str]) -> dict[str, Any]:
    env = launch_environment(os.environ)
    path = next((name for name in env if name.upper() == "PATH"), "PATH")
    env[path] = f"{_bench_check(space)}{os.pathsep}{env.get(path, '')}"
    if sys.platform == "win32" and (bash := _git_bash()):
        env["CLAUDE_CODE_GIT_BASH_PATH"] = bash
    brief = (space.case.folder / "brief.md").read_text(encoding="utf-8")
    _, output = _execute(command, space.repo, env, space.case.data["timeout_s"], given=brief)
    # Claude Code names a folder after the clone, even when it saves no session.
    name = re.sub(r"[^A-Za-z0-9]", "-", space.root.name)
    for folder in (Path.home() / ".claude" / "projects").glob(f"*-{name}-repo"):
        shutil.rmtree(folder, ignore_errors=True)
    return _result(output)


def play(
    case: Case, repos: Mapping[str, str], definitions: Path, model: str, kept: Path, data: Path
) -> dict[str, Any]:
    """One attempt, counted before it starts and measured after. Without a result
    (crash, time over) its ceiling stays in the account, and its cost is unknown."""
    executable = shutil.which("claude")
    if executable is None:
        raise BenchError("Claude Code is not installed")
    with workspace(case, repos, definitions) as space:
        session, now = str(uuid.uuid4()), datetime.now(UTC)
        expense = f"bench-{session}"
        with open_account(data) as store:
            estimate = Decimal(str(case.data["max_usd"]))
            refusal = start_expense(store, expense, ExpenseKind.TEST, now, estimate)
        if refusal is not None:
            raise BenchError(f"the improvement account refuses this expense: {refusal}")
        result = _ask(space, claude_command(executable, case, model, session))
        cost = result.get("total_cost_usd")
        if cost is not None:
            with open_account(data) as store:
                record_expense(store, expense, ExpenseKind.TEST, now, Decimal(str(cost)))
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


def _rate(runs: Sequence[bool]) -> float:
    return sum(runs) / len(runs)


def verdict(current: Passes, candidate: Passes, human: Mapping[str, str | None]) -> dict[str, Any]:
    """`better`, `worse` or `inconclusive`, with its reason. `human` gives for each
    case judged by eye `current`, `candidate`, `equal`, or None while it waits."""
    before, after = _checks(current), _checks(candidate)
    lost = sorted(name for name in before if all(before[name]) and not all(after[name]))
    # Less often than before, without being lost: no gain can be claimed over it.
    weaker = sorted(n for n in before if _rate(after[n]) < _rate(before[n]) and n not in lost)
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
        if weaker:
            return "inconclusive", "checks_less_often"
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
        "checks": {
            "gained": gained,
            "lost": lost,
            "weaker": weaker,
            "unstable": sorted(set(unstable)),
        },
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
    for name in _SAME:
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


def _report(
    studio: str, model: str, version_name: str, definitions: Path, cases: Sequence[Case]
) -> dict[str, Any]:
    """What a run is, before its passes."""
    claude = shutil.which("claude")
    if claude is None:
        raise BenchError("Claude Code is not installed")
    version = subprocess.run([claude, "--version"], capture_output=True, text=True, check=True)
    return {
        "studio_id": studio,
        "model": model,
        "claude_version": version.stdout.strip(),
        "version": version_name,
        "definitions": fingerprint(definitions),
        "cases": [case.id for case in cases],
        "cases_content": [fingerprint(case.folder) for case in cases],
        "passes": [],
    }


def _play_all(
    report: dict[str, Any], definitions: Path, cases: Sequence[Case], passes: int, root: Path
) -> Path:
    target = root / "runs" / f"{datetime.now(UTC):%Y%m%dT%H%M%SZ}-{report['version']}"
    repos = _read(root / "repos.json")
    for number in range(1, passes + 1):
        attempts: dict[str, Any] = {}
        for case in cases:
            kept = target / f"pass-{number}" / case.id
            attempts[case.id] = play(case, repos, definitions, report["model"], kept, root.parent)
            print(f"pass {number} {case.id}: {json.dumps(attempts[case.id])}", flush=True)
        report["passes"].append(attempts)
        _write(target / "report.json", report)  # a later failure keeps the complete passes
    return target


def run(args: argparse.Namespace, root: Path) -> None:
    definitions = root / "versions" / args.version
    if not definitions.is_dir():
        raise BenchError(f"unknown version {args.version}: create it with `snapshot`")
    cases = select(load_cases(args.studio), args.case, args.final)
    report = _report(args.studio, args.model, args.version, definitions, cases)
    target = _play_all(report, definitions, cases, args.passes, root)
    print(json.dumps({"run": str(target), "variation": variation(report["passes"])}))


# --- One proposed change, for the analyst ---------------------------------------------


def apply_change(definitions: Path, change: Mapping[str, Any]) -> None:
    """`edits`: exact and unique passages of the text installed here."""
    key = change["stable_key"]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", key):
        raise BenchError("invalid key")
    names = {"rule": f"rules/{key}.md", "skill": f"skills/{key}/SKILL.md"}
    path = definitions / names[change["kind"]]
    if change["new"] == path.exists():
        raise BenchError(f"{key} is not what the library says on this workstation")
    text = "" if change["new"] else path.read_text(encoding="utf-8")
    for edit in change["edits"]:
        if not change["new"] and text.count(edit["old"]) != 1:
            raise BenchError(f"{key} differs from its library version on this workstation")
        text = text.replace(edit["old"], edit["new"]) if text else edit["new"]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


_SAME = ("studio_id", "model", "claude_version", "cases", "cases_content")


def _passes_of(report: Mapping[str, Any], cases: Mapping[str, str]) -> list[dict[str, Any]] | None:
    """The attempts of a run at these very cases, unless one is absent or has changed."""
    played = dict(zip(report["cases"], report["cases_content"], strict=True))
    if any(played.get(case) != content for case, content in cases.items()):
        return None
    return [{case: one[case] for case in cases} for one in report["passes"]]


def _measured(
    root: Path, report: Mapping[str, Any]
) -> tuple[tuple[str, list[dict[str, Any]]] | None, float | None]:
    """The last run of these definitions with a variation, and the last known cost of a
    pass over the same cases, whatever the version."""
    same, cost = None, None
    cases = dict(zip(report["cases"], report["cases_content"], strict=True))
    for path in sorted((root / "runs").glob("*/report.json")):
        known = _read(path)
        passes = _passes_of(known, cases) if known["model"] == report["model"] else None
        if not passes:
            continue
        cost = _mean_cost(passes) or cost
        if variation(passes) is not None and all(
            known[name] == report[name] for name in ("studio_id", "claude_version", "definitions")
        ):
            same = path.parent.name, passes
    return same, cost


def evaluate(args: argparse.Namespace, root: Path) -> dict[str, Any]:
    """One pass with the change, against two passes without it, kept from one trial to
    the next as long as the definitions and Claude Code stay the same. Nobody is there to
    judge a render: only the cases that the program measures alone are played."""
    cases = select(load_cases(args.studio), [], final=False)
    cases = [case for case in cases if not case.data.get("renders")]
    if not cases:
        raise BenchError("no case of this studio is measured without a human")
    with tempfile.TemporaryDirectory(prefix="imp-definitions-") as folder:
        current, candidate = Path(folder) / "current", Path(folder) / "candidate"
        snapshot(args.source, current)
        before = _report(args.studio, args.model, "actuelle", current, cases)
        known, cost = _measured(root, before)
        if args.plan:
            ceilings = [case.data["max_usd"] for case in cases]
            estimate = round((cost or sum(ceilings)) * (1 if known else 3), 2)
            # The account must hold the ceiling of a case before it starts.
            return {"estimate_usd": estimate, "margin_usd": max(ceilings)}
        change = json.loads(sys.stdin.read())
        shutil.copytree(current, candidate)
        apply_change(candidate, change)  # before any expense
        spent: list[float | None] = []
        if known is None:
            known = _play_all(before, current, cases, 2, root).name, before["passes"]
            spent += [_mean_cost(known[1])] * 2  # a mean of two passes
        after = _report(args.studio, args.model, "proposition", candidate, cases)
        tried = _play_all(after, candidate, cases, 1, root)
        spent.append(_mean_cost(after["passes"]))
    report = {
        "studio_id": args.studio,
        "cases": after["cases"],
        "report": tried.name,
        "current": {
            "run": known[0],
            "definitions": before["definitions"],
            "passes": len(known[1]),
        },
        "candidate": {"run": tried.name, "definitions": after["definitions"], "passes": 1},
        **verdict(known[1], after["passes"], {}),
    }
    _write(root / "comparisons" / tried.name / "change.json", change)
    _write(root / "comparisons" / tried.name / "comparison.json", report)
    total = None if None in spent else round(sum(filter(None, spent)), 4)
    return report | {"spent_usd": total}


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
    command = commands.add_parser("evaluate")
    command.add_argument("--studio", required=True)
    command.add_argument("--data-root", type=Path, help="the folder of the client that asks")
    command.add_argument("--plan", action="store_true", help="only what it would cost")
    command.add_argument("--model", default=MODEL)
    command.add_argument("--source", type=Path, default=Path.home() / ".claude")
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
        elif args.command == "evaluate":
            # Stopped with the daemon: the child in progress stops too.
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
            if args.data_root is not None:
                root = args.data_root / root.name
            print(json.dumps(evaluate(args, root)))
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
