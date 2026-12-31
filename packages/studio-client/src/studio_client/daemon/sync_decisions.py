"""What the owner of this machine answered on the synchronization screen.

An answer is bound to the version it was given about: another version asks again."""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel

from studio_client.linked_files import atomic_write

FILE_NAME = "sync-decisions.json"
RETIRED = "retired"
_SET_ASIDE = "sync-decisions.illisible-"
_LOGGER = logging.getLogger(__name__)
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


def _read(path: Path) -> SyncDecisions:
    """Raises `OSError` or `ValueError` on a file that is there but cannot be read."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return SyncDecisions()
    return SyncDecisions.model_validate(json.loads(text))


def load_decisions(data_root: Path) -> SyncDecisions:
    """No answer at all when the file cannot be read: `decisions_notice` says so."""
    try:
        return _read(data_root / FILE_NAME)
    except (OSError, ValueError):
        return SyncDecisions()


def decisions_notice(data_root: Path) -> str | None:
    """What to tell about answers that were lost, as long as their file is there."""
    try:
        _read(data_root / FILE_NAME)
    except (OSError, ValueError):
        return (
            "Vos choix de synchronisation enregistrés sur cet ordinateur sont illisibles : "
            f"les questions déjà réglées peuvent revenir. Le fichier « {FILE_NAME} » n'est pas "
            f"effacé ; il se trouve dans le dossier « {data_root} »."
        )
    names = sorted(path.name for path in data_root.glob(f"{_SET_ASIDE}*.json"))
    if not names:
        return None
    return (
        "Vos anciens choix de synchronisation étaient illisibles : les questions déjà réglées "
        f"peuvent revenir. L'ancien fichier est gardé sous le nom « {names[-1]} » ; "
        f"supprimez-le pour ne plus voir ce message. Il se trouve dans le dossier « {data_root} »."
    )


def change_decisions(data_root: Path, change: Callable[[SyncDecisions], None]) -> None:
    """A damaged file is set aside, never overwritten; one that cannot be opened stops the
    change (`OSError`)."""
    path = data_root / FILE_NAME
    with _LOCK:
        try:
            decisions = _read(path)
        except ValueError:
            stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%f")
            path.replace(data_root / f"{_SET_ASIDE}{stamp}.json")
            _LOGGER.warning("unreadable decisions set aside")
            decisions = SyncDecisions()
        change(decisions)
        data_root.mkdir(parents=True, exist_ok=True)
        atomic_write(path, decisions.model_dump_json(indent=2))


def home_element(home: Path, path: Path) -> tuple[ElementKind, str]:
    """The kind and the key behind a file of the account home."""
    parts = path.relative_to(home).parts
    if "skills" in parts:
        return "skill", parts[parts.index("skills") + 1]
    return "rule" if "rules" in parts else "agent", path.stem


def record_changes(data_root: Path, changes: Iterable[RecentChange]) -> None:
    rows = {(row.kind, row.stable_key): row for row in changes}
    if not rows:
        return
    try:
        change_decisions(
            data_root,
            lambda kept: setattr(kept, "recent", [*rows.values(), *kept.recent][:_RECENT]),
        )
    except OSError:  # The pass itself is done: only its announcement is lost.
        _LOGGER.warning("changes not recorded", exc_info=True)
