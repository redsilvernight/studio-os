from __future__ import annotations

from typing import Any

from fastapi.security import HTTPBearer

# Machine Bearer authentication, as the OpenAPI `securityScheme` every
# protected operation references. The runtime behavior is unchanged: the
# credential is an opaque machine token provisioned out of band, sent as
# `Authorization: Bearer <machine-token>` on every request under `/api/v1`.
# A missing, invalid or revoked credential returns 401. `auto_error=False`
# keeps the 401 shapes raised by `deps.get_current_machine` as the single
# source of truth — the scheme only describes the mechanism, it never
# accepts or rejects a request by itself. Known immaterial nuance: an empty
# bearer value (`Authorization: Bearer` with no token) now answers 401
# "missing bearer token" where the hand-rolled parser answered 401
# "invalid or revoked machine token" — same status, same documented 401
# shape, no consumer can distinguish a usable signal either way.
machine_bearer_scheme = HTTPBearer(
    auto_error=False,
    scheme_name="MachineBearer",
    description=(
        "Machine credential provisioned out of band. Send it as "
        "`Authorization: Bearer <machine-token>` on every request under "
        "`/api/v1`. The token is opaque: a missing, invalid or revoked "
        "credential returns 401. Unauthenticated operations are "
        "`GET /healthz`, `GET /metrics`, the human dashboard login "
        "`POST /auth/token` (with `POST /auth/refresh` and `POST /auth/logout`, "
        "which carry a refresh token in the body), and the HMAC-signed GitHub ingress "
        "`POST /github/webhook` (etape 9.1: signed, never Bearer)."
    ),
)

IDEMPOTENCY_KEY_DESCRIPTION = (
    "Optional replay key for safe retries (timeouts, reconnects, offline "
    "queue replay). Send a caller-generated unique value per intended "
    "resource: replaying the same key with the identical body returns the "
    "original response instead of creating a duplicate, even under "
    "concurrent retries. Replaying the same key with a different body is a "
    "client error (`409 idempotency_key_payload_mismatch`) — always resend "
    "the exact same body when retrying. A key whose creation never "
    "completed may briefly answer `409 idempotency_key_in_progress`; retry "
    "identically. `POST /events` does not use this header (the "
    "client-generated `event_id` plays that role instead), and neither do "
    "`POST /machines` and `POST /users`."
)

IF_MATCH_VERSION_DESCRIPTION = (
    "Optimistic concurrency guard, required. Send the `version` value last "
    "read for the object (from any GET response). If another writer changed "
    "the object first, the update is rejected with `409 version_conflict` "
    "carrying the current server version — re-read, merge, and retry. "
    "Updates never overwrite silently."
)


ErrorResponses = dict[int | str, Any]


def _json_response(description: str, example: Any) -> dict[str, Any]:
    return {
        "description": description,
        "content": {"application/json": {"example": example}},
    }


def merge_status(status_code: int, *variants: ErrorResponses) -> ErrorResponses:
    """Combine several variants sharing one status code into the single
    response object OpenAPI allows per status code. Descriptions
    concatenate; the first variant's example illustrates the shape (all
    share the `{"detail": {"error_code", ...}}` envelope)."""
    descriptions = [variant[status_code]["description"] for variant in variants]
    example = variants[0][status_code]["content"]["application/json"]["example"]
    return {status_code: _json_response(" ".join(descriptions), example)}


def merge_conflict(*variants: ErrorResponses) -> ErrorResponses:
    """Combine several 409 variants into the single response object OpenAPI
    allows per status code. Descriptions concatenate; the first variant's
    example illustrates the shape (all share the `{"detail":
    {"error_code", ...}}` envelope)."""
    return merge_status(409, *variants)


RESP_401_UNAUTHORIZED: ErrorResponses = {
    401: _json_response(
        "Missing, invalid or revoked credential. Send "
        "`Authorization: Bearer <machine-token>` for a machine, or "
        "`Authorization: Bearer <jwt>` obtained from `POST /auth/token` "
        "for a human dashboard user; provision the machine token out "
        "of band before calling.",
        {"detail": "missing bearer token"},
    )
}

