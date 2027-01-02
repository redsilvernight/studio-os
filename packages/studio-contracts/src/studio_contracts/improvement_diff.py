"""What a repository suggestion may not touch (docs/IMPROVEMENT_CONTRACT.md,
section 4). Shared: the server refuses it, and so does the workstation that
applies it, even once approved."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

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
            r"^scripts/improvement_[^/]*\.py$",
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
