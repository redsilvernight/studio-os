"""What the owner of this machine answered on the synchronization screen.

An answer is bound to the version it was given about: another version asks again."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable, Iterable
from datetime import datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ValidationError

from studio_client.linked_files import atomic_write

FILE_NAME = "sync-decisions.json"
RETIRED = "retired"
_LOCK = threading.Lock()
_RECENT = 20

type ElementKind = Literal["skill", "rule", "agent"]
type ChangeKind = Literal["added", "updated", "removed"]


class RecentChange(BaseModel):
    kind: ElementKind | Literal["hook"]
    stable_key: str
    change: ChangeKind
    at: datetime


class SyncDecisions(BaseModel):
    kept_items: dict[str, str] = {}
    """`kind:stable_key` -> hash of the Library version the local edit is kept over."""
    kept_files: dict[str, dict[str, str]] = {}
    """Workspace -> path -> hash of the project version the local edit is kept over."""
    refused_hooks: dict[str, str] = {}
    """`stable_key@workspace` -> fingerprint refused."""
    recent: list[RecentChange] = []
    """What the unattended passes did, newest first: a removal is announced, never silent."""


def retired_key(home: Path, path: Path) -> str:
    return f"{RETIRED}:{path.relative_to(home).as_posix()}"


def load_decisions(data_root: Path) -> SyncDecisions:
    try:
        return SyncDecisions.model_validate(
            json.loads((data_root / FILE_NAME).read_text(encoding="utf-8"))
        )
    except (OSError, ValueError, ValidationError):
        return SyncDecisions()


def change_decisions(data_root: Path, change: Callable[[SyncDecisions], None]) -> None:
    with _LOCK:
        decisions = load_decisions(data_root)
        change(decisions)
        data_root.mkdir(parents=True, exist_ok=True)
        atomic_write(data_root / FILE_NAME, decisions.model_dump_json(indent=2))


def home_element(home: Path, path: Path) -> tuple[ElementKind, str]:
    """The kind and the key behind a file of the account home."""
    parts = path.relative_to(home).parts
    if "skills" in parts:
        return "skill", parts[parts.index("skills") + 1]
    return "rule" if "rules" in parts else "agent", path.stem


def record_changes(data_root: Path, changes: Iterable[RecentChange]) -> None:
    rows = {(row.kind, row.stable_key): row for row in changes}
    if rows:
        change_decisions(
            data_root,
            lambda kept: setattr(kept, "recent", [*rows.values(), *kept.recent][:_RECENT]),
        )
