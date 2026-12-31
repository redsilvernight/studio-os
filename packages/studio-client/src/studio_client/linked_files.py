"""One real file per Library element, seen by each harness through a hard link (DEC-0528).

``~/.agents`` holds the content, ``~/.claude`` one hard link per file. This module is the
only writer of these pairs. A replacement breaks a hard link, so every pass writes the
source, links it again and checks both names reach the same file.

The manifest is the journal: it records under ``pending`` every hash about to be written
*before* any write, and under ``placement`` whether each destination is a ``link`` or a
``copy``. After an interruption both contents are therefore known, never mistaken for a
local edit. Readers of older manifests ignore these two keys.
"""

from __future__ import annotations

import errno
import io
import json
import os
import re
import tempfile
from collections.abc import Callable, Iterable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import partial
from hashlib import sha256
from operator import eq
from pathlib import Path
from typing import Any, Protocol
from uuid import uuid4

from studio_client.drift import SyncState, classify_state, hash_text

# ERROR_INVALID_FUNCTION, ERROR_NOT_SAME_DEVICE, ERROR_NOT_SUPPORTED, ERROR_TOO_MANY_LINKS
_UNLINKABLE_WINERRORS = frozenset({1, 17, 50, 1142})
_UNLINKABLE_ERRNOS = frozenset(
    {errno.EXDEV, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS, errno.EMLINK}
)


class _Refused(Exception):
    """The file is not ours to touch: local content, or a redirected folder."""


@dataclass(frozen=True)
class ManagedFile:
    """One file to write (``text``) or to remove (``text=None``).

    ``seen`` lists the content hashes the caller accepts to replace or remove, besides the
    wanted one; anything else found on disk is somebody's work and is left alone."""

    source: Path
    text: str | None
    link: Path | None = None
    seen: frozenset[str] = frozenset()

    @property
    def paths(self) -> tuple[Path, ...]:
        return (self.source,) if self.link is None else (self.source, self.link)


@dataclass(frozen=True)
class Change:
    """One name this pass replaced, created (``before=None``) or removed (``after=None``)."""

    path: Path
    before: bytes | None
    after: bytes | None
    manifest: bool = False


class PlannedTarget(Protocol):
    """What the planners of skills, definitions and hooks have in common."""

    @property
    def path(self) -> Path: ...
    @property
    def state(self) -> str: ...
    @property
    def current_sha256(self) -> str | None: ...


_SOURCE_FOLDERS = {
    "skills": "skills",
    "rules": "rules",
    "agents": "definitions",
    "studio-hooks": "hooks",
}


def source_path(home: Path, path: Path) -> Path:
    """The ``.agents`` file behind a ``.claude`` destination; any other path is its own."""
    parts = path.relative_to(home).parts
    if len(parts) > 2 and parts[0] == ".claude" and parts[1] in _SOURCE_FOLDERS:
        return home.joinpath(".agents", _SOURCE_FOLDERS[parts[1]], *parts[2:])
    return path


def pair_files[T: PlannedTarget](
    home: Path,
    targets: Iterable[T],
    text_of: Callable[[T], str | None],
    *,
    overwrite: bool = False,
) -> list[ManagedFile]:
    """Group planned targets by source. A local edit under either name blocks both."""
    groups: dict[Path, list[T]] = {}
    for target in targets:
        groups.setdefault(source_path(home, target.path), []).append(target)
    files: list[ManagedFile] = []
    for source, group in groups.items():
        if not overwrite and any(target.state == "locally_modified" for target in group):
            continue
        # A lone destination (its source is already gone) is handled as itself.
        paths = sorted((target.path for target in group), key=lambda path: path != source)
        files.append(
            ManagedFile(
                paths[0],
                text_of(group[0]),
                paths[1] if len(paths) > 1 else None,
                frozenset(t.current_sha256 for t in group if t.current_sha256 is not None),
            )
        )
    return files


