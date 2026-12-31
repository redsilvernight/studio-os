"""What the owner of this machine answered on the synchronization screen.

An answer is bound to the version it was given about: another version asks again."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from pathlib import Path

from pydantic import BaseModel, ValidationError

from studio_client.linked_files import atomic_write

FILE_NAME = "sync-decisions.json"
RETIRED = "retired"
_LOCK = threading.Lock()


class SyncDecisions(BaseModel):
    kept_items: dict[str, str] = {}
    """`kind:stable_key` -> hash of the Library version the local edit is kept over."""
    kept_files: dict[str, dict[str, str]] = {}
    """Workspace -> path -> hash of the project version the local edit is kept over."""
    refused_hooks: dict[str, str] = {}
    """`stable_key@workspace` -> fingerprint refused."""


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
