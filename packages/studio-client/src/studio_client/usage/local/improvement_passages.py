"""What the analyst may read of the transcripts (P03, DEC-0537): the only place of the
improvement system that opens one.

The caller names the sessions, which `studio_signals` gives for one studio: no other file
is opened. The passages stay on the workstation and in the analysis itself; nothing of
them may be copied into a suggestion (docs/IMPROVEMENT_CONTRACT.md, sections 5 and 8).
"""

from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import Any

from studio_client.harness.redaction import redact_text, strip_ansi
from studio_client.usage.local.base import as_state, load_json_line
from studio_client.usage.local.signals import error_cause

MAX_CHARS = 24_000
_MAX_SESSIONS = 8
_PER_SESSION = 3
_EXCERPT = 600
_SESSION = re.compile(r"[A-Za-z0-9-]{8,64}")


def _excerpt(value: object) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    text = redact_text(strip_ansi(text))
    return text if len(text) <= _EXCERPT else f"{text[:_EXCERPT]}…"


def _transcripts(root: Path, sessions: Iterable[str]) -> list[Path]:
    """The latest first. An id is a file name, never a path."""
    names = [name for name in sessions if _SESSION.fullmatch(name)]
    found = [path for name in names for path in root.glob(f"*/{name}.jsonl")]
    return sorted(found, key=lambda path: path.stat().st_mtime, reverse=True)[:_MAX_SESSIONS]


def _blocks(path: Path) -> Iterator[tuple[dict[str, Any], dict[str, Any]]]:
    """Each line with each of its blocks; a typed message counts as one block."""
    with path.open(encoding="utf-8", errors="replace") as lines:
        for line in lines:
            document = load_json_line(line)
            content = as_state((document or {}).get("message")).get("content")
            if document is None:
                continue
            if isinstance(content, str):
                content = [{"type": "text", "text": content}]
            for block in content if isinstance(content, list) else ():
                if isinstance(block, dict):
                    yield document, block


def _result_text(block: dict[str, Any]) -> str:
    content = block.get("content")
    if isinstance(content, list):
        return "\n".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
    return content if isinstance(content, str) else ""


def _errors(path: Path, label: str) -> list[dict[str, Any]]:
    """The last calls of this session that failed for this cause, subagents included."""
    tool, _, cause = label.rpartition("|")
    found = []
    for file in (path, *sorted(path.with_suffix("").glob("subagents/**/*.jsonl"))):
        calls: dict[object, dict[str, Any]] = {}
        for document, block in _blocks(file):
            if block.get("type") == "tool_use":
                calls[block.get("id")] = block
            elif block.get("type") == "tool_result" and block.get("is_error"):
                call = calls.get(block.get("tool_use_id"), {})
                text = _result_text(block)
                if call.get("name") == tool and error_cause(text) == cause:
                    found.append(
                        {
                            "day": str(document.get("timestamp"))[:10],
                            "call": _excerpt(call.get("input")),
                            "error": _excerpt(text),
                        }
                    )
    return found[-_PER_SESSION:]


def _work(path: Path) -> list[dict[str, Any]]:
    """What a costly session was asked and how it worked: enough to tell a bigger task
    from a waste."""
    asked: list[str] = []
    tools: Counter[str] = Counter()
    agents: list[str] = []
    results: list[tuple[int, str]] = []
    calls: dict[object, dict[str, Any]] = {}
    for document, block in _blocks(path):
        if block.get("type") == "tool_use":
            calls[block.get("id")] = block
            tools[str(block.get("name"))] += 1
            if block.get("name") in {"Agent", "Task"}:
                agents.append(_excerpt(as_state(block.get("input")).get("description")))
        elif block.get("type") == "tool_result":
            call = calls.get(block.get("tool_use_id"), {})
            results.append((len(_result_text(block)), _excerpt(call.get("input"))))
        elif block.get("type") == "text" and document.get("type") == "user":
            asked.append(_excerpt(block.get("text")))
    largest = sorted(results, key=lambda result: -result[0])[:_PER_SESSION]
    return [
        {
            "asked": asked[:_PER_SESSION],
            "messages": len(asked),
            "tools": dict(tools.most_common(12)),
            "subagents": agents[:12],
            "largest_results": [{"chars": size, "call": call} for size, call in largest],
        }
    ]


def read_passages(root: Path, sessions: Iterable[str], cause: str) -> list[dict[str, Any]]:
    """Bounded passages that show `cause` in these sessions of `root`, and in no other."""
    kind, _, label = cause.partition(":")
    kept: list[dict[str, Any]] = []
    size = 0
    for path in _transcripts(root, sessions):
        for passage in _errors(path, label) if kind == "error" else _work(path):
            size += len(json.dumps(passage, ensure_ascii=False))
            if size > MAX_CHARS:
                return kept
            kept.append(passage)
    return kept
