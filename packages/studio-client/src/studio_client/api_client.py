from __future__ import annotations

import copy
import ssl
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from functools import cache
from importlib.metadata import PackageNotFoundError, version
from types import TracebackType
from typing import Any, cast
from uuid import UUID

import httpx
from studio_contracts.agent_identity import AgentIdentityRequest, AgentIdentityResult
from studio_contracts.ai_work import AIWorkLog
from studio_contracts.auth import (
    Agent,
    AgentCreate,
    AgentEnsureResult,
    HeartbeatRequest,
    HeartbeatResponse,
    LibrarySyncReport,
    Machine,
    MachineCapabilities,
    MachineCreate,
    MachineCreated,
    MachineWorkstationUpdate,
)
from studio_contracts.builds import (
    Build,
    BuildStatus,
    ProducerJob,
    ProducerJobRequest,
)
from studio_contracts.claims import ResourceClaim, ResourceClaimCreate
from studio_contracts.decisions import Decision
from studio_contracts.discovery import DiscoveryIntent, ProductDiscovery
from studio_contracts.events import EventCreate, EventEnvelope
from studio_contracts.handoff import HandoffRequest, HandoffResult
from studio_contracts.improvements import (
    Improvement,
    ImprovementCreate,
    ImprovementExecution,
    ImprovementMeasure,
    ImprovementState,
    ImprovementSummary,
    TaskProfile,
)
from studio_contracts.library import (
    DependencyUpdates,
    LibraryActivate,
    LibraryDeprecate,
    LibraryProjectLock,
    LibraryResource,
    LibraryResourceCreate,
    LibraryVersion,
    LibraryVersionBatchGet,
    LibraryVersionBatchResult,
    LibraryVersionCreate,
    LibraryVersionRef,
)
from studio_contracts.project_state import ProjectState
from studio_contracts.projects import Project, ResolveRepositoryRequest, ResolveRepositoryResponse
from studio_contracts.resolution import AgentResolutionRequest, ResolvedAgentDefinition
from studio_contracts.review_queue import ReviewQueue
from studio_contracts.sessions import WorkSession, WorkSessionCreate
from studio_contracts.task_launch import TaskLaunch, TaskLaunchCredential, TaskLaunchPull
from studio_contracts.tasks import Task, TaskCreate, TaskUpdate
from studio_contracts.timeline import Timeline
from studio_contracts.transfers import (
    DownloadUrlResponse,
    Transfer,
    TransferCreate,
    UploadCompleteRequest,
    UploadInitiateResponse,
    UploadPartsRefreshRequest,
    UploadPartsRefreshResponse,
)
from studio_contracts.usage import UsagePriceList
from studio_contracts.version import FEATURE_TASK_BRIEF, FEATURES_HEADER, VersionInfo
from studio_contracts.work_profile_pack import WorkProfilePackPreview, WorkProfilePackRequest

from studio_client.config import ClientConfig
from studio_client.errors import (
    NotFoundError,
    RateLimitError,
    StudioApiError,
    TransportError,
    error_from_response,
)
from studio_client.retry import RetryPolicy, is_retryable, sleep
from studio_client.tokens import KeyringTokenStore, TokenStore, origin_of, resolve_token

CLIENT_FAMILY = "daemon"

try:
    CLIENT_VERSION: str = version("studio-client")
except PackageNotFoundError:  # pragma: no cover - src layouts without metadata
    CLIENT_VERSION = "0.1.0"


_REFUSED_FIELD_SECONDS = 3600.0
"""Before a field an older server refused is offered again: it may be updated."""


@cache
def _tls_context() -> ssl.SSLContext:
    """One per process: loading the root certificates costs about 0.3 s and the
    daemon opens a client per project. New roots are picked up on restart."""
    return httpx.create_ssl_context()


