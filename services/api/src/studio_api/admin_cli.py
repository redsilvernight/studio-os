"""Server-side provisioning CLI (DEC-0011). Run on the VPS, never exposed over
HTTP: bootstrapping the first admin user has no machine token to authenticate
against, and SSH access to the VPS is already the trust root for this stack's
other secrets (see docker/docker-compose.yml)."""

from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path
from typing import Any, cast
from uuid import UUID

import httpx
from fastapi import HTTPException, status
from sqlalchemy import select, text
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.auth import Role

from studio_api.db.models.agent import AgentModel
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.project import ProjectModel
from studio_api.db.models.user import UserModel
from studio_api.db.session import get_session_factory
from studio_api.services import agents as agents_service
from studio_api.services import billing as billing_service
from studio_api.services import execution_snapshots as snapshots_service
from studio_api.services import github as github_service
from studio_api.services import improvements as improvements_service
from studio_api.services import projects as projects_service
from studio_api.services import provisioning as provisioning_service
from studio_api.services import retention as retention_service
from studio_api.services import studio_deletion as studio_deletion_service
from studio_api.services import transfers as transfers_service
from studio_api.services import vault_decision_import as decision_import
from studio_api.settings import get_settings
from studio_api.storage.provider import get_storage


async def _bootstrap_admin(display_name: str, email: str, password: str | None) -> None:
    async with get_session_factory()() as session:
        user = await provisioning_service.bootstrap_admin(session, display_name, email)
        if password:
            await provisioning_service.set_user_password(session, email, password)
        print(f"admin user created: {user.id} ({user.email})")


async def _create_user(display_name: str, email: str, role: str) -> None:
    normalized_email = email.strip().lower()
    async with get_session_factory()() as session:
        user = await provisioning_service.create_user(
            session, display_name.strip(), normalized_email, role
        )
        print(f"user created: {user.id} ({user.email}, {user.role})")


def _read_secret_from_stdin(what: str) -> str:
    value = sys.stdin.readline()
    if not value:
        print(f"error: no {what} received on stdin", file=sys.stderr)
        raise SystemExit(1)
    return value.rstrip("\r\n")


def _read_password_from_stdin() -> str:
    return _read_secret_from_stdin("password")


async def _set_password(email: str, password: str) -> None:
    async with get_session_factory()() as session:
        await provisioning_service.set_user_password(session, email, password)
        print(f"password set for {email}")


async def _update_user_state(action: str, email: str) -> None:
    operations = {
        "disable": provisioning_service.disable_user,
        "enable": provisioning_service.enable_user,
        "revoke-sessions": provisioning_service.revoke_user_sessions,
    }
    async with get_session_factory()() as session:
        user = await operations[action](session, email.strip().lower())
        state = "disabled" if user.disabled_at is not None else "enabled"
        print(f"{action}: {user.email} ({state}, auth_version={user.auth_version})")


async def _set_operator(email: str, operator: bool) -> None:
    async with get_session_factory()() as session:
        user = await provisioning_service.set_operator(session, email.strip().lower(), operator)
        await session.commit()
        print(f"operator: {user.email} ({'granted' if user.is_operator else 'withdrawn'})")


async def _create_machine(owner_email: str, display_name: str) -> None:
    async with get_session_factory()() as session:
        owner = await provisioning_service.get_user_by_email(session, owner_email)
        if owner is None:
            print(f"no user with email {owner_email}", file=sys.stderr)
            raise SystemExit(1)
        machine, token = await provisioning_service.create_machine(session, owner.id, display_name)
        print(f"machine created: {machine.id}")
        print(f"token (store now, never shown again): {token}")


async def _revoke_machine(machine_id: str) -> None:
    async with get_session_factory()() as session:
        machine = await provisioning_service.get_machine(session, UUID(machine_id))
        if machine is None:
            print(f"no machine {machine_id}", file=sys.stderr)
            raise SystemExit(1)
        await provisioning_service.revoke_machine(session, machine)
        print(f"machine revoked: {machine_id}")


