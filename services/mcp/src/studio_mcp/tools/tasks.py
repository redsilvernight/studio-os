from __future__ import annotations

import json
import uuid
from typing import Any

from mcp.server.mcpserver import Context
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.task import TaskModel
from studio_api.services import idempotency as idempotency_service
from studio_api.services import projects as projects_service
from studio_api.services import task_links as task_links_service
from studio_api.services import task_profiles as task_profiles_service
from studio_api.services import tasks as tasks_service
from studio_api.services.authz import Principal, ensure_optional_project_in_studio
from studio_contracts.roadmaps import WriteProvenance
from studio_contracts.task_links import TaskLinkCreate, TaskLinkKind
from studio_contracts.tasks import TaskCreate, TaskStatus, TaskUpdate

from studio_mcp.errors import run_tool
from studio_mcp.util import parse_uuid

_ACTIVE_TASK_FIELDS = frozenset(
    {
        "id",
        "readable_id",
        "project_id",
        "title",
        "description",
        "status",
        "version",
        "claimed_by_machine_id",
        "roadmap_refs",
    }
)
# On request only: a brief can hold twenty criteria, the list a hundred tasks.
_SELECTABLE_TASK_FIELDS = _ACTIVE_TASK_FIELDS | {
    *tasks_service.BRIEF_FIELDS,
    "missing_launch_fields",
}
_MAX_ACTIVE_TASK_LIMIT = 100


def _task_response(task: TaskModel, *, verbose: bool) -> dict[str, Any]:
    if not verbose:
        return {
            "id": str(task.id),
            "status": task.status,
            "version": task.version,
            "claimed_by_machine_id": (
                str(task.claimed_by_machine_id) if task.claimed_by_machine_id else None
            ),
        }
    return {
        "id": str(task.id),
        "readable_id": task.readable_id,
        "project_id": str(task.project_id),
        "title": task.title,
        "description": task.description,
        "status": task.status,
        "version": task.version,
        "claimed_by_machine_id": (
            str(task.claimed_by_machine_id) if task.claimed_by_machine_id else None
        ),
        **{name: value for name in tasks_service.BRIEF_FIELDS if (value := getattr(task, name))},
        "missing_launch_fields": tasks_service.missing_launch_fields(task),
    }