class StudioApiClient:
    """Bloc B's only sanctioned way to talk to the API (DEC-0024): carries
    the machine Bearer token, propagates a caller-supplied `Idempotency-Key`
    or `event_id` (never generates one itself), retries only what is safe
    to retry, and never proxies file bytes itself — for transfers it only
    hands out metadata and presigned URLs; `TransferClient` (sous-etape 6.7,
    `docs/ROADMAP_STEP6_BREAKDOWN.md`) talks to MinIO/S3 directly with them."""

    def __init__(
        self,
        config: ClientConfig,
        token_store: TokenStore | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._config = config
        self._origin = origin_of(config.api_base_url)
        self._token_store = token_store or KeyringTokenStore()
        self._retry_policy = RetryPolicy(
            config.max_attempts, config.backoff_initial, config.backoff_max
        )
        self._library_sync_refused_until = 0.0
        self._client = httpx.AsyncClient(
            base_url=config.api_base_url,
            timeout=httpx.Timeout(config.read_timeout, connect=config.connect_timeout),
            verify=_tls_context() if config.verify_tls else False,
            transport=transport,
        )
        # Server advisory (C1): the newest build the server still recommends
        # upgrading to, refreshed from every `/api/v1` response. Never blocks:
        # the mandatory case (build below the minimum) is the 426 error instead.
        self.latest_version: str | None = None
        self._studio_id: UUID | None = None

    def for_studio(self, studio_id: UUID) -> StudioApiClient:
        """The same connection, every request naming this studio: without it the
        server answers for the preferred studio of the machine."""
        named = copy.copy(self)
        named._studio_id = studio_id
        return named

    @property
    def update_recommended(self) -> bool:
        """True once the server flagged this build inside its grace window."""
        return self.latest_version is not None

    async def __aenter__(self) -> StudioApiClient:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._client.aclose()

    def _auth_header(self) -> dict[str, str]:
        token = resolve_token(self._origin, stores=[self._token_store])
        return {"Authorization": f"Bearer {token}"}

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
        authenticated: bool = True,
        idempotent: bool = False,
    ) -> httpx.Response:
        """`idempotent=True` asserts the caller already made this exact call
        safe to repeat — a stable `Idempotency-Key` in `extra_headers`, or a
        stable `event_id` embedded in `json`. Without it, a POST/PATCH/DELETE
        is never retried: a silent retry would risk creating a duplicate."""
        headers = dict(extra_headers or {})
        headers.setdefault("X-Studio-Client", CLIENT_FAMILY)
        headers.setdefault("X-Studio-Client-Version", CLIENT_VERSION)
        headers.setdefault(FEATURES_HEADER, FEATURE_TASK_BRIEF)
        if self._studio_id is not None:
            headers.setdefault("X-Studio-Id", str(self._studio_id))
        if authenticated:
            headers.update(self._auth_header())
        can_retry = idempotent or method.upper() in {"GET", "HEAD"}

        attempt = 1
        while True:
            error: StudioApiError
            retry_after = 0
            try:
                response = await self._client.request(
                    method, path, json=json, params=params, headers=headers
                )
            except httpx.TimeoutException:
                error = TransportError(f"timeout calling {method} {path}")
            except httpx.TransportError:
                error = TransportError(f"transport error calling {method} {path}")
            else:
                if response.status_code < 400:
                    self._note_update_advisory(response)
                    return response
                error = error_from_response(response)
                if response.status_code == 429:
                    value = response.headers.get("retry-after", "").strip()
                    if value.isascii() and value.isdecimal() and len(value) <= 10:
                        retry_after = int(value)
                        if isinstance(error, RateLimitError):
                            error.retry_after = retry_after

            if (
                not can_retry
                or attempt >= self._retry_policy.max_attempts
                or not is_retryable(error)
            ):
                raise error
            if retry_after > self._retry_policy.backoff_max:
                raise error
            await sleep(max(retry_after, self._retry_policy.delay_for(attempt)))
            attempt += 1

    def _note_update_advisory(self, response: httpx.Response) -> None:
        if response.headers.get("x-studio-client-update") == "recommended":
            self.latest_version = response.headers.get("x-studio-client-latest") or "unknown"

    async def healthz(self) -> dict[str, str]:
        response = await self._request("GET", "/healthz", authenticated=False)
        return cast(dict[str, str], response.json())

    async def server_version(self) -> VersionInfo:
        """Unauthenticated compatibility probe (C1) — the API contract version,
        the server build and, per client family, the oldest served and the
        newest known build. Safe to call before any credential exists."""
        response = await self._request("GET", "/version", authenticated=False)
        return VersionInfo.model_validate(response.json())

    async def list_studio_ids(self) -> list[UUID]:
        response = await self._request("GET", "/api/v1/studios")
        return [UUID(item["id"]) for item in response.json()]

    async def list_projects(self, *, studio_id: UUID | None = None) -> list[Project]:
        """`studio_id` names the studio explicitly; without it the server
        uses the machine's preferred one."""
        headers = None if studio_id is None else {"X-Studio-Id": str(studio_id)}
        response = await self._request("GET", "/api/v1/projects", extra_headers=headers)
        return [Project.model_validate(item) for item in response.json()]

    async def resolve_repository(self, remotes: Sequence[str]) -> ResolveRepositoryResponse:
        """The project whose linked repository matches one of `remotes`, for
        the active machine's membership. Read-only, so a transport retry is
        safe even though the verb is POST."""
        payload = ResolveRepositoryRequest(remotes=list(remotes))
        response = await self._request(
            "POST",
            "/api/v1/projects/resolve-repository",
            json=payload.model_dump(),
            idempotent=True,
        )
        return ResolveRepositoryResponse.model_validate(response.json())

    async def get_project_state(self, project_id: UUID) -> ProjectState:
        response = await self._request("GET", f"/api/v1/projects/{project_id}/state")
        return ProjectState.model_validate(response.json())

    async def get_own_machine(self) -> Machine:
        response = await self._request("GET", "/api/v1/machines/me")
        return Machine.model_validate(response.json())

    async def create_machine(self, machine_in: MachineCreate) -> MachineCreated:
        """Never retried: a replay would mint a second credential. The returned
        credential is shown once; the caller hands it to its single destination."""
        response = await self._request(
            "POST", "/api/v1/machines", json=machine_in.model_dump(mode="json")
        )
        return MachineCreated.model_validate(response.json())

    async def list_machines(self) -> list[Machine]:
        response = await self._request("GET", "/api/v1/machines")
        return [Machine.model_validate(item) for item in response.json()]

    async def adopt_machine(self, machine_id: UUID) -> MachineCreated:
        """Never retried: each call rotates the credential (DEC-0190)."""
        response = await self._request("POST", f"/api/v1/machines/{machine_id}/adopt")
        return MachineCreated.model_validate(response.json())

    async def set_machine_workstation(
        self, machine_id: UUID, workstation_id: UUID | None, version: int
    ) -> Machine:
        response = await self._request(
            "PUT",
            f"/api/v1/machines/{machine_id}/workstation",
            json=MachineWorkstationUpdate(workstation_id=workstation_id).model_dump(mode="json"),
            extra_headers={"If-Match-Version": str(version)},
            idempotent=True,
        )
        return Machine.model_validate(response.json())

    async def revoke_machine(self, machine_id: UUID) -> Machine:
        response = await self._request(
            "POST", f"/api/v1/machines/{machine_id}/revoke", idempotent=True
        )
        return Machine.model_validate(response.json())

    async def list_agents(self) -> list[Agent]:
        response = await self._request(
            "GET", "/api/v1/agents", params={"include_identity_owner": True}
        )
        return [Agent.model_validate(item) for item in response.json()]

    async def discover_capabilities(
        self, *, intent: DiscoveryIntent = "overview", key: str | None = None, limit: int = 6
    ) -> ProductDiscovery:
        response = await self._request(
            "GET",
            "/api/v1/capabilities",
            params={
                "intent": intent,
                "limit": limit,
                **({"key": key} if key is not None else {}),
            },
        )
        return ProductDiscovery.model_validate(response.json())

    async def resolve_agent_identity(self, request: AgentIdentityRequest) -> AgentIdentityResult:
        response = await self._request(
            "POST",
            "/api/v1/agents/resolve-identity",
            json=request.model_dump(mode="json"),
            idempotent=True,
        )
        return AgentIdentityResult.model_validate(response.json())

    async def register_agent(self, agent_in: AgentCreate, *, idempotency_key: str) -> Agent:
        response = await self._request(
            "POST",
            "/api/v1/agents",
            json=agent_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return Agent.model_validate(response.json())

    async def ensure_agent(self, agent_in: AgentCreate) -> tuple[Agent, bool]:
        """Return `(agent, created)` through `POST /agents/ensure` (AIB-I):
        the server finds this machine's agent for `stable_key` or registers
        it (CC-1/DEC-0045 — public registration, no authority conferred;
        DEC-0053 metadata echoed verbatim). Server-side and race-safe, unlike
        the former list-and-match on `(harness, display_name)`: a retried
        session-start hook never registers a duplicate, and same key +
        different metadata fails explicitly with
        `idempotency_key_payload_mismatch`."""
        response = await self._request(
            "POST",
            "/api/v1/agents/ensure",
            json=agent_in.model_dump(mode="json"),
            idempotent=agent_in.stable_key is not None,
        )
        result = AgentEnsureResult.model_validate(response.json())
        return result.agent, result.created

    async def send_heartbeat(
        self,
        machine_id: UUID,
        agent_id: UUID | None = None,
        capabilities: MachineCapabilities | None = None,
        library_sync: LibrarySyncReport | None = None,
    ) -> HeartbeatResponse:
        payload = HeartbeatRequest(
            machine_id=machine_id,
            agent_id=agent_id,
            client_timestamp=datetime.now(UTC),
            capabilities=capabilities,
            library_sync=library_sync,
        )

        async def send(exclude: set[str] | None) -> httpx.Response:
            return await self._request(
                "POST",
                "/api/v1/heartbeats",
                json=payload.model_dump(mode="json", exclude=exclude),
                idempotent=True,
            )

        # An older server refuses a field it does not know: absent, not null.
        without = {"library_sync"}
        if library_sync is None or time.monotonic() < self._library_sync_refused_until:
            response = await send(without)
        else:
            try:
                response = await send(None)
            except StudioApiError as error:
                if error.status_code != 422:
                    raise
                response = await send(without)  # a lost heartbeat would read as offline
                self._library_sync_refused_until = time.monotonic() + _REFUSED_FIELD_SECONDS
        return HeartbeatResponse.model_validate(response.json())

    async def pull_pending_launches(self, machine_id: UUID) -> list[TaskLaunch]:
        """Non-terminal launches targeting `machine_id`, oldest first. Read
        only: a pull never changes a launch."""
        response = await self._request(
            "GET", f"/api/v1/machines/{machine_id}/task-launches/pending"
        )
        return TaskLaunchPull.model_validate(response.json()).items

    async def get_task_launch(self, launch_id: UUID) -> TaskLaunch:
        """One launch by id, whatever its status. The pending pull only returns
        non-terminal launches, so this is how a running machine observes a
        requester cancellation or a server expiry and stops the work."""
        response = await self._request("GET", f"/api/v1/task-launches/{launch_id}")
        return TaskLaunch.model_validate(response.json())

    async def issue_launch_credential(self, launch_id: UUID) -> TaskLaunchCredential:
        """Ephemeral credential for the harness a launch starts: bound to the
        launch's project and task, void when the launch ends. Needs this
        client's durable machine credential."""
        response = await self._request("POST", f"/api/v1/task-launches/{launch_id}/credential")
        return TaskLaunchCredential.model_validate(response.json())

    async def post_event(self, event: EventCreate) -> EventEnvelope:
        """Idempotent by construction: `event.event_id` is the replay key
        (`TECH/04_AUTH_SYNC_CONTRACT.md`), generated by the caller — never by
        this client (DEC-0024)."""
        response = await self._request(
            "POST",
            "/api/v1/events",
            json=event.model_dump(mode="json"),
            idempotent=True,
        )
        return EventEnvelope.model_validate(response.json())

    async def create_task(self, task_in: TaskCreate, *, idempotency_key: str) -> Task:
        response = await self._request(
            "POST",
            "/api/v1/tasks",
            json=task_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return Task.model_validate(response.json())

    async def list_tasks(
        self,
        *,
        project_id: UUID | None = None,
        limit: int = 100,
        offset: int = 0,
        status: list[str] | None = None,
        mine: bool = False,
    ) -> list[Task]:
        params: dict[str, Any] = {"limit": limit, "offset": offset}
        if project_id is not None:
            params["project_id"] = str(project_id)
        if status:
            params["status"] = [str(s) for s in status]
        if mine:
            params["mine"] = "true"
        response = await self._request("GET", "/api/v1/tasks", params=params)
        return [Task.model_validate(item) for item in response.json()]

    async def list_task_profiles(self, project_id: UUID, *, studio_id: UUID) -> list[TaskProfile]:
        """The 100 completed tasks updated last, in the studio named."""
        response = await self._request(
            "GET",
            "/api/v1/tasks/profiles",
            params={"project_id": str(project_id)},
            extra_headers={"X-Studio-Id": str(studio_id)},
        )
        return [TaskProfile.model_validate(item) for item in response.json()]

    async def list_improvements(
        self, state: ImprovementState | None = None, *, with_reverts: bool = False
    ) -> list[ImprovementSummary]:
        """The newest ones the caller may read, and those to undo `with_reverts`."""
        # shortcut: one page, to follow once a studio has more than 100 recent suggestions
        params: dict[str, Any] = {"limit": 100}
        if state is not None:
            params["state"] = state.value
        if with_reverts:  # ignored by an older server, which has none
            params["with_reverts"] = True
        response = await self._request("GET", "/api/v1/improvements", params=params)
        return [ImprovementSummary.model_validate(item) for item in response.json()["items"]]

    async def get_improvement(self, improvement_id: UUID) -> Improvement:
        response = await self._request("GET", f"/api/v1/improvements/{improvement_id}")
        return Improvement.model_validate(response.json())

    async def execute_improvement(
        self, improvement_id: UUID, execution: ImprovementExecution
    ) -> Improvement:
        """Never retried by itself: `expected_version` guards a second call."""
        response = await self._request(
            "POST",
            f"/api/v1/improvements/{improvement_id}/execution",
            json=execution.model_dump(mode="json"),
        )
        return Improvement.model_validate(response.json())

    async def measure_improvement(
        self, improvement_id: UUID, measure: ImprovementMeasure
    ) -> Improvement:
        """Never retried by itself: `expected_version` guards a second call."""
        response = await self._request(
            "POST",
            f"/api/v1/improvements/{improvement_id}/measure",
            json=measure.model_dump(mode="json"),
        )
        return Improvement.model_validate(response.json())

    async def deposit_improvement(self, suggestion: ImprovementCreate) -> Improvement:
        """Safe to repeat: the same change for the same cause completes the open one."""
        response = await self._request(
            "POST",
            "/api/v1/improvements",
            json=suggestion.model_dump(mode="json"),
            idempotent=True,
        )
        return Improvement.model_validate(response.json())

    async def get_task(self, task_id: UUID) -> Task:
        response = await self._request("GET", f"/api/v1/tasks/{task_id}")
        return Task.model_validate(response.json())

    async def update_task(
        self, task_id: UUID, task_in: TaskUpdate, *, if_match_version: int
    ) -> Task:
        """No `Idempotency-Key` support server-side (`TECH/02_API_CONTRACT.md`
        lists only creation endpoints) — never retried automatically."""
        response = await self._request(
            "PATCH",
            f"/api/v1/tasks/{task_id}",
            json=task_in.model_dump(mode="json", exclude_unset=True),
            extra_headers={"If-Match-Version": str(if_match_version)},
        )
        return Task.model_validate(response.json())

    async def claim_task(self, task_id: UUID, *, idempotency_key: str | None = None) -> Task:
        """Claim a task. Safe to retry: claiming a task this machine already
        holds is a server-side no-op, so a transport retry never produces a
        second claim. Pass `idempotency_key` to also replay the exact
        original response across processes."""
        extra_headers = (
            {"Idempotency-Key": idempotency_key} if idempotency_key is not None else None
        )
        response = await self._request(
            "POST",
            f"/api/v1/tasks/{task_id}/claim",
            extra_headers=extra_headers,
            idempotent=True,
        )
        return Task.model_validate(response.json())

    async def release_task(self, task_id: UUID, *, if_match_version: int | None = None) -> Task:
        extra_headers = (
            {"If-Match-Version": str(if_match_version)} if if_match_version is not None else None
        )
        response = await self._request(
            "POST", f"/api/v1/tasks/{task_id}/release", extra_headers=extra_headers
        )
        return Task.model_validate(response.json())

    async def list_sessions(self, *, task_id: UUID | None = None) -> list[WorkSession]:
        params: dict[str, Any] = {}
        if task_id is not None:
            params["task_id"] = str(task_id)
        response = await self._request("GET", "/api/v1/sessions", params=params)
        return [WorkSession.model_validate(item) for item in response.json()]

    async def start_session(
        self, session_in: WorkSessionCreate, *, idempotency_key: str
    ) -> WorkSession:
        response = await self._request(
            "POST",
            "/api/v1/sessions",
            json=session_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return WorkSession.model_validate(response.json())

    async def end_session(self, session_id: UUID) -> WorkSession:
        response = await self._request("PATCH", f"/api/v1/sessions/{session_id}/end")
        return WorkSession.model_validate(response.json())

    async def list_claims(self, *, project_id: UUID | None = None) -> list[ResourceClaim]:
        params: dict[str, Any] = {}
        if project_id is not None:
            params["project_id"] = str(project_id)
        response = await self._request("GET", "/api/v1/claims", params=params)
        return [ResourceClaim.model_validate(item) for item in response.json()]

    async def create_claim(
        self, claim_in: ResourceClaimCreate, *, idempotency_key: str
    ) -> ResourceClaim:
        response = await self._request(
            "POST",
            "/api/v1/claims",
            json=claim_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return ResourceClaim.model_validate(response.json())

    async def renew_claim(self, claim_id: UUID) -> ResourceClaim:
        response = await self._request("POST", f"/api/v1/claims/{claim_id}/renew")
        return ResourceClaim.model_validate(response.json())

    async def release_claim(self, claim_id: UUID) -> None:
        """`DELETE /claims/{id}` returns 204 with no body — never retried
        automatically, same rationale as `update_task`/`claim_task`."""
        await self._request("DELETE", f"/api/v1/claims/{claim_id}")

    async def list_ai_work(
        self, *, project_id: UUID | None = None, task_id: UUID | None = None
    ) -> list[AIWorkLog]:
        params: dict[str, Any] = {}
        if project_id is not None:
            params["project_id"] = str(project_id)
        if task_id is not None:
            params["task_id"] = str(task_id)
        response = await self._request("GET", "/api/v1/ai-work", params=params)
        return [AIWorkLog.model_validate(item) for item in response.json()]

    async def list_decisions(self, *, project_id: UUID | None = None) -> list[Decision]:
        params: dict[str, Any] = {}
        if project_id is not None:
            params["project_id"] = str(project_id)
        response = await self._request("GET", "/api/v1/decisions", params=params)
        return [Decision.model_validate(item) for item in response.json()]

    async def get_effective_price_list(self, project_id: UUID) -> UsagePriceList | None:
        """Price list in force for the project (DEC-0362); None when none is
        published yet, so the caller keeps its local default."""
        try:
            response = await self._request(
                "GET",
                "/api/v1/usage/price-lists/effective",
                params={"project_id": str(project_id)},
            )
        except NotFoundError:
            return None
        return UsagePriceList.model_validate(response.json())

    async def list_events(
        self,
        *,
        project_id: UUID | None = None,
        task_id: UUID | None = None,
        since: datetime | None = None,
        limit: int = 100,
        include_global: bool = False,
    ) -> list[EventEnvelope]:
        params: dict[str, Any] = {"limit": limit}
        if project_id is not None:
            params["project"] = str(project_id)
        if task_id is not None:
            params["task"] = str(task_id)
        if since is not None:
            params["since"] = since.isoformat()
        if include_global:
            params["include_global"] = "true"
        response = await self._request("GET", "/api/v1/events", params=params)
        return [EventEnvelope.model_validate(item) for item in response.json()]

    async def get_review_queue(
        self, *, project_id: UUID | None = None, conflict_window_hours: int | None = None
    ) -> ReviewQueue:
        params: dict[str, Any] = {}
        if project_id is not None:
            params["project_id"] = str(project_id)
        if conflict_window_hours is not None:
            params["conflict_window_hours"] = conflict_window_hours
        response = await self._request("GET", "/api/v1/review-queue", params=params)
        return ReviewQueue.model_validate(response.json())

    async def list_builds(
        self,
        *,
        project_id: UUID | None = None,
        status: BuildStatus | None = None,
        limit: int = 100,
    ) -> list[Build]:
        params: dict[str, Any] = {"limit": limit}
        if project_id is not None:
            params["project_id"] = str(project_id)
        if status is not None:
            params["status"] = status.value
        response = await self._request("GET", "/api/v1/builds", params=params)
        return [Build.model_validate(item) for item in response.json()]

    async def get_build(self, build_id: UUID) -> Build:
        response = await self._request("GET", f"/api/v1/builds/{build_id}")
        return Build.model_validate(response.json())

    async def request_producer_job(
        self, job_in: ProducerJobRequest, *, idempotency_key: str
    ) -> ProducerJob:
        response = await self._request(
            "POST",
            "/api/v1/producer-jobs",
            json=job_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return ProducerJob.model_validate(response.json())

    async def get_timeline(
        self,
        project_id: UUID,
        *,
        since: datetime | None = None,
        limit: int | None = None,
    ) -> Timeline:
        params: dict[str, Any] = {"project_id": str(project_id)}
        if since is not None:
            params["since"] = since.isoformat()
        if limit is not None:
            params["limit"] = limit
        response = await self._request("GET", "/api/v1/timeline", params=params)
        return Timeline.model_validate(response.json())

    async def create_transfer(
        self, transfer_in: TransferCreate, *, idempotency_key: str
    ) -> Transfer:
        response = await self._request(
            "POST",
            "/api/v1/transfers",
            json=transfer_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return Transfer.model_validate(response.json())

    async def get_transfer(self, transfer_id: UUID) -> Transfer:
        response = await self._request("GET", f"/api/v1/transfers/{transfer_id}")
        return Transfer.model_validate(response.json())

    async def initiate_upload(
        self, transfer_id: UUID, *, content_md5: str | None = None
    ) -> UploadInitiateResponse:
        """Safe to call more than once for the same transfer (re-presigns
        rather than duplicating anything server-side, `transfers.py`
        `initiate_upload`) — marked idempotent so a transient failure can be
        retried. A repeat call still creates a brand-new multipart
        `upload_id` when the transfer is large; `TransferClient` only calls
        this once per upload and resumes against cached part URLs instead
        (sous-etape 6.7)."""
        response = await self._request(
            "POST",
            f"/api/v1/transfers/{transfer_id}/upload/initiate",
            json={"content_md5": content_md5},
            idempotent=True,
        )
        return UploadInitiateResponse.model_validate(response.json())

    async def refresh_upload_parts(
        self,
        transfer_id: UUID,
        *,
        upload_id: str,
        part_size_bytes: int | None = None,
        part_numbers: list[int] | None = None,
    ) -> UploadPartsRefreshResponse:
        """Re-presigns the still-missing parts of `upload_id` (DEC-0037) —
        pure presign, safe to retry, marked idempotent."""
        payload = UploadPartsRefreshRequest(
            upload_id=upload_id, part_size_bytes=part_size_bytes, part_numbers=part_numbers
        )
        response = await self._request(
            "POST",
            f"/api/v1/transfers/{transfer_id}/upload/refresh-parts",
            json=payload.model_dump(mode="json"),
            idempotent=True,
        )
        return UploadPartsRefreshResponse.model_validate(response.json())

    async def complete_upload(
        self,
        transfer_id: UUID,
        *,
        size_bytes: int,
        sha256: str,
        upload_id: str | None = None,
        parts: dict[int, str] | None = None,
    ) -> Transfer:
        payload = UploadCompleteRequest(
            size_bytes=size_bytes, sha256=sha256, upload_id=upload_id, parts=parts
        )
        response = await self._request(
            "POST",
            f"/api/v1/transfers/{transfer_id}/upload/complete",
            json=payload.model_dump(mode="json"),
        )
        return Transfer.model_validate(response.json())

    async def get_download_url(self, transfer_id: UUID) -> DownloadUrlResponse:
        response = await self._request("POST", f"/api/v1/transfers/{transfer_id}/download-url")
        return DownloadUrlResponse.model_validate(response.json())

    async def acknowledge_download(self, transfer_id: UUID) -> Transfer:
        """Record receipt of a transfer after its bytes were downloaded and
        hash-verified (`POST /api/v1/transfers/{id}/downloaded`). Inherently
        idempotent server-side: replaying an acknowledged transfer returns it
        unchanged with its original `downloaded_at` — marked retryable so a
        transient failure can be retried, and queued in the outbox by
        `TransferClient` when the network itself is down."""
        response = await self._request(
            "POST",
            f"/api/v1/transfers/{transfer_id}/downloaded",
            idempotent=True,
        )
        return Transfer.model_validate(response.json())

    async def delete_transfer(self, transfer_id: UUID) -> None:
        await self._request("DELETE", f"/api/v1/transfers/{transfer_id}")

    async def list_library_resources(
        self,
        *,
        kind: str | None = None,
        scope: str | None = None,
        project_id: UUID | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[LibraryResource]:
        """Read-only Library listing over the P7 HTTP surface
        (`GET /api/v1/library`, DEC-0071). Pure GET: safe to retry, never
        mutates, never resolves shadowing — the caller selects the effective
        definition from the visible rows (P9/DEC-0073)."""
        params: dict[str, Any] = {"limit": limit, "offset": offset}
        if kind is not None:
            params["kind"] = kind
        if scope is not None:
            params["scope"] = scope
        if project_id is not None:
            params["project_id"] = str(project_id)
        response = await self._request("GET", "/api/v1/library", params=params)
        return [LibraryResource.model_validate(item) for item in response.json()]

    async def get_library_resource(self, resource_id: UUID) -> LibraryResource:
        response = await self._request("GET", f"/api/v1/library/{resource_id}")
        return LibraryResource.model_validate(response.json())

    async def list_library_versions(self, resource_id: UUID) -> list[LibraryVersion]:
        response = await self._request("GET", f"/api/v1/library/{resource_id}/versions")
        return [LibraryVersion.model_validate(item) for item in response.json()]

    async def batch_library_versions(
        self, refs: list[tuple[UUID, int]]
    ) -> LibraryVersionBatchResult:
        body = LibraryVersionBatchGet(
            items=[LibraryVersionRef(resource_id=r, version=v) for r, v in refs]
        )
        response = await self._request(
            "POST",
            "/api/v1/library/versions/batch-get",
            json=body.model_dump(mode="json"),
            idempotent=True,
        )
        return LibraryVersionBatchResult.model_validate(response.json())

    async def handoff(self, request: HandoffRequest, *, idempotency_key: str) -> HandoffResult:
        payload = request.model_dump(mode="json")
        if request.completion is None:
            payload.pop("completion")
        response = await self._request(
            "POST",
            "/api/v1/handoff",
            json=payload,
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return HandoffResult.model_validate(response.json())

    async def preview_work_profile_pack(
        self, request: WorkProfilePackRequest
    ) -> WorkProfilePackPreview:
        response = await self._request(
            "POST", "/api/v1/resolutions/work-profile-pack", json=request.model_dump(mode="json")
        )
        return WorkProfilePackPreview.model_validate(response.json())

    async def preview_dependency_updates(
        self, resource_id: UUID, version: int, *, limit: int = 20, offset: int = 0
    ) -> DependencyUpdates:
        response = await self._request(
            "GET",
            f"/api/v1/library/{resource_id}/versions/{version}/dependency-updates",
            params={"limit": limit, "offset": offset},
        )
        return DependencyUpdates.model_validate(response.json())

    async def create_library_resource(
        self, resource_in: LibraryResourceCreate, *, idempotency_key: str
    ) -> LibraryResource:
        response = await self._request(
            "POST",
            "/api/v1/library",
            json=resource_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return LibraryResource.model_validate(response.json())

    async def create_library_version(
        self, resource_id: UUID, version_in: LibraryVersionCreate, *, idempotency_key: str
    ) -> LibraryVersion:
        response = await self._request(
            "POST",
            f"/api/v1/library/{resource_id}/versions",
            json=version_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return LibraryVersion.model_validate(response.json())

    async def activate_library_version(
        self, resource_id: UUID, activate_in: LibraryActivate, *, idempotency_key: str
    ) -> LibraryResource:
        response = await self._request(
            "POST",
            f"/api/v1/library/{resource_id}/activate",
            json=activate_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return LibraryResource.model_validate(response.json())

    async def deprecate_library_resource(
        self, resource_id: UUID, deprecate_in: LibraryDeprecate, *, idempotency_key: str
    ) -> LibraryResource:
        response = await self._request(
            "POST",
            f"/api/v1/library/{resource_id}/deprecate",
            json=deprecate_in.model_dump(mode="json"),
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
        return LibraryResource.model_validate(response.json())

    async def list_library_locks(
        self, *, project_id: UUID | None = None
    ) -> list[LibraryProjectLock]:
        params: dict[str, Any] = {}
        if project_id is not None:
            params["project_id"] = str(project_id)
        response = await self._request("GET", "/api/v1/library-locks", params=params)
        return [LibraryProjectLock.model_validate(item) for item in response.json()]

    async def resolve_agent(
        self, stable_key: str, *, project_id: UUID | None = None
    ) -> ResolvedAgentDefinition:
        """Resolves one `AgentDefinition` to its canonical
        `ResolvedAgentDefinition` over the P7 HTTP surface
        (`POST /api/v1/resolutions`, DEC-0071). Pure read: the route never
        persists anything, so the call is marked safe to retry. The result
        is harness-neutral — P10 adapters project it locally."""
        payload = AgentResolutionRequest(stable_key=stable_key, project_id=project_id)
        response = await self._request(
            "POST",
            "/api/v1/resolutions",
            json=payload.model_dump(mode="json"),
            idempotent=True,
        )
        return ResolvedAgentDefinition.model_validate(response.json())

    async def send_mutation(
        self, method: str, path: str, payload: dict[str, Any], *, idempotency_key: str
    ) -> httpx.Response:
        """Replays a generically-recorded outbox `pending_mutations` row
        (sous-etape 6.4, docs/ROADMAP_STEP6_BREAKDOWN.md) — same idempotent
        contract as `create_task`, but for a call whose method/path/payload
        only the outbox row itself knows."""
        return await self._request(
            method,
            path,
            json=payload,
            extra_headers={"Idempotency-Key": idempotency_key},
            idempotent=True,
        )
