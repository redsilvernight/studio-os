from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from pydantic import ValidationError
from studio_contracts.library import (
    LIBRARY_VERSION_BATCH_MAX,
    RuleContent,
    RuleContentV2,
    SkillContent,
    SkillContentV2,
    parse_rule_content,
    parse_skill_content,
)

from studio_client.context.errors import ContextError
from studio_client.context.manifest import SourceRef
from studio_client.errors import StudioApiError

LIBRARY_CONTEXT_KIND = "library"
"""Additive Context Package kind carrying AI Library excerpts (P9/DEC-0073).

DEC-0057 closes the 8.3b kind set but states a new kind is additive, never a
rename — `library` is that additive kind. It never collides with the closed
Library taxonomy (`rule`, `skill`, …), which travels inside each item as
`library_kind`.
"""

TEXTUAL_LIBRARY_KINDS: tuple[str, ...] = ("rule", "skill")
"""Only free-prose Library kinds are injectable as context text (P3/DEC-0066).

`model_profile` carries capability requirements (not prose to inject),
`agent_definition` is structural (P5 resolution owns it — P9 never resolves),
`workflow` is a declarative definition (P11/DEC-0075 — participants, DAG and
I/O, no injectable prose). Those kinds are skipped with `out_of_scope`, never
serialized blindly.
"""

_SCOPE_RANK = {"user": 0, "project": 1, "studio": 2, "platform": 3}
"""Shadowing rank mirrored from the public DEC-0065 total order
(`User > Project(project_id) > Studio > Platform`). Applied client-side over the
already-visible rows returned by the P7 `GET /api/v1/library` listing (which
filters visibility first but does not resolve shadowing): pure deterministic
selection, no server rule reimplemented, no invisible candidate ever named.
"""


def _is_deprecated_override(resource: Any) -> bool:
    return str(resource.scope) == "user" and str(getattr(resource, "status", "")) == "deprecated"


async def without_foreign_user_rows(api: Any, resources: Iterable[Any]) -> list[Any]:
    """Drop `user` rows the caller does not own: an admin may read them, but
    they never apply to, nor get written from, the admin's own machine. The
    identity is read only when a `user` row is present, and a failed lookup
    propagates: dropping the caller's own rows would project the Studio
    version over them."""
    rows = list(resources)
    if all(str(r.scope) != "user" for r in rows):
        return rows
    owner = (await api.get_own_machine()).owner_user_id
    return [r for r in rows if str(r.scope) != "user" or r.owner_user_id == owner]


@dataclass(frozen=True)
class LibraryContextItem:
    """One effective Library definition normalized for the Context Package."""

    library_kind: str
    stable_key: str
    version: int
    version_origin: str
    scope: str
    title: str
    text: str
    content_schema: str
    deprecated: bool = False
    description: str | None = None
    files: tuple[tuple[str, str], ...] = ()
    """Auxiliary skill files as (relative path, text); never part of the Context Package."""
    disable_model_invocation: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "library_kind": self.library_kind,
            "stable_key": self.stable_key,
            "version": self.version,
            "version_origin": self.version_origin,
            "scope": self.scope,
            "title": self.title,
            "description": self.description,
            "text": self.text,
            "content_schema": self.content_schema,
            "deprecated": self.deprecated,
        }


@dataclass(frozen=True)
class LibraryFetchResult:
    """Normalized candidates plus skip counts per omission reason."""

    items: list[LibraryContextItem] = field(default_factory=list)
    skipped: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class LibraryEffectiveVersion:
    """Effective resource row with its resolved version row (lock or active)."""

    resource: Any
    version_row: Any
    version: int
    version_origin: str


@dataclass
class LibraryReads:
    """What one pass over several projects already read, shared by its providers.

    Never outlives the pass: nothing in it is ever refreshed."""

    projects: frozenset[UUID] = frozenset()
    """Every project of the pass: with several, one call reads for all of them."""
    kinds: frozenset[str] = frozenset(("agent_definition", "rule", "skill", "hook"))
    """What the pass will ask for: the same call reads the versions of them all."""
    resources: list[Any] | None = None
    """Every kind, without the `user` rows of someone else."""
    locks: dict[UUID, list[Any]] = field(default_factory=dict)
    versions: dict[UUID, list[Any]] = field(default_factory=dict)
    batched: dict[tuple[UUID, int], Any | None] = field(default_factory=dict)
    grouped: set[str] = field(default_factory=set)
    """Already read for every project: `locks`, `versions`."""


