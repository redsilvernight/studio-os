"""Fail-closed access registry of every HTTP operation (DEC-0103 §12).

Every mounted route — including the ones hidden from the OpenAPI document —
must be classified here. `tests/api/test_access_registry.py` fails when a
route is missing or an entry is stale, and generates the outsider matrix
(an active User without membership) from the `project` entries.

The registry documents intent and drives tests; it never grants anything at
runtime — authorization stays in the services (`studio_api.services.authz`).
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Literal

from fastapi import FastAPI
from fastapi.routing import APIRoute
from starlette.routing import Route

AccessClass = Literal["project", "instance", "own", "public"]
"""
- `project`: reads or writes data that belongs (or may belong) to a project.
  A non-member gets `403 forbidden` (identical to a nonexistent project) or a
  collection filtered to the projects they can access.
- `instance`: instance-wide provisioning guarded by role, never tied to an
  existing project's data.
- `own`: the caller's own identity or user-private resources (self/admin).
- `public`: no machine authentication (probes, login, signed webhook, docs).
"""

Operation = tuple[str, str]
"""`(METHOD, path template)` as mounted, e.g. `("GET", "/api/v1/tasks/{task_id}")`."""

_P: AccessClass = "project"

HTTP_ACCESS: Mapping[Operation, AccessClass] = {
    # Public: unauthenticated probes, login, signed webhook, API docs.
    ("GET", "/healthz"): "public",
    ("GET", "/metrics"): "public",
    ("GET", "/version"): "public",
    ("POST", "/api/v1/auth/token"): "public",
    ("POST", "/api/v1/auth/refresh"): "public",
    ("POST", "/api/v1/auth/logout"): "public",
    ("POST", "/api/v1/auth/register"): "public",
    ("POST", "/api/v1/auth/resend-verification"): "public",
    ("POST", "/api/v1/auth/verify-email"): "public",
    ("POST", "/api/v1/auth/verify-email/preview"): "public",
    ("POST", "/api/v1/auth/forgot-password"): "public",
    ("POST", "/api/v1/auth/reset-password"): "public",
    ("POST", "/api/v1/invitations/preview"): "public",
    ("POST", "/api/v1/github/webhook"): "public",
    ("POST", "/api/v1/billing/stripe/webhook"): "public",
    ("GET", "/openapi.json"): "public",
    ("GET", "/docs"): "public",
    ("GET", "/docs/oauth2-redirect"): "public",
    ("GET", "/redoc"): "public",
    # Instance: role-guarded provisioning, no existing project's data.
    ("POST", "/api/v1/projects"): "instance",
    ("GET", "/api/v1/internal/infra-measurements"): "instance",
    ("GET", "/api/v1/users"): "instance",
    ("GET", "/api/v1/studio"): "instance",
    ("GET", "/api/v1/studio/members"): "instance",
    ("POST", "/api/v1/users"): "instance",
    ("POST", "/api/v1/users/{user_id}/disable"): "instance",
    ("POST", "/api/v1/users/{user_id}/enable"): "instance",
    ("POST", "/api/v1/users/{user_id}/revoke-sessions"): "instance",
    ("GET", "/api/v1/users/{user_id}/memberships"): "instance",
    # Studios: the caller's own list, then role-guarded studio administration
    # (never tied to an existing project's data).
    ("GET", "/api/v1/studios"): "own",
    ("POST", "/api/v1/studios"): "own",
    ("POST", "/api/v1/invitations/accept"): "own",
    ("GET", "/api/v1/studios/{studio_id}"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/invitations"): "instance",
    ("GET", "/api/v1/studios/{studio_id}/invitations"): "instance",
    ("DELETE", "/api/v1/studios/{studio_id}/invitations/{invitation_id}"): "instance",
    ("GET", "/api/v1/studios/{studio_id}/members"): "instance",
    ("PATCH", "/api/v1/studios/{studio_id}/members/{user_id}"): "instance",
    ("DELETE", "/api/v1/studios/{studio_id}/members/{user_id}"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/transfer-ownership"): "instance",
    ("GET", "/api/v1/studios/{studio_id}/billing"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/billing/checkout"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/billing/portal"): "instance",
    # Studio lifecycle (0051): owner-only, tenant-level, never a project's data.
    ("POST", "/api/v1/studios/{studio_id}/exports"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/backups"): "instance",
    ("GET", "/api/v1/studios/{studio_id}/exports/{export_id}"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/deletion"): "instance",
    ("DELETE", "/api/v1/studios/{studio_id}/deletion"): "instance",
    # Break-glass (0055, DEC-0384): tenant-level request/decision/journal. The
    # operator opens a request; the studio owner decides. Never project data,
    # never content.
    ("POST", "/api/v1/studios/{studio_id}/break-glass/requests"): "instance",
    ("GET", "/api/v1/studios/{studio_id}/break-glass/requests"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/break-glass/requests/{request_id}/approve"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/break-glass/requests/{request_id}/deny"): "instance",
    ("POST", "/api/v1/studios/{studio_id}/break-glass/requests/{request_id}/revoke"): "instance",
    ("GET", "/api/v1/studios/{studio_id}/break-glass/audit"): "instance",
    # Own: the caller's machines (self-service, A5 — admin for any User),
    # agents and user-private runtimes. Studios are the caller's memberships:
    # listing them and reading one's own entitlements are never project data.
    ("GET", "/api/v1/studios/{studio_id}/entitlements"): "own",
    ("GET", "/api/v1/studios/{studio_id}/retention"): "own",
    ("POST", "/api/v1/machines"): "own",
    ("POST", "/api/v1/machines/{machine_id}/adopt"): "own",
    ("PUT", "/api/v1/machines/{machine_id}/workstation"): "own",
    ("POST", "/api/v1/machines/{machine_id}/revoke"): "own",
    ("PATCH", "/api/v1/machines/{machine_id}"): "own",
    ("GET", "/api/v1/machines"): "own",
    ("GET", "/api/v1/machines/me"): "own",
    ("GET", "/api/v1/machines/{machine_id}/launch-grants"): "own",
    ("PUT", "/api/v1/machines/{machine_id}/launch-grants/{user_id}"): "own",
    ("DELETE", "/api/v1/machines/{machine_id}/launch-grants/{user_id}"): "own",
    ("GET", "/api/v1/auth/me"): "own",
    ("POST", "/api/v1/auth/change-password"): "own",
    ("GET", "/api/v1/agents"): "own",
    ("POST", "/api/v1/agents"): "own",
    ("POST", "/api/v1/agents/ensure"): "own",
    ("POST", "/api/v1/agents/resolve-identity"): "own",
    ("POST", "/api/v1/agents/{agent_id}/supersede"): "own",
    ("GET", "/api/v1/capabilities"): "own",
    ("POST", "/api/v1/heartbeats"): "own",
    ("GET", "/api/v1/machines/{machine_id}/task-launches/pending"): "own",
    ("GET", "/api/v1/runtimes"): "own",
    ("POST", "/api/v1/runtimes"): "own",
    ("GET", "/api/v1/runtimes/{runtime_id}"): "own",
    ("PATCH", "/api/v1/runtimes/{runtime_id}"): "own",
    ("POST", "/api/v1/runtimes/{runtime_id}/revoke"): "own",
    # Project.
    ("GET", "/api/v1/projects"): _P,
    ("GET", "/api/v1/projects/{project_id}"): _P,
    ("GET", "/api/v1/projects/{project_id}/state"): _P,
    ("GET", "/api/v1/projects/{project_id}/members"): _P,
    ("PUT", "/api/v1/projects/{project_id}/members/{user_id}"): _P,
    ("DELETE", "/api/v1/projects/{project_id}/members/{user_id}"): _P,
    ("POST", "/api/v1/projects/initialization/preview"): _P,
    ("POST", "/api/v1/projects/initialization/apply"): _P,
    ("GET", "/api/v1/tasks"): _P,
    ("POST", "/api/v1/tasks"): _P,
    ("GET", "/api/v1/tasks/{task_id}"): _P,
    ("PATCH", "/api/v1/tasks/{task_id}"): _P,
    ("POST", "/api/v1/tasks/{task_id}/claim"): _P,
    ("GET", "/api/v1/tasks/{task_id}/eligible-machines"): _P,
    ("GET", "/api/v1/tasks/profiles"): _P,
    ("GET", "/api/v1/tasks/{task_id}/profile"): _P,
    ("PUT", "/api/v1/tasks/{task_id}/kind"): _P,
    ("GET", "/api/v1/tasks/{task_id}/links"): _P,
    ("POST", "/api/v1/tasks/{task_id}/links"): _P,
    ("DELETE", "/api/v1/tasks/{task_id}/links/{other_task_id}"): _P,
    ("POST", "/api/v1/projects/{project_id}/task-launches"): _P,
    ("GET", "/api/v1/projects/{project_id}/task-launches"): _P,
    ("GET", "/api/v1/task-launches/{launch_id}"): _P,
    ("POST", "/api/v1/task-launches/{launch_id}/cancel"): _P,
    ("POST", "/api/v1/task-launches/{launch_id}/retry"): _P,
    ("POST", "/api/v1/task-launches/{launch_id}/report"): _P,
    ("POST", "/api/v1/task-launches/{launch_id}/credential"): _P,
    ("POST", "/api/v1/task-launches/{launch_id}/snapshot"): _P,
    ("GET", "/api/v1/task-launches/{launch_id}/snapshot"): _P,
    ("GET", "/api/v1/task-launches/{launch_id}/replay-preview"): _P,
    ("GET", "/api/v1/projects/{project_id}/ai-integration"): _P,
    ("POST", "/api/v1/tasks/{task_id}/release"): _P,
    ("GET", "/api/v1/sessions"): _P,
    ("POST", "/api/v1/sessions"): _P,
    ("PATCH", "/api/v1/sessions/{session_id}/end"): _P,
    ("POST", "/api/v1/start-work"): _P,
    ("POST", "/api/v1/handoff"): _P,
    ("GET", "/api/v1/sync"): _P,
    ("POST", "/api/v1/coordination"): _P,
    ("POST", "/api/v1/coordination/reply"): _P,
    ("GET", "/api/v1/claims"): _P,
    ("POST", "/api/v1/claims"): _P,
    ("POST", "/api/v1/claims/{claim_id}/renew"): _P,
    ("DELETE", "/api/v1/claims/{claim_id}"): _P,
    ("GET", "/api/v1/decisions"): _P,
    ("POST", "/api/v1/decisions"): _P,
    ("POST", "/api/v1/decisions/{decision_id}/accept"): _P,
    ("POST", "/api/v1/decisions/{decision_id}/refuse"): _P,
    ("POST", "/api/v1/decisions/{decision_id}/supersede"): _P,
    ("POST", "/api/v1/decisions/{decision_id}/foundational/propose"): _P,
    ("POST", "/api/v1/decisions/{decision_id}/foundational/validate"): _P,
    ("POST", "/api/v1/decisions/{decision_id}/foundational/withdraw"): _P,
    ("POST", "/api/v1/vault/notes"): _P,
    ("GET", "/api/v1/vault/notes/{note_id}"): _P,
    ("PATCH", "/api/v1/vault/notes/{note_id}"): _P,
    ("GET", "/api/v1/vault/notes/{note_id}/versions"): _P,
    ("GET", "/api/v1/vault/notes/{note_id}/versions/{version}"): _P,
    ("GET", "/api/v1/vault/tree"): _P,
    ("GET", "/api/v1/vault/search"): _P,
    # Improvement suggestions: the list and the deposit follow the project; one
    # suggestion answers 404 to whoever cannot read it, like a private one.
    ("GET", "/api/v1/improvements"): _P,
    ("POST", "/api/v1/improvements"): _P,
    ("GET", "/api/v1/improvements/totals"): _P,
    ("GET", "/api/v1/improvements/{improvement_id}"): "own",
    ("PATCH", "/api/v1/improvements/{improvement_id}"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/approve"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/refuse"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/defer"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/reopen"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/share"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/execution"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/measure"): "own",
    ("POST", "/api/v1/improvements/{improvement_id}/revert"): "own",
    ("GET", "/api/v1/library"): _P,
    ("POST", "/api/v1/library"): _P,
    ("POST", "/api/v1/library/versions/batch-get"): _P,
    ("GET", "/api/v1/library/{resource_id}"): _P,
    ("GET", "/api/v1/library/{resource_id}/versions"): _P,
    ("GET", "/api/v1/library/{resource_id}/merge-preview"): "own",
    ("POST", "/api/v1/library/{resource_id}/merge-apply"): "own",
    ("GET", "/api/v1/library/{resource_id}/versions/{version}/dependency-updates"): _P,
    ("POST", "/api/v1/library/{resource_id}/versions"): _P,
    ("POST", "/api/v1/library/{resource_id}/activate"): _P,
    ("POST", "/api/v1/library/{resource_id}/deprecate"): _P,
    ("GET", "/api/v1/library-locks"): _P,
    ("POST", "/api/v1/library-locks"): _P,
    ("DELETE", "/api/v1/library-locks/{lock_id}"): _P,
    ("GET", "/api/v1/runtime-bindings"): _P,
    ("POST", "/api/v1/runtime-bindings"): _P,
    ("GET", "/api/v1/runtime-bindings/{binding_id}"): _P,
    ("DELETE", "/api/v1/runtime-bindings/{binding_id}"): _P,
    ("POST", "/api/v1/resolutions"): _P,
    ("POST", "/api/v1/resolutions/work-profile-pack"): _P,
    ("POST", "/api/v1/bootstrap-plan"): _P,
    ("GET", "/api/v1/ai-work"): _P,
    ("POST", "/api/v1/ai-work"): _P,
    ("PATCH", "/api/v1/ai-work/{work_id}"): _P,
    ("GET", "/api/v1/usage"): _P,
    ("GET", "/api/v1/usage/summary"): _P,
    ("GET", "/api/v1/usage/configuration-history"): _P,
    ("POST", "/api/v1/usage"): _P,
    ("POST", "/api/v1/usage/corrections"): "own",
    ("GET", "/api/v1/usage/subscriptions"): _P,
    ("POST", "/api/v1/usage/subscriptions"): _P,
    ("PUT", "/api/v1/usage/subscriptions/{subscription_id}"): _P,
    ("DELETE", "/api/v1/usage/subscriptions/{subscription_id}"): _P,
    ("GET", "/api/v1/usage/price-lists"): _P,
    ("GET", "/api/v1/usage/price-lists/effective"): _P,
    ("POST", "/api/v1/usage/price-lists"): _P,
    ("GET", "/api/v1/review-queue"): _P,
    ("GET", "/api/v1/projects/{project_id}/mission"): _P,
    ("GET", "/api/v1/projects/{project_id}/budget"): _P,
    ("PUT", "/api/v1/projects/{project_id}/budget-policy"): _P,
    ("POST", "/api/v1/projects/{project_id}/budget-policy/approve"): _P,
    ("POST", "/api/v1/projects/{project_id}/budget/reconcile"): _P,
    ("GET", "/api/v1/timeline"): _P,
    ("GET", "/api/v1/timeline/dates"): _P,
    ("POST", "/api/v1/projects/{project_id}/github-integration"): _P,
    ("GET", "/api/v1/projects/{project_id}/github-integration"): _P,
    ("PATCH", "/api/v1/projects/{project_id}/github-integration"): _P,
    ("POST", "/api/v1/projects/resolve-repository"): "own",
    ("POST", "/api/v1/projects/{project_id}/repositories"): _P,
    ("DELETE", "/api/v1/projects/{project_id}/repositories/{normalized_url:path}"): _P,
    ("GET", "/api/v1/builds"): _P,
    ("GET", "/api/v1/builds/{build_id}"): _P,
    ("POST", "/api/v1/producer-jobs"): _P,
    ("GET", "/api/v1/producer-jobs"): _P,
    ("GET", "/api/v1/producer-jobs/{job_id}"): _P,
    ("POST", "/api/v1/events"): _P,
    ("GET", "/api/v1/events"): _P,
    ("GET", "/api/v1/events/stream"): _P,
    ("GET", "/api/v1/transfers"): _P,
    ("POST", "/api/v1/transfers"): _P,
    ("GET", "/api/v1/transfers/consumption"): _P,
    ("GET", "/api/v1/transfers/{transfer_id}"): _P,
    ("DELETE", "/api/v1/transfers/{transfer_id}"): _P,
    ("POST", "/api/v1/transfers/{transfer_id}/upload/initiate"): _P,
    ("POST", "/api/v1/transfers/{transfer_id}/upload/refresh-parts"): _P,
    ("POST", "/api/v1/transfers/{transfer_id}/upload/complete"): _P,
    ("POST", "/api/v1/transfers/{transfer_id}/download-url"): _P,
    ("POST", "/api/v1/transfers/{transfer_id}/downloaded"): _P,
    ("GET", "/api/v1/projects/{project_id}/roadmaps"): _P,
    ("POST", "/api/v1/roadmaps"): _P,
    ("POST", "/api/v1/roadmaps/import"): _P,
    ("GET", "/api/v1/roadmaps/{roadmap_id}"): _P,
    ("PATCH", "/api/v1/roadmaps/{roadmap_id}"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/transitions"): _P,
    ("PUT", "/api/v1/roadmaps/{roadmap_id}/assignee"): _P,
    ("GET", "/api/v1/roadmaps/{roadmap_id}/export"): _P,
    ("GET", "/api/v1/roadmaps/{roadmap_id}/revisions"): _P,
    ("GET", "/api/v1/roadmaps/{roadmap_id}/revisions/{revision_no}"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/proposals"): _P,
    ("GET", "/api/v1/roadmaps/{roadmap_id}/proposals/{revision_no}/diff"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/proposals/{revision_no}/review"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/phases"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/phases/reorder"): _P,
    ("PATCH", "/api/v1/roadmaps/{roadmap_id}/phases/{phase_key}"): _P,
    ("DELETE", "/api/v1/roadmaps/{roadmap_id}/phases/{phase_key}"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/phases/{phase_key}/steps/reorder"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/phases/{phase_key}/steps"): _P,
    ("PATCH", "/api/v1/roadmaps/{roadmap_id}/steps/{step_key}"): _P,
    ("DELETE", "/api/v1/roadmaps/{roadmap_id}/steps/{step_key}"): _P,
    ("PATCH", "/api/v1/roadmaps/{roadmap_id}/steps/{step_key}/progress"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/dependencies"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/dependencies/remove"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/steps/{step_key}/links"): _P,
    ("DELETE", "/api/v1/roadmaps/{roadmap_id}/steps/{step_key}/links/{task_id}"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/hydration/preview"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/hydration/apply"): _P,
    ("GET", "/api/v1/roadmaps/{roadmap_id}/admission/dry-run"): _P,
    ("POST", "/api/v1/roadmaps/{roadmap_id}/admission"): _P,
}


def iter_operations(app: FastAPI) -> Iterator[Operation]:
    """Yield every mounted `(METHOD, path)`, hidden routes included.

    Fail-closed: an unknown route type raises instead of being skipped, so a
    new mounting mechanism cannot silently escape the registry."""
    for route in app.routes:
        contexts = getattr(route, "effective_route_contexts", None)
        if contexts is not None:  # FastAPI >= 0.140: lazily included routers
            for context in contexts():
                yield from _methods(context.path, context.methods)
        elif isinstance(route, APIRoute | Route):
            yield from _methods(route.path, route.methods)
        else:
            raise TypeError(f"unclassifiable route type: {type(route).__name__}")


def _methods(path: str, methods: set[str] | None) -> Iterator[Operation]:
    for method in sorted((methods or set()) - {"HEAD", "OPTIONS"}):
        yield method, path