async def studio_get_task(task_id: str, ctx: Context) -> dict[str, Any]:
    """Get one task by id (UUID string). `missing_launch_fields` lists the brief
    fields an autonomous launch still requires (`[]` = ready to launch). A completed
    task carries its `profile`: kind, `fixed_area` (what a fix repaired), size and
    quality (`null` = not recorded)."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(task_id, "task_id")
        if isinstance(parsed, dict):
            return parsed
        task = await tasks_service.read_task(session, principal, parsed)
        if task is None:
            return {"error_code": "not_found", "message": f"task {task_id} not found"}
        response = _task_response(task, verbose=True)
        if task.status == "completed":
            (profile,) = await task_profiles_service.profiles(session, [task])
            response["profile"] = profile.model_dump(mode="json", exclude={"task_id"})
        return response

    return await run_tool(ctx, _handler)


async def studio_get_active_tasks(
    project_id: str,
    ctx: Context,
    title_prefix: str | None = None,
    limit: int | None = None,
    fields: list[str] | None = None,
    roadmap_id: str | None = None,
    linked: bool | None = None,
) -> dict[str, Any]:
    """List active tasks for a project, bounded to 100 by default.
    Set `limit` (1..100) for a smaller deterministic response. Optionally
    filter by case-insensitive `title_prefix`, by `roadmap_id` (tasks linked
    to a step of that roadmap) or `linked` (true/false: linked or not to any
    roadmap step), and select response `fields` (`roadmap_refs` lists the
    linked roadmap steps; `objective`, `acceptance_criteria`, `files`,
    `source_references`, `out_of_scope` and `missing_launch_fields` (`[]` =
    ready for an autonomous launch) come only when named here);
    `id` is always included."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(project_id, "project_id")
        if isinstance(parsed, dict):
            return parsed
        if limit is not None and not 1 <= limit <= _MAX_ACTIVE_TASK_LIMIT:
            return {
                "error_code": "invalid_argument",
                "message": f"limit must be within 1..{_MAX_ACTIVE_TASK_LIMIT}",
            }
        prefix = title_prefix.strip().casefold() if title_prefix is not None else None
        if title_prefix is not None and not prefix:
            return {
                "error_code": "invalid_argument",
                "message": "title_prefix must not be empty",
            }
        selected_fields = _ACTIVE_TASK_FIELDS if fields is None else frozenset(fields) | {"id"}
        unknown_fields = selected_fields - _SELECTABLE_TASK_FIELDS
        if unknown_fields:
            return {
                "error_code": "invalid_argument",
                "message": f"unknown fields: {', '.join(sorted(unknown_fields))}",
            }
        roadmap_uuid = None
        if roadmap_id is not None:
            roadmap_uuid = parse_uuid(roadmap_id, "roadmap_id")
            if isinstance(roadmap_uuid, dict):
                return roadmap_uuid
        tasks = await projects_service.get_active_tasks(session, principal, parsed)
        refs = await tasks_service.roadmap_refs(session, [task.id for task in tasks])
        if roadmap_uuid is not None:
            tasks = [
                t for t in tasks if any(r.roadmap_id == roadmap_uuid for r in refs.get(t.id, []))
            ]
        if linked is not None:
            tasks = [t for t in tasks if bool(refs.get(t.id)) == linked]
        ordered = sorted(tasks, key=lambda task: (task.title.casefold(), str(task.id)))
        if prefix is not None:
            ordered = [task for task in ordered if task.title.casefold().startswith(prefix)]
        total = len(ordered)
        selected = ordered[: 100 if limit is None else limit]
        items = [
            {
                key: value
                for key, value in {
                    **_task_response(task, verbose=True),
                    "roadmap_refs": [{**r.model_dump(mode="json")} for r in refs.get(task.id, [])],
                }.items()
                if key in selected_fields
            }
            for task in selected
        ]
        return {
            "tasks": items,
            "returned": len(items),
            "additional_available": total - len(items),
        }

    return await run_tool(ctx, _handler)