async def _list_machines(owner_email: str | None) -> None:
    async with get_session_factory()() as session:
        rows = await provisioning_service.list_machines(session, owner_email)
    if not rows:
        print("no machine found")
        return
    print(f"{'machine_id':<36}  {'display_name':<20} {'owner':<24} status")
    for machine, owner in rows:
        status_label = "active" if machine.credential_revoked_at is None else "revoked"
        print(f"{str(machine.id):<36}  {machine.display_name:<20} {owner.email:<24} {status_label}")


async def _show_machine_by_token(token: str) -> None:
    async with get_session_factory()() as session:
        row = await provisioning_service.get_machine_by_token(session, token)
    if row is None:
        print("no machine matches this token", file=sys.stderr)
        raise SystemExit(1)
    machine, owner = row
    status_label = "active" if machine.credential_revoked_at is None else "revoked"
    print(f"machine_id: {machine.id}")
    print(f"display_name: {machine.display_name}")
    print(f"owner_email: {owner.email}")
    print(f"status: {status_label}")


async def _create_project(slug: str, name: str, description: str | None) -> None:
    async with get_session_factory()() as session:
        project = await projects_service.create_project(
            session, slug, name, description, creator=None
        )
        print(f"project created: {project.id} ({project.slug})")


async def _resolve_project(session: AsyncSession, ref: str) -> ProjectModel:
    """`--project` accepts a UUID or a slug."""
    try:
        project = await session.get(ProjectModel, UUID(ref))
    except ValueError:
        result = await session.execute(select(ProjectModel).where(ProjectModel.slug == ref))
        project = result.scalar_one_or_none()
    if project is None:
        print(f"no project {ref}", file=sys.stderr)
        raise SystemExit(1)
    return project


async def _resolve_user(session: AsyncSession, email: str) -> UserModel:
    user = await provisioning_service.get_user_by_email(session, email.strip().lower())
    if user is None:
        print(f"no user with email {email}", file=sys.stderr)
        raise SystemExit(1)
    return user


async def _grant_project_member(project_ref: str, email: str, admin_email: str) -> None:
    """The CLI has no authenticated caller: `--admin-email` names the admin
    recorded as `granted_by_user_id` (DEC-0103, every grant keeps who gave it)."""
    async with get_session_factory()() as session:
        project = await _resolve_project(session, project_ref)
        user = await _resolve_user(session, email)
        admin = await _resolve_user(session, admin_email)
        if not admin.is_operator:
            print(f"{admin_email} is not an instance operator", file=sys.stderr)
            raise SystemExit(1)
        _, created = await projects_service.grant_member(
            session, project.id, user.id, granted_by_user_id=admin.id
        )
    verb = "granted" if created else "already a member"
    print(f"{verb}: {user.email} -> {project.slug}")


async def _revoke_project_member(project_ref: str, email: str) -> None:
    async with get_session_factory()() as session:
        project = await _resolve_project(session, project_ref)
        user = await _resolve_user(session, email)
        removed = await projects_service.revoke_member(session, project.id, user.id)
    verb = "revoked" if removed else "not a member"
    print(f"{verb}: {user.email} -> {project.slug}")


async def _list_project_members(project_ref: str) -> None:
    async with get_session_factory()() as session:
        project = await _resolve_project(session, project_ref)
        members = await projects_service.list_members(session, project.id)
        users = await provisioning_service.users_by_id(session, {m.user_id for m in members})
    if not members:
        print("no member")
        return
    print(f"{'user_id':<36}  {'email':<32} granted_by")
    for member in members:
        email = users[member.user_id].email if member.user_id in users else "?"
        granted_by = member.granted_by_user_id or "system"
        print(f"{str(member.user_id):<36}  {email:<32} {granted_by}")


async def _expire_transfers() -> None:
    """Retention worker (roadmap etape 4.3, DEC-0020) — run on a schedule
    (e.g. VPS cron) rather than as an in-process scheduler dependency."""
    storage = get_storage()
    async with get_session_factory()() as session:
        expired = await transfers_service.expire_transfers(session, storage)
        for transfer in expired:
            print(f"transfer expired and deleted: {transfer.id} ({transfer.transfer_code})")
        print(f"{len(expired)} transfer(s) deleted")


