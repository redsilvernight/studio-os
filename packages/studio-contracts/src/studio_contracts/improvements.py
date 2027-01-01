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
    CODE = "code"
    """Other code: game logic, client, script, tooling."""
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
    size: TaskSize
    quality: TaskQuality


class TaskKindUpdate(ContractModel):
    kind: TaskKind | None
    """`null` gives the task back to the rules."""


# What the title says about the nature of the work, which files cannot tell.
_TITLE_RULES: tuple[tuple[TaskKind, re.Pattern[str]], ...] = (
    (
        TaskKind.FIX,
        re.compile(
            r"\b(corrig\w+|correcti(on|f)s?|hotfix|fix|repar(er|ation)|bugs?|regressions?)\b"
        ),
    ),
    (
        TaskKind.AUDIT,
        re.compile(r"^(audit\w*|inventori\w+|inventaire|diagnosti\w+|etudier|etude)\b"),
    ),
    (TaskKind.DOCUMENTATION, re.compile(r"^(rediger|documenter|documentation)\b")),
    (
        TaskKind.RELEASE,
        re.compile(r"^(publier|release|deployer|deploiement|mise en (production|ligne))\b"),
    ),
)

_SUFFIXES: dict[str, TaskKind] = {
    suffix: kind
    for kind, suffixes in {
        TaskKind.SCREEN: "css scss html tsx jsx vue svelte",
        TaskKind.ASSET_2D: "png jpg jpeg webp svg gif aseprite",
        TaskKind.ASSET_3D: "glb gltf blend fbx obj",
        TaskKind.SOUND: "wav ogg mp3 flac",
        TaskKind.DOCUMENTATION: "md txt pdf",
        TaskKind.CODE: "py ts js mjs cjs gd gdshader tscn tres rs cs ps1 sh go java kt sql php "
        "yml yaml toml conf",
    }.items()
    for suffix in suffixes.split()
}
_TEST = re.compile(r"(^|/)(tests?|e2e|__tests__)/|(^|/)test_|[._](test|spec)\.")
_SCREEN = re.compile(r"(^|/)(frontend|dashboard|views?|components?|templates|ui|screens?)/")
_API = re.compile(r"(^|/)(api|backend|routers?|routes|migrations|alembic|controllers)/|\.sql$")
_MAJORITY = 0.6


def _plain(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text.replace("’", "'").lower())
    return "".join(char for char in folded if not unicodedata.combining(char)).strip()


def _file_kind(path: str) -> TaskKind | None:
    kind = _SUFFIXES.get(PurePosixPath(path.removesuffix(".example")).suffix.lstrip("."))
    if kind is TaskKind.CODE:
        if _SCREEN.search(path):
            return TaskKind.SCREEN
        if _API.search(path):
            return TaskKind.API
    return kind


def _files_kind(files: Iterable[str]) -> TaskKind:
    paths = [path.replace("\\", "/").lower() for path in files]
    # A delivery documents itself: documentation only counts when alone.
    paths = [path for path in paths if _file_kind(path) is not TaskKind.DOCUMENTATION] or paths
    # Tests follow the code they check; alone, they are the work itself.
    paths = [path for path in paths if not _TEST.search(path)] or paths
    kinds = Counter(kind for path in paths if (kind := _file_kind(path)) is not None)
    if not kinds:
        return TaskKind.UNKNOWN
    kind, count = kinds.most_common(1)[0]
    return kind if count >= _MAJORITY * kinds.total() else TaskKind.UNKNOWN


def classify_task(title: str, files: Iterable[str], work_kind: WorkKind | None = None) -> TaskKind:
    """`files`: what the task changed; `work_kind`: the kind of its completion
    evidence. Two contradictory title words give `unknown`, never a choice."""
    plain = _plain(title)
    said = [kind for kind, pattern in _TITLE_RULES if pattern.search(plain)]
    if said:
        return said[0] if len(said) == 1 else TaskKind.UNKNOWN
    if work_kind in {"audit", "diagnostic"}:
        return TaskKind.AUDIT
    return _files_kind(files)


def task_size(files: Iterable[str]) -> TaskSize:
    count = len(set(files))
    if count == 0:
        return TaskSize.UNKNOWN
    return TaskSize.SMALL if count <= 3 else TaskSize.MEDIUM if count <= 10 else TaskSize.LARGE
