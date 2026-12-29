"""Projection source: what bootstrap and adapters project from (P40).

A `ProjectionBundle` is the harness-neutral input of `bootstrap.plan_files`:
resolved agent definitions, rule bodies with their `applies_to`, skill
sources and the optional protocol text. `bundle_from_resolved` derives it
from Library resolutions and never carries a `user`-scope resource into a
repository.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from typing import Any
from uuid import UUID

from studio_contracts.library import LibraryKind, LibraryScope, LibraryStatus
from studio_contracts.resolution import ResolvedAgentDefinition, ResolvedRule, ResolvedSkill

from studio_client.errors import NotFoundError

logger = logging.getLogger(__name__)

PROTOCOL_RULE_KEY = "studio-protocol"
_FRONTMATTER_START = "---\n"


@dataclass(frozen=True)
class ProjectionBundle:
    agents: dict[str, ResolvedAgentDefinition] = field(default_factory=dict)
    rules: dict[str, tuple[list[str], str]] = field(default_factory=dict)
    skills: dict[str, str] = field(default_factory=dict)
    skill_files: dict[str, tuple[tuple[str, str], ...]] = field(default_factory=dict)
    protocol: str | None = None


def bundle_from_resolved(definitions: Iterable[ResolvedAgentDefinition]) -> ProjectionBundle:
    agents: dict[str, ResolvedAgentDefinition] = {}
    rules: dict[str, tuple[list[str], str]] = {}
    skills: dict[str, str] = {}
    skill_files: dict[str, tuple[tuple[str, str], ...]] = {}
    protocol: str | None = None
    for definition in sorted(definitions, key=lambda item: item.agent.stable_key):
        if definition.agent.scope is LibraryScope.USER:
            continue
        agents[definition.agent.stable_key] = definition
        for rule in definition.rules:
            if rule.scope is LibraryScope.USER:
                continue
            if rule.stable_key == PROTOCOL_RULE_KEY:
                protocol = _rule_text(rule)
            else:
                rules[rule.stable_key] = (_applies_to(rule), _rule_text(rule))
        for skill in definition.skills:
            if skill.scope is not LibraryScope.USER:
                skills[skill.stable_key] = _skill_source(skill)
                skill_files[skill.stable_key] = _resolved_skill_files(skill)
    return ProjectionBundle(
        agents=agents, rules=rules, skills=skills, skill_files=skill_files, protocol=protocol
    )


async def fetch_projection_bundle(client: Any, project_id: UUID | None) -> ProjectionBundle:
    """Library-side bundle: every visible active agent definition resolved
    over HTTP (project context applies locks and User > Project > Studio >
    Platform precedence server-side), the shared and project rules no agent
    binds, plus the project's own active skills."""
    locks = await _locks(client, project_id)
    resources = await _projectable_resources(client, LibraryKind.AGENT_DEFINITION, project_id)
    keys = sorted(
        {
            resource.stable_key
            for resource in resources
            if resource.scope is not LibraryScope.USER and _usable(resource, locks)
        }
    )
    bundle = bundle_from_resolved(await _resolve_agents(client, keys, project_id))
    bundle = await _with_unbound_rules(client, project_id, bundle, locks)
    if project_id is not None:
        bundle = await _with_project_skills(client, project_id, bundle, locks)
    if bundle.protocol is None:
        bundle = replace(bundle, protocol=await _fetch_protocol(client))
    return bundle


async def _resolve_agents(
    client: Any, keys: list[str], project_id: UUID | None
) -> list[ResolvedAgentDefinition]:
    """A key the server cannot resolve (draft override, broken dependency)
    or that a `user` override wins is skipped, never fatal to the sync."""
    definitions: list[ResolvedAgentDefinition] = []
    for key in keys:
        try:
            definition = await client.resolve_agent(key, project_id=project_id)
        except NotFoundError as exc:
            if exc.error_code != "definition_not_found":
                raise
            logger.warning("agent %r not projected: it does not resolve", key)
            continue
        if definition.agent.scope is LibraryScope.USER:
            logger.warning("agent %r not projected: overridden by a user definition", key)
        definitions.append(definition)
    return definitions


