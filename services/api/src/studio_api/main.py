from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from studio_api.middleware import setup_middleware
from studio_api.observability import configure_logging
from studio_api.routers import (
    accounts,
    admission,
    agents,
    ai_integration,
    ai_work,
    auth,
    billing,
    bootstrap_plan,
    break_glass,
    budgets,
    builds,
    claims,
    coordination,
    decisions,
    discovery,
    eligibility,
    events,
    github,
    handoff,
    health,
    heartbeats,
    improvements,
    infra,
    initialization,
    library,
    machines,
    metrics,
    mission,
    producer,
    projects,
    resolutions,
    review_queue,
    roadmaps,
    runtime_bindings,
    runtimes,
    sessions,
    start_work,
    studio_lifecycle,
    studios,
    sync,
    task_launches,
    tasks,
    timeline,
    transfers,
    usage,
    usage_price_lists,
    usage_subscriptions,
    users,
    vault,
    version,
)

logger = logging.getLogger(__name__)

APP_DESCRIPTION = (
    "Shared coordination API for Studio OS projects: tasks, resource "
    "claims, work sessions, decisions, AI work logs, events, and file "
    "transfer metadata. Every operation under `/api/v1` requires machine "
    "authentication (`Authorization: Bearer <machine-token>`, provisioned "
    "out of band) except `GET /healthz`, `GET /metrics`, `GET /version` and the human "
    "dashboard login `POST /auth/token` with its refresh-token routes "
    "`POST /auth/refresh` and `POST /auth/logout`. File bytes never flow through "
    "this API — transfers exchange metadata and short-lived signed URLs "
    "only, uploads and downloads go directly to object storage. Replayable "
    "creations accept `Idempotency-Key`; concurrent updates use "
    "`If-Match-Version`; permission refusals answer `403 forbidden` and "
    "are final."
)