RESP_403_FORBIDDEN: ErrorResponses = {
    403: _json_response(
        "Authenticated but not allowed. The caller's role or resource "
        "ownership does not permit this action (`resource` names the "
        "object kind, `action` the attempted operation). A 403 is final: "
        "retrying the same call changes nothing, and a queued offline "
        "operation that replays into a 403 is dead-lettered, never "
        "retried. Since contract version 2, any route tied to a "
        "project, reads included, may answer `resource: project` for a "
        "project the caller cannot access or that does not exist; it is "
        "never an authentication error.",
        {"detail": {"error_code": "forbidden", "resource": "task", "action": "write"}},
    )
}

RESP_404_NOT_FOUND: ErrorResponses = {
    404: _json_response(
        "No such resource. Unknown ids return 404; access to an existing "
        "but unauthorized transfer returns 403 instead, never 404.",
        {"detail": "task not found"},
    )
}

RESP_402_PLAN_LIMIT: ErrorResponses = {
    402: _json_response(
        "The studio's plan limit is reached, so this write is refused. "
        "`limit` names the ceiling, `upgrade_url` the subscription screen a "
        "human can use to lift it. Reading, downloading and exporting are "
        "never blocked by a plan limit.",
        {
            "detail": {
                "error_code": "plan_limit_reached",
                "limit": "storage_bytes",
                "upgrade_url": "/#/abonnement",
                "max_value": 2147483648,
                "current": 2147483648,
                "requested": 1024,
            }
        },
    )
}

RESP_409_VERSION_CONFLICT: ErrorResponses = {
    409: _json_response(
        "Stale `If-Match-Version`: another writer changed the object "
        "first. `server_version` is the current version — re-read the "
        "object, merge, and retry with the new version.",
        {"detail": {"error_code": "version_conflict", "server_version": 3}},
    )
}

RESP_409_ACTOR_NOT_OWNED: ErrorResponses = {
    409: _json_response(
        "Provenance mismatch: the referenced agent identity is unknown or "
        "attached to another machine. Register an agent for the caller's "
        "own authenticated machine first (`POST /agents`), then reference "
        "it. Never silently attributed across machines.",
        {
            "detail": {
                "error_code": "actor_not_owned",
                "message": "agent_id must be an agent attached to the authenticated machine",
            }
        },
    )
}

RESP_409_MACHINE_ID_MISMATCH: ErrorResponses = {
    409: _json_response(
        "`machine_id` in the body must equal the authenticated machine's "
        "own id — it is never a free field. Send the caller's own id, "
        "never another machine's.",
        {
            "detail": {
                "error_code": "machine_id_mismatch",
                "message": "machine_id does not match the authenticated machine",
            }
        },
    )
}

RESP_409_EVENT_IDENTITY: ErrorResponses = {
    409: _json_response(
        "Event identity rejected before anything is stored: `machine_id` "
        "must be omitted (it is derived from the authenticated machine) "
        "or equal to it (`machine_id_mismatch`); `actor_type=user` "
        "requires `actor_id` equal to the machine owner's user id "
        "(`actor_id_mismatch`); `actor_type=agent` requires an agent "
        "attached to the caller's machine, and `actor_type=system` "
        "requires `actor_id` equal to the machine's own id "
        "(`actor_not_owned`). Replaying an already-stored `event_id` "
        "with a different identity never modifies the original.",
        {
            "detail": {
                "error_code": "machine_id_mismatch",
                "message": "machine_id does not match the authenticated machine",
            }
        },
    )
}

RESP_409_IDEMPOTENCY: ErrorResponses = {
    409: _json_response(
        "Replay key problem, no duplicate was created: either the same "
        "`Idempotency-Key` was reused with a different body "
        "(`idempotency_key_payload_mismatch` — resend the exact original "
        "body) or a previous creation with this key is still completing "
        "(`idempotency_key_in_progress` — retry identically after a "
        "short delay).",
        {"detail": {"error_code": "idempotency_key_payload_mismatch"}},
    )
}

RESP_409_REVIEW_TRANSITION: ErrorResponses = {
    409: _json_response(
        "Invalid review transition: resolving a work entry to "
        "`approved` (or requesting changes) requires a privileged role "
        "and is only possible from `review_requested` — nobody approves "
        "their own work. Move the entry to `review_requested` first, "
        "then have a privileged reviewer resolve it.",
        {"detail": {"error_code": "invalid_status_transition"}},
    )
}

