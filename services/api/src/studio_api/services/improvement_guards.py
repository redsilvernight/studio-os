"""What a suggestion may never change or contain (docs/IMPROVEMENT_CONTRACT.md,
sections 4 and 5). Pure functions: the same answer at the deposit, at the
approval and, later, at the application. Anything unreadable is refused."""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from collections.abc import Iterable, Iterator
from dataclasses import dataclass

from studio_contracts.library import HookMode, LibraryKind

from studio_api.services import vault_secrets

PROTECTED_KEYS: dict[LibraryKind, frozenset[str]] = {
    LibraryKind.RULE: frozenset(
        {
            "core",
            "git-flow",
            "routing",
            "studio-protocol",
            "studio-workflow",
            "sandbox-recette",
        }
    ),
    LibraryKind.HOOK: frozenset({"git-guard", "protect-files", "stop-check", "session-start"}),
    LibraryKind.AGENT_DEFINITION: frozenset({"reviewer", "verifier", "improvement-analyst"}),
    **dict.fromkeys(
        (LibraryKind.SKILL, LibraryKind.WORKFLOW),
        frozenset(
            {
                "studio-task",
                "studio-handoff",
                "studio-decision",
                "studio-library",
                "release",
                "review-pr",
            }
        ),
    ),
}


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


def is_protected(kind: LibraryKind, stable_key: str) -> bool:
    """`reviewer_` or `improvement.analyst` may be written to the file of the
    protected key: only letters and digits are compared."""
    name = re.sub(r"[^a-z0-9]+", "-", stable_key.casefold()).strip("-")
    return name in PROTECTED_KEYS.get(kind, frozenset())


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


# --- Repository diff ------------------------------------------------------------

_HUNK = re.compile(r"@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@")
_HEADER = re.compile(
    r"(index [0-9a-f]+\.\.[0-9a-f]+( \d{6})?|(old|new) mode \d{6}|(new|deleted) file mode \d{6}"
    r"|(dis)?similarity index \d+%)$"
)
_LINK_MODES = re.compile(r"\b(120000|160000)$")
# Without the `a/` and `b/` prefixes, `git apply` would strip a real folder.
_PATH_LINE = re.compile(r"(?:--- a/|\+\+\+ b/|(?:rename|copy) (?:from|to) )(.+)$")
_NO_FILE = frozenset({"--- /dev/null", "+++ /dev/null"})
_GIT_LINE = re.compile(r"diff --git a/(.+) b/(.+)$")


class InvalidDiff(ValueError):
    pass


@dataclass(frozen=True)
class RepositoryDiff:
    paths: frozenset[str]
    added: list[str]
    """Lines the diff adds, minus those it only moves, and the texts after `@@`.
    The server has no copy of the repository: nothing proves that a context line
    comes from the base. The human reads the whole diff."""


def parse_diff(diff: str) -> RepositoryDiff:
    """Strict reading of a text diff: a line this parser does not know could
    hide a path, so it refuses the whole diff. Hunks are read by their counts:
    an added line `++ b/x` is not a file header."""
    paths: set[str] = set()
    added: list[str] = []
    known: set[str] = set()
    old = new = 0
    for line in diff.split("\n"):
        line = line.removesuffix("\r")
        if old > 0 or new > 0:
            mark, text = line[:1], line[1:]
            if mark == "+":
                new -= 1
                added.append(text)
            elif mark == "-":
                old -= 1
                known.add(text)
            elif mark in (" ", ""):
                old, new = old - 1, new - 1
                known.add(text)
            elif mark != "\\":
                raise InvalidDiff("unreadable hunk")
            if old < 0 or new < 0:
                raise InvalidDiff("hunk longer than announced")
        elif hunk := _HUNK.match(line):
            if not paths:
                raise InvalidDiff("hunk without a file")
            old, new = (1 if count is None else int(count) for count in hunk.groups())
            if after := line[hunk.end() :].strip():
                added.append(after)
        elif git := _GIT_LINE.match(line):
            paths.update(git.groups())
        elif path := _PATH_LINE.match(line):
            paths.add(path[1].split("\t")[0])
        elif line in _NO_FILE:
            continue
        elif _HEADER.match(line):
            if _LINK_MODES.search(line):
                raise InvalidDiff("symbolic links and submodules are not supported")
        elif line and not line.startswith("\\ "):
            raise InvalidDiff("unknown line outside a hunk")
    if old or new:
        raise InvalidDiff("hunk shorter than announced")
    if not paths:
        raise InvalidDiff("no file")
    return RepositoryDiff(frozenset(paths), [line for line in added if line not in known])


# Harness definitions and settings, CI, secrets: whatever the name of the tool.
_HIDDEN = r"(^|/)\.(?!(gitignore|gitattributes|editorconfig)$)"
_API = r"^services/api/src/studio_api/"
_FORBIDDEN_PATHS = re.compile(
    "|".join(
        (
            _HIDDEN,
            r"^(library|docker|benchmarks/improvement|services/api/alembic)(/|$)",
            r"(^|/)(claude|agents|release)(\.[^/]+)?\.md$",
            r"(^|/)(harness-credentials\.json|hook_sync\.py)$",
            _API + r"(security[^/]*|deps)\.py$",
            _API + r"services/(authz|library|decisions|vault_secrets|runtime_bindings)\.py$",
            r"^(services|packages|tests)/(.*/)?(test_)?improvement[^/]*(/|$)",
            r"^scripts/improvement_baseline\.py$",
            r"^docs/improvement_[^/]*\.md$",
        )
    )
)


def path_refusal(path: str) -> str | None:
    """Compared as the least strict file system would read it: no case, no
    trailing dot or space, no invisible character."""
    text = unicodedata.normalize("NFKC", path).replace("\\", "/")
    text = "".join(char for char in text if unicodedata.category(char) not in ("Cf", "Cc"))
    parts = [
        part.rstrip(". ") or part for part in text.casefold().split("/") if part not in ("", ".")
    ]
    if (
        text.startswith("/")
        or not parts
        or any(part.strip(". ") == "" or re.search(r'[:"]|~\d', part) for part in parts)
    ):
        return "unreadable_path"
    return "forbidden_path" if _FORBIDDEN_PATHS.search("/".join(parts)) else None


# --- Private content --------------------------------------------------------------

_PRIVATE_PATH = re.compile(
    r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]+\S"  # C:\… C:/… and C:\\… in code
    r"|(?<![\w.:/\\])\\\\[\w.-]+\\\w"  # \\server\share
    r"|(?<![\w.}/])/(?:mnt/)?[A-Za-z]/\w"  # /c/Users/…
    r"|\bfile:/+\S"
    r"|(?<![\w.}/])/(?:home|users|root)/\w"
    r"|(?<![\w/])~[\\/]\S",
    re.IGNORECASE,
)
# Installed by the harnesses, the same for everyone; `projects` names private folders.
_GENERIC_PATH = re.compile(r"(?<![\w/])~/(?:\.claude|\.codex|\.agents)/(?!projects\b)[\w./*<>-]*")


def private_path(text: str) -> bool:
    return _PRIVATE_PATH.search(_GENERIC_PATH.sub("", text)) is not None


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