@dataclass
class Outcome:
    """What really happened, file by file."""

    written: list[Path] = field(default_factory=list)
    removed: list[Path] = field(default_factory=list)
    refused: list[Path] = field(default_factory=list)
    """Sources left alone because the content or a parent folder is not ours."""
    retry: list[Path] = field(default_factory=list)
    """Sources whose files are in use; the next pass finishes them."""
    manifest_text: str = ""

    @property
    def unsettled(self) -> frozenset[Path]:
        return frozenset((*self.refused, *self.retry))


def read_local_file(path: Path) -> tuple[str | None, bytes | None, str]:
    """`(text, raw, sha256)` of an existing file; `raw` is set only when it is not UTF-8."""
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        raw = path.read_bytes()
        return None, raw, sha256(raw).hexdigest()
    return text, None, hash_text(text)


announce: ContextVar[Callable[[Path, bytes], None] | None] = ContextVar("announce", default=None)
"""Told of each content just before `atomic_write` puts it in place: a migration records
there what it writes, to tell it from an edit after an interruption."""


def atomic_write(
    path: Path,
    content: str | bytes,
    *,
    accepts: Callable[[bytes | None], bool] | None = None,
) -> bytes | None:
    """Replace ``path`` and return what it held. ``accepts`` judges that content at the last
    moment: ``_Refused`` when somebody saved the file since it was planned.

    Between that reading and ``os.replace`` nothing else runs, but no portable call does
    both at once: an edit saved in that instant is replaced without a copy."""
    data = content.encode("utf-8") if isinstance(content, str) else content
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if (tell := announce.get()) is not None:
            tell(path, data)
        return _replace(temporary, path, accepts)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _replace(
    temporary: Path, path: Path, accepts: Callable[[bytes | None], bool] | None
) -> bytes | None:
    before = _bytes(path)
    if accepts is not None and not accepts(before):
        raise _Refused(path)
    os.replace(temporary, path)
    return before


def sweep_temporaries(root: Path, paths: Iterable[Path]) -> None:
    """Remove what a killed pass left next to `paths`; the caller holds the lock."""
    for path in paths:
        if redirected(root, path.parent) is not None:
            continue
        ours = re.compile(rf"\.{re.escape(path.name)}\.(?:[a-z0-9_]{{8}}|[0-9a-f]{{32}})\.tmp")
        try:
            for left in [item for item in path.parent.iterdir() if ours.fullmatch(item.name)]:
                left.unlink()
        except OSError:
            continue  # No folder yet, or a file in use: the next pass.


def undo_changes(changes: Iterable[Change]) -> None:
    """Put back what a failed pass replaced, last change first; the caller holds the lock.

    A name whose content is no longer the one that pass wrote belongs to somebody else and
    stays. A manifest written since then means another pass finished: nothing older is
    undone. An ``OSError`` stops there, before the manifest that explains the rest."""
    for change in reversed(list(changes)):
        try:
            if change.before is not None:
                atomic_write(change.path, change.before, accepts=partial(eq, change.after))
            elif _bytes(change.path) == change.after:
                change.path.unlink()
            elif change.manifest:
                return
        except _Refused:
            if change.manifest:
                return


def redirected(home: Path, path: Path) -> Path | None:
    """The first symlink or junction between ``home`` and ``path``, if any."""
    current = path
    while current != home and current != current.parent:
        if current.is_symlink() or os.path.isjunction(current):
            return current
        current = current.parent
    return None


def write_backup(home: Path, path: Path, content: str | bytes, error: type[Exception]) -> None:
    """Copy what is about to be replaced; never through a link, which could lead anywhere."""
    if (link := redirected(home, path)) is not None:
        raise error(f"{link} passe par un lien : aucune sauvegarde possible, rien n'est remplacé.")
    atomic_write(path, content)


def is_linked(source: Path, link: Path) -> bool:
    try:
        return os.path.samefile(source, link)
    except OSError:
        return False


def load_pending(manifest_path: Path) -> dict[str, frozenset[str]]:
    """Hashes written, or about to be, by a pass that did not finish; keyed by source."""
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return _pending(payload)


def _pending(payload: Any) -> dict[str, frozenset[str]]:
    rows = payload.get("pending") if isinstance(payload, dict) else None
    if not isinstance(rows, dict):
        return {}
    return {
        path: frozenset(item for item in hashes if isinstance(item, str))
        for path, hashes in rows.items()
        if isinstance(hashes, list)
    }