async def studio_create_task(
    project_id: str,
    title: str,
    ctx: Context,
    description: str | None = None,
    idempotency_key: str | None = None,
    objective: str | None = None,
    acceptance_criteria: list[str] | None = None,
    files: list[str] | None = None,
    source_references: list[str] | None = None,
    out_of_scope: str | None = None,
) -> dict[str, Any]:
    """Create a task on a project. `project_id` is a UUID string. Optional
    brief: `objective` and `out_of_scope` (2000 characters each),
    `acceptance_criteria` (20 of 500), `files` (20 paths) and
    `source_references` (10 paths or links). Pass a
    caller-generated `idempotency_key` when this call might be retried
    (network timeout, transport error) — replaying the same key with the
    same arguments returns the original task instead of creating a second
    one; the same key with different arguments fails with
    `idempotency_key_payload_mismatch` (DEC-0027)."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(project_id, "project_id")
        if isinstance(parsed, dict):
            return parsed
        brief = {
            "objective": objective,
            "acceptance_criteria": acceptance_criteria,
            "files": files,
            "source_references": source_references,
            "out_of_scope": out_of_scope,
        }
        task_in = TaskCreate.model_validate(
            {"project_id": parsed, "title": title, "description": description, **brief}
        )
        # Ahead of `run_idempotent_dict`'s replay short-circuit — see
        # `routers/tasks.py::create_task` for why (DEC-0036).
        tasks_service.authorize_create(principal, parsed)
        await ensure_optional_project_in_studio(session, principal, parsed, "write")

        async def _create() -> dict[str, Any]:
            task = await tasks_service.create_task(session, principal, task_in)
            return _task_response(task, verbose=True)

        request_hash = idempotency_service.hash_request(
            json.dumps(
                {
                    "project_id": project_id,
                    "title": title,
                    "description": description,
                    **{name: value for name, value in brief.items() if value is not None},
                },
                sort_keys=True,
            ).encode()
        )
        return await idempotency_service.run_idempotent_dict(
            session,
            idempotency_key,
            "MCP studio_create_task",
            request_hash,
            _create,
            studio_id=principal.studio_id,
        )

    return await run_tool(ctx, _handler)


async def studio_update_task(
    task_id: str,
    expected_version: int,
    ctx: Context,
    title: str | None = None,
    description: str | None = None,
    status: str | None = None,
    verbose: bool = True,
    objective: str | None = None,
    acceptance_criteria: list[str] | None = None,
    files: list[str] | None = None,
    source_references: list[str] | None = None,
    out_of_scope: str | None = None,
) -> dict[str, Any]:
    """Update a task's title/description/status or its brief (`objective`,
    `acceptance_criteria`, `files`, `source_references`, `out_of_scope`: an
    omitted field is unchanged, `""` or `[]` clears it, a list replaces the
    whole list). `expected_version` must match
    the task's current `version` (optimistic concurrency) — a mismatch returns
    `version_conflict` with the real server version, never a silent overwrite.
    `status="abandoned"` closes the task without delivery (refused from
    `completed` with `invalid_transition`) and clears its claim.
    Pass `verbose=false` for the compact workflow response."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        parsed = parse_uuid(task_id, "task_id")
        if isinstance(parsed, dict):
            return parsed
        task = await tasks_service.get_task(session, parsed)
        if task is None:
            return {"error_code": "not_found", "message": f"task {task_id} not found"}
        try:
            parsed_status = TaskStatus(status) if status is not None else None
        except ValueError:
            return {"error_code": "invalid_argument", "message": f"unknown status: {status!r}"}
        task_in = TaskUpdate(
            title=title,
            description=description,
            status=parsed_status,
            objective=objective,
            acceptance_criteria=acceptance_criteria,
            files=files,
            source_references=source_references,
            out_of_scope=out_of_scope,
        )
        task = await tasks_service.update_task(session, principal, task, task_in, expected_version)
        return _task_response(task, verbose=verbose)

    return await run_tool(ctx, _handler)


async def studio_link_tasks(
    task_id: str,
    to_task_id: str,
    ctx: Context,
    kind: str = "follows",
    remove: bool = False,
    agent_id: str | None = None,
) -> dict[str, Any]:
    """Create (or with `remove=true` delete) an optional, never blocking link
    between two tasks of one project. `follows`: `task_id` is a suggested
    follow-up of `to_task_id`; `related`: undirected. Idempotent both ways.
    To remove, repeat the link's `kind`, and for `follows` pass the follow-up
    as `task_id` (the reverse direction answers `removed: false`)."""

    async def _handler(session: AsyncSession, principal: Principal) -> dict[str, Any]:
        source = parse_uuid(task_id, "task_id")
        if isinstance(source, dict):
            return source
        target = parse_uuid(to_task_id, "to_task_id")
        if isinstance(target, dict):
            return target
        agent: uuid.UUID | None = None
        if agent_id is not None:
            parsed = parse_uuid(agent_id, "agent_id")
            if isinstance(parsed, dict):
                return parsed
            agent = parsed
        try:
            link_kind = TaskLinkKind(kind)
        except ValueError:
            return {"error_code": "invalid_argument", "message": f"unknown kind: {kind!r}"}
        if remove:
            removed = await task_links_service.delete_link(
                session, principal, source, target, link_kind, agent
            )
            return {"removed": removed}
        link_in = TaskLinkCreate(
            to_task_id=target, kind=link_kind, provenance=WriteProvenance(agent_id=agent)
        )
        link, created = await task_links_service.create_link(session, principal, source, link_in)
        view = task_links_service.link_view(link)
        return {
            "created": created,
            "link": view.model_dump(mode="json", exclude={"provenance"}),
        }

    return await run_tool(ctx, _handler)
