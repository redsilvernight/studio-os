"""Delete the validated list of Library resources of one studio, dry-run by default.

    python scripts/library_reset.py <audit.md> --studio-id <uuid>
    python scripts/library_reset.py <audit.md> --studio-id <uuid> --apply <total>

The list is every `| supprimer|fusionner | kind | scope | key | `uuid` |` row of
the audit. `--apply` takes the row total printed by the dry run and refuses any
other. Everything happens in one transaction.
"""

from __future__ import annotations

import argparse
import asyncio
import re
import sys
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from sqlalchemy import delete, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.library import (
    LibraryProjectLockModel,
    LibraryResourceLinkModel,
    LibraryResourceModel,
    LibraryResourceVersionModel,
)
from studio_api.db.models.runtime import RuntimeBindingModel
from studio_api.db.session import get_session_factory

_ROW_RE = re.compile(
    r"^\|\s*(?:supprimer|fusionner)\s*\|\s*(\w+)\s*\|\s*(\w+)\s*\|\s*([\w.-]+)\s*\|"
    r"\s*`([0-9a-f-]{36})`\s*\|",
    re.M,
)


@dataclass(frozen=True)
class Entry:
    kind: str
    scope: str
    stable_key: str
    resource_id: uuid.UUID


@dataclass
class Plan:
    resources: list[uuid.UUID] = field(default_factory=list)
    versions: list[uuid.UUID] = field(default_factory=list)
    links: list[uuid.UUID] = field(default_factory=list)
    locks: list[uuid.UUID] = field(default_factory=list)
    bindings: list[uuid.UUID] = field(default_factory=list)
    detached: list[uuid.UUID] = field(default_factory=list)
    lines: list[str] = field(default_factory=list)
    blockers: list[str] = field(default_factory=list)

    @property
    def total(self) -> int:
        return sum(
            len(rows)
            for rows in (
                self.resources,
                self.versions,
                self.links,
                self.locks,
                self.bindings,
                self.detached,
            )
        )


def parse_entries(text: str) -> list[Entry]:
    return [Entry(k, s, key, uuid.UUID(rid)) for k, s, key, rid in _ROW_RE.findall(text)]


async def build_plan(session: AsyncSession, studio_id: uuid.UUID, entries: list[Entry]) -> Plan:
    plan = Plan()
    resources = {r.id: r for r in (await session.execute(select(LibraryResourceModel))).scalars()}
    for entry in entries:
        found = resources.get(entry.resource_id)
        label = f"{entry.kind}/{entry.scope}/{entry.stable_key} {entry.resource_id}"
        if found is None:
            plan.lines.append(f"absente (déjà supprimée) {label}")
        elif (found.studio_id, found.kind, found.scope, found.stable_key) != (
            studio_id,
            entry.kind,
            entry.scope,
            entry.stable_key,
        ):
            plan.blockers.append(f"la ligne en base ne correspond pas à la liste : {label}")
        else:
            plan.resources.append(found.id)
            plan.lines.append(f"ressource {label}")
    doomed = set(plan.resources)

    def name(resource_id: uuid.UUID) -> str:
        r = resources[resource_id]
        return f"{r.kind}/{r.scope}/{r.stable_key}"

    versions = (await session.execute(select(LibraryResourceVersionModel))).scalars().all()
    by_id = {v.id: v for v in versions}
    for v in versions:
        if v.resource_id in doomed:
            plan.versions.append(v.id)
            plan.lines.append(f"version {name(v.resource_id)} v{v.version}")
        elif v.derived_from_resource_id in doomed:
            plan.detached.append(v.id)
            plan.lines.append(
                f"provenance effacée {name(v.resource_id)} v{v.version}"
                f" (dérivée de {name(v.derived_from_resource_id)})"
            )

    for link in (await session.execute(select(LibraryResourceLinkModel))).scalars():
        source = by_id[link.from_version_id]
        if source.resource_id not in doomed and link.to_resource_id not in doomed:
            continue
        edge = f"{name(source.resource_id)} v{source.version} -> {name(link.to_resource_id)}"
        active = resources[source.resource_id].active_version == source.version
        if source.resource_id not in doomed and active:
            plan.blockers.append(f"une version active conservée dépend d'une supprimée : {edge}")
        plan.links.append(link.id)
        plan.lines.append(f"lien {edge}")

    for lock in (await session.execute(select(LibraryProjectLockModel))).scalars():
        if lock.resource_id in doomed:
            plan.locks.append(lock.id)
            plan.lines.append(f"verrou {name(lock.resource_id)} projet {lock.project_id}")

    # A binding is keyed by (kind, stable_key): it goes only when no resource keeps that key.
    kept = {(r.kind, r.stable_key) for r in resources.values() if r.id not in doomed}
    gone = {(resources[i].kind, resources[i].stable_key) for i in doomed} - kept
    if gone:
        query = select(RuntimeBindingModel).where(
            tuple_(RuntimeBindingModel.target_kind, RuntimeBindingModel.target_stable_key).in_(gone)
        )
        for binding in (await session.execute(query)).scalars():
            plan.bindings.append(binding.id)
            plan.lines.append(
                f"liaison d'exécution {binding.level} "
                f"{binding.target_kind}/{binding.target_stable_key} {binding.id}"
            )
    return plan


async def apply_plan(session: AsyncSession, plan: Plan) -> None:
    """Delete in dependency order. The foreign keys reject any orphan."""
    if plan.blockers:
        raise ValueError("plan bloqué")
    version = LibraryResourceVersionModel
    await session.execute(
        update(version)
        .where(version.id.in_(plan.detached))
        .values(derived_from_resource_id=None, derived_from_version=None)
    )
    for model, ids in (
        (RuntimeBindingModel, plan.bindings),
        (LibraryResourceLinkModel, plan.links),
        (LibraryProjectLockModel, plan.locks),
        (LibraryResourceVersionModel, plan.versions),
        (LibraryResourceModel, plan.resources),
    ):
        await session.execute(delete(model).where(model.id.in_(ids)))


async def _run(entries: list[Entry], studio_id: uuid.UUID, expected: int | None) -> int:
    async with get_session_factory()() as session:
        plan = await build_plan(session, studio_id, entries)
        for line in plan.lines:
            print(line)
        for blocker in plan.blockers:
            print(f"BLOQUANT : {blocker}")
        print(f"total : {plan.total} ligne(s), {len(plan.blockers)} blocage(s)")
        if plan.blockers:
            return 3
        if expected is None:
            print("simulation : rien n'a été modifié")
            return 0
        if expected != plan.total:
            print(f"refus : {expected} attendu, {plan.total} trouvé ; relancer la simulation")
            return 4
        await apply_plan(session, plan)
        await session.commit()
    print("supprimé")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audit", type=Path)
    parser.add_argument("--studio-id", type=uuid.UUID, required=True)
    parser.add_argument("--apply", type=int, metavar="TOTAL")
    args = parser.parse_args()
    entries = parse_entries(args.audit.read_text(encoding="utf-8"))
    if not entries:
        print("aucune ligne à supprimer dans le fichier", file=sys.stderr)
        return 2
    return asyncio.run(_run(entries, args.studio_id, args.apply))


if __name__ == "__main__":
    raise SystemExit(main())