def observe_state(
    current: str | None,
    current_sha256: str,
    desired: str,
    managed_hash: str | None,
    pending: Iterable[str] = (),
) -> SyncState:
    """State of an existing file, an interrupted write counting as ours."""
    if current is None:
        return "locally_modified"
    state = classify_state(current, desired, managed_hash)
    return "outdated" if state == "locally_modified" and current_sha256 in pending else state


@contextmanager
def projection_lock(
    home: Path, busy: type[Exception], name: str = "projections.lock"
) -> Iterator[None]:
    """One writer at a time in this home, across threads and processes; ``busy`` otherwise."""
    from studio_client.daemon.runtime import InstanceLock

    lock = InstanceLock(home / ".studio-os" / name)
    if not lock.acquire():
        raise busy("another synchronization is writing the same files; try again")
    try:
        yield
    finally:
        lock.release()


def apply_files(
    home: Path,
    manifest_path: Path,
    files: Iterable[ManagedFile],
    *,
    before: str | None,
    empty: Mapping[str, Any],
    final: Callable[[frozenset[Path]], Mapping[str, Any]],
    changes: list[Change] | None = None,
) -> Outcome:
    """Write, link and remove ``files``, then settle the manifest.

    ``before`` is the current manifest text, ``empty`` the payload of a manifest that does
    not exist yet, ``final`` builds the rows once the unsettled sources are known. An
    ``OSError`` on one file never stops the others; only the manifest itself may raise.
    ``changes`` receives every change as it lands, for ``undo_changes``."""

    ready: list[ManagedFile] = []
    done = changes if changes is not None else []
    outcome = Outcome()
    payload = _payload(before) or dict(empty)
    pending = {path: set(hashes) for path, hashes in _pending(payload).items()}
    placement = _placement(payload)

    def rel(path: Path) -> str:
        return path.relative_to(home).as_posix()

    journaled = False
    for item in files:
        if item.text is not None:
            target = hash_text(item.text)
            known = pending.get(rel(item.source), set())
            try:
                stale = target not in known and any(_hash(path) != target for path in item.paths)
            except OSError:
                # Not journaled, so not written: the next pass takes it.
                outcome.retry.append(item.source)
                continue
            if stale:
                pending[rel(item.source)] = known | {target}
                journaled = True
        ready.append(item)
    if journaled:
        _save_manifest(manifest_path, _dump(payload, pending, placement), done)

    for item in ready:
        try:
            for path in item.paths:
                if (redirect := redirected(home, path)) is not None:
                    raise _Refused(redirect)
            if item.text is None:
                _remove(home, item, outcome, done)
                for link in [k for k in placement if source_path(home, home / k) in item.paths]:
                    placement.pop(link)
            else:
                placed = _write(item, item.text, outcome, done)
                if item.link is not None and placed is not None:
                    placement[rel(item.link)] = placed
        except _Refused:
            outcome.refused.append(item.source)
        except OSError:
            outcome.retry.append(item.source)
        else:
            pending.pop(rel(item.source), None)

    outcome.manifest_text = _dump(final(outcome.unsettled), pending, placement)
    on_disk = manifest_path.read_text(encoding="utf-8") if manifest_path.is_file() else None
    if on_disk != outcome.manifest_text:
        _save_manifest(manifest_path, outcome.manifest_text, done)
    return outcome


def _save_manifest(path: Path, text: str, changes: list[Change]) -> None:
    before = atomic_write(path, text)
    changes.append(Change(path, before, text.encode("utf-8"), manifest=True))


def is_settled(files: Iterable[ManagedFile], pending: Mapping[str, Any], home: Path) -> bool:
    """False when a pass is still needed although no content looks missing or stale."""
    return not any(
        item.source.relative_to(home).as_posix() in pending
        or (item.link is not None and not is_linked(item.source, item.link))
        for item in files
        if item.text is not None
    )


def _bytes(path: Path) -> bytes | None:
    return path.read_bytes() if path.is_file() else None