async def _purge_execution_snapshots() -> None:
    """Retention of execution snapshots: same scheduling model as
    `_expire_transfers`, batches committed one by one until none is left."""
    total = 0
    async with get_session_factory()() as session:
        while deleted := await snapshots_service.purge_expired(session):
            await session.commit()
            total += deleted
    print(f"{total} execution snapshot(s) deleted")


async def _purge_due_studios(dry_run: bool) -> None:
    """Deletion grace-window worker (0051) — run on a schedule, same model as
    `_expire_transfers`. Purges every studio whose `deletion_scheduled_at`
    elapsed: database rows, object-storage files and export archives. The
    internal studio is never selected."""
    settings = get_settings()
    storage = get_storage()
    async with get_session_factory()() as session:
        results = await studio_deletion_service.purge_due_studios(
            session, storage, settings, dry_run=dry_run
        )
    verb = "would purge" if dry_run else "purged"
    for result in results:
        print(
            f"{verb} studio {result.studio_id} ({result.slug}): "
            f"{result.objects_deleted} object(s); backups purged after "
            f"{result.backup_purge_at.isoformat()}"
        )
    print(f"{len(results)} studio(s) {'would be purged' if dry_run else 'purged'}")


async def _downgrade_overdue_studios() -> None:
    """Unpaid grace worker (S4-stripe) — run on a schedule. Studios unpaid for
    more than `STUDIO_STRIPE_GRACE_DAYS` return to the free plan; no data is
    deleted."""
    async with get_session_factory()() as session:
        downgraded = await billing_service.downgrade_overdue_studios(
            session, get_settings().stripe_grace_days
        )
        await session.commit()
    for studio_id in downgraded:
        print(f"downgraded studio {studio_id} to free")
    print(f"{len(downgraded)} studio(s) downgraded")


async def _run_retention() -> None:
    """Retention worker (0054) — run on a schedule, same model as
    `_expire_transfers`. Announces what exceeds each studio's plan durations,
    then executes only the notices whose 7-day window elapsed."""
    storage = get_storage()
    async with get_session_factory()() as session:
        announced = await retention_service.announce_due(session)
        await session.commit()
        outcomes = await retention_service.purge_announced(session, storage)
        await session.commit()
        improvements = 0
        while purged := await improvements_service.purge_details(session):
            await session.commit()
            improvements += purged
    for notice in announced:
        print(
            f"retention announced: studio {notice.studio_id} {notice.kind} "
            f"older than {notice.cutoff.isoformat()}, purge after "
            f"{notice.purge_after.isoformat()}"
        )
    for outcome in outcomes:
        print(
            f"retention purged: studio {outcome.studio_id} {outcome.kind.value} "
            f"{outcome.rows_deleted} row(s), {outcome.objects_deleted} object(s)"
        )
    print(f"{len(announced)} notice(s) announced, {len(outcomes)} purge(s) executed")
    print(f"{improvements} finished improvement(s) reduced to their summary")


async def _abort_stale_multipart_uploads(older_than_days: int, dry_run: bool) -> None:
    """Orphan-cleanup worker (DEC-0037, roadmap etape 7 P2) — run on a
    schedule, same model as `_expire_transfers`. Abandoning an in-progress
    multipart upload nobody resumed in `older_than_days` is never a data
    loss for the client (see `transfers_service.abort_stale_multipart_uploads`)."""
    storage = get_storage()
    stale = await transfers_service.abort_stale_multipart_uploads(
        storage, older_than_days, dry_run=dry_run
    )
    verb = "would abort" if dry_run else "aborted"
    for upload in stale:
        print(f"{verb} multipart upload: {upload['key']} ({upload['upload_id']})")
    print(f"{len(stale)} multipart upload(s) {'would be aborted' if dry_run else 'aborted'}")