RESP_409_DECISION_TRANSITION: ErrorResponses = {
    409: _json_response(
        "Invalid Decision transition: `accept` only leaves `proposed`, "
        "`supersede` only leaves `proposed` or `accepted`, and "
        "`superseded` is terminal — no transition is ever allowed out of "
        "it. Two admins racing to resolve the same Decision never both "
        "succeed: the loser gets this same conflict.",
        {"detail": {"error_code": "invalid_decision_transition"}},
    )
}

RESP_409_FOUNDATIONAL: ErrorResponses = {
    409: _json_response(
        "Foundational level refused, nothing stored: "
        "`invalid_foundational_transition` when the Decision's current state "
        "does not allow it, `foundational_limit_reached` (with `limit` and "
        "`scope`) when its scope already holds the maximum.",
        {
            "detail": {
                "error_code": "foundational_limit_reached",
                "limit": 10,
                "scope": "project",
            }
        },
    )
}

RESP_409_IMPROVEMENT: ErrorResponses = {
    409: _json_response(
        "Refused in the current state, nothing stored: `version_conflict` (with "
        "`server_version`), `invalid_improvement_transition`, "
        "`improvement_base_changed` (the definition has another active version, or "
        "the key is already taken), `improvement_warning_unconfirmed` (with "
        "`warning_terms`: approve again with `confirm_warning`), "
        "`improvement_already_approved`, `improvement_open` (another change is open "
        "for the same cause and target), `improvement_already_refused` or "
        "`improvement_not_shareable`.",
        {"detail": {"error_code": "version_conflict", "server_version": 3}},
    )
}

RESP_413_IMPROVEMENT: ErrorResponses = {
    413: _json_response(
        "The suggestion is over the size limit. It is never truncated.",
        {"detail": {"error_code": "improvement_too_large", "size": 70000, "limit": 65536}},
    )
}

RESP_422_IMPROVEMENT: ErrorResponses = {
    422: _json_response(
        "The change is refused, nothing stored: `improvement_change_forbidden` with "
        "a closed `reason` (protected definition or path, secret, private path, "
        "unreadable diff…), `invalid_content`, `improvement_target_changed` or "
        "`invalid_deferral`. The refused text is never echoed.",
        {"detail": {"error_code": "improvement_change_forbidden", "reason": "protected_key"}},
    )
}

RESP_409_ALREADY_CLAIMED: ErrorResponses = {
    409: _json_response(
        "Another machine already holds this task's claim (soft lock). "
        "Release by its owner, or pick another task — claims warn, they "
        "never queue.",
        {"detail": {"error_code": "already_claimed"}},
    )
}

RESP_409_LAUNCH_TRANSITION: ErrorResponses = {
    409: _json_response(
        "Task launch refused, nothing stored: unknown pair "
        "(`invalid_launch_transition` — only ALLOWED_TRANSITIONS pairs "
        "move, terminal states have no exit), a linked session that does "
        "not exist or belongs to another machine "
        "(`invalid_launch_session`), a task/project/machine mismatch "
        "(`task_project_mismatch`, `launch_machine_mismatch`), or a "
        "target machine not able to launch right now "
        "(`machine_capabilities_missing`, `machine_capabilities_stale`, "
        "`machine_offline`, `machine_not_opted_in`, "
        "`project_not_registered`), or a retry of a launch that is not "
        "terminal yet (`launch_not_terminal`).",
        {"detail": {"error_code": "invalid_launch_transition"}},
    )
}

RESP_409_TASK_INCOMPLETE: ErrorResponses = {
    409: _json_response(
        "The task does not say enough for an unattended agent "
        "(`task_incomplete`, nothing stored): `missing_fields` lists the "
        "empty fields among `objective` and `acceptance_criteria`. Fill them "
        "with `PATCH /tasks/{id}` and ask again.",
        {
            "detail": {
                "error_code": "task_incomplete",
                "missing_fields": ["objective", "acceptance_criteria"],
            }
        },
    )
}

