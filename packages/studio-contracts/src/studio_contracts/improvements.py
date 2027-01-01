"""Continuous improvement: what makes two tasks comparable, and their quality.

The rules are deterministic and call no model. They prefer `unknown` to a
guess: an unknown task is never compared with another one
(docs/IMPROVEMENT_CONTRACT.md, section 6).
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from collections.abc import Iterable
from enum import StrEnum
from pathlib import PurePosixPath
from uuid import UUID

from studio_contracts.common import ContractModel
from studio_contracts.completion import WorkKind


class TaskKind(StrEnum):
    FIX = "fix"
    SCREEN = "screen"
    API = "api"
    """Any server code, not only the routes."""
    GAME = "game"
    INFRA = "infra"
    """Deployment, containers, system scripts, automation settings."""
    CODE = "code"
    """Other software: client, bot, desktop application, tooling."""
    ASSET_2D = "asset_2d"
    ASSET_3D = "asset_3d"
    SOUND = "sound"
    DOCUMENTATION = "documentation"
    RELEASE = "release"
    AUDIT = "audit"
    UNKNOWN = "unknown"


class TaskSize(StrEnum):
    SMALL = "small"
    MEDIUM = "medium"
    LARGE = "large"
    UNKNOWN = "unknown"


class TaskQuality(ContractModel):
    """Outcome of a task, never mixed with its cost. `None` = not recorded."""

    reviews: int | None = None
    changes_requested: int | None = None
    failed_checks: int | None = None
    reopenings: int | None = None
    linked_fixes: int = 0


class TaskProfile(ContractModel):
    task_id: UUID
    kind: TaskKind
    kind_is_human: bool = False
    """The kind was set by a person: the rules no longer apply to it."""
    fixed_area: TaskKind | None = None
    """What a `fix` repaired, told by its files; `None` for any other kind.
    Fixing a screen and fixing a server are not comparable work."""
    size: TaskSize
    quality: TaskQuality


class TaskKindUpdate(ContractModel):
    kind: TaskKind | None
    """`null` gives the task back to the rules."""


# What the title says about the nature of the work, which files cannot tell:
# each pattern is read at the start of a clause ("audit the rights and fix them").
_TITLE_RULES: tuple[tuple[TaskKind, re.Pattern[str]], ...] = (
    (
        TaskKind.FIX,
        re.compile(r"(corrig\w+|correcti(on|f)s?|hotfix|fix|repar(er|ation)|bugs?|regressions?)\b"),
    ),
    (
        TaskKind.AUDIT,
        re.compile(r"(audit\w*|inventori\w+|inventaire|diagnosti\w+|etudier|etude)\b"),
    ),
    (TaskKind.DOCUMENTATION, re.compile(r"(rediger|documenter|documentation)\b")),
    (
        TaskKind.RELEASE,
        re.compile(r"(publier|release|deployer|deploiement|mise en (production|ligne))\b"),
    ),
)
# Only opens a title: measuring after a fix or a delivery is part of it.
_MEASURE = re.compile(r"(mesurer?|((executer|lancer|rejouer)\s+(\S+\s+)?)?benchmarks?)\b")
_STEP = re.compile(r"^p\d+\S*\s*[:—–-]\s*|^p\d+-\S+\s+")
_CLAUSE = re.compile(r"\s*(?:\b(?:et|puis)\b|[:,;+—–])\s*")

_SUFFIXES: dict[str, TaskKind] = {
    suffix: kind
    for kind, suffixes in {
        TaskKind.SCREEN: "css scss html tsx jsx vue svelte",
        TaskKind.ASSET_2D: "png jpg jpeg webp svg gif aseprite",
        TaskKind.ASSET_3D: "glb gltf blend fbx obj",
        TaskKind.SOUND: "wav ogg mp3 flac",
        TaskKind.DOCUMENTATION: "md txt pdf",
        TaskKind.CODE: "py ts js mjs cjs rs cs go java kt sql php",
        TaskKind.GAME: "gd gdshader tscn tres",
        TaskKind.INFRA: "ps1 sh yml yaml toml conf",
    }.items()
    for suffix in suffixes.split()
}
_TEST = re.compile(r"(^|/)(tests?|e2e|__tests__)/|(^|/)test_|[._](test|spec)\.")
# Written by a tool beside the real change.
_GENERATED = re.compile(r"\.(import|uid|lock|gitignore|gitkeep)$|(-|\.)lock\.(json|yaml)$")
_SCREEN = re.compile(r"(^|/)(frontend|dashboards?|views?|components?|templates|ui|screens?)/")
_GAME_SCREEN = re.compile(r"(^|/)(ui|hud|views?|screens?)/")
_API = re.compile(r"(^|/)(api|backend|routers?|routes|migrations|alembic|controllers)/|\.sql$")
_INFRA = re.compile(r"(^|/)(infra|deploy|docker|\.github)/|(^|/)(dockerfile|docker-compose)[^/]*$")
_SOFTWARE = frozenset({TaskKind.CODE, TaskKind.GAME, TaskKind.INFRA})
_MAJORITY = 0.6


def _plain(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text.replace("’", "'").lower())
    return "".join(char for char in folded if not unicodedata.combining(char)).strip()


def _file_kind(path: str) -> TaskKind | None:
    kind = _SUFFIXES.get(PurePosixPath(path.removesuffix(".example")).suffix.lstrip("."))
    if kind is not TaskKind.DOCUMENTATION and _INFRA.search(path):
        return TaskKind.INFRA
    if kind is TaskKind.GAME:  # its "components" are rules as often as widgets
        return TaskKind.SCREEN if _GAME_SCREEN.search(path) else kind
    if kind in _SOFTWARE and _SCREEN.search(path):
        return TaskKind.SCREEN
    if kind in _SOFTWARE and _API.search(path):
        return TaskKind.API
    return kind


def _title_kinds(title: str) -> set[TaskKind]:
    """Empty when the title does not start by naming the work. Later clauses
    only contradict it: "add the table and documentation" stays a code task."""
    plain = _STEP.sub("", _plain(title))
    clauses = [
        {kind for kind, pattern in _TITLE_RULES if pattern.match(clause)}
        for clause in _CLAUSE.split(plain)
    ]
    if _MEASURE.match(plain):
        clauses[0].add(TaskKind.AUDIT)
    # "Screen: fix the menu": what precedes the colon is only the subject.
    named = clauses[0] or ({TaskKind.FIX} if TaskKind.FIX in set().union(*clauses) else set())
    return named | set().union(*clauses) if named else set()


def files_kind(files: Iterable[str]) -> TaskKind:
    paths = [path.replace("\\", "/").lower() for path in files]
    paths = [path for path in paths if not _GENERATED.search(path)]
    # A delivery documents itself: documentation only counts when alone.
    paths = [path for path in paths if _file_kind(path) is not TaskKind.DOCUMENTATION] or paths
    # Tests follow the code they check; alone, they are the work itself.
    paths = [path for path in paths if not _TEST.search(path)] or paths
    kinds = Counter(kind for path in paths if (kind := _file_kind(path)) is not None)
    if not kinds:
        return TaskKind.UNKNOWN
    kind, count = kinds.most_common(1)[0]
    # A file of no known family counts against: it may be the real work.
    if count >= _MAJORITY * len(paths):
        return kind
    # A program and its settings or scripts, none of them dominant.
    if kinds[TaskKind.CODE] and sum(kinds[software] for software in _SOFTWARE) >= _MAJORITY * len(
        paths
    ):
        return TaskKind.CODE
    return TaskKind.UNKNOWN


def classify_task(title: str, files: Iterable[str], work_kind: WorkKind | None = None) -> TaskKind:
    """`files`: what the task changed; `work_kind`: the kind of its completion
    evidence. Two contradictory title words give `unknown`, never a choice."""
    said = _title_kinds(title)
    if said:
        return said.pop() if len(said) == 1 else TaskKind.UNKNOWN
    if work_kind in {"audit", "diagnostic"}:
        return TaskKind.AUDIT
    return files_kind(files)


def task_size(files: Iterable[str]) -> TaskSize:
    count = len(set(files))
    if count == 0:
        return TaskSize.UNKNOWN
    return TaskSize.SMALL if count <= 3 else TaskSize.MEDIUM if count <= 10 else TaskSize.LARGE
