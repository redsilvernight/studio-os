from __future__ import annotations

import argparse
import asyncio
import getpass
import io
import json
import os
import sys
import uuid
from collections.abc import Awaitable, Callable, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ValidationError
from studio_contracts.auth import AgentCreate
from studio_contracts.bootstrap import BootstrapFileState, OnModified
from studio_contracts.builds import BuildStatus, ProducerJobKind, ProducerJobRequest
from studio_contracts.claims import ResourceClaimCreate, ResourceType
from studio_contracts.roadmaps import TaskBrief
from studio_contracts.sessions import SessionStatus, WorkSessionCreate
from studio_contracts.tasks import TaskCreate, TaskStatus, TaskUpdate

from studio_client import machine_setup
from studio_client.agent_identity import observed_identity_request
from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig, default_config_path
from studio_client.context import (
    ContextError,
    ContextPackage,
    ContextPackageComposer,
    ContextPackageOptions,
)
from studio_client.errors import StudioApiError
from studio_client.hooks import HARNESSES, deploy_guard, deploy_hooks, detect_harnesses
from studio_client.knowledge import GraphifyGraphProvider, ScopePolicy, VaultMemoryProvider
from studio_client.opencode_plugin import deploy_plugin
from studio_client.outbox import OutboxStore, connect, default_outbox_path
from studio_client.outbox.legacy import main as legacy_outbox_main
from studio_client.recording import (
    ActiveRecordingStore,
    OutboxRecordingStore,
    RecordingError,
    RecordingProvider,
)
from studio_client.tokens import KeyringTokenStore, MissingMachineToken, origin_of

_JSON_FLAG = "--json"


def _add_json_flag(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(_JSON_FLAG, action="store_true", help="Print machine-readable JSON.")


def _add_task_brief_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--objective", help="Result expected from the task.")
    for option, name, text in (
        ("--criterion", "acceptance_criteria", "Acceptance criterion"),
        ("--file", "files", "File or folder concerned"),
        ("--reference", "source_references", "Document, decision or link to read"),
    ):
        parser.add_argument(
            option,
            dest=name,
            action="append",
            help=f"{text}; repeat for several. Replaces the whole list.",
        )
    parser.add_argument("--out-of-scope", help="What the task must not touch.")


def _idempotency_key() -> str:
    return str(uuid.uuid4())


def _parse_uuid(value: str, *, field: str) -> UUID:
    try:
        return UUID(value)
    except ValueError:
        print(f"error: invalid {field}: {value!r} is not a UUID", file=sys.stderr)
        raise SystemExit(1) from None


def _load_config() -> ClientConfig:
    try:
        return ClientConfig()  # type: ignore[call-arg]  # fields resolved from STUDIO_CLIENT_* env/TOML
    except ValidationError as exc:
        missing = ", ".join(str(error["loc"][0]) for error in exc.errors() if error["loc"])
        print(
            f"error: missing configuration ({missing or exc.errors()[0]['msg']}): "
            f"set STUDIO_CLIENT_* environment variables or {default_config_path()}",
            file=sys.stderr,
        )
        raise SystemExit(1) from None


def _print_model(model: BaseModel, *, as_json: bool) -> None:
    if as_json:
        print(json.dumps(model.model_dump(mode="json"), indent=2))
    else:
        print(model)


def _print_models(models: list[BaseModel], *, as_json: bool) -> None:
    if as_json:
        print(json.dumps([m.model_dump(mode="json") for m in models], indent=2))
    elif not models:
        print("(none)")
    else:
        for model in models:
            print(model)


async def _with_client(
    config: ClientConfig, action: Callable[[StudioApiClient], Awaitable[Any]]
) -> tuple[Any, StudioApiClient]:
    async with StudioApiClient(config, KeyringTokenStore()) as client:
        result = await action(client)
        return result, client


def _run(config: ClientConfig, action: Callable[[StudioApiClient], Awaitable[Any]]) -> Any:
    """Every subcommand's single entry into async code — `StudioApiClient`
    is async-only, but the CLI itself is a synchronous argparse program."""
    try:
        result, client = asyncio.run(_with_client(config, action))
    except MissingMachineToken as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1) from None
    except StudioApiError as exc:
        label = exc.error_code or exc.message
        print(f"error: {label} ({exc.status_code})", file=sys.stderr)
        raise SystemExit(1) from None
    if client.update_recommended:
        latest = client.latest_version or "the latest release"
        print(f"note: client {latest} is available; update recommended.", file=sys.stderr)
    return result


def login(argv: Sequence[str] | None = None) -> int:
    """Minimal enrollment gesture (sous-etape 6.1): paste the token printed
    by `studio-admin machine create` (or `POST /api/v1/machines`) once,
    store it in the OS keyring."""
    parser = argparse.ArgumentParser(
        prog="studio-client login",
        description="Store this machine's Studio OS token in the OS keyring.",
    )
    parser.add_argument(
        "--api-base-url",
        required=True,
        help="Studio OS API origin, e.g. https://vps.example.com",
    )
    args = parser.parse_args(argv)

    token = getpass.getpass("Machine token: ").strip()
    if not token:
        print("No token entered, aborting.", file=sys.stderr)
        return 1

    origin = origin_of(args.api_base_url)
    KeyringTokenStore().set_token(origin, token)
    print(f"Token stored for {origin}.")
    return 0


def setup_hooks(argv: Sequence[str] | None = None) -> int:
    """Deploy versioned session-start hooks (workflow W2b, DEC-0100) plus the
    OpenCode plugin: `agents ensure` at every harness session start, so a
    fresh machine gets a stable `agent_id` without manual wiring. Pure local
    command — no server, no secret written (the templates carry none; the
    machine token stays keyring/env). Never edits user/global account
    configs: only Studio OS's own hook/plugin files are written (DEC-0096
    boundary); the one-line harness registration is printed for the operator
    to paste."""
    parser = argparse.ArgumentParser(
        prog="studio-client setup-hooks",
        description="Deploy Studio OS session-start hooks for detected harnesses.",
    )
    parser.add_argument(
        "--harness",
        choices=[spec.harness for spec in HARNESSES],
        help="Deploy a single harness (default: all detected).",
    )
    parser.add_argument("--home", help="Home directory to deploy into (default: current user's).")
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Replace even a foreign (non-managed) hook file.",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print the plan without writing.")
    parser.add_argument(_JSON_FLAG, action="store_true", help="Print machine-readable JSON.")
    args = parser.parse_args(argv)

    home = Path(args.home).expanduser() if args.home else Path.home()
    skipped: list[str] = []
    if args.harness:
        specs = [spec for spec in HARNESSES if spec.harness == args.harness]
    else:
        installed = {
            spec.harness
            for spec in detect_harnesses(home, tuple(os.environ.get("PATH", "").split(os.pathsep)))
        }
        specs = [spec for spec in HARNESSES if spec.harness in installed]
        skipped = [spec.harness for spec in HARNESSES if spec.harness not in installed]
    result = deploy_hooks(home, specs, overwrite=args.overwrite, dry_run=args.dry_run)
    if any(spec.harness in ("claude-code", "opencode") for spec in specs):
        guard_result = deploy_guard(home, overwrite=args.overwrite, dry_run=args.dry_run)
        result.reports.extend(guard_result.reports)
    if any(spec.harness == "opencode" for spec in specs):
        plugin_result = deploy_plugin(home, overwrite=args.overwrite, dry_run=args.dry_run)
        result.reports.extend(plugin_result.reports)
    hints = {spec.harness: spec.register_hint for spec in HARNESSES}
    if args.json:
        payload = result.to_dict()
        payload["skipped"] = skipped
        print(json.dumps(payload, indent=2))
    else:
        for report in result.reports:
            line = f"{report.harness}: {report.status} ({report.target})"
            if report.detail:
                line += f" — {report.detail}"
            print(line)
        for name in skipped:
            print(f"{name}: skipped (harness not detected under {home})")
        if result.reports and not args.dry_run:
            for report in result.reports:
                hint = hints.get(report.harness, "")
                if hint:
                    print(f"Next ({report.harness}): " + hint.format(target=report.target))
    return 0


def versioning(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="studio-client versioning")
    sub = parser.add_subparsers(dest="action", required=True)
    status = sub.add_parser("status", help="Diagnose Git without changing anything.")
    status.add_argument("--path", action="append", default=[])
    _add_json_flag(status)
    configure = sub.add_parser(
        "configure", help="Configure Git identity after explicit confirmation."
    )
    configure.add_argument("--scope", choices=("local", "global"), required=True)
    configure.add_argument("--name", required=True)
    configure.add_argument("--email", required=True)
    configure.add_argument("--repo", default=".")
    configure.add_argument("--home", default=str(Path.home()))
    configure.add_argument("--confirm", action="store_true")
    _add_json_flag(configure)
    init = sub.add_parser("init", help="Initialize a local Git repository after confirmation.")
    init.add_argument("--path", default=".")
    init.add_argument("--branch")
    init.add_argument("--confirm", action="store_true")
    _add_json_flag(init)
    args = parser.parse_args(argv)
    path_dirs = tuple(os.environ.get("PATH", "").split(os.pathsep))
    result: BaseModel | dict[str, object]
    if args.action == "status":
        roots = tuple(Path(value).expanduser() for value in args.path) or (Path.cwd(),)
        result = machine_setup.probe_versioning(Path.home(), roots, path_dirs)
    elif args.action == "configure":
        try:
            result = machine_setup.configure_versioning(
                Path(args.home).expanduser(),
                Path(args.repo).expanduser() if args.scope == "local" else None,
                scope=args.scope,
                name=args.name,
                email=args.email,
                confirm=args.confirm,
                path_dirs=path_dirs,
            )
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
    else:
        try:
            result = machine_setup.init_versioning(
                Path(args.path), branch=args.branch, confirm=args.confirm, path_dirs=path_dirs
            )
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
    payload = result.model_dump(mode="json") if isinstance(result, BaseModel) else result
    print(json.dumps(payload, indent=2) if args.json else payload)
    return 0 if payload.get("ok", payload.get("state") == "checked") else 1


def _projects_list(args: argparse.Namespace, config: ClientConfig) -> None:
    projects = _run(config, lambda client: client.list_projects())
    _print_models(projects, as_json=args.json)