RESP_409_REPLAY: ErrorResponses = {
    409: _json_response(
        "Replay refused, nothing created: the confirmed preview no longer "
        "matches what the server computes now (`replay_preview_stale`, with "
        "the current `preview_digest`), or the current preview is a refusal "
        "(`replay_refused`, with its `codes`). Read the preview again.",
        {
            "detail": {
                "error_code": "replay_preview_stale",
                "preview_digest": "sha256:" + "0" * 64,
            }
        },
    )
}

RESP_409_SNAPSHOT_IMMUTABLE: ErrorResponses = {
    409: _json_response(
        "This launch already has an execution snapshot with a different "
        "content (`execution_snapshot_immutable`, with the recorded "
        "`snapshot_id` and `content_hash`). A snapshot is never rewritten: "
        "replaying the same payload is not an error.",
        {
            "detail": {
                "error_code": "execution_snapshot_immutable",
                "snapshot_id": "00000000-0000-0000-0000-000000000000",
                "content_hash": "sha256:" + "0" * 64,
            }
        },
    )
}

RESP_409_BUDGET_REFUSED: ErrorResponses = {
    409: _json_response(
        "Admission refused by the project's approved `enforce` budget, "
        "nothing stored: the launch's reservation does not fit "
        "(`budget_refused`, `reason` in `budget_cost_exhausted`, "
        "`budget_tokens_exhausted`, `budget_slots_exhausted`). The guarantee "
        "is `admission_only`: actual usage is reported after the run.",
        {
            "detail": {
                "error_code": "budget_refused",
                "reason": "budget_slots_exhausted",
                "metric": "slots",
                "limit": "2",
                "consumed": "2",
                "held": "0",
                "requested": "1",
                "period_start": None,
                "ceiling_guarantee": "admission_only",
            }
        },
    )
}

RESP_409_ADMISSION: ErrorResponses = {
    409: _json_response(
        "Roadmap admission batch refused, nothing stored: the recomputed plan "
        "moved since the confirmed dry-run (`admission_plan_changed`, with the "
        "fresh `plan`) or at least one item is refused (`admission_refused`, "
        "with every `refusals` entry: `duplicate_item`, `not_launchable` with "
        "its `exclusion_reasons` (and `missing_fields` for `task_incomplete`), "
        "`machine_not_eligible`, or `budget_refused` "
        "with its `budget`). Re-read the dry-run and retry.",
        {
            "detail": {
                "error_code": "admission_plan_changed",
                "plan": {"plan_digest": "0" * 64},
                "refusals": [],
            }
        },
    )
}

RESP_422_SNAPSHOT_REFUSED: ErrorResponses = {
    422: _json_response(
        "The snapshot body is refused (`execution_snapshot_refused`): a value "
        "looks like credential material or an absolute local path, a field "
        "name looks secret, or the body does not match the contract. Each "
        "entry names the JSON path and a closed pattern, never the value; "
        "nothing is stored.",
        {
            "detail": {
                "error_code": "execution_snapshot_refused",
                "details": [
                    {"path": "$.applied.harness_version", "pattern": "credential_material"}
                ],
            }
        },
    )
}

RESP_409_BUDGET_APPROVAL: ErrorResponses = {
    409: _json_response(
        "Nothing to approve: the policy is not in `enforce` mode or is "
        "already approved (`budget_approval_not_pending`).",
        {"detail": {"error_code": "budget_approval_not_pending"}},
    )
}

RESP_409_PROFILE_UNSUPPORTED: ErrorResponses = {
    409: _json_response(
        "Target machine not able to run a work profile, nothing stored: its "
        "latest capabilities report does not carry `launch_profiles: true` "
        "(`profile_unsupported_by_machine`) — only a machine whose daemon "
        "enforces profiles can admit a profiled launch. Drop `profile_key` "
        "to launch unprofiled on this machine.",
        {"detail": {"error_code": "profile_unsupported_by_machine"}},
    )
}

RESP_422_LAUNCH_PROFILE: ErrorResponses = {
    422: _json_response(
        "Work profile request rejected, nothing stored: "
        "`profile_key` profiles one agent, so it needs `agent_stable_key` "
        "(`profile_requires_agent`), and it must name a reference profile "
        "the server can materialize (`unknown_profile`, echoing the refused "
        "`profile_key`). Both refusals describe the caller's own payload.",
        {
            "detail": {
                "error_code": "unknown_profile",
                "profile_key": "coding",
            }
        },
    )
}