async def _projectable_resources(
    client: Any, kind: LibraryKind, project_id: UUID | None
) -> list[Any]:
    """Platform, Studio then project rows: the API's `project_id` filter keeps
    only rows of that project, so shared scopes are listed on their own."""
    scopes: list[tuple[LibraryScope, UUID | None]] = [
        (LibraryScope.PLATFORM, None),
        (LibraryScope.STUDIO, None),
    ]
    if project_id is not None:
        scopes.append((LibraryScope.PROJECT, project_id))
    rows: list[Any] = []
    for scope, scoped_project in scopes:
        rows += await client.list_library_resources(
            kind=kind.value, scope=scope.value, project_id=scoped_project, limit=500
        )
    return rows


async def _locks(client: Any, project_id: UUID | None) -> dict[UUID, int]:
    if project_id is None:
        return {}
    return {
        lock.resource_id: lock.locked_version
        for lock in await client.list_library_locks(project_id=project_id)
    }


def _usable(resource: Any, locks: dict[UUID, int]) -> bool:
    """A project lock keeps its version usable whatever the status (DEC-0065 §4)."""
    return resource.status is LibraryStatus.ACTIVE or resource.id in locks


async def _with_unbound_rules(
    client: Any, project_id: UUID | None, bundle: ProjectionBundle, locks: dict[UUID, int]
) -> ProjectionBundle:
    """Add the rules no agent binds; Project wins over Studio over Platform.
    An agent-resolved rule of the same key wins."""
    effective = {
        resource.stable_key: resource
        for resource in await _projectable_resources(client, LibraryKind.RULE, project_id)
        if _usable(resource, locks)
    }
    rules = dict(bundle.rules)
    for key, resource in effective.items():
        if key == PROTOCOL_RULE_KEY or key in rules:
            continue
        if "/" in key or "\\" in key or ".." in key:
            logger.warning("rule %r not projected: its key is not a file name", key)
            continue
        version = await _version(
            client, resource.id, locks.get(resource.id, resource.active_version)
        )
        if version is None:
            continue
        rule = ResolvedRule.model_construct(stable_key=key, content=version.content)
        rules[key] = (_applies_to(rule), _rule_text(rule))
    return replace(bundle, rules=rules)


async def _with_project_skills(
    client: Any, project_id: UUID, bundle: ProjectionBundle, locks: dict[UUID, int]
) -> ProjectionBundle:
    """Add the skills scoped to this project that no agent binds
    (entry-point skills such as `studio-task`). An agent-resolved skill of
    the same key wins. A project lock pins the version and keeps a
    deprecated skill resolvable (DEC-0065 §4)."""
    skills = dict(bundle.skills)
    skill_files = dict(bundle.skill_files)
    for resource in await client.list_library_resources(
        kind=LibraryKind.SKILL.value,
        scope=LibraryScope.PROJECT.value,
        project_id=project_id,
        limit=500,
    ):
        if resource.stable_key in skills or not _usable(resource, locks):
            continue
        number = locks.get(resource.id, resource.active_version)
        version = await _version(client, resource.id, number)
        if version is None:
            continue
        skill = ResolvedSkill.model_construct(
            stable_key=resource.stable_key, title=version.title, content=version.content
        )
        skills[resource.stable_key] = _skill_source(skill)
        skill_files[resource.stable_key] = _resolved_skill_files(skill)
    return replace(bundle, skills=skills, skill_files=skill_files)


async def _version(client: Any, resource_id: UUID, number: int) -> Any:
    for version in await client.list_library_versions(resource_id):
        if version.version == number:
            return version
    return None


async def _fetch_protocol(client: Any) -> str | None:
    """Text of the active `studio-protocol` rule (Studio scope, else Platform),
    which no agent has to bind to be projected."""
    for scope in (LibraryScope.STUDIO, LibraryScope.PLATFORM):
        for resource in await client.list_library_resources(
            kind=LibraryKind.RULE.value, scope=scope.value, limit=500
        ):
            if resource.stable_key == PROTOCOL_RULE_KEY and resource.status is LibraryStatus.ACTIVE:
                version = await _version(client, resource.id, resource.active_version)
                if version is not None:
                    text = version.content.get("text")
                    return text if isinstance(text, str) else None
    return None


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