def _tasks_list(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id") if args.project_id else None
    tasks = _run(
        config,
        lambda client: client.list_tasks(
            project_id=project_id, limit=args.limit, offset=args.offset
        ),
    )
    _print_models(tasks, as_json=args.json)


def _tasks_show(args: argparse.Namespace, config: ClientConfig) -> None:
    task_id = _parse_uuid(args.task_id, field="task_id")
    task = _run(config, lambda client: client.get_task(task_id))
    _print_model(task, as_json=args.json)


def _task_brief(args: argparse.Namespace) -> dict[str, Any]:
    """Only the options given: an empty value (`--objective ""`) clears the field."""
    brief = {
        name: value for name in TaskBrief.model_fields if (value := getattr(args, name)) is not None
    }
    try:
        TaskBrief.model_validate(brief)
    except ValidationError as exc:
        error = exc.errors()[0]
        print(f"error: invalid {error['loc'][0]}: {error['msg']}", file=sys.stderr)
        raise SystemExit(1) from None
    return brief


def _tasks_create(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id")
    task_in = TaskCreate(
        project_id=project_id, title=args.title, description=args.description, **_task_brief(args)
    )
    key = _idempotency_key()
    task = _run(config, lambda client: client.create_task(task_in, idempotency_key=key))
    _print_model(task, as_json=args.json)


def _tasks_update(args: argparse.Namespace, config: ClientConfig) -> None:
    task_id = _parse_uuid(args.task_id, field="task_id")
    fields: dict[str, Any] = {}
    if args.title is not None:
        fields["title"] = args.title
    if args.description is not None:
        fields["description"] = args.description
    fields.update(_task_brief(args))
    if args.status is not None:
        fields["status"] = TaskStatus(args.status)
    task_update = TaskUpdate(**fields)
    task = _run(
        config,
        lambda client: client.update_task(
            task_id, task_update, if_match_version=args.if_match_version
        ),
    )
    _print_model(task, as_json=args.json)


def _tasks_claim(args: argparse.Namespace, config: ClientConfig) -> None:
    task_id = _parse_uuid(args.task_id, field="task_id")
    task = _run(config, lambda client: client.claim_task(task_id))
    _print_model(task, as_json=args.json)


def _tasks_release(args: argparse.Namespace, config: ClientConfig) -> None:
    task_id = _parse_uuid(args.task_id, field="task_id")
    task = _run(config, lambda client: client.release_task(task_id))
    _print_model(task, as_json=args.json)


def _sessions_list(args: argparse.Namespace, config: ClientConfig) -> None:
    task_id = _parse_uuid(args.task_id, field="task_id") if args.task_id else None
    sessions = _run(config, lambda client: client.list_sessions(task_id=task_id))
    _print_models(sessions, as_json=args.json)


def _sessions_start(args: argparse.Namespace, config: ClientConfig) -> None:
    if config.machine_id is None:
        print(
            "No machine_id configured. Set STUDIO_CLIENT_MACHINE_ID or the "
            "config file's machine_id before starting a session.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    task_id = _parse_uuid(args.task_id, field="task_id")
    agent_id = _parse_uuid(args.agent_id, field="agent_id") if args.agent_id else None
    session_in = WorkSessionCreate(task_id=task_id, machine_id=config.machine_id, agent_id=agent_id)
    key = _idempotency_key()
    session = _run(config, lambda client: client.start_session(session_in, idempotency_key=key))
    _print_model(session, as_json=args.json)


def _sessions_end(args: argparse.Namespace, config: ClientConfig) -> None:
    session_id = _parse_uuid(args.session_id, field="session_id")
    session = _run(config, lambda client: client.end_session(session_id))
    _print_model(session, as_json=args.json)


def _agents_list(args: argparse.Namespace, config: ClientConfig) -> None:
    agents = _run(config, lambda client: client.list_agents())
    _print_models(agents, as_json=args.json)


def _discover_capabilities(args: argparse.Namespace, config: ClientConfig) -> None:
    result = _run(
        config,
        lambda client: client.discover_capabilities(
            intent=args.intent,
            key=args.key,
            limit=args.limit,
        ),
    )
    if args.json:
        _print_model(result, as_json=True)
        return
    labels = {
        "available": "Disponible",
        "needs_configuration": "À configurer",
        "not_authorized": "Non autorisé",
        "unsupported": "Non pris en charge",
    }
    print(result.summary)
    for item in result.capabilities:
        print(f"{item.key}: {item.title} — {labels[item.state]} — {item.summary}")
        if item.reason:
            print(item.reason)
        if item.example:
            print(f"Exemple : {item.example}")
        for detail in item.prerequisites + item.restrictions:
            print(detail)
    for step in result.next_steps:
        print(step)
    if result.additional_available:
        print(f"{result.additional_available} autres capacités ; --limit 24 ou détail avec --key.")


def _adopt_harness_credential(
    harness: str, config: ClientConfig, *, home: Path | None = None
) -> None:
    """Session start (DEC-0104/DEC-0226): authenticate as the machine this
    harness's own MCP entry uses. The Desktop's credential would register the
    agent under a machine the harness never talks to, and `studio_start_work`
    would then refuse it with `actor_not_owned` — one agent per conversation.
    An explicit STUDIO_CLIENT_MACHINE_TOKEN always wins."""
    if os.environ.get("STUDIO_CLIENT_MACHINE_TOKEN"):
        return
    from studio_client.harness.session_credential import read_session_credential

    credential = read_session_credential(
        harness,
        home=Path.home() if home is None else home,
        origin=origin_of(config.api_base_url),
        env=os.environ,
    )
    if credential is None:
        return
    os.environ["STUDIO_CLIENT_MACHINE_TOKEN"] = credential.token
    os.environ["STUDIO_CLIENT_MACHINE_TOKEN_ORIGIN"] = credential.origin


_SINGLE_VENDOR_HARNESS_PROVIDER = {"claude-code": "anthropic", "codex": "openai"}


def _agents_ensure(args: argparse.Namespace, config: ClientConfig) -> None:
    """Session-start helper (workflow W2): find this machine's agent for a
    harness or register it (CC-1, no authority conferred), so hooks can expose
    a stable `agent_id` to `sessions start` / `studio_start_work` and
    `studio_log_ai_work`. The default stable key is stable per harness so
    a retried hook never registers a duplicate; changing the metadata with
    the default key fails explicitly with `idempotency_key_payload_mismatch`."""
    if args.harness_credential:
        _adopt_harness_credential(args.harness, config)
    if args.model_ref:
        provider, _, model = args.model_ref.rpartition("/")
        args.provider = provider or _SINGLE_VENDOR_HARNESS_PROVIDER.get(args.harness)
        args.model = model
        args.model_identity = bool(args.provider and model)
    if args.model_identity:
        identity = _run(
            config,
            lambda client: client.resolve_agent_identity(
                observed_identity_request(args.harness, args.model, args.provider)
            ),
        )
        if identity.agent is not None:
            if args.json:
                _print_model(identity.agent, as_json=True)
            else:
                print(f"Resolved model agent {identity.agent.id} ({identity.logical_harness}).")
            return
        print(
            f"Model identity unknown: {identity.reason}; using harness identity.", file=sys.stderr
        )
    agent_in = AgentCreate(
        display_name=args.display_name or f"studio-{args.harness}",
        agent_kind=args.agent_kind,
        agent_profile=args.agent_profile,
        harness=args.harness,
        provider=None if args.model_identity else args.provider,
        model=None if args.model_identity else args.model,
        stable_key=args.stable_key or f"agents-ensure-{args.harness}",
    )

    async def action(client: StudioApiClient) -> tuple[Any, bool]:
        return await client.ensure_agent(agent_in)

    agent, created = _run(config, action)
    if args.json:
        _print_model(agent, as_json=True)
    else:
        verb = "Registered" if created else "Found"
        print(f"{verb} agent {agent.id} ({agent.display_name}).")


def _claims_list(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id") if args.project_id else None
    claims = _run(config, lambda client: client.list_claims(project_id=project_id))
    _print_models(claims, as_json=args.json)


def _claims_create(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id")
    task_id = _parse_uuid(args.task_id, field="task_id") if args.task_id else None
    claim_in = ResourceClaimCreate(
        project_id=project_id,
        task_id=task_id,
        resource_path=args.resource_path,
        resource_type=ResourceType(args.resource_type),
        ttl_seconds=args.ttl_seconds,
    )
    key = _idempotency_key()
    claim = _run(config, lambda client: client.create_claim(claim_in, idempotency_key=key))
    _print_model(claim, as_json=args.json)


def _claims_renew(args: argparse.Namespace, config: ClientConfig) -> None:
    claim_id = _parse_uuid(args.claim_id, field="claim_id")
    claim = _run(config, lambda client: client.renew_claim(claim_id))
    _print_model(claim, as_json=args.json)


def _claims_release(args: argparse.Namespace, config: ClientConfig) -> None:
    claim_id = _parse_uuid(args.claim_id, field="claim_id")
    _run(config, lambda client: client.release_claim(claim_id))
    if args.json:
        print(json.dumps({"released": args.claim_id}))
    else:
        print(f"Released claim {args.claim_id}.")


def _ai_work_list(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id") if args.project_id else None
    task_id = _parse_uuid(args.task_id, field="task_id") if args.task_id else None
    entries = _run(
        config, lambda client: client.list_ai_work(project_id=project_id, task_id=task_id)
    )
    _print_models(entries, as_json=args.json)


def _ai_work_show(args: argparse.Namespace, config: ClientConfig) -> None:
    """No `GET /ai-work/{id}` endpoint exists — filters the list client-side,
    consistent with the ledger's small expected size (same caveat as the
    review queue's own AI-work aggregation, DEC-0049)."""
    work_id = _parse_uuid(args.ai_work_id, field="ai_work_id")
    entries = _run(config, lambda client: client.list_ai_work())
    match = next((entry for entry in entries if entry.id == work_id), None)
    if match is None:
        print(f"error: ai_work {args.ai_work_id} not found", file=sys.stderr)
        raise SystemExit(1)
    _print_model(match, as_json=args.json)


def _review_queue_list(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id") if args.project_id else None
    queue = _run(
        config,
        lambda client: client.get_review_queue(
            project_id=project_id, conflict_window_hours=args.conflict_window_hours
        ),
    )
    _print_models(queue.items, as_json=args.json)


def _recording_store() -> ActiveRecordingStore:
    """Local store resolving the machine's active recording. Tests override
    this factory so no real `%APPDATA%\\StudioOS\\outbox.sqlite3` is touched."""
    return OutboxRecordingStore(OutboxStore(connect(default_outbox_path())))


def _mark(args: argparse.Namespace, config: ClientConfig) -> None:
    """`studio mark "<label>"` (HUMAN/02-03): emit one
    `recording.marker.created` event, attached to the active recording when
    one is known and otherwise to the explicit `--project`/`--task`."""
    if config.machine_id is None:
        print(
            "No machine_id configured. Set STUDIO_CLIENT_MACHINE_ID or the "
            "config file's machine_id before creating a marker.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    machine_id = config.machine_id
    project_id = _parse_uuid(args.project, field="project_id") if args.project else None
    task_id = _parse_uuid(args.task, field="task_id") if args.task else None
    session_id = _parse_uuid(args.session, field="session_id") if args.session else None
    store = _recording_store()

    def action(client: StudioApiClient) -> Any:
        provider = RecordingProvider(
            client, actor_id=machine_id, machine_id=machine_id, store=store
        )
        return provider.mark(
            args.label,
            project_id=project_id,
            task_id=task_id,
            session_id=session_id,
            at=args.at,
        )

    try:
        marker = _run(config, action)
    except RecordingError as exc:
        print(f"error: {exc.message}", file=sys.stderr)
        raise SystemExit(1) from None
    if args.json:
        print(json.dumps(marker.event_payload(), indent=2))
    else:
        print(f"Marker {marker.marker_id} at {marker.timestamp.isoformat()}: {marker.label}")


def _notifications_list(args: argparse.Namespace, config: ClientConfig) -> None:
    """Alias of `review-queue list` (DEC-0051): notifications ARE the review
    queue, not a second, weaker mechanism — same client call, same output
    shape, just the human-facing name."""
    _review_queue_list(args, config)


def _timeline_list(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id")
    since = datetime.fromisoformat(args.since) if args.since else None
    timeline = _run(
        config,
        lambda client: client.get_timeline(project_id, since=since, limit=args.limit),
    )
    if args.json:
        print(json.dumps(timeline.model_dump(mode="json"), indent=2))
    elif not timeline.days:
        print("(none)")
    else:
        for day in timeline.days:
            print(f"{day.date} ({len(day.events)} event(s))")
            for event in day.events:
                print(f"  {event.event_type}\t{event.server_timestamp}")


def _context_providers(
    config: ClientConfig,
) -> tuple[VaultMemoryProvider | None, GraphifyGraphProvider | None]:
    memory: VaultMemoryProvider | None = None
    if config.knowledge_vault_path is not None:
        memory = VaultMemoryProvider(
            vault_root=config.knowledge_vault_path,
            scope=ScopePolicy(allowed_prefixes=config.knowledge_scope_allow),
        )
    graph: GraphifyGraphProvider | None = None
    if config.knowledge_graph_dir is not None:
        graph = GraphifyGraphProvider(
            graph_dir=config.knowledge_graph_dir,
            source_root=config.knowledge_source_root,
        )
    return memory, graph


def _context_generate(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id")
    task_id = _parse_uuid(args.task_id, field="task_id") if args.task_id else None
    memory_provider, graph_provider = _context_providers(config)
    options = ContextPackageOptions(
        include_memory=args.with_memory,
        include_graph=args.with_graph,
        include_git=args.with_git,
        include_library=args.with_library,
        memory_query=args.memory_query or "",
        graph_query=args.graph_query or "",
        budget_bytes=args.budget_bytes,
        events_limit=args.events_limit,
        decisions_limit=args.decisions_limit,
        ai_work_limit=args.ai_work_limit,
        memory_limit=args.memory_limit,
        graph_limit=args.graph_limit,
        git_commits_limit=args.git_commits_limit,
        library_limit=args.library_limit,
    )

    async def action(client: StudioApiClient) -> ContextPackage:
        composer = ContextPackageComposer(
            client,
            config,
            memory_provider=memory_provider,
            graph_provider=graph_provider,
        )
        return await composer.generate(project_id, task_id=task_id, options=options)

    try:
        package = _run(config, action)
    except ContextError as exc:
        print(f"error: {exc.message} ({exc.reason})", file=sys.stderr)
        raise SystemExit(1) from None

    if args.out:
        path = Path(args.out)
        path.write_text(package.to_json(indent=2), encoding="utf-8")
        if args.json:
            print(json.dumps({"written": str(path), "size_bytes": package.size_bytes()}))
        else:
            print(f"Context package written to {path} ({package.size_bytes()} bytes).")
        return

    if args.json:
        print(package.to_json(indent=2))
    else:
        print(f"Context package {package.manifest.package_id}")
        print(f"  size: {package.size_bytes()} bytes")
        print(f"  sources: {', '.join(s.kind for s in package.manifest.sources) or '(none)'}")
        if package.manifest.omitted:
            print("  omitted:")
            for omission in package.manifest.omitted:
                print(f"    - {omission.kind}: {omission.reason} ({omission.count})")


def _builds_list(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id") if args.project_id else None
    try:
        status = BuildStatus(args.status) if args.status else None
    except ValueError:
        print(f"error: unknown build status {args.status!r}", file=sys.stderr)
        raise SystemExit(1) from None
    entries = _run(
        config,
        lambda client: client.list_builds(project_id=project_id, status=status),
    )
    _print_models(entries, as_json=args.json)


def _builds_show(args: argparse.Namespace, config: ClientConfig) -> None:
    build_id = _parse_uuid(args.build_id, field="build_id")
    try:
        build = _run(config, lambda client: client.get_build(build_id))
    except StudioApiError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    _print_model(build, as_json=args.json)


def _transfers_delete(args: argparse.Namespace, config: ClientConfig) -> None:
    transfer_id = _parse_uuid(args.transfer_id, field="transfer_id")
    transfer = _run(config, lambda client: client.get_transfer(transfer_id))
    already_deleted = transfer.status == "deleted"
    if not already_deleted and not args.yes:
        if args.json or not sys.stdin.isatty():
            print(
                f"error: confirm deletion of {transfer.filename!r} with --yes; "
                "metadata is preserved",
                file=sys.stderr,
            )
            raise SystemExit(1)
        answer = input(
            f"Delete stored file {transfer.filename!r}? Metadata will be preserved. [y/N] "
        )
        if answer.strip().lower() not in {"y", "yes"}:
            print("Deletion cancelled.")
            return
    _run(config, lambda client: client.delete_transfer(transfer_id))
    result = {
        "id": str(transfer.id),
        "filename": transfer.filename,
        "status": "deleted",
        "already_deleted": already_deleted,
    }
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        state = "already deleted" if already_deleted else "deleted"
        print(f"File {transfer.filename!r}: {state}. Transfer metadata preserved.")


def _producer_run(args: argparse.Namespace, config: ClientConfig) -> None:
    project_id = _parse_uuid(args.project_id, field="project_id")
    task_id = _parse_uuid(args.task_id, field="task_id") if args.task_id else None
    job_in = ProducerJobRequest(
        project_id=project_id, kind=ProducerJobKind(args.kind), task_id=task_id
    )
    try:
        job = _run(
            config,
            lambda client: client.request_producer_job(job_in, idempotency_key=_idempotency_key()),
        )
    except StudioApiError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    _print_model(job, as_json=args.json)


def _adapters_list(args: argparse.Namespace, config: ClientConfig) -> None:
    """List the locally registered P10 adapters (open-string ids)."""
    from studio_client.adapters import get_adapter, list_adapters

    ids = list_adapters()
    if args.json:
        print(
            json.dumps([{"adapter_id": i, "managed_dir": get_adapter(i).managed_dir} for i in ids])
        )
    elif not ids:
        print("(none)")
    else:
        for adapter_id in ids:
            print(f"{adapter_id}\t{get_adapter(adapter_id).managed_dir}")


def _adapters_export(args: argparse.Namespace, config: ClientConfig | None) -> None:
    """Resolve one AgentDefinition over P7 HTTP, then project it locally
    with `studio_client.adapters` (P10/DEC-0074).

    Without `--out-dir` the artifacts print to stdout (dry-run); with it
    they materialize under the directory, confined to the adapter's
    managed dir. The adapter id is an open string — the dispatch stays
    in this local layer, never in the core."""
    from studio_client.adapters import AdapterError, get_adapter

    try:
        adapter = get_adapter(args.adapter)
    except AdapterError as exc:
        print(f"error: {exc.message} ({exc.code.value})", file=sys.stderr)
        raise SystemExit(1) from None

    project_id = _parse_uuid(args.project_id, field="project_id") if args.project_id else None
    if args.with_context and project_id is None:
        print("error: --with-context requires --project-id", file=sys.stderr)
        raise SystemExit(1)
    assert config is not None  # HTTP mode always loads configuration in main().

    async def action(client: StudioApiClient) -> Any:
        resolved = await client.resolve_agent(args.stable_key, project_id=project_id)
        context = None
        if args.with_context:
            assert project_id is not None
            memory_provider, graph_provider = _context_providers(config)
            composer = ContextPackageComposer(
                client, config, memory_provider=memory_provider, graph_provider=graph_provider
            )
            context = await composer.generate(
                project_id,
                options=ContextPackageOptions(
                    include_library=True, library_limit=args.library_limit
                ),
            )
        return adapter.translate(resolved, context=context)

    try:
        result = _run(config, action)
    except AdapterError as exc:
        print(f"error: {exc.message} ({exc.code.value})", file=sys.stderr)
        raise SystemExit(1) from None
    _print_export_result(adapter, result, args)


def _print_export_result(adapter: Any, result: Any, args: argparse.Namespace) -> None:
    """Shared dry-run / materialize tail for both export modes (P7 HTTP and
    `--from-canonical`)."""
    from studio_client.adapters import AdapterError, materialize

    if args.out_dir:
        try:
            written = materialize(
                result,
                Path(args.out_dir),
                overwrite=args.overwrite,
                managed_dir=adapter.managed_dir,
            )
        except AdapterError as exc:
            print(f"error: {exc.message} ({exc.code.value})", file=sys.stderr)
            raise SystemExit(1) from None
        if args.json:
            print(json.dumps({"written": [str(p) for p in written]}))
        else:
            for path in written:
                print(f"Wrote {path}.")
                for warning in result.warnings:
                    print(f"  warning {warning.code}: {warning.detail}")
        return

    if args.json:
        print(
            json.dumps(
                {
                    "adapter_id": result.adapter_id,
                    "artifacts": [{"path": a.path, "sha256": a.sha256} for a in result.artifacts],
                    "warnings": [{"code": w.code, "detail": w.detail} for w in result.warnings],
                },
                indent=2,
            )
        )
        return
    for artifact in result.artifacts:
        print(f"--- {artifact.path} ---")
        print(artifact.content)
    for warning in result.warnings:
        print(f"warning {warning.code}: {warning.detail}")


def _projection_bundle(args: argparse.Namespace, config: ClientConfig | None) -> Any:
    """The projection source is the Library resolution of `--project-id`."""
    from studio_client.projection_source import fetch_projection_bundle

    assert config is not None  # Library fetch needs the API configuration.
    project_id = _parse_uuid(args.project_id, field="project_id")

    async def action(client: StudioApiClient) -> Any:
        return await fetch_projection_bundle(client, project_id)

    return _run(config, action)


def _projection_manifest(args: argparse.Namespace) -> Any:
    """The manifest file when present, else all local adapters."""
    from studio_client.adapters import list_adapters
    from studio_client.bootstrap import load_manifest, make_manifest, manifest_path

    if not manifest_path(args.repo_root).is_file():
        return make_manifest("library-projection", "Library projection", list(list_adapters()))
    return load_manifest(args.repo_root)


def _adapters_check(args: argparse.Namespace, config: ClientConfig | None) -> None:
    """Anti-drift gate (P3.7): managed harness files must equal a fresh
    projection of the Library resolution of `--project-id`. Never merges —
    reports every mismatch and exits non-zero. A target its adapter cannot
    represent is listed as skipped, not as a mismatch."""
    from studio_client.adapters_check import check_adapters

    outcome = check_adapters(
        Path(args.repo_root),
        _projection_bundle(args, config),
        adapter_id=args.adapter,
        stable_key=args.stable_key,
    )
    checked = outcome.checked
    failures = list(outcome.failures)
    if args.json:
        skipped = list(outcome.skipped)
        print(json.dumps({"checked": checked, "failures": failures, "skipped": skipped}, indent=2))
    else:
        for item in outcome.skipped:
            print(f"skipped: {item['adapter']}/{item['key']}: {item['error']}")
        for failure in failures:
            print(f"drift: {failure['adapter']}/{failure['key']}: {failure['error']}")
        print(f"checked {checked}, failures {len(failures)}")
    if failures:
        raise SystemExit(1)


def _registered_workspace(
    args: argparse.Namespace, config: ClientConfig | None
) -> tuple[Path, Any] | None:
    """The machine-local registry and the workspace registered for `--repo-root`,
    or None when this folder is not registered (or no profile is configured)."""
    from studio_contracts.local.identity import ProfileRef

    from studio_client.bootstrap_workspace import WorkspaceBootstrapError, find_workspace

    if config is None:
        try:
            config = ClientConfig()  # type: ignore[call-arg]
        except ValidationError:
            return None
    registry_dir = Path(args.registry_dir) if args.registry_dir else default_config_path().parent
    profile = ProfileRef(profile_id=config.profile_id, server_origin=origin_of(config.api_base_url))
    try:
        return registry_dir, find_workspace(registry_dir, profile, args.repo_root)
    except WorkspaceBootstrapError:
        return None


def _bootstrap_init(args: argparse.Namespace, config: ClientConfig | None) -> None:
    """Write the `.studio/bootstrap.json` manifest (P3, offline)."""
    from studio_client.adapters import list_adapters
    from studio_client.bootstrap import (
        BootstrapError,
        make_manifest,
        origin_repository,
        write_manifest,
    )

    known = set(list_adapters())
    harnesses = args.harness
    if not harnesses:
        from studio_client.bootstrap_workspace import build_harness_service, detect_harness_ids

        registered = _registered_workspace(args, config)
        if registered is not None:
            registry_dir, workspace = registered
            detected = detect_harness_ids(build_harness_service(registry_dir, workspace), workspace)
            harnesses = [harness for harness in detected if harness in known]
            if not harnesses:
                print("error: no harness detected on this machine; use --harness", file=sys.stderr)
                raise SystemExit(1)
        else:
            harnesses = sorted(known)
    unknown = [harness for harness in harnesses if harness not in known]
    if unknown:
        print(
            f"error: unknown harness {'/'.join(unknown)}; known: {', '.join(sorted(known))}",
            file=sys.stderr,
        )
        raise SystemExit(1)
    manifest = make_manifest(
        args.project_slug,
        args.project_name,
        harnesses,
        description=args.description,
        repository=origin_repository(args.repo_root),
        on_modified=OnModified(args.on_modified),
    )
    try:
        path = write_manifest(args.repo_root, manifest, overwrite=args.overwrite)
    except BootstrapError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if args.json:
        print(json.dumps({"manifest": str(path), "harnesses": harnesses}))
    else:
        print(f"Wrote {path} (harnesses: {', '.join(harnesses)}).")


def _missing_harnesses(
    args: argparse.Namespace, config: ClientConfig | None, manifest: Any
) -> list[str]:
    from studio_client.bootstrap_workspace import build_harness_service, detect_harness_ids

    registered = _registered_workspace(args, config)
    if registered is None:
        return []
    registry_dir, workspace = registered
    detected = set(detect_harness_ids(build_harness_service(registry_dir, workspace), workspace))
    return sorted(ref.id for ref in manifest.harnesses if ref.id not in detected)


def _bootstrap_report(
    args: argparse.Namespace, config: ClientConfig | None, *, emit_diff: bool
) -> None:
    from studio_client.bootstrap import BootstrapError, diff_text, observe, plan_files

    try:
        bundle = _projection_bundle(args, config)
        manifest = _projection_manifest(args)
        planned = plan_files(args.repo_root, manifest, bundle)
        report = observe(args.repo_root, manifest, planned=planned)
        diff = diff_text(args.repo_root, manifest, planned=planned) if emit_diff else ""
    except BootstrapError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if args.json:
        payload: dict[str, Any] = {"report": report.model_dump(mode="json")}
        payload["missing_harnesses"] = _missing_harnesses(args, config, manifest)
        if emit_diff:
            payload["diff"] = diff
        print(json.dumps(payload, indent=2))
    elif emit_diff:
        print(diff if diff else "no changes")
    else:
        for observed in report.files:
            suffix = f"  ({observed.message})" if observed.message else ""
            print(f"{observed.state.value:11} {observed.path}{suffix}")
        for conflict in report.conflicts:
            if conflict.blocking:
                print(f"conflict {conflict.code.value} {conflict.path or ''}".rstrip())
        summary = report.summary
        print(
            f"absent={summary.absent} obsolete={summary.obsolete} "
            f"modified={summary.modified} incompatible={summary.incompatible} "
            f"up_to_date={summary.up_to_date}"
        )
    missing = _missing_harnesses(args, config, manifest)
    if missing and not args.json:
        print(f"harnesses declared but not detected: {', '.join(missing)}")
    settled = (BootstrapFileState.UP_TO_DATE, BootstrapFileState.INCOMPATIBLE)
    drifted = any(f.state not in settled for f in report.files)
    if drifted or any(c.blocking for c in report.conflicts) or report.needs_confirmation:
        raise SystemExit(1)


def _bootstrap_check(args: argparse.Namespace, config: ClientConfig | None) -> None:
    _bootstrap_report(args, config, emit_diff=False)


def _bootstrap_diff(args: argparse.Namespace, config: ClientConfig | None) -> None:
    _bootstrap_report(args, config, emit_diff=True)


def _wire_mcp(args: argparse.Namespace, config: ClientConfig | None, manifest: Any) -> list[Any]:
    from studio_client.bootstrap_workspace import (
        WorkspaceBootstrapError,
        build_harness_service,
        detect_harness_ids,
        wire_mcp,
    )

    registered = _registered_workspace(args, config)
    if registered is None:
        print(
            "error: --wire-mcp needs a registered workspace; run `workspaces register` first",
            file=sys.stderr,
        )
        raise SystemExit(1)
    registry_dir, workspace = registered
    service = build_harness_service(registry_dir, workspace)
    declared = {ref.id for ref in manifest.harnesses}
    targets = [h for h in detect_harness_ids(service, workspace) if h in declared]
    try:
        return wire_mcp(service, workspace, targets, confirm=args.yes)
    except WorkspaceBootstrapError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None


def _bootstrap_sync(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_client.bootstrap import (
        BootstrapError,
        apply_files,
        observe,
        plan_files,
    )
    from studio_client.repo_git import RepoGitError
    from studio_client.repo_projection import RepoProjectionError, sync_repo

    try:
        bundle = _projection_bundle(args, config)
        manifest = _projection_manifest(args)
        planned = plan_files(args.repo_root, manifest, bundle)
        report = observe(args.repo_root, manifest, planned=planned)
        written = apply_files(
            args.repo_root,
            manifest,
            report,
            planned=planned,
            confirm=args.yes,
            overwrite=args.overwrite,
        )
        layer = sync_repo(Path(args.repo_root), bundle, overwrite=args.overwrite)
    except (BootstrapError, RepoGitError, RepoProjectionError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    written += [path for path in layer.written if path not in written]
    wirings = _wire_mcp(args, config, manifest) if args.wire_mcp else []
    skipped = [f for f in report.files if f.state is BootstrapFileState.INCOMPATIBLE]
    if args.json:
        mcp = [
            {"adapter_id": w.adapter_id, "applied": w.applied, "changes": len(w.plan.changes)}
            for w in wirings
        ]
        print(
            json.dumps(
                {
                    "written": written,
                    "removed": layer.removed,
                    "modified": layer.modified,
                    "tracked": layer.tracked,
                    "notices": layer.notices,
                    "skipped": [f.path for f in skipped],
                    "mcp": mcp,
                }
            )
        )
        return
    for path in written:
        print(f"Wrote {path}.")
    for observed in skipped:
        print(f"Skipped incompatible {observed.path}  ({observed.message})")
    for path in layer.removed:
        print(f"Removed {path}.")
    for path in layer.modified:
        print(f"Kept {path}: edited locally (--overwrite {path} replaces it).")
    for path in layer.tracked:
        print(f"Kept {path}: followed by Git.")
    for notice in layer.notices:
        print(notice)
    if not written and not layer.removed:
        print("Already up to date.")
    for wiring in wirings:
        if wiring.applied:
            print(f"MCP wired for {wiring.adapter_id}.")
        elif wiring.plan.changes:
            print(f"MCP wiring for {wiring.adapter_id} planned (rerun with --yes to apply).")
        else:
            print(f"MCP already wired for {wiring.adapter_id}.")


def _bootstrap_rollback(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_client.bootstrap import BootstrapError, list_backups, rollback
    from studio_client.repo_git import RepoGitError, local_state

    _ = config
    if args.list:
        backups = list_backups(args.repo_root)
        if args.json:
            payload: dict[str, Any] = {
                "backups": [
                    {
                        "id": backup.directory.name,
                        "created_at": backup.created_at,
                        "status": backup.status,
                        "entries": len(backup.entries),
                    }
                    for backup in backups
                ]
            }
            print(json.dumps(payload, indent=2))
        elif not backups:
            print("No bootstrap backups.")
        else:
            for backup in backups:
                print(f"{backup.directory.name} {backup.status} {len(backup.entries)} files")
        return
    try:
        undone = rollback(
            args.repo_root,
            backup_id=args.backup_id,
            force=args.force,
            paused=local_state(Path(args.repo_root), Path.home()).paused,
        )
    except (BootstrapError, RepoGitError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if args.json:
        print(json.dumps({"rolled_back": undone}))
    elif undone:
        for path in undone:
            print(f"Rolled back {path}.")
        print("Automatic updates are paused here until the next `bootstrap sync`.")
    else:
        print("Nothing to roll back.")


def _bootstrap_scan(args: argparse.Namespace, config: ClientConfig | None) -> None:
    """Scan the committed shared AI configuration for absolute paths/secrets (P8)."""
    from studio_client.bootstrap import BootstrapError
    from studio_client.team_rebuild import scan_committed_files

    _ = config
    try:
        issues = scan_committed_files(args.repo_root)
    except BootstrapError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if args.json:
        print(json.dumps({"issues": [vars(issue) for issue in issues]}))
    else:
        for issue in issues:
            print(f"{issue.kind}\t{issue.path}:{issue.line}")
        if not issues:
            print("Committed files are clean.")
    if issues:
        raise SystemExit(1)


def _bootstrap_rebuild(args: argparse.Namespace, config: ClientConfig) -> None:
    """Rebuild this machine's configuration from the committed manifest (P8)."""
    from studio_contracts.local.identity import ProfileRef
    from studio_workspaces import WorkspaceStoreError

    from studio_client.bootstrap import BootstrapError
    from studio_client.team_rebuild import rebuild

    project_id = _parse_uuid(args.project_id, field="project_id")
    registry_dir = Path(args.registry_dir) if args.registry_dir else default_config_path().parent
    bundle = _projection_bundle(args, config)
    try:
        profile = ProfileRef(
            profile_id=config.profile_id, server_origin=origin_of(config.api_base_url)
        )
        result = rebuild(
            args.repo_root, registry_dir, profile, project_id, bundle, confirm=args.yes
        )
    except BootstrapError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    except WorkspaceStoreError as exc:
        print(f"error: {exc} ({exc.code.value})", file=sys.stderr)
        raise SystemExit(1) from None
    summary = {
        "workspace": result.registration.action.value,
        "workspace_id": str(result.registration.config.workspace_id),
        "written": result.written,
    }
    if args.json:
        print(json.dumps(summary))
    else:
        print(f"workspace {summary['workspace']} ({summary['workspace_id']})")
        for path in result.written:
            print(f"Wrote {path}.")
        if not result.written:
            print("Already up to date.")


def _workspaces_register(args: argparse.Namespace, config: ClientConfig) -> None:
    from studio_contracts.local.identity import ProfileRef
    from studio_workspaces import WorkspaceStoreError, register_workspace

    project_id = _parse_uuid(args.project_id, field="project_id")
    registry_dir = Path(args.registry_dir) if args.registry_dir else default_config_path().parent
    try:
        profile = ProfileRef(
            profile_id=config.profile_id, server_origin=origin_of(config.api_base_url)
        )
        result = register_workspace(
            registry_dir, profile, project_id, args.path, project_slug=args.slug
        )
    except WorkspaceStoreError as exc:
        print(f"error: {exc} ({exc.code.value})", file=sys.stderr)
        raise SystemExit(1) from None
    except ValidationError as exc:
        print(f"error: invalid workspace: {exc.errors()[0]['msg']}", file=sys.stderr)
        raise SystemExit(1) from None
    summary = {
        "action": result.action.value,
        "workspace_id": str(result.config.workspace_id),
        "project_id": str(result.config.project_id),
        "workspace_root": result.config.roots.workspace_root,
        "watchers": result.config.features.watchers,
    }
    if args.json:
        print(json.dumps(summary))
    else:
        print(f"{summary['action']}	{summary['workspace_id']}	{summary['workspace_root']}")


def _workspaces_check(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_client.follow_check import FollowStatus, check_followed

    registry_dir = Path(args.registry_dir) if args.registry_dir else default_config_path().parent
    result = check_followed(Path(args.path).resolve(), registry_dir)
    summary = {
        "status": result.status.value,
        "project_id": str(result.project_id) if result.project_id else None,
        "server_origin": result.server_origin,
        "app_origin": result.app_origin,
        "observed_commit": result.observed_commit,
    }
    print(json.dumps(summary) if args.json else f"{summary['status']}	{args.path}")
    if result.status is not FollowStatus.FOLLOWED:
        raise SystemExit(1)


def _workspaces_auto_link(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_client.auto_link import AutoLinkStatus, auto_link

    registry_dir = Path(args.registry_dir) if args.registry_dir else default_config_path().parent
    result = auto_link(Path(args.path).resolve(), registry_dir)
    summary = {
        "status": result.status.value,
        "project_id": str(result.project_id) if result.project_id else None,
        "server_origin": result.server_origin,
        "config_written": result.config_written,
        "detail": result.detail,
    }
    print(json.dumps(summary) if args.json else f"{summary['status']}	{result.detail}")
    ok = (AutoLinkStatus.LINKED, AutoLinkStatus.ALREADY_LINKED)
    if result.status not in ok and result.status is not AutoLinkStatus.NO_PROJECT_ID:
        raise SystemExit(1)


def _workspaces_auto_link_consent(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_workspaces import read_app_origin

    from studio_client import auto_link

    registry_dir = Path(args.registry_dir) if args.registry_dir else default_config_path().parent
    if args.action == "revoke":
        print("revoked" if auto_link.revoke_consent(registry_dir) else "no consent recorded")
        return
    if args.action == "status":
        print(auto_link.read_consent(registry_dir) or "none")
        return
    origin = (
        origin_of(args.api_base_url)
        if args.api_base_url
        else read_app_origin(registry_dir) or auto_link.mcp_origin(Path.cwd(), Path.home())
    )
    if origin is None:
        print("error: no studio-os MCP url found; pass --api-base-url", file=sys.stderr)
        raise SystemExit(1)
    if not args.yes:
        if not sys.stdin.isatty():
            print(
                "error: confirmation needed; rerun with --yes after the user agrees",
                file=sys.stderr,
            )
            raise SystemExit(1)
        answer = input(
            f"Link repos declaring a Studio OS project automatically, API {origin}? [y/N] "
        )
        if answer.strip().lower() not in ("y", "yes", "o", "oui"):
            print("refused")
            raise SystemExit(1)
    auto_link.grant_consent(registry_dir, origin)
    print(f"granted	{origin}")


def _optional_config() -> ClientConfig | None:
    """This machine's configuration when it has one, without failing the
    command: a prune must stay runnable on a machine that never enrolled, with
    the missing session check reported rather than fatal."""
    try:
        return ClientConfig()  # type: ignore[call-arg]
    except ValidationError:
        return None


async def _active_session_task_ids(config: ClientConfig) -> list[UUID]:
    """Task ids whose work session is still active — the server decides what
    "active" means, so a forgotten session is not decided by the client."""
    async with StudioApiClient(config, KeyringTokenStore()) as client:
        sessions = await client.list_sessions()
    return [session.task_id for session in sessions if session.status == SessionStatus.ACTIVE]


def _worktrees_prune(args: argparse.Namespace, config: ClientConfig | None) -> None:
    """Preview (default) or remove the task worktrees a launch left behind.
    Dry-run is the default: `--confirm` must carry the digest the preview
    printed, and that digest is bound to the state it read, so a worktree that
    changed since is kept rather than removed.

    A work session the operator forgot to name is still live work, so the
    active ones are read from the API; `--confirm` refuses to delete anything
    without that check unless `--offline` says to accept the blind spot."""
    from studio_client.daemon.worktree_retention import (
        RetentionError,
        apply_cleanup,
        plan_cleanup,
    )

    active = [_parse_uuid(value, field="--active-task") for value in args.active_task or []]
    settings = None if args.offline else (config or _optional_config())
    verified = False
    if settings is None:
        unverified = "--offline" if args.offline else "no Studio API configuration"
    else:
        unverified = ""
        try:
            live = asyncio.run(_active_session_task_ids(settings))
        except (StudioApiError, MissingMachineToken) as exc:
            unverified = f"the Studio API is unreachable ({exc})"
        else:
            active.extend(live)
            verified = True
    if args.confirm and not verified and not args.offline:
        print(
            "error: --confirm needs the live sessions from the Studio API and "
            f"{unverified}; rerun with --offline to prune without that check",
            file=sys.stderr,
        )
        raise SystemExit(1)
    if not verified:
        print(
            f"warning: sessions actives non vérifiées — {unverified}; a running session's "
            "worktree can be reported removable (pass --active-task to protect one)",
            file=sys.stderr,
        )

    try:
        plan = plan_cleanup(args.repo_root, active_task_ids=active)
        result = (
            apply_cleanup(args.repo_root, plan, confirm_digest=args.confirm)
            if args.confirm
            else None
        )
    except RetentionError as exc:
        print(f"error: {exc} ({exc.reason})", file=sys.stderr)
        raise SystemExit(1) from None

    def rows(entries: Any) -> list[dict[str, Any]]:
        return [
            {
                "path": str(entry.path),
                "branch": entry.branch,
                "task_id_prefix": entry.task_id_prefix,
                "reasons": list(entry.reasons),
            }
            for entry in entries
        ]

    payload: dict[str, Any] = {
        "repo_root": str(plan.repo_root),
        "digest": plan.digest,
        "active_task_ids": [str(task_id) for task_id in sorted(active)],
        "sessions_verified": verified,
        "candidates": rows(plan.candidates),
        "excluded": rows([entry for entry in plan.entries if not entry.removable]),
        "applied": None
        if result is None
        else {
            "removed": [str(path) for path in result.removed],
            "deleted_branches": list(result.deleted_branches),
            "refused": list(result.refused),
        },
    }
    if args.json:
        print(json.dumps(payload, indent=2))
        return
    for entry in plan.candidates:
        print(f"candidate\t{entry.path}\t{entry.branch or ''}")
    for entry in plan.entries:
        if not entry.removable:
            print(f"excluded\t{entry.path}\t{', '.join(entry.reasons)}")
    print(f"digest: {plan.digest}")
    if result is None:
        print(f"{len(plan.candidates)} candidate(s); rerun with --confirm {plan.digest} to remove")
        return
    for path in result.removed:
        print(f"removed {path}")
    for branch in result.deleted_branches:
        print(f"deleted branch {branch}")
    for refusal in result.refused:
        print(f"refused: {refusal}", file=sys.stderr)
    if result.refused:
        raise SystemExit(1)


def _completion_check(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_contracts.completion import CompletionEvidence, check_completion

    _ = config
    try:
        with Path(args.file).open("rb") as source:
            raw = source.read(131073)
        if len(raw) > 131072:
            raise ValueError("completion evidence too large")
        evidence = CompletionEvidence.model_validate_json(raw)
    except (OSError, ValueError):
        raise SystemExit(
            "invalid_completion_evidence: check file, format and 128 KiB limit"
        ) from None
    report = check_completion(evidence)
    print(report.model_dump_json(indent=2))
    if not report.ready:
        raise SystemExit(1)


def _library_restore(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_client.bootstrap import BootstrapError
    from studio_client.projection_backups import list_projection_backups, restore_projection_backup

    _ = config
    try:
        home = Path(args.home).expanduser().resolve()
        if args.list:
            journals = list_projection_backups(home)
            print(
                json.dumps(
                    {
                        "backups": [
                            {
                                "id": item.directory.name,
                                "created_at": item.created_at,
                                "status": item.status,
                                "files": [entry.path for entry in item.entries],
                            }
                            for item in journals[:20]
                        ],
                        "additional_available": max(0, len(journals) - 20),
                    },
                    indent=2,
                )
            )
            return
        restored = restore_projection_backup(home, args.backup_id)
        print(json.dumps({"restored": restored}, indent=2))
    except (BootstrapError, OSError) as exc:
        print(f"projection_restore_failed: {exc}", file=sys.stderr)
        raise SystemExit(1) from None


def _library_migrate(args: argparse.Namespace, config: ClientConfig | None) -> None:
    """The exact list by default; `--confirm <fingerprint>` writes that list only."""
    from studio_contracts.local.identity import ProfileRef

    from studio_client.bootstrap import BootstrapError
    from studio_client.daemon.skills_bridge import (
        _SKILL_LIMIT,
        _set_invalid_aside,
        fetch_library_projections,
    )
    from studio_client.hook_sync import fetch_hook_projections
    from studio_client.migration import (
        Checkout,
        MigrationError,
        MigrationPlan,
        apply_migration,
        plan_migration,
        registered_checkouts,
    )
    from studio_client.projection_source import fetch_projection_bundle
    from studio_client.skill_sync import SkillSyncError

    assert config is not None  # Library fetch needs the API configuration.
    home = Path(args.home).expanduser().resolve()
    registry_dir = Path(args.registry_dir) if args.registry_dir else default_config_path().parent
    profile = ProfileRef(profile_id=config.profile_id, server_origin=origin_of(config.api_base_url))
    targets, gone = registered_checkouts(registry_dir, profile)
    skipped = {Path(path).resolve() for path in args.skip_repo}
    if unknown := skipped - {target.repo_path for target in targets}:
        print(f"library_migrate_failed: dépôt non enregistré : {min(unknown)}", file=sys.stderr)
        raise SystemExit(1)
    reports = [(path, "dossier enregistré introuvable : déplacé ou supprimé") for path in gone]
    reports += [(path, "écarté par --skip-repo") for path in sorted(skipped)]
    targets = [target for target in targets if target.repo_path not in skipped]

    async def fetch(client: StudioApiClient) -> Any:
        items, invalid = _set_invalid_aside(
            await fetch_library_projections(client, None, limit=_SKILL_LIMIT)
        )
        hooks = await fetch_hook_projections(client, None, invalid=invalid)
        bundles = {}
        for project_id in dict.fromkeys(target.project_id for target in targets):
            try:
                bundles[project_id] = await fetch_projection_bundle(client, project_id)
            except StudioApiError as exc:
                unread[project_id] = exc.error_code or exc.message
        return items, hooks, invalid, bundles

    unread: dict[UUID, str] = {}
    items, hooks, invalid, bundles = _run(config, fetch)
    reports += [(home, f"version invalide dans la Library, laissée de côté : {k}") for k in invalid]
    reports += [
        (target.repo_path, f"projet non lu sur le serveur : {unread[target.project_id]}")
        for target in targets
        if target.project_id in unread
    ]
    checkouts = [
        Checkout(target.repo_path, bundles[target.project_id])
        for target in targets
        if target.project_id in bundles
    ]

    def plan() -> MigrationPlan:
        return plan_migration(home, items, checkouts, hooks=hooks, reports=reports)

    try:
        if args.confirm is None:
            # Redirected to a file, Windows would write its own code page.
            if isinstance(sys.stdout, io.TextIOWrapper):
                sys.stdout.reconfigure(encoding="utf-8")
            print("\n".join(plan().lines()))
            return
        result = apply_migration(home, plan, args.confirm)
    except (MigrationError, BootstrapError, SkillSyncError, OSError) as exc:
        print(f"library_migrate_failed: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    print(f"{len(result.done)} fichiers traités. Sauvegarde : {result.backup or 'inutile'}")
    for line in [*result.notices, *(f"non traité : {step.target}" for step in result.left)]:
        print(line)
    if result.left or result.notices:
        raise SystemExit(1)


def _library_migrate_rollback(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_client.migration import MigrationError, rollback_migration

    _ = config
    try:
        result = rollback_migration(Path(args.home).expanduser())
    except (MigrationError, OSError, ValueError, KeyError) as exc:
        print(f"library_migrate_rollback_failed: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    print(f"{len(result.restored)} fichiers remis. Sauvegarde : {result.backup}")
    for path in result.kept:
        print(f"conservé, modifié depuis : {path}")
    for path in result.unreachable:
        print(f"dossier introuvable, à relancer ensuite : {path}")
    if result.kept or result.unreachable:
        raise SystemExit(1)


def _library_profile_preview(args: argparse.Namespace, config: ClientConfig | None) -> None:
    from studio_contracts.profiles import MachinePolicy
    from studio_contracts.work_profile_pack import WorkProfilePack, WorkProfilePackRequest

    try:
        with Path(args.file).open("rb") as source:
            raw = source.read(131073)
        if len(raw) > 131072:
            raise ValueError("pack too large")
        pack = WorkProfilePack.model_validate_json(raw)
        policy_raw = b'{"opt_in":false,"max_concurrent":1}'
        if args.policy:
            with Path(args.policy).open("rb") as source:
                policy_raw = source.read(131073)
        if len(policy_raw) > 131072:
            raise ValueError("policy too large")
        request = WorkProfilePackRequest(
            pack=pack,
            machine_policy=MachinePolicy.model_validate_json(policy_raw),
            project_id=UUID(args.project_id) if args.project_id else None,
        )
    except OSError:
        raise SystemExit("work_profile_pack_unavailable: cannot read the selected files") from None
    except ValueError:
        raise SystemExit(
            "invalid_work_profile_pack: check JSON, format, references and the 128 KiB file limit"
        ) from None
    if args.validate_only:
        print(
            json.dumps(
                {
                    "valid": True,
                    "format": pack.format,
                    "mutates": False,
                    "authoritative": False,
                    "server_checked": False,
                }
            )
        )
        return
    if config is None:
        raise SystemExit("server_configuration_required")

    async def action(client: StudioApiClient) -> Any:
        return await client.preview_work_profile_pack(request)

    result = _run(config, action)
    print(result.model_dump_json(indent=2))


def _library_dependency_updates(args: argparse.Namespace, config: ClientConfig) -> None:
    async def action(client: StudioApiClient) -> Any:
        return await client.preview_dependency_updates(
            UUID(args.resource_id), args.version, limit=args.limit, offset=args.offset
        )

    result = _run(config, action)
    print(result.model_dump_json(indent=2))


_SKILL_TARGET_LABELS = {"opencode": "opencode(~/.config/opencode/skills)"}


def _skills_command(args: argparse.Namespace, config: ClientConfig) -> None:
    """Inspect or synchronize active Studio Library skills for local harnesses."""
    from studio_client.skill_sync import (
        SkillSyncError,
        apply_skill_sync,
        diff_skill_plan,
        fetch_skill_projections,
        plan_skill_sync,
    )

    async def action(client: StudioApiClient) -> Any:
        return await fetch_skill_projections(client, None, limit=args.library_limit)

    try:
        if args.skills_command == "revert":
            from studio_client.daemon.skills_bridge import revert_override

            result = _run(
                config,
                lambda client: revert_override(
                    client,
                    Path(args.home),
                    args.kind,
                    args.stable_key,
                    include_opencode=not args.no_opencode,
                    limit=args.library_limit,
                ),
            )
            print(
                f"reverted {args.kind} {args.stable_key} to the common version; "
                f"wrote {len(result.written)} files; backups restorable with `library restore`"
            )
            return
        projections = _run(config, action)
        plan = plan_skill_sync(Path(args.home), projections, include_opencode=not args.no_opencode)
        if args.skills_command == "diff":
            print(diff_skill_plan(plan), end="")
            return
        if args.skills_command == "sync":
            result = apply_skill_sync(plan, overwrite=args.overwrite)
            payload = {
                "skills": len(plan.entries),
                "written": [str(path) for path in result.written],
                "backups": [str(path) for path in result.backups],
                "removed": [str(path) for path in result.removed],
                "conflicts": [str(path) for path in result.conflicts],
                "retry": [str(path) for path in result.retry],
                "manifest": str(result.manifest_path),
            }
            if args.json:
                print(json.dumps(payload, indent=2))
            else:
                print(
                    f"synchronized {payload['skills']} skills; "
                    f"wrote {len(result.written)} files; "
                    f"created {len(result.backups)} backups; "
                    f"removed {len(result.removed)} deprecated copies; "
                    f"skipped {len(result.conflicts)} conflicting files; "
                    f"{len(result.retry)} files in use, to retry"
                )
                print(f"manifest: {result.manifest_path}")
            return

        rows: list[dict[str, Any]] = [
            {
                "stable_key": entry.projection.stable_key,
                "version": entry.projection.version,
                "targets": [
                    {
                        "harness": target.harness,
                        "path": str(target.path),
                        "state": target.state,
                    }
                    for target in entry.all_targets
                ],
            }
            for entry in plan.entries
        ]
        failures = len(plan.missing) + len(plan.drifted) + len(plan.retired)
        if args.json:
            print(json.dumps({"skills": rows, "failures": failures}, indent=2))
        else:
            for row in rows:
                states = ", ".join(
                    f"{_SKILL_TARGET_LABELS.get(target['harness'], target['harness'])}"
                    f"={target['state']}"
                    for target in row["targets"]
                )
                print(f"{row['stable_key']} v{row['version']}: {states}")
            for target in plan.retired:
                kept = target.state == "locally_modified"
                label = "edited here, kept: remove it yourself" if kept else "to remove"
                print(f"deprecated copy {label}: {target.path}")
            print(f"checked {len(rows)} skills, failures {failures}")
        if failures:
            raise SystemExit(1)
    except SkillSyncError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None


def _hooks_library_command(args: argparse.Namespace, config: ClientConfig) -> None:
    """Inspect or synchronize consented Studio Library hooks for local harnesses."""
    from studio_client.hook_sync import (
        HookSyncError,
        apply_hook_sync,
        diff_hook_plan,
        fetch_hook_projections,
        plan_hook_sync,
        plan_project_hooks,
    )
    from studio_client.projection_source import fetch_project_hooks
    from studio_client.repo_git import RepoGitError

    project_id = _parse_uuid(args.project_id, field="project_id") if args.project_id else None

    async def action(client: StudioApiClient) -> Any:
        if project_id is not None:
            return await fetch_project_hooks(client, project_id)
        return await fetch_hook_projections(client, None, limit=args.library_limit, invalid=invalid)

    invalid: list[str] = []
    notices: tuple[str, ...] = ()
    try:
        found = _run(config, action)
        for key in invalid:
            print(f"warning: invalid library hook left out: {key!r}", file=sys.stderr)
        if project_id is not None:
            plan, notices = plan_project_hooks(
                Path(args.project_dir),
                found,
                home=Path(args.home),
                consent=args.consent or (),
                disable=args.disable or (),
            )
        else:
            plan = plan_hook_sync(
                Path(args.home), found, consent=args.consent or (), disable=args.disable or ()
            )
        if args.hooks_command == "diff":
            print(diff_hook_plan(plan), end="")
            return
        for notice in notices:
            print(notice, file=sys.stderr)
        rows: list[dict[str, Any]] = [
            {
                "stable_key": entry.projection.stable_key,
                "version": entry.projection.version,
                "status": entry.status,
                "claude_event": entry.claude_event,
                "opencode_event": entry.opencode_event,
                "reports": list(entry.reports),
                "previous_version_running": entry.projection.stable_key in plan.retained,
            }
            for entry in plan.entries
        ]
        still_running = [
            f"{key}: the previously approved version still runs until you consent "
            f"(stop it with --disable {key})"
            for key in plan.retained
        ] + [
            f"{key}: not in the Library answer; left as it is (stop it with --disable {key})"
            for key in plan.absent
        ]
        files = [
            {"role": target.role, "path": str(target.path), "state": target.state}
            for target in plan.files
        ]
        if args.hooks_command == "sync" and not args.dry_run:
            result = apply_hook_sync(plan, overwrite=args.overwrite)
            payload: dict[str, Any] = {
                "hooks": rows,
                "removed": list(plan.removed),
                "absent": list(plan.absent),
                "written": [str(path) for path in result.written],
                "deleted": [str(path) for path in result.deleted],
                "backups": [str(path) for path in result.backups],
                "conflicts": [str(path) for path in result.conflicts],
                "retry": [str(path) for path in result.retry],
                "manifest": str(result.manifest_path),
                "pending_consent": len(plan.needs_consent),
                "notices": list(notices),
            }
            if args.json:
                print(json.dumps(payload, indent=2))
            else:
                for row in rows:
                    print(f"{row['stable_key']} v{row['version']}: {row['status']}")
                for line in still_running:
                    print(line)
                print(
                    f"wrote {len(result.written)} files; deleted {len(result.deleted)}; "
                    f"created {len(result.backups)} backups; "
                    f"skipped {len(result.conflicts)} conflicting files; "
                    f"{len(result.retry)} files in use, to retry; "
                    f"{len(plan.needs_consent)} pending consent"
                )
            return
        pending_consent = len(plan.needs_consent)
        failures = len(plan.pending) + pending_consent
        if args.json:
            print(
                json.dumps(
                    {
                        "hooks": rows,
                        "files": files,
                        "removed": list(plan.removed),
                        "absent": list(plan.absent),
                        "pending_consent": pending_consent,
                        "failures": failures,
                        "notices": list(notices),
                    },
                    indent=2,
                )
            )
        else:
            for row in rows:
                notes = f" ({', '.join(row['reports'])})" if row["reports"] else ""
                print(f"{row['stable_key']} v{row['version']}: {row['status']}{notes}")
            for item in files:
                if item["state"] != "current":
                    print(f"{item['state']}: {item['path']}")
            for line in still_running:
                print(line)
            print(
                f"checked {len(rows)} hooks, {pending_consent} pending consent, failures {failures}"
            )
        if args.hooks_command == "check" and failures:
            raise SystemExit(1)
    except (HookSyncError, RepoGitError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="studio-client")
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser(
        "login",
        help="Store the machine token in the OS keyring (see `studio-client login --help`).",
    )

    subparsers.add_parser(
        "outbox",
        help="Review a legacy, identity-less outbox (`studio-client outbox legacy --help`).",
    )

    subparsers.add_parser(
        "setup-hooks",
        help="Deploy Studio OS session-start hooks (`studio-client setup-hooks --help`).",
    )
    subparsers.add_parser("versioning", help="Diagnose and explicitly configure local Git.")

    projects_parser = subparsers.add_parser("projects", help="Projects.")
    discovery_parser = subparsers.add_parser(
        "capabilities", help="Découvrir Studi'OS et ses prérequis."
    )
    discovery_parser.add_argument(
        "--intent", choices=("overview", "start_project", "configuration"), default="overview"
    )
    discovery_parser.add_argument("--key", help="Détail d'une capacité du résumé.")
    discovery_parser.add_argument("--limit", type=int, default=6)
    _add_json_flag(discovery_parser)
    discovery_parser.set_defaults(func=_discover_capabilities)
    projects_sub = projects_parser.add_subparsers(dest="projects_command", required=True)
    projects_list = projects_sub.add_parser("list", help="List projects.")
    _add_json_flag(projects_list)
    projects_list.set_defaults(func=_projects_list)

    transfers_parser = subparsers.add_parser("transfers", help="Transfers.")
    transfers_sub = transfers_parser.add_subparsers(dest="transfers_command", required=True)
    transfers_delete = transfers_sub.add_parser(
        "delete", help="Delete stored bytes; keep transfer metadata."
    )
    transfers_delete.add_argument("transfer_id")
    transfers_delete.add_argument(
        "--yes", "-y", action="store_true", help="Confirm permanent deletion of this file."
    )
    _add_json_flag(transfers_delete)
    transfers_delete.set_defaults(func=_transfers_delete)

    tasks_parser = subparsers.add_parser("tasks", help="Tasks.")
    tasks_sub = tasks_parser.add_subparsers(dest="tasks_command", required=True)

    tasks_list = tasks_sub.add_parser("list", help="List tasks.")
    tasks_list.add_argument("--project-id")
    tasks_list.add_argument("--limit", type=int, default=100)
    tasks_list.add_argument("--offset", type=int, default=0)
    _add_json_flag(tasks_list)
    tasks_list.set_defaults(func=_tasks_list)

    tasks_show = tasks_sub.add_parser("show", help="Show a task.")
    tasks_show.add_argument("task_id")
    _add_json_flag(tasks_show)
    tasks_show.set_defaults(func=_tasks_show)

    tasks_create = tasks_sub.add_parser("create", help="Create a task.")
    tasks_create.add_argument("--project-id", required=True)
    tasks_create.add_argument("--title", required=True)
    tasks_create.add_argument("--description")
    _add_task_brief_options(tasks_create)
    _add_json_flag(tasks_create)
    tasks_create.set_defaults(func=_tasks_create)

    tasks_update = tasks_sub.add_parser("update", help="Update a task.")
    tasks_update.add_argument("task_id")
    tasks_update.add_argument("--if-match-version", type=int, required=True)
    tasks_update.add_argument("--title")
    tasks_update.add_argument("--description")
    _add_task_brief_options(tasks_update)
    tasks_update.add_argument("--status", choices=[status.value for status in TaskStatus])
    _add_json_flag(tasks_update)
    tasks_update.set_defaults(func=_tasks_update)

    tasks_claim = tasks_sub.add_parser("claim", help="Claim a task for this machine.")
    tasks_claim.add_argument("task_id")
    _add_json_flag(tasks_claim)
    tasks_claim.set_defaults(func=_tasks_claim)

    tasks_release = tasks_sub.add_parser("release", help="Release a claimed task.")
    tasks_release.add_argument("task_id")
    _add_json_flag(tasks_release)
    tasks_release.set_defaults(func=_tasks_release)

    sessions_parser = subparsers.add_parser("sessions", help="Work sessions.")
    sessions_sub = sessions_parser.add_subparsers(dest="sessions_command", required=True)

    sessions_list = sessions_sub.add_parser("list", help="List sessions.")
    sessions_list.add_argument("--task-id")
    _add_json_flag(sessions_list)
    sessions_list.set_defaults(func=_sessions_list)

    sessions_start = sessions_sub.add_parser("start", help="Start a work session.")
    sessions_start.add_argument("--task-id", required=True)
    sessions_start.add_argument("--agent-id")
    _add_json_flag(sessions_start)
    sessions_start.set_defaults(func=_sessions_start)

    sessions_end = sessions_sub.add_parser("end", help="End a work session.")
    sessions_end.add_argument("session_id")
    _add_json_flag(sessions_end)
    sessions_end.set_defaults(func=_sessions_end)

    agents_parser = subparsers.add_parser("agents", help="Agent provenance identities (CC-1).")
    agents_sub = agents_parser.add_subparsers(dest="agents_command", required=True)

    agents_list = agents_sub.add_parser("list", help="List agent identities.")
    _add_json_flag(agents_list)
    agents_list.set_defaults(func=_agents_list)

    agents_ensure = agents_sub.add_parser(
        "ensure", help="Find this machine's harness agent or register it."
    )
    agents_ensure.add_argument("--harness", required=True, help="Harness name, e.g. opencode.")
    agents_ensure.add_argument("--display-name", help="Defaults to 'studio-<harness>'.")
    agents_ensure.add_argument("--agent-kind", default="")
    agents_ensure.add_argument("--agent-profile")
    agents_ensure.add_argument("--provider")
    agents_ensure.add_argument("--model")
    agents_ensure.add_argument(
        "--stable-key", help="Defaults to a stable 'agents-ensure-<harness>' key."
    )
    agents_ensure.add_argument(
        "--model-identity",
        action="store_true",
        help="One agent per machine and model, whatever the harness (DEC-0225); "
        "falls back to the harness agent when the model is unknown.",
    )
    agents_ensure.add_argument(
        "--model-ref",
        help="Model as reported by the harness, 'model' or 'provider/model'. Implies "
        "--model-identity; the provider defaults to the vendor of claude-code and codex, "
        "and the harness agent is used when it stays unknown.",
    )
    agents_ensure.add_argument(
        "--harness-credential",
        action="store_true",
        help="Authenticate with the credential of this harness's own Studi'OS MCP "
        "entry (DEC-0104), so the ensured agent belongs to the machine the "
        "harness itself talks to. Ignored when STUDIO_CLIENT_MACHINE_TOKEN is set.",
    )
    _add_json_flag(agents_ensure)
    agents_ensure.set_defaults(func=_agents_ensure)

    claims_parser = subparsers.add_parser("claims", help="Resource claims (soft locks).")
    claims_sub = claims_parser.add_subparsers(dest="claims_command", required=True)

    claims_list = claims_sub.add_parser("list", help="List claims.")
    claims_list.add_argument("--project-id")
    _add_json_flag(claims_list)
    claims_list.set_defaults(func=_claims_list)

    claims_create = claims_sub.add_parser("create", help="Create a resource claim.")
    claims_create.add_argument("--project-id", required=True)
    claims_create.add_argument("--task-id")
    claims_create.add_argument("--resource-path", required=True)
    claims_create.add_argument("--resource-type", choices=["file", "folder"], required=True)
    claims_create.add_argument("--ttl-seconds", type=int, required=True)
    _add_json_flag(claims_create)
    claims_create.set_defaults(func=_claims_create)

    claims_renew = claims_sub.add_parser("renew", help="Renew a claim's TTL.")
    claims_renew.add_argument("claim_id")
    _add_json_flag(claims_renew)
    claims_renew.set_defaults(func=_claims_renew)

    claims_release = claims_sub.add_parser("release", help="Release a claim.")
    claims_release.add_argument("claim_id")
    _add_json_flag(claims_release)
    claims_release.set_defaults(func=_claims_release)

    ai_work_parser = subparsers.add_parser("ai-work", help="AI work ledger.")
    ai_work_sub = ai_work_parser.add_subparsers(dest="ai_work_command", required=True)

    ai_work_list = ai_work_sub.add_parser("list", help="List AI work ledger entries.")
    ai_work_list.add_argument("--project-id")
    ai_work_list.add_argument("--task-id")
    _add_json_flag(ai_work_list)
    ai_work_list.set_defaults(func=_ai_work_list)

    ai_work_show = ai_work_sub.add_parser("show", help="Show one AI work ledger entry.")
    ai_work_show.add_argument("ai_work_id")
    _add_json_flag(ai_work_show)
    ai_work_show.set_defaults(func=_ai_work_show)

    review_queue_parser = subparsers.add_parser(
        "review-queue", help="Items awaiting a human decision."
    )
    review_queue_sub = review_queue_parser.add_subparsers(
        dest="review_queue_command", required=True
    )

    review_queue_list = review_queue_sub.add_parser("list", help="List review queue items.")
    review_queue_list.add_argument("--project-id")
    review_queue_list.add_argument("--conflict-window-hours", type=int, default=None)
    _add_json_flag(review_queue_list)
    review_queue_list.set_defaults(func=_review_queue_list)

    notifications_parser = subparsers.add_parser(
        "notifications", help="Alias of review-queue (DEC-0051)."
    )
    notifications_sub = notifications_parser.add_subparsers(
        dest="notifications_command", required=True
    )

    notifications_list = notifications_sub.add_parser("list", help="List notifications.")
    notifications_list.add_argument("--project-id")
    notifications_list.add_argument("--conflict-window-hours", type=int, default=None)
    _add_json_flag(notifications_list)
    notifications_list.set_defaults(func=_notifications_list)

    workspaces_parser = subparsers.add_parser(
        "workspaces", help="Machine-local workspaces followed by the daemon."
    )
    workspaces_sub = workspaces_parser.add_subparsers(dest="workspaces_command", required=True)
    workspaces_register = workspaces_sub.add_parser(
        "register",
        help="Link a folder to a project with Git watching on (idempotent).",
    )
    workspaces_register.add_argument("--path", required=True, help="Absolute folder path.")
    workspaces_register.add_argument("--project-id", required=True, help="Project UUID.")
    workspaces_register.add_argument("--slug", help="Project slug.")
    workspaces_register.add_argument(
        "--registry-dir", help="Workspace registry directory (default: the daemon's)."
    )
    _add_json_flag(workspaces_register)
    workspaces_register.set_defaults(func=_workspaces_register)

    workspaces_check = workspaces_sub.add_parser(
        "check",
        help="Tell whether the Studi'OS app really follows a folder (exit code 0) or not (1).",
    )
    workspaces_check.add_argument("--path", required=True, help="Repository root.")
    workspaces_check.add_argument("--registry-dir", help="Workspace registry directory.")
    _add_json_flag(workspaces_check)
    workspaces_check.set_defaults(func=_workspaces_check)

    workspaces_auto = workspaces_sub.add_parser(
        "auto-link",
        help="Link a folder to the project its AGENTS.md declares (needs consent; DEC-0285).",
    )
    workspaces_auto.add_argument("--path", required=True, help="Repository root.")
    workspaces_auto.add_argument("--registry-dir", help="Workspace registry directory.")
    _add_json_flag(workspaces_auto)
    workspaces_auto.set_defaults(func=_workspaces_auto_link)
    workspaces_consent = workspaces_sub.add_parser(
        "auto-link-consent", help="Grant, revoke or show the one-time auto-link consent."
    )
    workspaces_consent.add_argument("action", choices=("grant", "revoke", "status"))
    workspaces_consent.add_argument(
        "--api-base-url", help="Studio OS API (default: from the MCP url)."
    )
    workspaces_consent.add_argument("--yes", action="store_true", help="Skip the prompt.")
    workspaces_consent.add_argument("--registry-dir", help="Workspace registry directory.")
    workspaces_consent.set_defaults(func=_workspaces_auto_link_consent)

    worktrees_parser = subparsers.add_parser(
        "worktrees",
        help="Task worktrees created for a launch (`studio-client worktrees prune --help`).",
    )
    worktrees_sub = worktrees_parser.add_subparsers(dest="worktrees_command", required=True)

    worktrees_prune = worktrees_sub.add_parser(
        "prune",
        help="Preview (default) or remove the task worktrees nothing else claims.",
    )
    worktrees_prune.add_argument("--repo-root", default=".", help="Repository root.")
    worktrees_prune.add_argument(
        "--active-task",
        action="append",
        metavar="TASK_ID",
        help="Task with a live session; its worktree is never removed (repeatable).",
    )
    worktrees_prune.add_argument(
        "--confirm",
        metavar="DIGEST",
        help="Digest printed by the previous preview; required to actually remove.",
    )
    worktrees_prune.add_argument(
        "--offline",
        action="store_true",
        help="Never contact the Studio API; active sessions are then unverified.",
    )
    _add_json_flag(worktrees_prune)
    worktrees_prune.set_defaults(func=_worktrees_prune)

    timeline_parser = subparsers.add_parser("timeline", help="Day-grouped project activity.")
    timeline_sub = timeline_parser.add_subparsers(dest="timeline_command", required=True)

    timeline_list = timeline_sub.add_parser("list", help="List the timeline.")
    timeline_list.add_argument("--project-id", required=True)
    timeline_list.add_argument("--since")
    timeline_list.add_argument("--limit", type=int, default=200)
    _add_json_flag(timeline_list)
    timeline_list.set_defaults(func=_timeline_list)

    mark_parser = subparsers.add_parser(
        "mark",
        help="Mark a moment in the active recording.",
    )
    mark_parser.add_argument("label", help="Short human label for the moment.")
    mark_parser.add_argument("--project", help="Project UUID (default: active recording).")
    mark_parser.add_argument("--task", help="Task UUID to attach the marker to.")
    mark_parser.add_argument("--session", help="Work session UUID to attach the marker to.")
    mark_parser.add_argument(
        "--at",
        help="ISO-8601 timestamp, or a signed offset (+90, -45s) relative to the "
        "recording start when a recording is active, otherwise to now.",
    )
    _add_json_flag(mark_parser)
    mark_parser.set_defaults(func=_mark)

    context_parser = subparsers.add_parser(
        "context", help="Compose a local Context Package (DEC-0057)."
    )
    context_sub = context_parser.add_subparsers(dest="context_command", required=True)

    context_generate = context_sub.add_parser("generate", help="Generate a context package.")
    context_generate.add_argument("--project-id", required=True, help="Project UUID.")
    context_generate.add_argument("--task-id", help="Optional task UUID.")
    context_generate.add_argument(
        "--with-memory", action="store_true", help="Include exposed vault notes (opt-in)."
    )
    context_generate.add_argument(
        "--with-graph", action="store_true", help="Include Graphify relevant files (opt-in)."
    )
    context_generate.add_argument(
        "--with-git", action="store_true", help="Include bounded Git snapshot (opt-in)."
    )
    context_generate.add_argument(
        "--with-library",
        action="store_true",
        help="Include AI Library rule/skill excerpts via StudioApiClient (P7 HTTP, opt-in).",
    )
    context_generate.add_argument("--memory-query", help="Search query for vault notes.")
    context_generate.add_argument("--graph-query", help="Topic/path for Graphify lookup.")
    context_generate.add_argument(
        "--budget-bytes", type=int, default=256 * 1024, help="Hard serialized budget."
    )
    context_generate.add_argument("--events-limit", type=int, default=50)
    context_generate.add_argument("--decisions-limit", type=int, default=20)
    context_generate.add_argument("--ai-work-limit", type=int, default=20)
    context_generate.add_argument("--memory-limit", type=int, default=5)
    context_generate.add_argument("--graph-limit", type=int, default=10)
    context_generate.add_argument("--git-commits-limit", type=int, default=10)
    context_generate.add_argument("--library-limit", type=int, default=100)
    context_generate.add_argument(
        "--out", help="Write the package to this file instead of printing a summary."
    )
    _add_json_flag(context_generate)
    context_generate.set_defaults(func=_context_generate)

    builds_parser = subparsers.add_parser("builds", help="CI builds (etape 9.1).")
    builds_sub = builds_parser.add_subparsers(dest="builds_command", required=True)

    builds_list = builds_sub.add_parser("list", help="List builds, newest first.")
    builds_list.add_argument("--project-id")
    builds_list.add_argument("--status")
    _add_json_flag(builds_list)
    builds_list.set_defaults(func=_builds_list)

    builds_show = builds_sub.add_parser("show", help="Show one build.")
    builds_show.add_argument("build_id")
    _add_json_flag(builds_show)
    builds_show.set_defaults(func=_builds_show)

    producer_parser = subparsers.add_parser("producer", help="Studio Producer (etape 9.1).")
    producer_sub = producer_parser.add_subparsers(dest="producer_command", required=True)

    producer_run = producer_sub.add_parser("run", help="Run a Producer analysis.")
    producer_run.add_argument("--project-id", required=True)
    producer_run.add_argument(
        "--kind",
        required=True,
        choices=["priority_analysis", "blocker_detection", "parallelization", "decomposition"],
    )
    producer_run.add_argument("--task-id", help="Required for decomposition.")
    _add_json_flag(producer_run)
    producer_run.set_defaults(func=_producer_run)

    adapters_parser = subparsers.add_parser(
        "adapters", help="Project a resolved agent to a local harness (P10)."
    )
    adapters_sub = adapters_parser.add_subparsers(dest="adapters_command", required=True)

    adapters_list = adapters_sub.add_parser("list", help="List local adapters.")
    _add_json_flag(adapters_list)
    adapters_list.set_defaults(func=_adapters_list)

    adapters_export = adapters_sub.add_parser(
        "export", help="Resolve an agent (P7 HTTP) and translate it locally."
    )
    adapters_export.add_argument(
        "--adapter", required=True, help="Open adapter id, e.g. claude-code, opencode."
    )
    adapters_export.add_argument("--stable-key", required=True, help="AgentDefinition stable key.")
    adapters_export.add_argument("--project-id", help="Project UUID for resolution context.")
    adapters_export.add_argument(
        "--out-dir", help="Materialize under this directory (default: print to stdout)."
    )
    adapters_export.add_argument(
        "--overwrite", action="store_true", help="Replace existing managed files."
    )
    adapters_export.add_argument(
        "--with-context",
        action="store_true",
        help="Attach a generic P9 Context Package (requires --project-id).",
    )
    adapters_export.add_argument("--library-limit", type=int, default=100)
    _add_json_flag(adapters_export)
    adapters_export.set_defaults(func=_adapters_export)

    adapters_check = adapters_sub.add_parser(
        "check",
        help="Fail when managed harness files drift from the Library resolution.",
    )
    adapters_check.add_argument("--adapter", help="Check one adapter id (default: all).")
    adapters_check.add_argument("--stable-key", help="Check one agent key (default: all).")
    adapters_check.add_argument("--repo-root", default=".", help="Repository root.")
    adapters_check.add_argument("--project-id", required=True, help="Project UUID.")
    _add_json_flag(adapters_check)
    adapters_check.set_defaults(func=_adapters_check)

    skills_parser = subparsers.add_parser(
        "skills", help="Synchronize active Studio Library skills to local AI harnesses."
    )
    skills_sub = skills_parser.add_subparsers(dest="skills_command", required=True)
    for command, help_text in (
        ("check", "Report missing or drifted local skill projections."),
        ("diff", "Show the changes needed to synchronize local skills."),
        ("sync", "Write local skill projections and their manifest."),
        ("revert", "Abandon your override of one skill and return to the common version."),
    ):
        skills_command = skills_sub.add_parser(command, help=help_text)
        skills_command.add_argument(
            "--home",
            default=str(Path.home()),
            help="User home receiving .agents, .claude and .config/opencode.",
        )
        skills_command.add_argument("--library-limit", type=int, default=100)
        skills_command.add_argument(
            "--no-opencode",
            action="store_true",
            help="Skip the OpenCode copy in ~/.config/opencode/skills.",
        )
        if command == "revert":
            skills_command.add_argument(
                "--kind", choices=("skill", "rule", "agent_definition"), default="skill"
            )
            skills_command.add_argument("stable_key", help="Item whose override is dropped.")
        if command == "sync":
            skills_command.add_argument(
                "--overwrite",
                action="store_true",
                help="Back up and replace drifted skill files.",
            )
        _add_json_flag(skills_command)
        skills_command.set_defaults(func=_skills_command)

    hooks_library_parser = subparsers.add_parser(
        "hooks-library",
        help="Synchronize consented Studio Library hooks to local AI harnesses.",
    )
    hooks_library_sub = hooks_library_parser.add_subparsers(dest="hooks_command", required=True)
    for command, help_text in (
        ("check", "Report hooks needing consent and pending harness changes."),
        ("diff", "Show the changes needed to synchronize local hooks."),
        (
            "sync",
            "Install consented hooks, remove withdrawn ones, update the manifest. A hook "
            "awaiting a new consent keeps running its previous version (--disable stops it).",
        ),
    ):
        hooks_command = hooks_library_sub.add_parser(command, help=help_text)
        hooks_command.add_argument(
            "--home",
            default=str(Path.home()),
            help="User home receiving .claude, .config/opencode and .studio.",
        )
        hooks_command.add_argument(
            "--project-id",
            help="Project mode: install this project's own (scope project) hooks "
            "into --project-dir/.claude instead of the home.",
        )
        hooks_command.add_argument(
            "--project-dir",
            default=".",
            help="Project checkout receiving .claude in project mode.",
        )
        hooks_command.add_argument("--library-limit", type=int, default=100)
        hooks_command.add_argument(
            "--consent",
            action="append",
            metavar="STABLE_KEY",
            help="Consent to the current fingerprint of this hook (repeatable).",
        )
        hooks_command.add_argument(
            "--disable",
            action="append",
            metavar="STABLE_KEY",
            help="Disable this hook locally and remove its installation (repeatable).",
        )
        hooks_command.add_argument(
            "--dry-run",
            action="store_true",
            help="Plan only: never write consent, hooks, settings or manifest.",
        )
        if command == "sync":
            hooks_command.add_argument(
                "--overwrite",
                action="store_true",
                help="Back up and replace locally modified hook scripts or plugin.",
            )
        _add_json_flag(hooks_command)
        hooks_command.set_defaults(func=_hooks_library_command)

    completion_parser = subparsers.add_parser(
        "completion", help="Check work-kind completion evidence offline."
    )
    completion_sub = completion_parser.add_subparsers(dest="completion_command", required=True)
    completion_check = completion_sub.add_parser(
        "check", help="Validate evidence without closing anything."
    )
    completion_check.add_argument("file", help="Completion evidence JSON file.")
    completion_check.set_defaults(func=_completion_check)

    library_parser = subparsers.add_parser(
        "library", help="Inspect and manage AI library projections."
    )
    library_sub = library_parser.add_subparsers(dest="library_command", required=True)
    library_restore = library_sub.add_parser(
        "restore", help="Restore managed global projections; refuse later local edits."
    )
    library_restore.add_argument("--home", default=str(Path.home()), help="Harness home directory.")
    library_restore.add_argument(
        "--backup-id", help="Projection backup ID; default latest applied."
    )
    library_restore.add_argument(
        "--list", action="store_true", help="List projection backups without restoring."
    )
    library_restore.set_defaults(func=_library_restore)
    library_migrate = library_sub.add_parser(
        "migrate", help="List what the layered projection changes on this machine; writes nothing."
    )
    library_migrate.add_argument("--home", default=str(Path.home()), help="Harness home directory.")
    library_migrate.add_argument("--registry-dir", help="Workspace registry directory.")
    library_migrate.add_argument(
        "--skip-repo", action="append", default=[], help="Registered checkout to leave alone."
    )
    library_migrate.add_argument(
        "--confirm", metavar="FINGERPRINT", help="Apply the list that has this fingerprint."
    )
    library_migrate.set_defaults(func=_library_migrate)
    library_migrate_rollback = library_sub.add_parser(
        "migrate-rollback", help="Put back the files of the latest migration."
    )
    library_migrate_rollback.add_argument(
        "--home", default=str(Path.home()), help="Harness home directory."
    )
    library_migrate_rollback.set_defaults(func=_library_migrate_rollback)
    library_profile = library_sub.add_parser(
        "profile-preview", help="Validate a work-profile pack and preview it without publishing."
    )
    library_profile.add_argument("file", help="Versioned work-profile pack JSON file.")
    library_profile.add_argument(
        "--policy", help="Read-only machine policy JSON; default grants nothing."
    )
    library_profile.add_argument("--project-id", help="Optional project UUID for resolution.")
    library_profile.add_argument(
        "--validate-only",
        action="store_true",
        help="Validate files offline; do not contact the server.",
    )
    library_profile.set_defaults(func=_library_profile_preview)
    library_updates = library_sub.add_parser(
        "dependency-updates", help="Preview pinned dependency updates without changing them."
    )
    library_updates.add_argument("resource_id", help="Source resource UUID.")
    library_updates.add_argument("version", type=int, help="Pinned source version.")
    library_updates.add_argument("--limit", type=int, default=20)
    library_updates.add_argument("--offset", type=int, default=0)
    library_updates.set_defaults(func=_library_dependency_updates)

    bootstrap_parser = subparsers.add_parser(
        "bootstrap", help="Generate the project AI bundle from the Library (P3)."
    )
    bootstrap_sub = bootstrap_parser.add_subparsers(dest="bootstrap_command", required=True)

    bootstrap_init = bootstrap_sub.add_parser(
        "init", help="Write the `.studio/bootstrap.json` manifest."
    )
    bootstrap_init.add_argument("--project-slug", required=True)
    bootstrap_init.add_argument("--project-name", required=True)
    bootstrap_init.add_argument("--description")
    bootstrap_init.add_argument(
        "--harness",
        action="append",
        help="Target harness id (repeatable; default: every local adapter).",
    )
    bootstrap_init.add_argument("--on-modified", choices=["refuse", "ask"], default="refuse")
    bootstrap_init.add_argument("--repo-root", default=".")
    bootstrap_init.add_argument("--registry-dir")
    bootstrap_init.add_argument("--overwrite", action="store_true")
    _add_json_flag(bootstrap_init)
    bootstrap_init.set_defaults(func=_bootstrap_init)

    bootstrap_check = bootstrap_sub.add_parser(
        "check", help="Report bundle drift (exit 1 when out of date)."
    )
    bootstrap_check.add_argument("--repo-root", default=".")
    bootstrap_check.add_argument("--project-id", required=True, help="Project UUID.")
    bootstrap_check.add_argument("--registry-dir")
    _add_json_flag(bootstrap_check)
    bootstrap_check.set_defaults(func=_bootstrap_check)

    bootstrap_diff = bootstrap_sub.add_parser(
        "diff", help="Print the unified diff needed to sync the bundle."
    )
    bootstrap_diff.add_argument("--repo-root", default=".")
    bootstrap_diff.add_argument("--project-id", required=True, help="Project UUID.")
    bootstrap_diff.add_argument("--registry-dir")
    _add_json_flag(bootstrap_diff)
    bootstrap_diff.set_defaults(func=_bootstrap_diff)

    bootstrap_sync = bootstrap_sub.add_parser(
        "sync", help="Write missing or changed bundle files (idempotent)."
    )
    bootstrap_sync.add_argument("--repo-root", default=".")
    bootstrap_sync.add_argument("--project-id", required=True, help="Project UUID.")
    bootstrap_sync.add_argument("--registry-dir")
    bootstrap_sync.add_argument(
        "--yes",
        action="store_true",
        help="Confirm replacements under the `ask` policy and apply the MCP wiring.",
    )
    bootstrap_sync.add_argument(
        "--overwrite",
        action="append",
        default=[],
        metavar="PATH",
        help="Replace an unmanaged file the check reported as a conflict (repeatable).",
    )
    bootstrap_sync.add_argument(
        "--wire-mcp",
        action="store_true",
        help="Preview the machine-local MCP wiring of detected harnesses (applied with --yes).",
    )
    _add_json_flag(bootstrap_sync)
    bootstrap_sync.set_defaults(func=_bootstrap_sync)

    bootstrap_scan = bootstrap_sub.add_parser(
        "scan", help="Fail if committed AI config holds an absolute path or a secret (P8)."
    )
    bootstrap_scan.add_argument("--repo-root", default=".")
    _add_json_flag(bootstrap_scan)
    bootstrap_scan.set_defaults(func=_bootstrap_scan)

    bootstrap_rebuild = bootstrap_sub.add_parser(
        "rebuild",
        help="Rebuild this machine's config from the committed manifest (P8).",
    )
    bootstrap_rebuild.add_argument("--repo-root", default=".")
    bootstrap_rebuild.add_argument("--project-id", required=True, help="Project UUID.")
    bootstrap_rebuild.add_argument(
        "--registry-dir", help="Workspace registry directory (default: the daemon's)."
    )
    bootstrap_rebuild.add_argument(
        "--yes", action="store_true", help="Confirm replacements under the `ask` policy."
    )
    _add_json_flag(bootstrap_rebuild)
    bootstrap_rebuild.set_defaults(func=_bootstrap_rebuild)

    bootstrap_rollback = bootstrap_sub.add_parser(
        "rollback", help="Undo the latest sync (restore replaced files, delete created ones)."
    )
    bootstrap_rollback.add_argument("--repo-root", default=".")
    bootstrap_rollback.add_argument(
        "--backup-id", help="Backup directory name to roll back (default: latest)."
    )
    bootstrap_rollback.add_argument(
        "--force", action="store_true", help="Roll back even if a file changed since the backup."
    )
    bootstrap_rollback.add_argument(
        "--list", action="store_true", help="List available backups and exit."
    )
    _add_json_flag(bootstrap_rollback)
    bootstrap_rollback.set_defaults(func=_bootstrap_rollback)

    return parser


def main(argv: Sequence[str] | None = None) -> None:
    argv = list(argv if argv is not None else sys.argv[1:])
    if argv[:1] == ["login"]:
        raise SystemExit(login(argv[1:]))
    if argv[:1] == ["setup-hooks"]:
        raise SystemExit(setup_hooks(argv[1:]))
    if argv[:1] == ["versioning"]:
        raise SystemExit(versioning(argv[1:]))
    if argv[:2] == ["outbox", "legacy"]:
        raise SystemExit(legacy_outbox_main(argv[2:]))

    parser = _build_parser()
    args = parser.parse_args(argv)
    if (
        getattr(args, "worktrees_command", None) in ("prune",)
        or getattr(args, "workspaces_command", None) in ("auto-link", "auto-link-consent", "check")
        or getattr(args, "bootstrap_command", None) in ("init", "rollback", "scan")
        or (getattr(args, "library_command", None) == "profile-preview" and args.validate_only)
        or getattr(args, "library_command", None) in ("restore", "migrate-rollback")
        or getattr(args, "completion_command", None) == "check"
    ):
        # Offline canonical commands need no server configuration.
        args.func(args, None)
    else:
        config = _load_config()
        args.func(args, config)


if __name__ == "__main__":
    main()