RESP_409_LIBRARY: ErrorResponses = {
    409: _json_response(
        "Library reference conflict: the `stable_key` is already taken in "
        "this scope (`duplicate_stable_key`); a dependency pin names "
        "several visible resources (`pin_ambiguous` — disambiguate the "
        "pin); or a lock already exists for this `(project, resource)` "
        "pair (`already_locked`).",
        {"detail": {"error_code": "duplicate_stable_key"}},
    )
}

RESP_404_LIBRARY_PIN: ErrorResponses = {
    404: _json_response(
        "Library reference not found: unknown id, or no visible resource "
        "matches a dependency pin (`pin_not_found`), or the pinned "
        "version was never created (`pin_version_not_found` / "
        "`version_not_found`). Pins on another user's private resources "
        "answer the same 404, never a hint of their existence.",
        {"detail": {"error_code": "pin_not_found", "stable_key": "..."}},
    )
}

RESP_422_LIBRARY_SCOPE: ErrorResponses = {
    422: _json_response(
        "Library scope context rejected, nothing stored: project scope "
        "requires `project_id`, studio and user scopes forbid it "
        "(`invalid_scope_context`).",
        {"detail": {"error_code": "invalid_scope_context"}},
    )
}

RESP_422_LIBRARY_CONTENT: ErrorResponses = {
    422: _json_response(
        "Library semantic content rejected, nothing stored (P3 semantic "
        "content): "
        "the version `content` must match its per-kind schema "
        "(`content_schema: studio.library.<kind>/v1`, unknown fields "
        "forbidden, `rule`/`skill` prose bounded to 65_536 characters, "
        "`model_profile` carrying vendor-neutral `requirements` only, "
        "`agent_definition` descriptive only, `workflow` declarative only "
        "with `participants`, `inputs`/`outputs` and no runtime field, `hook` "
        "an abstract `event` plus inline `scripts`, never a harness event "
        "name). "
        "Per-field `details` describe the caller's own payload only.",
        {
            "detail": {
                "error_code": "invalid_content",
                "details": [{"field": "text", "reason": "String should have at least 1 character"}],
            }
        },
    )
}

RESP_422_LIBRARY_WORKFLOW: ErrorResponses = {
    422: _json_response(
        "Workflow definition rejected, nothing stored (P11 declarative "
        "workflow): the version `content` is schema-valid but structurally "
        "incoherent — duplicate `participant_id` (`duplicate_participant`), "
        "a `depends_on` naming no participant of this workflow "
        "(`unknown_dependency`), a dependency cycle (`dependency_cycle`), a "
        "participant `agent_stable_key` with no matching `composes_agent` "
        "pin (`unknown_participant_agent`), a `composes_agent` pin no "
        "participant uses (`unused_agent_dependency`), a duplicated I/O "
        "name (`duplicate_io_declaration`), or a dataflow `source` that "
        "does not resolve to a declared participant output / workflow input "
        "(`invalid_io_reference`). Static validation only — it decides no "
        "execution, schedules nothing and stores no run state; raised after "
        "the auth/scope gates and before the 404/409 pin gates, never an "
        "oracle on invisible resources.",
        {
            "detail": {
                "error_code": "invalid_workflow",
                "reason": "dependency_cycle",
                "field": "participants",
            }
        },
    )
}

RESP_422_LIBRARY_HOOK: ErrorResponses = {
    422: _json_response(
        "Hook definition rejected, nothing stored (`hook` kind): "
        "the version `content` is schema-valid (`studio.library.hook/v1`) "
        "but statically incoherent — two scripts for the same `(os, shell)` "
        "(`duplicate_script_target`), a `matcher` on an event other than "
        "`pre_tool`/`post_tool` (`matcher_not_supported`), `blocking` mode "
        "on an event no harness can veto (`blocking_not_supported`), or "
        "secret material in a script body (`secret_material`). Static "
        "validation only: the server stores and distributes hooks, it never "
        "executes them.",
        {
            "detail": {
                "error_code": "invalid_hook",
                "reason": "secret_material",
                "field": "scripts.0.body",
            }
        },
    )
}

