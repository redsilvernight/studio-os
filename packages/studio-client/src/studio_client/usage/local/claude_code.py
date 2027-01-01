"""Claude Code desktop/CLI transcripts (`~/.claude/projects/*/*.jsonl`).

Subagents write their own transcripts under `<session>/subagents/`: they are read
with their session, never as sessions of their own.

Certified against the transcript written by Claude Code 2.1.x: one JSON object
per line, `type: assistant` entries carrying `message.usage` (input, output and
the disjoint cache creation/read counters), `message.model`, `timestamp`,
`cwd`, `version` and the session's `sessionId`. The same assistant message can
be written several times with a fresh line `uuid`; only the last form of a
`message.id` is counted once.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any

from studio_client.usage.collectors.base import safe_model, safe_tag
from studio_client.usage.local.base import (
    MAX_APPEND_BYTES,
    BilledTokens,
    Emission,
    EmissionSink,
    LocalSession,
    TaskClaim,
    UsageEvent,
    as_state,
    claim_from_arguments,
    load_json_line,
    long_path,
    parse_timestamp,
    read_appended_lines,
    remember,
    safe_counter,
)
from studio_client.usage.local.signals import read_friction


class _Delegated:
    """Sink of a subagent: its work is marked, its task claims are ignored."""

    def __init__(self, emit: EmissionSink) -> None:
        self._emit = emit

    def emit(self, item: Emission) -> None:
        if not isinstance(item, TaskClaim):
            self._emit.emit(replace(item, delegated=True))


class ClaudeCodeLocalReader:
    collector_id = "studio-local-claude-code"
    collector_version = "1.1.0"
    harness = "claude-code"
    reports_friction = True

    def __init__(self, root: Path | None = None) -> None:
        self.root = root or Path.home() / ".claude" / "projects"

    def sessions(self, since: datetime) -> list[LocalSession]:
        root = long_path(self.root)
        if not root.is_dir():
            return []
        found: list[LocalSession] = []
        for path in root.glob("*/*.jsonl"):
            try:
                mtime = datetime.fromtimestamp(path.stat().st_mtime, tz=since.tzinfo)
            except OSError:
                continue
            if mtime < since:
                continue
            found.append(
                LocalSession(
                    native_id=path.stem, location=str(path), mtime=mtime, since=since, movable=True
                )
            )
        return found

    def read(
        self, session: LocalSession, state: dict[str, Any], emit: EmissionSink
    ) -> dict[str, Any]:
        main = Path(session.location)
        offset = _offset(state)
        known = state.get("subagents")
        if isinstance(known, dict):
            subagents = dict(known)
        elif offset:
            # Session already collected by a version without subagents: what
            # is written stays out, so the recorded past is not rewritten.
            subagents = {name: {"offset": size} for name, size in _subagent_sizes(main).items()}
        else:
            subagents = {}
        try:
            caught_up = main.stat().st_size - offset <= MAX_APPEND_BYTES
        except OSError:
            caught_up = False
        new_state = self._read_file(main, state, emit)
        # Before that, the claims a subagent depends on may still be unread.
        if caught_up:
            for name in _subagent_sizes(main):
                subagents[name] = self._read_file(
                    _subagent_folder(main) / name, as_state(subagents.get(name)), _Delegated(emit)
                )
        return {**new_state, "subagents": subagents}

    def _read_file(self, path: Path, state: dict[str, Any], emit: EmissionSink) -> dict[str, Any]:
        offset = _offset(state)
        friction = {key: dict(as_state(state.get(key))) for key in ("tools", "reads")}
        recent = [value for value in as_state(state).get("recent", []) if isinstance(value, str)]
        harness_version = state.get("harness_version")
        new_offset, lines = read_appended_lines(path, offset)
        for line in lines:
            doc = load_json_line(line)
            if doc is None:
                continue
            seen_at = parse_timestamp(doc.get("timestamp"))
            if seen_at is not None:
                read_friction(doc, seen_at, friction, emit)
            if doc.get("type") != "assistant":
                continue
            version = safe_tag(doc.get("version"))
            if version is not None:
                harness_version = version
            ts = seen_at
            if ts is None:
                continue
            message = doc.get("message")
            if not isinstance(message, dict):
                continue
            content = message.get("content")
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict) or block.get("type") != "tool_use":
                        continue
                    name = block.get("name")
                    if not isinstance(name, str) or "studio_" not in name:
                        continue
                    claim = claim_from_arguments(ts, block.get("input"))
                    if claim is not None:
                        emit.emit(claim)
            usage = message.get("usage")
            if not isinstance(usage, dict):
                continue
            message_id = message.get("id")
            message_id = message_id if isinstance(message_id, str) else None
            if not remember(recent, message_id):
                continue
            tokens = BilledTokens(
                input=safe_counter(usage.get("input_tokens")),
                output=safe_counter(usage.get("output_tokens")),
                cache_read=safe_counter(usage.get("cache_read_input_tokens")),
                cache_write=safe_counter(usage.get("cache_creation_input_tokens")),
                cache_write_1h=safe_counter(
                    as_state(usage.get("cache_creation")).get("ephemeral_1h_input_tokens")
                ),
            )
            if tokens.total() is None:
                continue
            cwd = doc.get("cwd")
            emit.emit(
                UsageEvent(
                    ts=ts,
                    model=safe_model(message.get("model")),
                    provider=None,
                    tokens=tokens,
                    cwd=cwd if isinstance(cwd, str) else None,
                    source_id=message_id,
                )
            )
        return {
            "offset": new_offset,
            "recent": recent,
            "harness_version": harness_version,
            **friction,
        }


def _offset(state: dict[str, Any]) -> int:
    offset = state.get("offset")
    return offset if isinstance(offset, int) else 0


def _subagent_folder(main: Path) -> Path:
    return main.with_suffix("") / "subagents"


def _subagent_sizes(main: Path) -> dict[str, int]:
    folder = _subagent_folder(main)
    sizes: dict[str, int] = {}
    for path in sorted(folder.rglob("*.jsonl")):
        try:
            sizes[path.relative_to(folder).as_posix()] = path.stat().st_size
        except OSError:
            continue
    return sizes
