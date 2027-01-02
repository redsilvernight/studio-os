"""What a suggestion may never change or contain (docs/IMPROVEMENT_CONTRACT.md,
sections 4 and 5). Pure functions: the same answer at the deposit, at the
approval and, later, at the application. Anything unreadable is refused."""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from collections.abc import Iterable, Iterator
from dataclasses import dataclass

from studio_contracts.improvement_diff import InvalidDiff as InvalidDiff
from studio_contracts.improvement_diff import parse_diff as parse_diff
from studio_contracts.improvement_diff import path_refusal as path_refusal
from studio_contracts.improvements import is_protected as is_protected
from studio_contracts.improvements import private_path
from studio_contracts.library import HookMode, LibraryKind

from studio_api.services import vault_secrets


@dataclass(frozen=True)
class Definition:
    """What a person gets from a definition: its text and its dependencies."""

    title: str
    description: str | None
    content: dict[str, object]
    dependencies: frozenset[tuple[str, str]]
    """`(kind, stable_key)`."""
    pins: tuple[str, ...] = ()
    """The same dependencies with their version, for the person who reads."""


def definition_refusal(
    kind: LibraryKind, before: Definition | None, after: Definition | None
) -> str | None:
    """Why the move from `before` to `after` is refused; `None` stands for no
    definition at all."""
    old = before.content if before else {}
    new = after.content if after else {}
    if kind is LibraryKind.HOOK:
        if HookMode.BLOCKING in (old.get("mode"), new.get("mode")):
            return "blocking_hook"
    elif kind is LibraryKind.AGENT_DEFINITION and before is not None:
        if _names(old.get("tools")) != _names(new.get("tools")):
            return "agent_tools"
        if old.get("edit_policy") != new.get("edit_policy"):
            return "agent_edit_policy"
        if after is not None and _dropped(before, after, LibraryKind.MODEL_PROFILE):
            return "model_requirement"
    elif kind in (LibraryKind.SKILL, LibraryKind.WORKFLOW):
        if before is not None and after is not None and _dropped(before, after):
            return "dependency_removed"
    elif kind is LibraryKind.MODEL_PROFILE and before is not None:
        # shortcut: no bench yet (P03-banc), so no proof can allow a lower requirement.
        if _requirement_lowered(old.get("requirements"), new.get("requirements")):
            return "model_requirement"
    return None


def _names(value: object) -> frozenset[str]:
    return frozenset(str(item) for item in value) if isinstance(value, list) else frozenset()


def _dropped(before: Definition, after: Definition, kind: LibraryKind | None = None) -> bool:
    return any(
        kind is None or dependency[0] == kind.value
        for dependency in before.dependencies - after.dependencies
    )


def _requirement_lowered(before: object, after: object) -> bool:
    old = before if isinstance(before, dict) else {}
    new = after if isinstance(after, dict) else {}
    for name, value in old.items():
        if not value:
            continue
        other = new.get(name)
        if isinstance(value, list):
            lowered = not _names(value) <= _names(other)
        elif isinstance(value, int) and not isinstance(value, bool) and isinstance(other, int):
            lowered = other < value
        else:  # an open label has no order: any other value may be lower
            lowered = other != value
        if lowered:
            return True
    return False


# --- Sensitive words ----------------------------------------------------------

_SENSITIVE = re.compile(
    r"\b(?:accords?\b|(?:confirm|valid|review|revue|relecture|securi|secret|jeton|token|permission|"
    r"interdi|jamais|approv|approbation|agreement|consent|forbid|prohibit|never)\w*)"
)


def _plain(text: str) -> str:
    """Without accents nor invisible characters, which could split a word."""
    folded = unicodedata.normalize("NFKD", text.casefold())
    return "".join(
        char
        for char in folded
        if not unicodedata.combining(char) and unicodedata.category(char) != "Cf"
    )


def definition_lines(definition: Definition | None) -> list[str]:
    if definition is None:
        return []
    texts = [definition.title, definition.description or "", *_texts(definition.content)]
    texts += [f"{kind} {key}" for kind, key in sorted(definition.dependencies)]
    return [line for text in texts for line in text.splitlines()]


def warning_terms(before: Definition | None, after: Definition | None) -> set[str]:
    """Sensitive words of the lines that were added, removed or modified."""
    old, new = Counter(definition_lines(before)), Counter(definition_lines(after))
    changed = (old - new) + (new - old)
    return {match.group(0) for line in changed for match in _SENSITIVE.finditer(_plain(line))}


# --- Private content --------------------------------------------------------------


def _texts(value: object) -> Iterator[str]:
    """Every string of a JSON value, keys joined to their own text so that
    `{"password": "…"}` reads as an assignment."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(item, dict | list):
                yield str(key)
                yield from _texts(item)
            else:
                yield f"{key}: {item}"
    elif isinstance(value, list):
        for item in value:
            yield from _texts(item)


def text_refusal(texts: Iterable[str], known_lines: Iterable[str] = ()) -> str | None:
    """`known_lines`: what the base version already says, accepted as it is for
    paths, never for secrets."""
    known = set(known_lines)
    for text in texts:
        if vault_secrets.scan({"text": text}):
            return "secret"
        if any(private_path(line) for line in text.splitlines() if line not in known):
            return "private_path"
    return None


def definition_text_refusal(after: Definition, known: Iterable[Definition | None]) -> str | None:
    lines = [line for definition in known for line in definition_lines(definition)]
    texts = [after.title, after.description or "", *_texts(after.content)]
    return text_refusal(texts, lines)