def _digest(data: bytes | None) -> str | None:
    """The hash ``read_local_file`` gives the same content."""
    if data is None:
        return None
    try:
        return hash_text(io.StringIO(data.decode("utf-8"), newline=None).read())
    except UnicodeDecodeError:
        return sha256(data).hexdigest()


def _hash(path: Path) -> str | None:
    return _digest(_bytes(path))


def _write(item: ManagedFile, text: str, outcome: Outcome, changes: list[Change]) -> str | None:
    target = hash_text(text)
    accepted = {None, target, *item.seen}

    def accepts(data: bytes | None) -> bool:
        return _digest(data) in accepted

    before = {path: _hash(path) for path in item.paths}
    if any(digest not in accepted for digest in before.values()):
        raise _Refused(item.source)
    if before[item.source] != target:
        replaced = atomic_write(item.source, text, accepts=accepts)
        changes.append(Change(item.source, replaced, text.encode("utf-8")))
        outcome.written.append(item.source)
    if item.link is None:
        return None
    placed = _place(item.source, item.link, text, accepts, changes)
    if before[item.link] != target:
        outcome.written.append(item.link)
    return placed


def _place(
    source: Path,
    link: Path,
    text: str,
    accepts: Callable[[bytes | None], bool],
    changes: list[Change],
) -> str:
    """Make ``link`` another name of ``source``, or a copy where links are impossible."""
    if is_linked(source, link):
        return "link"
    link.parent.mkdir(parents=True, exist_ok=True)
    temporary = link.with_name(f".{link.name}.{uuid4().hex}.tmp")
    try:
        os.link(source, temporary)
        if os.path.samefile(source, temporary):
            replaced = _replace(temporary, link, accepts)
            changes.append(Change(link, replaced, text.encode("utf-8")))
            if is_linked(source, link):
                return "link"
    except OSError as exc:
        # A file in use (access denied) is retried, never a reason to copy.
        if not _links_impossible(exc):
            raise
    finally:
        temporary.unlink(missing_ok=True)
    if _hash(link) != hash_text(text):
        replaced = atomic_write(link, text, accepts=accepts)
        changes.append(Change(link, replaced, text.encode("utf-8")))
    return "copy"


def _links_impossible(exc: OSError) -> bool:
    winerror = getattr(exc, "winerror", None)
    if winerror is not None:
        return winerror in _UNLINKABLE_WINERRORS
    return exc.errno in _UNLINKABLE_ERRNOS or (os.name != "nt" and exc.errno == errno.EPERM)


def _remove(home: Path, item: ManagedFile, outcome: Outcome, changes: list[Change]) -> None:
    # The harness name first, then the content; folders only once empty.
    for path in reversed(item.paths):
        data = _bytes(path)
        if data is None:
            continue
        if _digest(data) not in item.seen:
            raise _Refused(path)
        path.unlink()
        changes.append(Change(path, data, None))
        outcome.removed.append(path)
        _prune(home, path.parent)


def _prune(home: Path, directory: Path) -> None:
    """Remove the folders left empty, never the ones that hold every element of a kind."""
    floor = 3 if directory.relative_to(home).parts[0] == ".config" else 2
    while len(directory.relative_to(home).parts) > floor:
        try:
            directory.rmdir()
        except OSError:
            return
        directory = directory.parent


def _payload(text: str | None) -> dict[str, Any] | None:
    try:
        payload = json.loads(text) if text is not None else None
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def _placement(payload: Mapping[str, Any]) -> dict[str, str]:
    rows = payload.get("placement")
    if not isinstance(rows, dict):
        return {}
    return {k: v for k, v in rows.items() if isinstance(v, str)}


def _dump(
    payload: Mapping[str, Any],
    pending: Mapping[str, Iterable[str]],
    placement: Mapping[str, str],
) -> str:
    body = {k: v for k, v in payload.items() if k not in {"pending", "placement"}}
    if pending:
        body["pending"] = {path: sorted(hashes) for path, hashes in pending.items()}
    if placement:
        body["placement"] = dict(placement)
    return json.dumps(body, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
