from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query, Request, Response, status
from studio_contracts.improvements import TaskKindUpdate, TaskProfile
from studio_contracts.task_links import TaskLink, TaskLinkCreate, TaskLinkKind
from studio_contracts.tasks import Task, TaskCreate, TaskStatus, TaskUpdate

from studio_api.deps import CurrentPrincipal, DbSession, TaskView
from studio_api.openapi_meta import (
    IDEMPOTENCY_KEY_DESCRIPTION,
    IF_MATCH_VERSION_DESCRIPTION,
    RESP_401_UNAUTHORIZED,
    RESP_403_FORBIDDEN,
    RESP_404_NOT_FOUND,
    RESP_409_ALREADY_CLAIMED,
    RESP_409_IDEMPOTENCY,
    RESP_409_VERSION_CONFLICT,
)
from studio_api.services import idempotency as idempotency_service
from studio_api.services import task_links as task_links_service
from studio_api.services import task_profiles as task_profiles_service
from studio_api.services import tasks as tasks_service
from studio_api.services.authz import ensure_optional_project_in_studio

router = APIRouter(prefix="/api/v1/tasks", tags=["tasks"])


@router.get(
    "",
    response_model=list[Task],
    description=(
        "List tasks of the caller's accessible projects, optionally filtered "
        "by project. A `project_id` the caller cannot access (or that does "
        "not exist) answers `403 forbidden`. `status` (repeatable, OR) and "
        "`mine` (tasks claimed by a machine the caller's user owns) narrow "
        "the listing; `roadmap_id` keeps tasks linked to a step of that roadmap "
        "and `linked` (true/false) tasks linked or not to any roadmap step; "
        "`claimed` (true/false) keeps tasks "
        "claimed or not by any machine or agent. "
        "All filters are optional and additive; each task carries "
        "`roadmap_refs`."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN},
)
async def list_tasks(
    session: DbSession,
    principal: CurrentPrincipal,
    view_task: TaskView,
    project_id: UUID | None = Query(default=None),
    limit: int = Query(default=100, le=500),
    offset: int = Query(default=0),
    status_filter: list[TaskStatus] | None = Query(default=None, alias="status"),
    mine: bool = Query(default=False),
    roadmap_id: UUID | None = Query(default=None),
    linked: bool | None = Query(default=None),
    claimed: bool | None = Query(default=None),
) -> list[Task]:
    tasks = await tasks_service.list_tasks(
        session,
        principal,
        project_id=project_id,
        limit=limit,
        offset=offset,
        statuses=status_filter,
        mine=mine,
        roadmap_id=roadmap_id,
        linked=linked,
        claimed=claimed,
    )
    refs = await tasks_service.roadmap_refs(session, [t.id for t in tasks])
    return [view_task(t).model_copy(update={"roadmap_refs": refs.get(t.id, [])}) for t in tasks]


@router.get(
    "/profiles",
    response_model=list[TaskProfile],
    description=(
        "Kind, size and quality indicators of a project's completed tasks, most recently "
        "updated first. Costs are never part of it: see `/usage`."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN},
)
async def list_task_profiles(
    session: DbSession,
    principal: CurrentPrincipal,
    project_id: UUID = Query(),
    limit: int = Query(default=100, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
) -> list[TaskProfile]:
    return await task_profiles_service.list_profiles(session, principal, project_id, limit, offset)


@router.post(
    "",
    response_model=Task,
    status_code=status.HTTP_201_CREATED,
    description=(
        "Create a task. Requires a writer role. Accepts `Idempotency-Key` "
        "for safe retries: the same key with the identical body returns "
        "the original task instead of a duplicate."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN, **RESP_409_IDEMPOTENCY},
)
async def create_task(
    task_in: TaskCreate,
    request: Request,
    session: DbSession,
    principal: CurrentPrincipal,
    view_task: TaskView,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key", description=IDEMPOTENCY_KEY_DESCRIPTION
    ),
) -> Task:
    tasks_service.authorize_create(principal, task_in.project_id)
    await ensure_optional_project_in_studio(session, principal, task_in.project_id, "write")

    async def _create() -> Task:
        return view_task(await tasks_service.create_task(session, principal, task_in))

    return await idempotency_service.run_idempotent(
        session,
        request,
        idempotency_key,
        "POST /tasks",
        Task,
        _create,
        status.HTTP_201_CREATED,
        studio_id=principal.studio_id,
    )