OPENAPI_TAG_DESCRIPTIONS: dict[str, str] = {
    "health": "Liveness, metrics, version and dashboard login probes (unauthenticated).",
    "version": (
        "Compatibility probe: API contract version, server build, and per "
        "client family the oldest build still served with the newest known "
        "build (unauthenticated)."
    ),
    "projects": (
        "Project registry. Creating a project requires a privileged role; "
        "reading is open to any authenticated machine."
    ),
    "tasks": "Work items with optimistic-concurrency updates and machine claims.",
    "sessions": "Work sessions tying a machine to a task over a time span.",
    "claims": (
        "Soft locks on resource paths (files, folders). A claim warns "
        "other machines through a conflict event — it never blocks a "
        "write, a Git operation, or a transfer."
    ),
    "decisions": "Recorded project decisions with stable human-readable ids.",
    "vault": (
        "Two-scope knowledge vault (`studio` and `project`). Studio notes are "
        "transverse to every project; project notes follow project memberships. "
        "Notes are versioned, linkable and never deleted — archiving is a "
        "`status` write. Decisions get a stable `readable_id` from the shared "
        "DEC sequence."
    ),
    "library": (
        "Reusable AI definitions (rules, skills, agent definitions, model "
        "profiles, workflows) with immutable versions, explicit activation "
        "and project locks. User-scope rows are owner-or-admin only."
    ),
    "agents": (
        "Provenance identities attached to the caller's own authenticated "
        "machine. Registering an agent grants no permission and requires "
        "no prior knowledge: any writer may materialize its own identity "
        "here. Needed only to attribute AI work logs."
    ),
    "ai-work": (
        "AI work ledger. Entries reference an agent attached to the "
        "caller's own machine; foreign or unknown agents are rejected. "
        "Review transitions to approved/rejected require a privileged role."
    ),
    "usage": (
        "Measured usage ledger with per-metric coverage, source-event deduplication and "
        "versioned whole-block corrections. Writes belong to the authenticated machine."
    ),
    "infra": (
        "Internal infrastructure cost measurements (sizes and counts, never content). Admin only."
    ),
    "studios": (
        "Studios of the authenticated user and their plan entitlements. One module "
        "decides every limit; reads are never blocked by a limit."
    ),
    "budgets": (
        "Explicit per-project launch budget: alert-only by default, `enforce` only once "
        "approved by an admin. Admission reserves a fixed per-launch amount under a "
        "project lock; the guarantee is `admission_only`, never a spending ceiling."
    ),
    "review-queue": (
        "Aggregated view of AI work reviews, proposed decisions, and recent "
        "resource conflicts awaiting a human decision. Read-only; also "
        "serves as the notifications surface."
    ),
    "timeline": (
        "Day-grouped project activity derived from the event stream. "
        "Read-only, unfiltered history — see review-queue for what needs "
        "action."
    ),
    "github": (
        "GitHub ingress and wiring. The webhook endpoint is signed "
        "(X-Hub-Signature-256), never Bearer-authenticated; integrations "
        "and builds are read by any authenticated machine, written by "
        "privileged roles or the server itself."
    ),
    "builds": (
        "CI builds observed on wired GitHub repositories. Server-written "
        "(webhook, reconcile worker); read-only over HTTP."
    ),
    "producer": (
        "Studio Producer: bounded, deterministic analyses over a project's "
        "shared state. Synchronous in v1; never mutates tasks or claims."
    ),
    "heartbeats": (
        "Machine presence. Any authenticated machine — including read-only "
        "ones — may heartbeat; status is derived server-side."
    ),
    "events": (
        "Project activity feed. Every event carries a stable "
        "client-generated `event_id` (replay the same id, get the stored "
        "event, never a duplicate). Read history with `GET /events?since=` "
        "or subscribe live with `GET /events/stream` (Server-Sent Events, "
        "resumable). Identity fields are validated against the "
        "authenticated machine."
    ),
    "transfers": (
        "File transfer coordination: metadata and short-lived signed URLs "
        "only, never file bytes. The client uploads and downloads "
        "directly to object storage with the returned URLs."
    ),
    "machines": (
        "Machine provisioning: self-service for the caller's own User, "
        "`admin` for any User. The very first machine is created out of band."
    ),
    "users": "User provisioning (privileged role). The very first user is created out of band.",
    "runtime-bindings": (
        "Stored runtime choices (P4) for logical library keys. The router "
        "never recomputes precedence — it stores, reads and releases "
        "choices; selection happens in the services and the resolution "
        "engine. Session overrides are ephemeral and never stored here."
    ),
    "runtimes": (
        "Declared runtimes (P6 registry, generic — never provider-specific). "
        "Register, read, update under optimistic concurrency, and logically "
        "revoke. No secret is ever accepted or stored."
    ),
    "bootstrap-plan": (
        "Read-only aggregated bootstrap plan of a project (AIB-B): agents resolved "
        "through `resolve_full`, merged into deterministic, harness-agnostic "
        "artifacts with provenance, segment and content hash."
    ),
    "resolutions": (
        "Canonical full resolution of an `AgentDefinition` to its "
        "`ResolvedAgentDefinition` (P5 engine via `resolve_full`): "
        "effective definition, rules, skills, model profile, winning "
        "runtime, compatibility verdict and structured provenance. Pure "
        "read — no fallback, no persistence."
    ),
    "roadmaps": (
        "Project roadmaps (Roadmap -> Phase -> Step): a plan, never work status — "
        "Tasks stay the units of work and step state/progress are derived from "
        "linked Tasks. Lifecycle draft/proposed/active/completed/archived through "
        "one transitions endpoint, atomic reordering, dependencies (DAG), "
        "Step<->Task links, idempotent Task hydration with preview, and import/"
        "export of the neutral `studio.roadmap/v1` document. No provider, model or "
        "harness concept and no server-side LLM."
    ),
    "initialization": (
        "Project initialization from a neutral `studio.initialization/v1` plan "
        "(Roadmaps P5): preview what would be created/reused/skipped with no "
        "side effect, then apply idempotently. The roadmap inside the plan is "
        "optional; blocking problems refuse the apply before any write."
    ),
}


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    from studio_api.services import http_metrics, infra_measurements
    from studio_api.services.event_listener import EventListener
    from studio_api.settings import get_settings

    settings = get_settings()
    tasks: list[asyncio.Task[None]] = []
    # A fresh process starts its hourly counters from zero; the last hours it
    # did not see stay in `infra_measurements`.
    http_metrics.METRICS.reset()
    if settings.realtime_listener_enabled:
        listener = EventListener(settings.database_url)
        app.state.event_listener = listener
        tasks.append(asyncio.create_task(listener.run()))
    if settings.infra_measure_interval_seconds > 0:
        tasks.append(asyncio.create_task(infra_measurements.run_forever(settings)))
    if settings.http_measure_enabled and settings.http_measure_flush_seconds > 0:
        tasks.append(asyncio.create_task(http_metrics.run_forever(settings)))
    try:
        yield
    finally:
        for task in tasks:
            task.cancel()
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError):
                await task