async def _reconcile_builds() -> None:
    """Build catch-up worker (roadmap etape 9.1, DEC-0059) — replays recent
    GitHub workflow runs into `builds` + `build.*` events for every enabled
    integration, converging with webhook deliveries (same upsert key, same
    run-keyed event ids). Run on a schedule, same model as
    `_expire_transfers`: no in-process scheduler. Idempotent — a re-run
    touches no second row and emits no second event."""
    settings = get_settings()
    token = settings.github_token
    if not token:
        print("STUDIO_GITHUB_TOKEN is not set", file=sys.stderr)
        raise SystemExit(1)
    async with httpx.AsyncClient() as client:

        async def _fetch(repo_full_name: str, limit: int) -> list[dict[str, Any]]:
            return await github_service.fetch_workflow_runs(repo_full_name, token, limit, client)

        async with get_session_factory()() as session:
            builds = await github_service.reconcile_builds(
                session, _fetch, settings.github_reconcile_runs_limit
            )
    for build in builds:
        print(f"build reconciled: {build.id} (run {build.workflow_run_id}, {build.status})")
    print(f"{len(builds)} build(s) reconciled")


_MACHINE_FK_COLUMNS = text(
    """
    SELECT c.relname AS table_name, a.attname AS column_name
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
    WHERE con.contype = 'f' AND con.confrelid = 'machines'::regclass
    ORDER BY c.relname, a.attname
    """
)


async def _machine_fk_columns(session: AsyncSession) -> list[tuple[str, str]]:
    """Every `(table, column)` holding a foreign key to `machines.id`, read from
    the live PostgreSQL catalog so a new referencing table is merged without
    touching this CLI."""
    result = await session.execute(_MACHINE_FK_COLUMNS)
    return [(str(row[0]), str(row[1])) for row in result.all()]


async def _count_machine_references(
    session: AsyncSession, table: str, column: str, machine_id: UUID
) -> int:
    result = await session.execute(
        text(f'SELECT count(*) FROM "{table}" WHERE "{column}" = :machine'),
        {"machine": machine_id},
    )
    return int(result.scalar_one())


def _parse_machine_uuid(value: str, flag: str) -> UUID:
    try:
        return UUID(value)
    except ValueError:
        print(f"error: {flag} is not a valid machine id: {value}", file=sys.stderr)
        raise SystemExit(2) from None


def _parse_agent_uuid(value: str, flag: str) -> UUID:
    try:
        return UUID(value)
    except ValueError:
        print(f"error: {flag} is not a valid agent id: {value}", file=sys.stderr)
        raise SystemExit(2) from None


async def _reconcile_agents(
    owner_email: str | None,
    revert_ref: str | None,
    apply: bool,
) -> None:
    """Explicit, reversible reconciliation of former agent identities towards
    their canonical row (DEC-0237). Dry run unless `apply`: nothing is merged
    or deleted, a former row only gains `superseded_by_agent_id`."""
    async with get_session_factory()() as session:
        mode = "apply" if apply else "dry-run"
        print(f"reconcile-agents ({mode})")
        if revert_ref is not None:
            agent_id = _parse_agent_uuid(revert_ref, "--revert")
            legacy = await session.get(AgentModel, agent_id)
            if legacy is None:
                print(f"no agent {revert_ref}", file=sys.stderr)
                raise SystemExit(1)
            if legacy.superseded_by_agent_id is None:
                print(f"agent {agent_id} is not linked")
                return
            previous = legacy.superseded_by_agent_id
            if not apply:
                print(f"  {agent_id}: would clear link to {previous}")
                print("dry-run: no change written (pass --apply to execute)")
                return
            legacy.superseded_by_agent_id = None
            legacy.version += 1
            await session.commit()
            print(f"  {agent_id}: link to {previous} cleared")
            return

        owner_user_id: UUID | None = None
        if owner_email is not None:
            owner = await _resolve_user(session, owner_email)
            owner_user_id = owner.id
        plan = await agents_service.plan_identity_reconciliation(session, owner_user_id)
        for link in plan.links:
            print(
                f"  legacy {link.legacy_agent_id} "
                f"({link.logical_harness}/{link.provider}/{link.model}) "
                f"-> {link.canonical_agent_id}"
            )
        print(f"{len(plan.links)} link(s) {'written' if apply else 'would be created'}")
        print(f"{plan.already_linked} legacy identity/identities already linked")
        print(f"{plan.unmatched_legacy} legacy identity/identities without a canonical match")
        if not apply:
            print("dry-run: no change written (pass --apply to execute)")
            return
        written = await agents_service.apply_identity_reconciliation(session, plan)
        await session.commit()
        print(f"{written} link(s) committed")