RESP_422_LIBRARY_BINDING: ErrorResponses = {
    422: _json_response(
        "Library binding rejected, nothing stored (P5 typed bindings): "
        "the dependency pin names a forbidden kind couple "
        "(`forbidden_kind_pair`), an explicit relation that does not match "
        "the couple (`relation_mismatch`), a second model profile on one "
        "agent definition (`too_many_model_profiles`), twice the same "
        "target (`duplicate_binding`), or a private user target from a "
        "shared definition (`forbidden_scope`). Raised only after the "
        "404/409 existence gates — never an oracle on invisible resources.",
        {"detail": {"error_code": "invalid_binding", "reason": "forbidden_kind_pair"}},
    )
}


RESP_404_RUNTIME: ErrorResponses = {
    404: _json_response(
        "Runtime reference not found: unknown runtime id (`runtime not "
        "found`, plain message — another user's runtime answers the same "
        "404, never a hint of its existence), unknown runtime binding id "
        "(`runtime binding not found`), a `runtime_id` reference naming "
        "no row (`runtime_not_found`), an attached/bound machine that "
        "does not exist (`runtime_target_not_found`), or a project "
        "context that does not exist (`project_not_found`).",
        {"detail": {"error_code": "runtime_not_found"}},
    )
}

RESP_409_RUNTIME_BINDING: ErrorResponses = {
    409: _json_response(
        "Runtime choice already stored for this `(level, scope, kind, "
        "stable_key)` key (`already_bound`) — release it first, then "
        "store the new choice. Bindings are set-once per key, never "
        "silently overwritten.",
        {"detail": {"error_code": "already_bound"}},
    )
}

RESP_422_RUNTIME: ErrorResponses = {
    422: _json_response(
        "Runtime choice rejected, nothing stored: a `session` level sent "
        "for persistence (`ephemeral_level_not_stored`), a kind outside "
        "`agent_definition`/`model_profile` (`unsupported_target_kind`), "
        "a `runtime_id` mixed with inline anchors "
        "(`runtime_id_must_be_exclusive`), or an update/register leaving "
        "no anchor at all (`invalid_runtime` / `no_anchor_left`). "
        "Secret-looking metadata keys are rejected by validation before "
        "anything is stored.",
        {
            "detail": {
                "error_code": "invalid_runtime_binding",
                "reason": "ephemeral_level_not_stored",
            }
        },
    )
}

RESP_422_RESOLUTION: ErrorResponses = {
    422: _json_response(
        "Resolution refused, nothing stored (pure read): the winning "
        "runtime choice does not satisfy the linked model profile "
        "requirements (`runtime_incompatible`, with `level`, "
        "`matched_kind`, `matched_stable_key` and `unsatisfied` — never "
        "a silent fallback to another runtime), or the loaded snapshot "
        "is internally inconsistent (`invalid_resolution_input`, "
        "including a duplicated session override key). "
        "Missing or invisible definitions answer 404 "
        "`definition_not_found` instead, never a hint of their existence.",
        {
            "detail": {
                "error_code": "runtime_incompatible",
                "level": "user",
                "matched_kind": "agent_definition",
                "matched_stable_key": "...",
                "unsatisfied": ["coding: required"],
            }
        },
    )
}


RESP_409_VAULT_SLUG: ErrorResponses = {
    409: _json_response(
        "Vault slug conflict: a non-archived note of the same scope already "
        "owns this slug. Archive the previous note or pick another slug.",
        {"detail": {"error_code": "vault_slug_conflict", "slug": "..."}},
    )
}

RESP_422_VAULT: ErrorResponses = {
    422: _json_response(
        "Vault payload rejected, nothing stored: a link targets a note that "
        "is not a readable studio note nor in the same project "
        "(`invalid_vault_link`), a project listing lacks `project_id` "
        "(`missing_project_id`), or a pagination cursor is malformed "
        "(`invalid_cursor`).",
        {"detail": {"error_code": "invalid_vault_link", "target_note_id": "..."}},
    )
}


RESP_409_TRANSFER_STATE: ErrorResponses = {
    409: _json_response(
        "Upload state conflict: the transfer is already `ready` "
        "(`transfer_already_ready`, uploads are never replaceable), the "
        "multipart `upload_id` is unknown for this transfer "
        "(`unknown_upload_id` — discard local upload state and start over "
        "with `upload/initiate`), or the resumed part size differs from "
        "the server constant (`part_size_mismatch`), or the transfer was "
        "deleted (`transfer_deleted`: stop uploading, what reached storage "
        "is purged).",
        {"detail": {"error_code": "transfer_already_ready"}},
    )
}

