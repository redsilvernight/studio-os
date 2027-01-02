"""Projection source: what a repository receives from the Library (P40, DEC-0528).

A `ProjectionBundle` is the harness-neutral input of `bootstrap.plan_files`:
resolved agent definitions, rule bodies with their `applies_to` and skill
sources. `fetch_projection_bundle` keeps the elements of one project only: the
platform, studio and user elements live in the home. One exception: a version
the project locks, when it differs from the one this machine has.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from uuid import UUID

from studio_contracts.library import LibraryKind, LibraryScope, LibraryStatus
from studio_contracts.resolution import ResolvedAgentDefinition, ResolvedRule, ResolvedSkill

from studio_client.context.library import (
    LibraryContextProvider,
    LibraryEffectiveVersion,
    LibraryReads,
)
from studio_client.errors import NotFoundError
from studio_client.hook_sync import HookProjection, HookSyncError, ProjectHooks, hook_projection

logger = logging.getLogger(__name__)

PROTOCOL_RULE_KEY = "studio-protocol"
PROJECT_SKILL_SUFFIX = "-projet"
_FRONTMATTER_START = "---\n"
_FILE_NAME_RE = re.compile(
    r"(?!(?i:aux|con|nul|prn|com\d|lpt\d)(?:\.|$))[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?"
)


@dataclass(frozen=True)
class ProjectionBundle:
    agents: dict[str, ResolvedAgentDefinition] = field(default_factory=dict)
    rules: dict[str, tuple[list[str], str]] = field(default_factory=dict)
    skills: dict[str, str] = field(default_factory=dict)
    """By folder name: `<key>-projet` when the project overrides a shared skill."""
    skill_files: dict[str, tuple[tuple[str, str], ...]] = field(default_factory=dict)
    rule_overrides: tuple[str, ...] = ()
    """Rules the home provides too: the session must exclude the home one."""
    skill_overrides: tuple[str, ...] = ()
    """Skills the home provides too: the session must switch the home one off."""
    shared: frozenset[tuple[str, str]] = frozenset()
    """`(kind, stable_key)` of everything the home provides."""
    read_at: datetime | None = None
    """Before the library was read, when the caller keeps the bundle for later."""
    invalid: frozenset[tuple[str, str]] = frozenset()
    """`(kind, folder or file name)` of the project elements that cannot be written: the
    copy already installed stays."""
    notices: tuple[str, ...] = ()
    """What the project cannot apply here, in plain words."""
    hooks: ProjectHooks = field(default_factory=ProjectHooks)


@dataclass
class _Layer:
    """One kind of element: what this project adds to what the home provides."""

    project: list[LibraryEffectiveVersion]
    home: dict[str, LibraryEffectiveVersion]
    deprecated: list[LibraryEffectiveVersion]
    """What the Library retires explicitly: the only reason to remove an installed hook."""


async def fetch_projection_bundle(
    client: Any, project_id: UUID | None, reads: LibraryReads | None = None
) -> ProjectionBundle:
    """The elements `project_id` adds to the home of this machine's owner.

    A pass over several projects gives the same `reads`, naming them all, to each: the
    Library is then read once, not once per project."""
    if project_id is None:
        return ProjectionBundle()
    reads = reads if reads is not None else LibraryReads()
    provider = LibraryContextProvider(client, reads)
    notices: list[str] = []
    layers = {
        kind: await _layer(provider, project_id, kind, notices)
        for kind in (LibraryKind.AGENT_DEFINITION, LibraryKind.RULE, LibraryKind.SKILL)
    }
    rules: dict[str, tuple[list[str], str]] = {}
    skills: dict[str, str] = {}
    skill_files: dict[str, tuple[tuple[str, str], ...]] = {}
    rule_overrides: list[str] = []
    skill_overrides: list[str] = []
    invalid: set[tuple[str, str]] = set()

    def set_aside(kind: LibraryKind, key: str, name: str) -> None:
        logger.warning("%s %r not projected: invalid definition", kind.value, key)
        invalid.add((kind.value, name))
        notices.append(
            f"« {key} » du projet est inutilisable : il est ignoré, la copie déjà installée reste."
        )

    for row in layers[LibraryKind.RULE].project:
        key = row.resource.stable_key
        if key == PROTOCOL_RULE_KEY:
            notices.append("Le protocole Studio OS vient du poste : sa version projet est ignorée.")
            continue
        rule = ResolvedRule.model_construct(stable_key=key, content=row.version_row.content)
        if key in layers[LibraryKind.RULE].home:
            rule_overrides.append(key)
        try:
            rules[key] = (_applies_to(rule), _rule_text(rule))
        except ValueError:
            set_aside(LibraryKind.RULE, key, key)
    skill_layer = layers[LibraryKind.SKILL]
    taken = {row.resource.stable_key for row in skill_layer.project} | set(skill_layer.home)
    for row in skill_layer.project:
        key = name = row.resource.stable_key
        if key in skill_layer.home:
            name = f"{key}{PROJECT_SKILL_SUFFIX}"
            if name in taken:
                notices.append(
                    f"Le skill « {key} » du projet n'est pas installé : "
                    f"le nom « {name} » est déjà pris."
                )
                continue
            skill_overrides.append(key)
        skill = ResolvedSkill.model_construct(
            stable_key=name, title=row.version_row.title, content=row.version_row.content
        )
        try:
            skills[name] = _skill_source(skill)
        except ValueError:
            set_aside(LibraryKind.SKILL, key, name)
            continue
        skill_files[name] = _resolved_skill_files(skill)
        if name != key:
            notices.append(_renamed_skill_notice(key, name, layers))
    wanted = [row.resource.stable_key for row in layers[LibraryKind.AGENT_DEFINITION].project]
    agents = await _resolve_agents(client, wanted, project_id)
    for key in wanted:
        if key not in agents:
            set_aside(LibraryKind.AGENT_DEFINITION, key, key)
    if rule_overrides or skill_overrides:
        notices.append(
            "Les remplacements du projet ne valent que pour une session "
            "ouverte à la racine du dépôt."
        )
    return ProjectionBundle(
        agents=agents,
        rules=rules,
        skills=skills,
        skill_files=skill_files,
        rule_overrides=tuple(rule_overrides),
        skill_overrides=tuple(skill_overrides),
        shared=frozenset((kind.value, key) for kind, layer in layers.items() for key in layer.home),
        invalid=frozenset(invalid),
        notices=tuple(notices),
        hooks=await fetch_project_hooks(client, project_id, reads),
    )


async def fetch_project_hooks(
    client: Any, project_id: UUID, reads: LibraryReads | None = None
) -> ProjectHooks:
    """The hooks `project_id` adds; an unusable one is reported and skipped, never fatal."""
    notices: list[str] = []
    provider = LibraryContextProvider(client, reads if reads is not None else LibraryReads())
    layer = await _layer(provider, project_id, LibraryKind.HOOK, notices)
    projections: list[HookProjection] = []
    for row in (*layer.project, *layer.deprecated):
        try:
            projections.append(hook_projection(row))
        except HookSyncError:
            key = row.resource.stable_key
            logger.warning("hook %r not projected: invalid definition", key)
            notices.append(f"La protection « {key} » du projet est invalide : elle est ignorée.")
    return ProjectHooks(tuple(projections), tuple(notices))


async def _layer(
    provider: LibraryContextProvider, project_id: UUID, kind: LibraryKind, notices: list[str]
) -> _Layer:
    home = {
        row.resource.stable_key: row
        for row in await provider.fetch_effective_versions(None, kind=kind.value, limit=500)
        if row.resource.status is not LibraryStatus.DRAFT
    }
    project: list[LibraryEffectiveVersion] = []
    deprecated: list[LibraryEffectiveVersion] = []
    for row in await provider.fetch_effective_versions(
        project_id, kind=kind.value, limit=500, include_user=False
    ):
        key = row.resource.stable_key
        locked = row.version_origin == "lock"
        # A project lock keeps its version usable whatever the status (DEC-0065 §4).
        if not locked and row.resource.status is not LibraryStatus.ACTIVE:
            if row.resource.status is LibraryStatus.DEPRECATED:
                deprecated.append(row)
            continue
        own = home.get(key)
        if row.resource.scope is not LibraryScope.PROJECT and (
            not locked or (own and (own.resource.id, own.version) == (row.resource.id, row.version))
        ):
            continue
        # A personal hook never switches a project hook off: both run.
        yields = locked or kind is not LibraryKind.HOOK
        if own is not None and own.resource.scope is LibraryScope.USER and yields:
            notices.append(
                f"« {key} » : votre version personnelle remplace "
                f"{'la version verrouillée par le' if locked else 'celle du'} projet."
            )
            continue
        if not _FILE_NAME_RE.fullmatch(key):
            logger.warning("%s %r not projected: its key is not a file name", kind.value, key)
            notices.append(f"« {key} » du projet a un nom inutilisable : il est ignoré.")
            continue
        project.append(row)
    return _Layer(project, home, deprecated)


def _renamed_skill_notice(key: str, name: str, layers: dict[LibraryKind, _Layer]) -> str:
    """Shared rules and agents that call `/key` no longer find it in this repository."""
    call = re.compile(rf"(?<![\w/.-])/{re.escape(key)}(?![\w/-])")
    citing = sorted(
        other
        for kind in (LibraryKind.RULE, LibraryKind.AGENT_DEFINITION)
        for other, row in layers[kind].home.items()
        if call.search(json.dumps(row.version_row.content, ensure_ascii=False))
    )
    notice = f"Dans ce dépôt, le skill « {key} » s'appelle /{name} ; /{key} n'y répond plus."
    return f"{notice} Le citent encore : {', '.join(citing)}." if citing else notice


async def _resolve_agents(
    client: Any, keys: list[str], project_id: UUID
) -> dict[str, ResolvedAgentDefinition]:
    """A key the server cannot resolve (draft override, broken dependency) is
    skipped, never fatal to the sync."""
    definitions: dict[str, ResolvedAgentDefinition] = {}
    for key in keys:
        try:
            definitions[key] = await client.resolve_agent(key, project_id=project_id)
        except NotFoundError as exc:
            if exc.error_code != "definition_not_found":
                raise
            logger.warning("agent %r not projected: it does not resolve", key)
    return definitions


def _rule_text(rule: ResolvedRule) -> str:
    text = rule.content.get("text")
    if not isinstance(text, str):
        raise ValueError(f"resolved rule {rule.stable_key!r} has no text content")
    return text


def _applies_to(rule: ResolvedRule) -> list[str]:
    globs = rule.content.get("applies_to", [])
    if not isinstance(globs, list) or not all(isinstance(glob, str) for glob in globs):
        raise ValueError(f"resolved rule {rule.stable_key!r}: applies_to must be a list of globs")
    return list(globs)


def _skill_source(skill: ResolvedSkill) -> str:
    text = skill.content.get("text")
    if not isinstance(text, str):
        raise ValueError(f"resolved skill {skill.stable_key!r} has no text content")
    if text.startswith(_FRONTMATTER_START):
        return text
    description = " ".join((skill.title or skill.stable_key).split())
    flag = (
        "disable-model-invocation: true\n" if skill.content.get("disable_model_invocation") else ""
    )
    return (
        f"{_FRONTMATTER_START}name: {json.dumps(skill.stable_key, ensure_ascii=False)}\n"
        f"description: {json.dumps(description, ensure_ascii=False)}\n{flag}---\n\n{text}"
    )


def _resolved_skill_files(skill: ResolvedSkill) -> tuple[tuple[str, str], ...]:
    """Auxiliary `references/` files carried by a resolved skill (`files[]`).

    `skill/v1` content shape: a list of `{path, text}` objects. Anything
    else is ignored here (the Library equivalence gate reports it as
    `unresolved`); only string `path`/`text` pairs are projected."""
    raw = skill.content.get("files")
    if not isinstance(raw, list):
        return ()
    files: list[tuple[str, str]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        path, text = entry.get("path"), entry.get("text")
        if isinstance(path, str) and isinstance(text, str):
            files.append((path, text))
    return tuple(files)