async def _merge_machines(source_ref: str, target_ref: str, apply: bool) -> None:
    """Reassign every reference of one machine to another, in a single
    transaction, then delete the source. Dry run unless `apply`: the operator
    sees what would move before committing (DEC-0011 admin CLI)."""
    source_id = _parse_machine_uuid(source_ref, "--from")
    target_id = _parse_machine_uuid(target_ref, "--into")
    if source_id == target_id:
        print("error: --from and --into must be different machines", file=sys.stderr)
        raise SystemExit(2)

    async with get_session_factory()() as session:
        source = await provisioning_service.get_machine(session, source_id)
        if source is None:
            print(f"no machine {source_ref}", file=sys.stderr)
            raise SystemExit(1)
        target = await provisioning_service.get_machine(session, target_id)
        if target is None:
            print(f"no machine {target_ref}", file=sys.stderr)
            raise SystemExit(1)
        if source.owner_user_id != target.owner_user_id:
            print(
                "error: machines belong to different owners; refusing to merge",
                file=sys.stderr,
            )
            raise SystemExit(1)

        columns = await _machine_fk_columns(session)
        mode = "apply" if apply else "dry-run"
        print(f"merge-machines ({mode}): {source.id} -> {target.id}")
        total = 0
        try:
            for table, column in columns:
                if apply:
                    result = await session.execute(
                        text(
                            f'UPDATE "{table}" SET "{column}" = :target WHERE "{column}" = :source'
                        ),
                        {"target": target_id, "source": source_id},
                    )
                    count = cast("CursorResult[Any]", result).rowcount
                else:
                    count = await _count_machine_references(session, table, column, source_id)
                total += count
                print(f"  {table}.{column}: {count}")

            if not apply:
                print(f"{total} reference(s) would be reassigned")
                print("dry-run: no change written (pass --apply to execute)")
                return

            await session.refresh(source)
            await session.refresh(target)
            has_attached = await session.scalar(
                select(MachineModel.id)
                .where(MachineModel.workstation_id == target.id, MachineModel.id != target.id)
                .limit(1)
            )
            if has_attached is not None or target.workstation_id == target.id:
                target.workstation_id = None
            elif target.workstation_id is None and source.workstation_id not in (None, target.id):
                target.workstation_id = source.workstation_id
            target.credential_hash = source.credential_hash
            target.version += 1
            await session.delete(source)
            await session.commit()
        except IntegrityError as exc:
            await session.rollback()
            print(
                "error: merge would violate a unique constraint; no change written",
                file=sys.stderr,
            )
            raise SystemExit(1) from exc

        print(f"{total} reference(s) reassigned")
        print(f"credential_hash moved from {source_id} to {target_id}")
        print(f"source machine deleted: {source_id}")


