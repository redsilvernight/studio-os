"""Cost and friction signals of a local session (P01, DEC-0537).

Counters and closed-list codes only, kept in the daemon's own store: they are
never sent per session, and never hold a text, a path or an argument
(docs/IMPROVEMENT_CONTRACT.md, sections 5, 8 and 9).
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from uuid import UUID

from studio_client.api_client import StudioApiClient
from studio_client.errors import StudioApiError
from studio_client.outbox import OutboxStore, transaction
from studio_client.usage.local.base import (
    Emission,
    EmissionSink,
    Friction,
    LocalSession,
    TaskClaim,
    UsageEvent,
    as_state,
    parse_timestamp,
)

logger = logging.getLogger(__name__)

SESSION_PREFIX = "usage.session"
_EXCLUDED_PREFIX = "usage.excluded"
_STUDIOS_KEY = "usage.project_studios"
_STUDIOS_TTL = timedelta(hours=24)

# Closed list, first match wins: the order matters.
ERROR_CAUSES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("auto_mode_hook_changed_call", re.compile(r"no verdict.*hook changed this call", re.S)),
    ("auto_mode_other_call", re.compile(r"no verdict.*another call in this respon", re.S)),
    ("auto_mode_no_verdict", re.compile(r"classifier gave no verdict")),
    ("permission_denied", re.compile(r"Permission for this action was denied|user doesn't want")),
    ("file_not_read_first", re.compile(r"File has not been read yet|modified since read")),
    ("invalid_tool_input", re.compile(r"InputValidationError|failed to deserialize parameters")),
    ("shell_syntax", re.compile(r"unexpected EOF|syntax error|ParserError")),
    ("timeout", re.compile(r"timed out|timeout", re.I)),
    ("not_found", re.compile(r"not found|No such file|cannot find|does not exist", re.I)),
    ("command_failed", re.compile(r"^\s*Exit code \d+")),
)

_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}")
_COMMAND = re.compile(r"<command-name>\s*/?([^<\s]+)\s*</command-name>")
_EDIT_TOOLS = frozenset({"Edit", "Write", "NotebookEdit"})
_MAX_TRACKED = 500


def error_cause(text: str) -> str:
    return next((name for name, pattern in ERROR_CAUSES if pattern.search(text)), "other")


def _label(value: object) -> str:
    """A tool, skill or agent identifier; anything else is not copied."""
    return value if isinstance(value, str) and _LABEL.fullmatch(value) else "other"


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()[:12]


def _bound(mapping: dict[str, Any]) -> None:
    for key in list(mapping)[: max(0, len(mapping) - _MAX_TRACKED)]:
        del mapping[key]


class _Located:
    def __init__(self, emit: EmissionSink, cwd: str | None) -> None:
        self._emit = emit
        self._cwd = cwd

    def emit(self, item: Emission) -> None:
        self._emit.emit(replace(item, cwd=self._cwd) if isinstance(item, Friction) else item)


def read_friction(
    doc: dict[str, Any], ts: datetime, state: dict[str, Any], emit: EmissionSink
) -> None:
    """Friction of one Claude Code transcript line. `state` remembers the
    pending tool calls and the digests of what was read, never a path."""
    message = doc.get("message")
    if not isinstance(message, dict):
        return
    cwd = doc.get("cwd")
    emit = _Located(emit, cwd if isinstance(cwd, str) else None)
    raw = message.get("content")
    blocks = [b for b in raw if isinstance(b, dict)] if isinstance(raw, list) else []
    if doc.get("type") == "assistant":
        for block in blocks:
            if block.get("type") == "tool_use":
                _tool_use(block, ts, state, emit)
    elif doc.get("type") == "user":
        for block in blocks:
            if block.get("type") == "tool_result":
                _tool_result(block, ts, state, emit)
        _prompt(doc, raw, blocks, ts, emit)


def _tool_use(
    block: dict[str, Any], ts: datetime, state: dict[str, Any], emit: EmissionSink
) -> None:
    tools = state.setdefault("tools", {})
    tool_id = block.get("id")
    if not isinstance(tool_id, str) or tool_id in tools:
        return
    name = _label(block.get("name"))
    tools[tool_id] = name
    _bound(tools)
    arguments = as_state(block.get("input"))
    if name == "Skill":
        emit.emit(Friction(ts, "skills", _label(arguments.get("skill")), tool_id))
    elif name in {"Agent", "Task"}:
        agent = arguments.get("subagent_type", "general-purpose")
        emit.emit(Friction(ts, "agents", _label(agent), tool_id))
    path = arguments.get("file_path") or arguments.get("notebook_path")
    if not isinstance(path, str):
        return
    reads = state.setdefault("reads", {})
    file = _digest(path)
    if name in _EDIT_TOOLS:
        reads.pop(file, None)
    elif name == "Read":
        part = _digest([arguments.get(key) for key in ("offset", "limit", "pages")])
        known = reads.setdefault(file, [])
        if part in known:
            emit.emit(Friction(ts, "rereads", None, tool_id))
        else:
            known.append(part)
        _bound(reads)


def _tool_result(
    block: dict[str, Any], ts: datetime, state: dict[str, Any], emit: EmissionSink
) -> None:
    tool_id = block.get("tool_use_id")
    if not isinstance(tool_id, str) or not block.get("is_error"):
        return
    body = block.get("content")
    text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
    tool = state.setdefault("tools", {}).get(tool_id, "other")
    emit.emit(Friction(ts, "errors", f"{tool}|{error_cause(text)}", tool_id))


def _prompt(
    doc: dict[str, Any],
    raw: object,
    blocks: list[dict[str, Any]],
    ts: datetime,
    emit: EmissionSink,
) -> None:
    if any(block.get("type") == "tool_result" for block in blocks):
        return
    identity = doc.get("uuid")
    identity = identity if isinstance(identity, str) else None
    texts = [raw] if isinstance(raw, str) else [block.get("text") for block in blocks]
    for text in texts:
        command = _COMMAND.search(text) if isinstance(text, str) else None
        if command is not None:
            emit.emit(Friction(ts, "skills", _label(command.group(1)), identity))
    origin = doc.get("origin")
    if isinstance(origin, dict) and isinstance(origin.get("kind"), str):
        # Older transcripts do not say who wrote a message: the count stays unknown.
        kind: Literal["human", "not_human"] = "human" if origin["kind"] == "human" else "not_human"
        emit.emit(Friction(ts, kind, None, identity))


def record_signal(
    buckets: dict[str, Any],
    project_id: UUID,
    claim: TaskClaim | None,
    event: UsageEvent | Friction,
    *,
    friction: bool,
) -> None:
    """Add one event to its (task or project, UTC day) bucket. Without
    `friction`, the harness does not report those causes: they stay None."""
    task = None if claim is None else str(claim.task_id)
    day = event.ts.astimezone(UTC).date().isoformat()
    empty: dict[str, int] | None = {} if friction else None
    bucket = buckets.setdefault(
        f"{project_id}|{task or '-'}|{day}",
        {
            "project_id": str(project_id),
            "task_id": task,
            "day": day,
            "calls": 0,
            "context_sum": None,
            "context_max": None,
            "models": {},
            "subagent_calls": 0 if friction else None,
            "errors": empty,
            "skills": None if empty is None else {},
            "agents": None if empty is None else {},
            "rereads": 0 if friction else None,
            "human_messages": None,
        },
    )
    if isinstance(event, Friction):
        if event.kind in {"human", "not_human"}:
            bucket["human_messages"] = (bucket["human_messages"] or 0) + (event.kind == "human")
        elif event.kind == "rereads":
            bucket["rereads"] += 1
        else:
            counts = bucket[event.kind]
            counts[event.label] = counts.get(event.label, 0) + 1
        return
    model = event.model or "unknown"
    bucket["models"][model] = bucket["models"].get(model, 0) + 1
    if event.delegated:
        bucket["subagent_calls"] = (bucket["subagent_calls"] or 0) + 1
        return
    bucket["calls"] += 1
    parts = (event.tokens.input, event.tokens.cache_read, event.tokens.cache_write)
    if any(part is not None for part in parts):
        context = sum(part or 0 for part in parts)
        bucket["context_sum"] = (bucket["context_sum"] or 0) + context
        bucket["context_max"] = max(bucket["context_max"] or 0, context)


def exclude_session(store: OutboxStore, harness: str, native_id: str) -> None:
    """Keep a session of the improvement system (analyst, bench, laboratory),
    subagents included, out of the shared ledger and of the signals. Its
    launcher calls this before the session starts.

    Claude Code only: an OpenCode store is read as one session, and a Codex
    transcript is named after the start, so the mark would silently miss."""
    if harness != "claude-code":
        raise ValueError(f"a {harness} session cannot be excluded")
    with transaction(store.connection):
        store.set_sync_state(f"{_EXCLUDED_PREFIX}.{harness}.{native_id}", {"excluded": True})


def is_excluded(store: OutboxStore, harness: str, session: LocalSession) -> bool:
    return store.get_sync_state(f"{_EXCLUDED_PREFIX}.{harness}.{session.native_id}") is not None


def project_studios(store: OutboxStore) -> dict[str, str]:
    """The studio of each known project, both as ids."""
    return as_state(as_state(store.get_sync_state(_STUDIOS_KEY)).get("projects"))


def studio_signals(store: OutboxStore, studio_id: UUID) -> list[dict[str, Any]]:
    """The sessions that belong to `studio_id` and to it alone. A session
    that touched another studio, or a project whose studio is unknown, is left
    out whole. `usage` holds the tokens the costs are computed from."""
    studios = project_studios(store)
    found = []
    for state in store.sync_states(f"{SESSION_PREFIX}."):
        signals = as_state(state.get("signals"))
        projects = signals.get("projects") or []
        # An early version kept no session id: such a session cannot be counted.
        if "native_id" not in signals or not projects:
            continue
        if {studios.get(project) for project in projects} == {str(studio_id)}:
            found.append(
                {
                    "harness": signals["harness"],
                    "native_id": signals["native_id"],
                    "buckets": list(signals["buckets"].values()),
                    "usage": list(as_state(state.get("buckets")).values()),
                }
            )
    return found


async def refresh_project_studios(
    store: OutboxStore, client: StudioApiClient, clock: Callable[[], datetime] | None = None
) -> None:
    """Learn which studio owns each project, once a day at most. A failure
    keeps the known answer and waits for the next day, like a success."""
    now = (clock or (lambda: datetime.now(UTC)))()
    state = as_state(store.get_sync_state(_STUDIOS_KEY))
    asked = parse_timestamp(state.get("asked_at"))
    if asked is not None and now - asked < _STUDIOS_TTL:
        return
    projects = as_state(state.get("projects"))
    try:
        projects = {
            str(project.id): str(studio_id)
            for studio_id in await client.list_studio_ids()
            for project in await client.list_projects(studio_id=studio_id)
        }
    except StudioApiError as exc:
        logger.info("project studios unavailable (%s); keeping the known ones", exc)
    with transaction(store.connection):
        store.set_sync_state(_STUDIOS_KEY, {"asked_at": now.isoformat(), "projects": projects})