def create_app() -> FastAPI:
    app = FastAPI(
        title="Studio OS API",
        version="1",
        description=APP_DESCRIPTION,
        openapi_tags=[
            {"name": name, "description": description}
            for name, description in OPENAPI_TAG_DESCRIPTIONS.items()
        ],
        lifespan=_lifespan,
    )

    from studio_api.jwt_auth import is_weak_jwt_secret
    from studio_api.mailer import email_settings_problems
    from studio_api.settings import get_settings

    settings = get_settings()
    configure_logging(settings.log_format, settings.log_level)
    setup_middleware(app, settings)

    if is_weak_jwt_secret(settings.jwt_secret):
        if settings.environment == "production":
            raise RuntimeError(
                "STUDIO_JWT_SECRET is using a default or short value (< 32 bytes); "
                "refusing to start in production (set a strong secret, or "
                "STUDIO_ENVIRONMENT=dev for local development)"
            )
        logger.warning(
            "STUDIO_JWT_SECRET is using a default or short value (< 32 bytes); "
            "set a strong secret in production"
        )

    email_problems = email_settings_problems(settings)
    if email_problems:
        raise RuntimeError("invalid e-mail / registration settings: " + "; ".join(email_problems))

    app.include_router(health.router)
    app.include_router(version.router)
    app.include_router(metrics.router)
    app.include_router(auth.router, prefix="/api/v1")
    app.include_router(accounts.router, prefix="/api/v1")
    app.include_router(studios.router)
    app.include_router(billing.router)
    app.include_router(projects.router)
    app.include_router(tasks.router)
    app.include_router(task_launches.router)
    app.include_router(sessions.router)
    app.include_router(start_work.router)
    app.include_router(sync.router)
    app.include_router(coordination.router)
    app.include_router(handoff.router)
    app.include_router(claims.router)
    app.include_router(decisions.router)
    app.include_router(improvements.router)
    app.include_router(discovery.router)
    app.include_router(library.router)
    app.include_router(library.locks_router)
    app.include_router(runtime_bindings.router)
    app.include_router(runtimes.router)
    app.include_router(resolutions.router)
    app.include_router(bootstrap_plan.router)
    app.include_router(agents.router)
    app.include_router(ai_work.router)
    app.include_router(usage_price_lists.router)
    app.include_router(infra.router)
    app.include_router(usage_subscriptions.router)
    app.include_router(usage.router)
    app.include_router(budgets.router)
    app.include_router(review_queue.router)
    app.include_router(mission.router)
    app.include_router(timeline.router)
    app.include_router(github.router)
    app.include_router(builds.router)
    app.include_router(producer.router)
    app.include_router(heartbeats.router)
    app.include_router(events.router)
    app.include_router(transfers.router)
    app.include_router(machines.router)
    app.include_router(eligibility.router)
    app.include_router(ai_integration.router)
    app.include_router(users.router)
    app.include_router(users.studio_router)
    app.include_router(roadmaps.router)
    app.include_router(admission.router)
    app.include_router(initialization.router)
    app.include_router(vault.router)
    app.include_router(studio_lifecycle.router)
    app.include_router(break_glass.router)

    return app


app = create_app()