async def _import_decisions(
    decisions_dir: Path,
    project_ref: str,
    author_email: str | None,
    snapshot: Path | None,
    report: Path | None,
    apply: bool,
) -> None:
    """P08 (DEC-0192): ADR files + server decisions -> vault decision notes.
    Dry run by default. `--server-snapshot` plans from the P00 JSON without any
    database access (`--project` must then be a UUID; report only)."""
    result = None
    if snapshot is not None:
        try:
            project_id = UUID(project_ref)
        except ValueError:
            print("error: --project must be a UUID with --server-snapshot", file=sys.stderr)
            raise SystemExit(2) from None
        files, findings = decision_import.load_file_decisions(decisions_dir, project_id)
        plan = decision_import.plan_import(files, decision_import.load_server_snapshot(snapshot))
        plan.findings[:0] = findings
    else:
        async with get_session_factory()() as session:
            project = await _resolve_project(session, project_ref)
            files, findings = decision_import.load_file_decisions(decisions_dir, project.id)
            server = await decision_import.load_server_decisions(session)
            plan = decision_import.plan_import(files, server)
            plan.findings[:0] = findings
            if apply:
                if author_email is None:
                    print("error: --apply requires --author-email", file=sys.stderr)
                    raise SystemExit(2)
                author = await _resolve_user(session, author_email)
                result = await decision_import.apply_plan(session, plan, author.id)
    rendered = decision_import.render_report(plan, result)
    if report is not None:
        report.write_text(rendered, encoding="utf-8", newline="\n")
        print(f"report written: {report}")
    else:
        print(rendered)
    if result is not None:
        print(
            f"created={len(result.created)} unchanged={len(result.unchanged)} "
            f"drifted={len(result.drifted)} conflicts={len(result.conflicts)} "
            f"next=DEC-{result.next_number:04d}"
        )