class LibraryContextProvider:
    """AI Library as one more source of the local composer (P9/DEC-0073).

    Reads through `StudioApiClient` over the P7 HTTP surface only — never MCP
    (`studio_discover_definitions` is for agents/harnesses), never a second
    HTTP client, never direct DB access. Returns normalized candidates; the
    composer alone applies priority, budget and `omitted[]`.

    `TransportError` (connection refused, timeout, DNS — anything without an
    HTTP response) propagates so the composer can degrade to
    `omitted(server_unreachable)`. Any other failure (auth, contract,
    invalid content) also propagates: degraded mode must never mask it.
    """

    def __init__(self, api_client: Any, reads: LibraryReads | None = None) -> None:
        self._api = api_client
        self._reads = reads
        kept = reads if reads is not None else LibraryReads()
        self._versions = kept.versions
        self._batched = kept.batched
        self._batch_supported = True

    async def _list_all(self, *, limit: int, **filters: Any) -> list[Any]:
        """Page `list_library_resources` until a short page: no silent cap."""
        page_size = max(1, min(limit, 500))
        resources: list[Any] = []
        while True:
            extra = {"offset": len(resources)} if resources else {}
            page = await self._api.list_library_resources(limit=page_size, **filters, **extra)
            resources.extend(page)
            if len(page) < page_size:
                return resources

    async def _resources_of(self, kind: str, limit: int) -> list[Any]:
        if self._reads is not None:
            return [r for r in await self.all_resources(limit) if str(r.kind) == kind]
        return await without_foreign_user_rows(
            self._api, await self._list_all(kind=kind, limit=limit)
        )

    async def all_resources(self, limit: int) -> list[Any]:
        """Every kind, without the `user` rows of someone else."""
        if self._reads is not None and self._reads.resources is not None:
            return self._reads.resources
        rows = await without_foreign_user_rows(self._api, await self._list_all(limit=limit))
        if self._reads is not None:
            self._reads.resources = rows
        return rows

    async def _locks_of(self, project_id: UUID | None) -> list[Any]:
        if project_id is None:
            return []
        await self._group_locks()
        if self._reads is not None and project_id in self._reads.locks:
            return self._reads.locks[project_id]
        locks: list[Any] = await self._api.list_library_locks(project_id=project_id)
        if self._reads is not None:
            self._reads.locks[project_id] = locks
        return locks

    async def _group_locks(self) -> None:
        """The locks of the whole pass in one call. That call leaves out a project the
        caller lost instead of refusing it, and an empty answer would retire its files:
        an unlisted project keeps its own call, with its own error."""
        reads = self._reads
        if reads is None or len(reads.projects) < 2 or "locks" in reads.grouped:
            return
        # In this order: a project lost in between is then unlisted, never without locks.
        rows = await self._api.list_library_locks()
        listed = {project.id for project in await self._api.list_projects()}
        for project_id in listed.intersection(reads.projects):
            reads.locks[project_id] = [row for row in rows if row.project_id == project_id]
        reads.grouped.add("locks")

    async def _group_versions(self) -> None:
        """The versions every project of the pass will ask for, in one batch. One project
        refused refuses the whole batch: each project then reads its own."""
        reads = self._reads
        if reads is None or len(reads.projects) < 2 or "versions" in reads.grouped:
            return
        reads.grouped.add("versions")
        try:
            await self._group_locks()
            await self._prefetch_versions(self._pass_pairs(reads))
        except StudioApiError as exc:
            if exc.status_code != 403:
                raise

    def _pass_pairs(self, reads: LibraryReads) -> list[tuple[UUID, int]]:
        resources = [row for row in reads.resources or () if str(row.kind) in reads.kinds]
        pairs = self._pairs(self._effective(resources, None, {}), {})
        shared = [row for row in resources if str(row.scope) != "user"]
        for project_id in reads.projects:
            if project_id in reads.locks:
                locked = {row.resource_id: row.locked_version for row in reads.locks[project_id]}
                pairs += self._pairs(self._effective(shared, project_id, locked), locked)
        return list(dict.fromkeys(pairs))

    def _effective(
        self, resources: list[Any], project_id: UUID | None, locked: dict[UUID, int]
    ) -> list[Any]:
        visible = [r for r in resources if self._is_applicable(r, project_id)]
        return self._apply_shadowing(visible, locked)

    @staticmethod
    def _pairs(resources: Iterable[Any], locked: dict[UUID, int]) -> list[tuple[UUID, int]]:
        pairs = [(r.id, locked.get(r.id, r.active_version)) for r in resources]
        return [pair for pair in pairs if pair[1] > 0]

    async def fetch(
        self,
        project_id: UUID | None,
        *,
        limit: int = 100,
        kinds: tuple[str, ...] = TEXTUAL_LIBRARY_KINDS,
        stable_keys: dict[str, set[str]] | None = None,
        include_user: bool = True,
    ) -> LibraryFetchResult:
        wanted = set(kinds)
        resources = await self.all_resources(limit)
        if not include_user:
            resources = [row for row in resources if str(row.scope) != "user"]
        locks = await self._locks_of(project_id)
        locked_version = {lock.resource_id: lock.locked_version for lock in locks}

        # Use the request selection first, then enforce visibility/scope and
        # scope shadowing. The API listing contains metadata only; no version
        # history is read until this bounded candidate set is finalized.
        selected = [
            resource
            for resource in resources
            if str(resource.kind) in wanted
            and (
                stable_keys is None
                or resource.stable_key in stable_keys.get(str(resource.kind), set())
            )
        ]
        effective = self._effective(selected, project_id, locked_version)
        all_effective = self._effective(resources, project_id, locked_version)

        items: list[LibraryContextItem] = []
        skipped: dict[str, int] = {}
        skipped["out_of_scope"] = sum(1 for r in all_effective if str(r.kind) not in wanted)
        textual = [r for r in effective if str(r.kind) in TEXTUAL_LIBRARY_KINDS]
        await self._group_versions()
        await self._prefetch_versions(self._pairs(textual, locked_version))
        for resource in sorted(effective, key=lambda r: (str(r.kind), r.stable_key)):
            kind = str(resource.kind)
            if kind not in TEXTUAL_LIBRARY_KINDS:
                skipped["out_of_scope"] = skipped.get("out_of_scope", 0) + 1
                continue
            version_number = locked_version.get(resource.id, resource.active_version)
            origin = "lock" if resource.id in locked_version else "active"
            if version_number <= 0:
                skipped["missing"] = skipped.get("missing", 0) + 1
                continue
            version_row = await self._find_version(resource.id, version_number)
            if version_row is None:
                skipped["missing"] = skipped.get("missing", 0) + 1
                continue
            items.append(self._to_item(resource, version_row, version_number, origin))
        return LibraryFetchResult(items=items, skipped=skipped)

    async def fetch_effective_versions(
        self,
        project_id: UUID | None,
        *,
        kind: str,
        limit: int = 100,
        stable_keys: set[str] | None = None,
        include_user: bool = True,
    ) -> list[LibraryEffectiveVersion]:
        """Effective (shadowed, lock-aware) raw versions of one structured
        kind, for local projections that need the full content rather than
        injectable text (e.g. `hook`). `include_user=False` answers for the
        project alone, whatever the caller overrides."""
        resources = await self._resources_of(kind, limit)
        locks = await self._locks_of(project_id)
        locked_version = {lock.resource_id: lock.locked_version for lock in locks}
        selected = [
            resource
            for resource in resources
            if str(resource.kind) == kind
            and (stable_keys is None or resource.stable_key in stable_keys)
            and (include_user or str(resource.scope) != "user")
        ]
        rows: list[LibraryEffectiveVersion] = []
        shadowed = self._effective(selected, project_id, locked_version)
        await self._group_versions()
        await self._prefetch_versions(self._pairs(shadowed, locked_version))
        for resource in sorted(shadowed, key=lambda r: r.stable_key):
            version_number = locked_version.get(resource.id, resource.active_version)
            if version_number <= 0:
                continue
            version_row = await self._find_version(resource.id, version_number)
            if version_row is None:
                continue
            origin = "lock" if resource.id in locked_version else "active"
            rows.append(LibraryEffectiveVersion(resource, version_row, version_number, origin))
        return rows

    def _is_applicable(self, resource: Any, project_id: UUID | None) -> bool:
        """Keep rows from the layer stack valid for this composition.

        Platform and Studio rows always apply, and so do user rows: only the caller's own
        reach this point (`without_foreign_user_rows`). Project rows apply only to their own
        project — without a `project_id` the Project layer is absent
        (DEC-0065 §1). Unknown scopes fail closed.
        """
        scope = str(resource.scope)
        if scope in ("platform", "studio", "user"):
            return True
        if scope == "project":
            return project_id is not None and resource.project_id == project_id
        return False

    @staticmethod
    def _apply_shadowing(resources: list[Any], locked: dict[UUID, int]) -> list[Any]:
        """One effective definition per `(kind, stable_key)`: lowest rank wins.

        A never-activated draft the project did not lock never hides the
        platform definition of its key (same rule as the server).
        Shadowed rows are dropped silently — per DEC-0065 §7 the provenance
        names the effective resource only, never the discarded candidates.
        Deterministic regardless of HTTP/DB return order.
        """
        best: dict[tuple[str, str], Any] = {}
        platform_keys = {
            (str(r.kind), r.stable_key) for r in resources if str(r.scope) == "platform"
        }
        resources = [
            r
            for r in resources
            if not (
                (str(r.kind), r.stable_key) in platform_keys
                and r.active_version == 0
                and r.id not in locked
            )
        ]
        live = [r for r in resources if not _is_deprecated_override(r)]
        keys_with_live = {(str(r.kind), r.stable_key) for r in live}
        for resource in resources:
            if _is_deprecated_override(resource) and (
                (str(resource.kind), resource.stable_key) in keys_with_live
            ):
                continue
            key = (str(resource.kind), resource.stable_key)
            rank = _SCOPE_RANK.get(str(resource.scope), 99)
            current = best.get(key)
            if current is None or rank < _SCOPE_RANK.get(str(current.scope), 99):
                best[key] = resource
        return list(best.values())

    async def _prefetch_versions(self, pairs: list[tuple[UUID, int]]) -> None:
        """Resolve the effective versions in batches of `LIBRARY_VERSION_BATCH_MAX`
        (one call each) instead of one history read per resource. A server
        without the batch route (404/405) falls back to the per-resource path."""
        pairs = [p for p in pairs if p not in self._batched and p[0] not in self._versions]
        for start in range(0, len(pairs), LIBRARY_VERSION_BATCH_MAX):
            if not self._batch_supported:
                return
            chunk = pairs[start : start + LIBRARY_VERSION_BATCH_MAX]
            try:
                result = await self._api.batch_library_versions(chunk)
            except StudioApiError as exc:
                if exc.status_code not in (404, 405):
                    raise
                self._batch_supported = False
                return
            for item in result.items:
                self._batched[(item.resource_id, item.version)] = item.detail

    async def _find_version(self, resource_id: UUID, version_number: int) -> Any | None:
        if (resource_id, version_number) in self._batched:
            return self._batched[(resource_id, version_number)]
        versions = self._versions.get(resource_id)
        if versions is None:
            versions = await self._api.list_library_versions(resource_id)
            self._versions[resource_id] = versions
        for row in versions:
            if row.version == version_number:
                return row
        return None

    @staticmethod
    def _to_item(
        resource: Any, version_row: Any, version_number: int, origin: str
    ) -> LibraryContextItem:
        kind = str(resource.kind)
        content = dict(version_row.content)
        try:
            if kind == "rule":
                parsed: RuleContent | RuleContentV2 | SkillContent | SkillContentV2 = (
                    parse_rule_content(content)
                )
            elif kind == "skill":
                parsed = parse_skill_content(content)
            else:
                raise ContextError(
                    "unsupported_library_kind",
                    f"library kind {kind!r} has no context text mapping",
                )
        except ValidationError as exc:
            raise ContextError(
                "invalid_library_content",
                f"library {kind}/{resource.stable_key} v{version_number} "
                f"violates its P3 content schema",
            ) from exc
        status = str(getattr(resource, "status", "active"))
        return LibraryContextItem(
            library_kind=kind,
            stable_key=resource.stable_key,
            version=version_number,
            version_origin=origin,
            scope=str(resource.scope),
            title=version_row.title,
            description=version_row.description,
            text=parsed.text,
            content_schema=str(parsed.content_schema),
            deprecated=status == "deprecated",
            files=tuple((f.path, f.text) for f in getattr(parsed, "files", ())),
            disable_model_invocation=bool(getattr(parsed, "disable_model_invocation", False)),
        )


def library_source_ref(project_id: UUID | None, included: int) -> SourceRef:
    """Safe provenance for the library source: logical identifiers only
    (`kind`, project UUID, count) — never a local path, never content."""
    return SourceRef(
        kind=LIBRARY_CONTEXT_KIND,
        ref=f"library:{project_id}" if project_id is not None else "library:global",
        included=included,
    )