RESP_409_TRANSFER_DELETED: ErrorResponses = {
    409: _json_response(
        "The transfer is deleted (`transfer_deleted`): no download URL is "
        "issued and a download acknowledgement never resurrects it.",
        {"detail": {"error_code": "transfer_deleted"}},
    )
}

RESP_413_TRANSFER_TOO_LARGE: ErrorResponses = {
    413: _json_response(
        "Transfer size exceeds the per-transfer maximum. Split the file "
        "or use the multipart upload path; `max_size_bytes` is the limit "
        "that applied.",
        {
            "detail": {
                "error_code": "transfer_too_large",
                "size_bytes": 1073741824,
                "max_size_bytes": 536870912,
            }
        },
    )
}

RESP_507_QUOTA_EXCEEDED: ErrorResponses = {
    507: _json_response(
        "Project (or unscoped) storage quota exceeded. Check "
        "`GET /transfers/consumption` for `remaining_bytes` before a "
        "large upload; between the check and the creation another upload "
        "may still win the race.",
        {
            "detail": {
                "error_code": "quota_exceeded",
                "project_id": "00000000-0000-0000-0000-000000000000",
                "consumed_bytes": 900,
                "requested_bytes": 200,
                "quota_bytes": 1000,
            }
        },
    )
}

RESP_422_MISSION_CURSOR: ErrorResponses = {
    422: _json_response(
        "Mission `cursor` rejected: not a cursor returned by a previous page (`invalid_cursor`).",
        {"detail": {"error_code": "invalid_cursor"}},
    )
}

RESP_422_TRANSFER_INTEGRITY: ErrorResponses = {
    422: _json_response(
        "Upload integrity or shape rejected, nothing marked ready: small "
        "uploads require `content_md5` at initiate "
        "(`missing_content_md5`); the completed size must equal the size "
        "declared at creation (`size_mismatch` / `object_not_found`); on "
        "the single-upload path the stored bytes are re-verified against "
        "the presigned checksum (`content_md5_mismatch`). Part numbers "
        "outside the multipart bounds fail as `invalid_part_number`.",
        {"detail": {"error_code": "missing_content_md5"}},
    )
}

RESP_401_WEBHOOK_SIGNATURE: ErrorResponses = {
    401: _json_response(
        "Invalid or missing GitHub webhook signature. The `X-Hub-Signature-256` "
        "HMAC over the raw body did not verify — deliberately a plain message "
        "with no machine-readable code, so a prober learns nothing. Retry "
        "with the correct `STUDIO_GITHUB_WEBHOOK_SECRET`.",
        {"detail": "invalid webhook signature"},
    )
}

RESP_503_TRANSFER_STORAGE: ErrorResponses = {
    503: _json_response(
        "Object storage failed while purging a deleted transfer "
        "(`storage_unavailable`): retry the request.",
        {
            "detail": {
                "error_code": "storage_unavailable",
                "resource": "transfer",
                "action": "upload",
            }
        },
    )
}

RESP_503_WEBHOOK_NOT_CONFIGURED: ErrorResponses = {
    503: _json_response(
        "GitHub webhook ingress is not configured on this server "
        "(`STUDIO_GITHUB_WEBHOOK_SECRET` unset).",
        {"detail": {"error_code": "webhook_not_configured"}},
    )
}

RESP_413_WEBHOOK_TOO_LARGE: ErrorResponses = {
    413: _json_response(
        "Webhook body exceeds the bounded ingress size (`STUDIO_GITHUB_WEBHOOK_MAX_BODY_BYTES`).",
        {"detail": {"error_code": "webhook_body_too_large"}},
    )
}

RESP_400_WEBHOOK_MALFORMED: ErrorResponses = {
    400: _json_response(
        "Webhook delivery malformed: missing `X-GitHub-Event`/`X-GitHub-Delivery` "
        "headers (`webhook_missing_headers`) or unparsable JSON "
        "(`webhook_invalid_json`).",
        {"detail": {"error_code": "webhook_missing_headers"}},
    )
}