def main() -> None:
    parser = argparse.ArgumentParser(prog="studio-admin")
    sub = parser.add_subparsers(dest="command", required=True)

    bootstrap = sub.add_parser("bootstrap-admin", help="Create the first admin user")
    bootstrap.add_argument("--display-name", required=True)
    bootstrap.add_argument("--email", required=True)
    bootstrap.add_argument("--password", default=None, help="Initial dashboard password")

    user_parser = sub.add_parser("user", help="Manage users")
    user_sub = user_parser.add_subparsers(dest="user_command", required=True)
    user_create = user_sub.add_parser("create", help="Create a human user")
    user_create.add_argument("--display-name", required=True)
    user_create.add_argument("--email", required=True)
    user_create.add_argument("--role", required=True, choices=[role.value for role in Role])
    for action, help_text in (
        ("disable", "Block the user's sessions and machines until re-enabled"),
        ("enable", "Re-enable a disabled user"),
        ("revoke-sessions", "Invalidate every dashboard session of the user"),
    ):
        user_sub.add_parser(action, help=help_text).add_argument("--email", required=True)

    user_operator = user_sub.add_parser(
        "set-operator", help="Grant or withdraw the instance-operator flag (is_operator)"
    )
    user_operator.add_argument("--email", required=True)
    user_operator.add_argument("--revoke", action="store_true")

    password_parser = sub.add_parser("set-password", help="Set a user's dashboard password")
    password_parser.add_argument("--email", required=True)
    password_source = password_parser.add_mutually_exclusive_group(required=True)
    password_source.add_argument("--password")
    password_source.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read the password from stdin instead of an argument (keeps it out of ps/logs)",
    )

    machine_parser = sub.add_parser("machine", help="Manage machines")
    machine_sub = machine_parser.add_subparsers(dest="machine_command", required=True)
    machine_create = machine_sub.add_parser("create")
    machine_create.add_argument("--owner-email", required=True)
    machine_create.add_argument("--display-name", required=True)
    machine_revoke = machine_sub.add_parser("revoke")
    machine_revoke.add_argument("machine_id")
    machine_list = machine_sub.add_parser("list", help="List machines with their UUID")
    machine_list.add_argument("--owner-email", default=None)
    machine_sub.add_parser(
        "show",
        help="Resolve a machine (UUID/name/owner) from its token read on stdin",
    )

    project_parser = sub.add_parser("project", help="Manage projects")
    project_sub = project_parser.add_subparsers(dest="project_command", required=True)
    project_create = project_sub.add_parser("create")
    project_create.add_argument("--slug", required=True)
    project_create.add_argument("--name", required=True)
    project_create.add_argument("--description", default=None)
    project_grant = project_sub.add_parser("grant", help="Give a user access to a project")
    project_grant.add_argument("--project", required=True, help="Project UUID or slug")
    project_grant.add_argument("--email", required=True, help="User receiving access")
    project_grant.add_argument("--admin-email", required=True, help="Admin granting it")
    project_revoke = project_sub.add_parser("revoke", help="Remove a user's project access")
    project_revoke.add_argument("--project", required=True, help="Project UUID or slug")
    project_revoke.add_argument("--email", required=True)
    project_members = project_sub.add_parser("members", help="List a project's members")
    project_members.add_argument("--project", required=True, help="Project UUID or slug")

    transfer_parser = sub.add_parser("transfers", help="Manage transfers")
    transfer_sub = transfer_parser.add_subparsers(dest="transfer_command", required=True)
    transfer_sub.add_parser("expire", help="Delete expired transfers (DB + MinIO)")
    abort_stale = transfer_sub.add_parser(
        "abort-stale-multipart", help="Abort orphaned in-progress multipart uploads"
    )
    abort_stale.add_argument(
        "--older-than-days", type=int, default=get_settings().multipart_abandon_after_days
    )
    abort_stale.add_argument("--dry-run", action="store_true")

    studios_parser = sub.add_parser("studios", help="Manage studios")
    studios_sub = studios_parser.add_subparsers(dest="studios_command", required=True)
    studios_purge = studios_sub.add_parser(
        "purge-due",
        help="Delete studios whose deletion grace window elapsed (DB rows + MinIO)",
    )
    studios_purge.add_argument("--dry-run", action="store_true")
    studios_sub.add_parser(
        "downgrade-overdue",
        help="Return studios unpaid past the grace delay to the free plan (no data deleted)",
    )

    snapshots_parser = sub.add_parser("snapshots", help="Manage execution snapshots")
    snapshots_sub = snapshots_parser.add_subparsers(dest="snapshots_command", required=True)
    snapshots_sub.add_parser(
        "purge-expired", help="Delete execution snapshots past their retention"
    )

    sub.add_parser(
        "retention-run",
        help="Announce plan retention overages, then purge the notices due",
    )

    builds_parser = sub.add_parser("builds", help="Manage builds")
    builds_sub = builds_parser.add_subparsers(dest="builds_command", required=True)
    builds_sub.add_parser(
        "reconcile",
        help="Replay recent GitHub workflow runs into builds + events (idempotent)",
    )

    merge_parser = sub.add_parser(
        "merge-machines",
        help="Reassign every reference from one machine to another, then delete the source",
    )
    merge_parser.add_argument("--from", dest="source", required=True, help="Source machine UUID")
    merge_parser.add_argument("--into", dest="target", required=True, help="Target machine UUID")
    merge_mode = merge_parser.add_mutually_exclusive_group()
    merge_mode.add_argument(
        "--apply", action="store_true", help="Write the merge (default is a dry run)"
    )
    merge_mode.add_argument(
        "--dry-run", action="store_true", help="Report only, write nothing (default)"
    )

    reconcile_agents = sub.add_parser(
        "reconcile-agents",
        help="Link former agent identities to their canonical row (DEC-0237)",
    )
    reconcile_agents.add_argument(
        "--owner-email", help="Restrict the report to one user (admin reports everyone)"
    )
    reconcile_agents.add_argument(
        "--revert", dest="revert_ref", help="Clear the link of one former agent UUID"
    )
    reconcile_mode = reconcile_agents.add_mutually_exclusive_group()
    reconcile_mode.add_argument(
        "--apply", action="store_true", help="Write the links (default is a dry run)"
    )
    reconcile_mode.add_argument(
        "--dry-run", action="store_true", help="Report only, write nothing (default)"
    )

    vault_parser = sub.add_parser("vault", help="Manage the server vault")
    vault_sub = vault_parser.add_subparsers(dest="vault_command", required=True)
    import_parser = vault_sub.add_parser(
        "import-decisions",
        help="Import ADR files and server decisions as vault decision notes (P08)",
    )
    import_parser.add_argument(
        "--decisions-dir", type=Path, required=True, help="Path to docs/decisions"
    )
    import_parser.add_argument(
        "--project", required=True, help="Project (UUID or slug) owning the ADR files"
    )
    import_parser.add_argument("--author-email", help="User recorded as author_id (with --apply)")
    import_parser.add_argument(
        "--server-snapshot", type=Path, help="Plan from DEC_BASELINE_P00.json (dry run only)"
    )
    import_parser.add_argument("--report", type=Path, help="Write the markdown report here")
    import_parser.add_argument(
        "--apply", action="store_true", help="Write the notes (default is a dry run)"
    )

    args = parser.parse_args()

    try:
        if args.command == "bootstrap-admin":
            asyncio.run(_bootstrap_admin(args.display_name, args.email, args.password))
        elif args.command == "user" and args.user_command == "create":
            email = args.email.strip().lower()
            if not email or "@" not in email:
                print("error: --email must be a valid email address", file=sys.stderr)
                raise SystemExit(2)
            if not args.display_name.strip():
                print("error: --display-name must not be empty", file=sys.stderr)
                raise SystemExit(2)
            asyncio.run(_create_user(args.display_name, email, args.role))
        elif args.command == "user" and args.user_command == "set-operator":
            asyncio.run(_set_operator(args.email, not args.revoke))
        elif args.command == "user":
            asyncio.run(_update_user_state(args.user_command, args.email))
        elif args.command == "set-password":
            password = _read_password_from_stdin() if args.password_stdin else args.password
            asyncio.run(_set_password(args.email, password))
        elif args.command == "machine" and args.machine_command == "create":
            asyncio.run(_create_machine(args.owner_email, args.display_name))
        elif args.command == "machine" and args.machine_command == "revoke":
            asyncio.run(_revoke_machine(args.machine_id))
        elif args.command == "machine" and args.machine_command == "list":
            asyncio.run(_list_machines(args.owner_email))
        elif args.command == "machine" and args.machine_command == "show":
            asyncio.run(_show_machine_by_token(_read_secret_from_stdin("token")))
        elif args.command == "project" and args.project_command == "create":
            asyncio.run(_create_project(args.slug, args.name, args.description))
        elif args.command == "project" and args.project_command == "grant":
            asyncio.run(_grant_project_member(args.project, args.email, args.admin_email))
        elif args.command == "project" and args.project_command == "revoke":
            asyncio.run(_revoke_project_member(args.project, args.email))
        elif args.command == "project" and args.project_command == "members":
            asyncio.run(_list_project_members(args.project))
        elif args.command == "transfers" and args.transfer_command == "expire":
            asyncio.run(_expire_transfers())
        elif args.command == "transfers" and args.transfer_command == "abort-stale-multipart":
            asyncio.run(_abort_stale_multipart_uploads(args.older_than_days, args.dry_run))
        elif args.command == "studios" and args.studios_command == "purge-due":
            asyncio.run(_purge_due_studios(args.dry_run))
        elif args.command == "studios" and args.studios_command == "downgrade-overdue":
            asyncio.run(_downgrade_overdue_studios())
        elif args.command == "snapshots" and args.snapshots_command == "purge-expired":
            asyncio.run(_purge_execution_snapshots())
        elif args.command == "retention-run":
            asyncio.run(_run_retention())
        elif args.command == "builds" and args.builds_command == "reconcile":
            asyncio.run(_reconcile_builds())
        elif args.command == "merge-machines":
            asyncio.run(_merge_machines(args.source, args.target, args.apply))
        elif args.command == "reconcile-agents":
            asyncio.run(_reconcile_agents(args.owner_email, args.revert_ref, args.apply))
        elif args.command == "vault" and args.vault_command == "import-decisions":
            if args.apply and args.server_snapshot is not None:
                print("error: --server-snapshot is dry-run only", file=sys.stderr)
                raise SystemExit(2)
            asyncio.run(
                _import_decisions(
                    args.decisions_dir,
                    args.project,
                    args.author_email,
                    args.server_snapshot,
                    args.report,
                    args.apply,
                )
            )
    except HTTPException as exc:
        print(f"error: {exc.detail}", file=sys.stderr)
        exit_code = 2 if exc.status_code == status.HTTP_409_CONFLICT else 1
        raise SystemExit(exit_code) from exc


if __name__ == "__main__":
    main()