@router.get(
    "/{task_id}",
    response_model=Task,
    description=(
        "Get one task by id. A task of a project the caller cannot access "
        "answers `403 forbidden` (resource `project`)."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN, **RESP_404_NOT_FOUND},
)
async def get_task(
    task_id: UUID, session: DbSession, principal: CurrentPrincipal, view_task: TaskView
) -> Task:
    task = await tasks_service.read_task(session, principal, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
    refs = await tasks_service.roadmap_refs(session, [task.id])
    return view_task(task).model_copy(update={"roadmap_refs": refs.get(task.id, [])})


@router.patch(
    "/{task_id}",
    response_model=Task,
    description=(
        "Update a task's title, description, brief or status. Requires a writer "
        "role and the current `If-Match-Version`; a stale version is "
        "rejected with the live server version instead of overwriting."
    ),
    responses={
        **RESP_401_UNAUTHORIZED,
        **RESP_403_FORBIDDEN,
        **RESP_404_NOT_FOUND,
        **RESP_409_VERSION_CONFLICT,
    },
)
async def update_task(
    task_id: UUID,
    task_in: TaskUpdate,
    session: DbSession,
    principal: CurrentPrincipal,
    view_task: TaskView,
    if_match_version: int = Header(
        alias="If-Match-Version", description=IF_MATCH_VERSION_DESCRIPTION
    ),
) -> Task:
    task = await tasks_service.get_task(session, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
    task = await tasks_service.update_task(session, principal, task, task_in, if_match_version)
    return view_task(task)


@router.post(
    "/{task_id}/claim",
    response_model=Task,
    description=(
        "Claim a task for the caller's machine (sets status to "
        "in_progress). Requires a writer role. Fails with "
        "`already_claimed` if another machine holds it. Re-claiming a task "
        "this machine already holds while it is still `in_progress` with the "
        "same agent is a no-op (no version bump, no duplicate event), so a "
        "replayed call is safe even without an `Idempotency-Key`. Accepts "
        "`Idempotency-Key` for safe retries: the same key returns the "
        "original claim instead of re-running it."
    ),
    responses={
        **RESP_401_UNAUTHORIZED,
        **RESP_403_FORBIDDEN,
        **RESP_404_NOT_FOUND,
        **RESP_409_ALREADY_CLAIMED,
        **RESP_409_IDEMPOTENCY,
    },
)
async def claim_task(
    task_id: UUID,
    request: Request,
    session: DbSession,
    principal: CurrentPrincipal,
    view_task: TaskView,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key", description=IDEMPOTENCY_KEY_DESCRIPTION
    ),
) -> Task:
    task = await tasks_service.get_task(session, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
    # Ahead of the idempotency replay short-circuit (DEC-0036).
    tasks_service.authorize_claim(principal, task)
    await ensure_optional_project_in_studio(session, principal, task.project_id, "write")

    async def _claim() -> Task:
        return view_task(
            await tasks_service.claim_task(
                session, principal, task, principal.machine.id, agent_id=None
            )
        )

    return await idempotency_service.run_idempotent(
        session,
        request,
        idempotency_key,
        f"POST /tasks/{task_id}/claim",
        Task,
        _claim,
        status.HTTP_200_OK,
        studio_id=principal.studio_id,
    )


@router.post(
    "/{task_id}/release",
    response_model=Task,
    description=(
        "Release a task's claim. Only the machine holding the claim (or a "
        "privileged role) may release it; anyone else receives `403 "
        "forbidden`. The `If-Match-Version` header is optional: when sent, a "
        "stale version is rejected with the live server version."
    ),
    responses={
        **RESP_401_UNAUTHORIZED,
        **RESP_403_FORBIDDEN,
        **RESP_404_NOT_FOUND,
        **RESP_409_VERSION_CONFLICT,
    },
)
async def release_task(
    task_id: UUID,
    session: DbSession,
    principal: CurrentPrincipal,
    view_task: TaskView,
    if_match_version: int | None = Header(
        default=None, alias="If-Match-Version", description=IF_MATCH_VERSION_DESCRIPTION
    ),
) -> Task:
    task = await tasks_service.get_task(session, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
    task = await tasks_service.release_task(session, principal, task, if_match_version)
    return view_task(task)


@router.get(
    "/{task_id}/profile",
    response_model=TaskProfile,
    description=(
        "Kind, size and quality indicators of one task, computed by fixed rules from its "
        "work logs, events and links. `unknown` and `null` mean not recorded, never zero."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN, **RESP_404_NOT_FOUND},
)
async def get_task_profile(
    task_id: UUID, session: DbSession, principal: CurrentPrincipal
) -> TaskProfile:
    task = await tasks_service.read_task(session, principal, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "task not found")
    return (await task_profiles_service.profiles(session, [task]))[0]


@router.put(
    "/{task_id}/kind",
    response_model=TaskProfile,
    description=(
        "Set the kind of a task by hand; `null` gives it back to the rules. Needs a person "
        "signed in to the dashboard: a machine token answers `403 "
        "task_kind_requires_user_session`. Idempotent."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN, **RESP_404_NOT_FOUND},
)
async def set_task_kind(
    task_id: UUID, kind_in: TaskKindUpdate, session: DbSession, principal: CurrentPrincipal
) -> TaskProfile:
    return await task_profiles_service.set_kind(session, principal, task_id, kind_in.kind)


@router.get(
    "/{task_id}/links",
    response_model=list[TaskLink],
    description="Optional links of one task, in both directions, oldest first.",
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN, **RESP_404_NOT_FOUND},
)
async def list_task_links(
    task_id: UUID, session: DbSession, principal: CurrentPrincipal
) -> list[TaskLink]:
    links = await task_links_service.list_links(session, principal, task_id)
    return [task_links_service.link_view(link) for link in links]


@router.post(
    "/{task_id}/links",
    response_model=TaskLink,
    status_code=status.HTTP_201_CREATED,
    description=(
        "Link the task to another task of the same project. A link never blocks "
        "work. `follows`: this task is a suggested follow-up of `to_task_id` "
        "(a cycle answers `409 dependency_cycle`); `related`: undirected. "
        "Naturally idempotent: replaying an existing link answers `200` with it. "
        "A task of another project answers `422 cross_project_link`, the task "
        "itself `422 self_link`."
    ),
    responses={
        200: {"model": TaskLink, "description": "The link already existed."},
        **RESP_401_UNAUTHORIZED,
        **RESP_403_FORBIDDEN,
        **RESP_404_NOT_FOUND,
        409: {"description": "`dependency_cycle` or `actor_not_owned`."},
    },
)
async def create_task_link(
    task_id: UUID,
    link_in: TaskLinkCreate,
    response: Response,
    session: DbSession,
    principal: CurrentPrincipal,
) -> TaskLink:
    link, created = await task_links_service.create_link(session, principal, task_id, link_in)
    if not created:
        response.status_code = status.HTTP_200_OK
    return task_links_service.link_view(link)


@router.delete(
    "/{task_id}/links/{other_task_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    description=(
        "Remove the `kind` link from this task to `other_task_id` (`related` "
        "matches either direction). Idempotent: removing an absent link also "
        "answers `204`."
    ),
    responses={**RESP_401_UNAUTHORIZED, **RESP_403_FORBIDDEN, **RESP_404_NOT_FOUND},
)
async def delete_task_link(
    task_id: UUID,
    other_task_id: UUID,
    session: DbSession,
    principal: CurrentPrincipal,
    kind: TaskLinkKind = Query(default=TaskLinkKind.FOLLOWS),
) -> None:
    await task_links_service.delete_link(session, principal, task_id, other_task_id, kind)
