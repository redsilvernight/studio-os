from __future__ import annotations

import io
import sys
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api import admin_cli
from studio_api.db.models import ProjectModel, TaskLaunchModel, TaskModel
from studio_api.db.models.machine import MachineModel
from studio_api.services import execution_snapshots as snapshots_service
from studio_api.services import provisioning as provisioning_service
from studio_contracts.execution_snapshot import (
    ExecutionSnapshotPayload,
    SnapshotAppliedParameters,
    SnapshotCaptureStatus,
    SnapshotResolution,
    SnapshotResourceRef,
    SnapshotResourceRole,
    digest_of,
)
from studio_contracts.library import LibraryKind, LibraryScope, VersionOrigin


class _SessionContext:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def __aenter__(self) -> AsyncSession:
        return self._session

    async def __aexit__(self, *exc: object) -> bool:
        return False


def _bind_session(monkeypatch: pytest.MonkeyPatch, session: AsyncSession) -> None:
    monkeypatch.setattr(admin_cli, "get_session_factory", lambda: lambda: _SessionContext(session))


async def test_cli_create_user(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch) -> None:
    _bind_session(monkeypatch, db_session)
    email = f"{uuid.uuid4()}@example.test"

    await admin_cli._create_user("Ada Lovelace", email, "developer")

    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    assert user.role == "developer"
    assert user.display_name == "Ada Lovelace"


async def test_cli_create_user_normalizes_email(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)

    await admin_cli._create_user("  Ada  ", "  MiXeD@Example.TEST ", "readonly")

    user = await provisioning_service.get_user_by_email(db_session, "mixed@example.test")
    assert user is not None
    assert user.display_name == "Ada"
    assert user.role == "readonly"


async def test_cli_create_user_duplicate_email_conflicts(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)
    email = f"{uuid.uuid4()}@example.test"
    await admin_cli._create_user("First", email, "developer")

    with pytest.raises(HTTPException) as exc_info:
        await admin_cli._create_user("Second", email, "developer")

    assert exc_info.value.status_code == 409


async def test_cli_set_password(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch) -> None:
    _bind_session(monkeypatch, db_session)
    user = await provisioning_service.create_user(
        db_session, "User", f"{uuid.uuid4()}@example.test", "developer"
    )

    await admin_cli._set_password(user.email, "correct horse battery")

    assert await provisioning_service.verify_user_password(
        db_session, user.email, "correct horse battery"
    )
    assert await provisioning_service.verify_user_password(db_session, user.email, "wrong") is None


async def test_cli_bootstrap_admin_sets_password(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)
    email = f"{uuid.uuid4()}@example.test"

    await admin_cli._bootstrap_admin("Root Admin", email, "bootstrap-pass")

    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    assert user.role == "admin"
    assert await provisioning_service.verify_user_password(db_session, email, "bootstrap-pass")


async def test_cli_bootstrap_admin_rejects_second_admin(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)

    await admin_cli._bootstrap_admin("First", f"{uuid.uuid4()}@example.test", None)
    with pytest.raises(HTTPException) as exc_info:
        await admin_cli._bootstrap_admin("Second", f"{uuid.uuid4()}@example.test", None)

    assert exc_info.value.status_code == 409


async def test_cli_machine_create(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bind_session(monkeypatch, db_session)
    user = await provisioning_service.create_user(
        db_session, "User", f"{uuid.uuid4()}@example.test", "developer"
    )

    await admin_cli._create_machine(user.email, "flo-desktop")

    out = capsys.readouterr().out
    assert "machine created" in out
    assert "token (store now, never shown again):" in out
    machine = (
        await db_session.execute(select(MachineModel).where(MachineModel.owner_user_id == user.id))
    ).scalar_one()
    assert machine.display_name == "flo-desktop"


async def test_cli_machine_create_unknown_owner(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)

    with pytest.raises(SystemExit) as exc_info:
        await admin_cli._create_machine(f"{uuid.uuid4()}@example.test", "ghost")

    assert exc_info.value.code == 1


def test_main_dispatches_user_create_and_normalizes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, str, str]] = []

    async def fake_create_user(display_name: str, email: str, role: str) -> None:
        calls.append((display_name, email, role))

    monkeypatch.setattr(admin_cli, "_create_user", fake_create_user)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "studio-admin",
            "user",
            "create",
            "--display-name",
            "Ada",
            "--email",
            "MiXeD@Example.TEST",
            "--role",
            "admin",
        ],
    )

    admin_cli.main()

    assert calls == [("Ada", "mixed@example.test", "admin")]


def test_main_rejects_invalid_role(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "studio-admin",
            "user",
            "create",
            "--display-name",
            "Ada",
            "--email",
            "ada@example.test",
            "--role",
            "root",
        ],
    )

    with pytest.raises(SystemExit) as exc_info:
        admin_cli.main()

    assert exc_info.value.code == 2


def test_main_rejects_invalid_email(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "studio-admin",
            "user",
            "create",
            "--display-name",
            "Ada",
            "--email",
            "not-an-email",
            "--role",
            "developer",
        ],
    )

    with pytest.raises(SystemExit) as exc_info:
        admin_cli.main()

    assert exc_info.value.code == 2


def test_main_rejects_empty_display_name(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "studio-admin",
            "user",
            "create",
            "--display-name",
            "   ",
            "--email",
            "ada@example.test",
            "--role",
            "developer",
        ],
    )

    with pytest.raises(SystemExit) as exc_info:
        admin_cli.main()

    assert exc_info.value.code == 2


def test_main_dispatches_set_password_from_stdin(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, str]] = []

    async def fake_set_password(email: str, password: str) -> None:
        calls.append((email, password))

    monkeypatch.setattr(admin_cli, "_set_password", fake_set_password)
    monkeypatch.setattr(sys, "stdin", io.StringIO("stdin-secret\n"))
    monkeypatch.setattr(
        sys,
        "argv",
        ["studio-admin", "set-password", "--email", "ada@example.test", "--password-stdin"],
    )

    admin_cli.main()

    assert calls == [("ada@example.test", "stdin-secret")]


def test_main_set_password_keeps_password_argument_compatible(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, str]] = []

    async def fake_set_password(email: str, password: str) -> None:
        calls.append((email, password))

    monkeypatch.setattr(admin_cli, "_set_password", fake_set_password)
    monkeypatch.setattr(
        sys,
        "argv",
        ["studio-admin", "set-password", "--email", "ada@example.test", "--password", "legacy"],
    )

    admin_cli.main()

    assert calls == [("ada@example.test", "legacy")]


def test_main_set_password_requires_a_password_source(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        sys, "argv", ["studio-admin", "set-password", "--email", "ada@example.test"]
    )

    with pytest.raises(SystemExit) as exc_info:
        admin_cli.main()

    assert exc_info.value.code == 2


def test_read_password_from_stdin(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO("s3cret-pass\n"))
    assert admin_cli._read_password_from_stdin() == "s3cret-pass"


def test_read_password_from_stdin_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO(""))
    with pytest.raises(SystemExit) as exc_info:
        admin_cli._read_password_from_stdin()
    assert exc_info.value.code == 1


async def test_workflow_user_password_machine(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)
    email = f"{uuid.uuid4()}@example.test"

    await admin_cli._create_user("Flo", email, "developer")
    await admin_cli._set_password(email, "workflow-pass")
    await admin_cli._create_machine(email, "flo-desktop")

    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    assert await provisioning_service.verify_user_password(db_session, email, "workflow-pass")
    machine = (
        await db_session.execute(select(MachineModel).where(MachineModel.owner_user_id == user.id))
    ).scalar_one()
    assert machine.display_name == "flo-desktop"


async def test_workflow_existing_user_can_still_get_a_machine(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)
    email = f"{uuid.uuid4()}@example.test"
    await admin_cli._create_user("Flo", email, "developer")

    with pytest.raises(HTTPException):
        await admin_cli._create_user("Flo Again", email, "admin")

    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    assert user.role == "developer"

    await admin_cli._create_machine(email, "second-desktop")
    machines = (
        (
            await db_session.execute(
                select(MachineModel).where(MachineModel.owner_user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert [machine.display_name for machine in machines] == ["second-desktop"]


async def test_workflow_password_failure_leaves_no_machine(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)
    email = f"{uuid.uuid4()}@example.test"

    await admin_cli._create_user("Flo", email, "developer")

    async def _boom(session: AsyncSession, email: str, password: str) -> None:
        raise HTTPException(500, "password store unavailable")

    monkeypatch.setattr(provisioning_service, "set_user_password", _boom)

    with pytest.raises(HTTPException):
        await admin_cli._set_password(email, "workflow-pass")

    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    assert user.password_hash is None
    machines = (
        (
            await db_session.execute(
                select(MachineModel).where(MachineModel.owner_user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert machines == []


async def test_workflow_no_machine_requested(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)
    email = f"{uuid.uuid4()}@example.test"

    await admin_cli._create_user("Flo", email, "developer")
    await admin_cli._set_password(email, "workflow-pass")

    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    machines = (
        (
            await db_session.execute(
                select(MachineModel).where(MachineModel.owner_user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert machines == []


async def test_cli_machine_list(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bind_session(monkeypatch, db_session)
    user = await provisioning_service.create_user(
        db_session, "User", f"{uuid.uuid4()}@example.test", "developer"
    )
    machine, _token = await provisioning_service.create_machine(db_session, user.id, "list-desktop")

    await admin_cli._list_machines(None)

    out = capsys.readouterr().out
    assert str(machine.id) in out
    assert "list-desktop" in out
    assert user.email in out
    assert "active" in out


async def test_cli_machine_list_filters_by_owner(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bind_session(monkeypatch, db_session)
    owner = await provisioning_service.create_user(
        db_session, "Owner", f"{uuid.uuid4()}@example.test", "developer"
    )
    await provisioning_service.create_machine(db_session, owner.id, "owner-desktop")
    other = await provisioning_service.create_user(
        db_session, "Other", f"{uuid.uuid4()}@example.test", "developer"
    )
    await provisioning_service.create_machine(db_session, other.id, "other-desktop")

    await admin_cli._list_machines(owner.email)

    out = capsys.readouterr().out
    assert "owner-desktop" in out
    assert "other-desktop" not in out


async def test_cli_machine_show_by_token(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bind_session(monkeypatch, db_session)
    user = await provisioning_service.create_user(
        db_session, "User", f"{uuid.uuid4()}@example.test", "developer"
    )
    machine, token = await provisioning_service.create_machine(db_session, user.id, "show-desktop")

    await admin_cli._show_machine_by_token(token)

    out = capsys.readouterr().out
    assert f"machine_id: {machine.id}" in out
    assert "display_name: show-desktop" in out
    assert f"owner_email: {user.email}" in out
    assert "status: active" in out


async def test_cli_machine_show_revoked(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bind_session(monkeypatch, db_session)
    user = await provisioning_service.create_user(
        db_session, "User", f"{uuid.uuid4()}@example.test", "developer"
    )
    machine, token = await provisioning_service.create_machine(
        db_session, user.id, "revoked-desktop"
    )
    await provisioning_service.revoke_machine(db_session, machine)

    await admin_cli._show_machine_by_token(token)

    out = capsys.readouterr().out
    assert "status: revoked" in out


async def test_cli_machine_show_unknown_token(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bind_session(monkeypatch, db_session)

    with pytest.raises(SystemExit) as exc_info:
        await admin_cli._show_machine_by_token("not-a-real-token")

    assert exc_info.value.code == 1


def test_main_machine_show_reads_token_from_stdin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    async def fake_show(token: str) -> None:
        calls.append(token)

    monkeypatch.setattr(admin_cli, "_show_machine_by_token", fake_show)
    monkeypatch.setattr(sys, "stdin", io.StringIO("token-from-stdin\n"))
    monkeypatch.setattr(sys, "argv", ["studio-admin", "machine", "show"])

    admin_cli.main()

    assert calls == ["token-from-stdin"]


async def _snapshot(
    session: AsyncSession, project: ProjectModel, machine: MachineModel, *, recorded_at: datetime
) -> uuid.UUID:
    task = TaskModel(project_id=project.id, title="Snapshot task")
    session.add(task)
    await session.flush()
    launch = TaskLaunchModel(
        project_id=project.id,
        task_id=task.id,
        machine_id=machine.id,
        requested_by_user_id=machine.owner_user_id,
        harness_id="claude-code",
        expires_at=recorded_at + timedelta(hours=1),
    )
    session.add(launch)
    await session.flush()
    payload = ExecutionSnapshotPayload(
        capture_status=SnapshotCaptureStatus.OK,
        resolution=SnapshotResolution(
            agent_stable_key="builder",
            resources=[
                SnapshotResourceRef(
                    role=SnapshotResourceRole.AGENT,
                    resource_id=uuid.uuid4(),
                    kind=LibraryKind.AGENT_DEFINITION,
                    stable_key="builder",
                    scope=LibraryScope.STUDIO,
                    version=1,
                    version_origin=VersionOrigin.ACTIVE,
                    content_digest=digest_of({"prompt": "p"}),
                )
            ],
        ),
        applied=SnapshotAppliedParameters(harness_id="claude-code", git_sha="b" * 40),
    )
    snapshot = await snapshots_service.record_snapshot(
        session, task_launch_id=launch.id, payload=payload, retention_days=1, now=recorded_at
    )
    return snapshot.id


async def test_cli_purge_execution_snapshots_loops_until_none_left(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    project: ProjectModel,
    machine: tuple[MachineModel, str],
) -> None:
    _bind_session(monkeypatch, db_session)
    purge = snapshots_service.purge_expired
    batches: list[int] = []

    async def one_at_a_time(session: AsyncSession) -> int:
        batches.append(await purge(session, limit=1))
        return batches[-1]

    monkeypatch.setattr(snapshots_service, "purge_expired", one_at_a_time)
    now = datetime.now(UTC)
    expired = [
        await _snapshot(db_session, project, machine[0], recorded_at=now - timedelta(days=3)),
        await _snapshot(db_session, project, machine[0], recorded_at=now - timedelta(days=2)),
    ]
    kept = await _snapshot(db_session, project, machine[0], recorded_at=now)

    await admin_cli._purge_execution_snapshots()

    for snapshot_id in expired:
        assert await snapshots_service.get_snapshot(db_session, snapshot_id) is None
    assert await snapshots_service.get_snapshot(db_session, kept) is not None
    assert batches[-1] == 0 and len(batches) >= len(expired) + 1
    assert capsys.readouterr().out == f"{sum(batches)} execution snapshot(s) deleted\n"
    assert await purge(db_session) == 0


def test_main_dispatches_snapshots_purge_expired(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    async def fake_purge() -> None:
        calls.append("purge")

    monkeypatch.setattr(admin_cli, "_purge_execution_snapshots", fake_purge)
    monkeypatch.setattr(sys, "argv", ["studio-admin", "snapshots", "purge-expired"])

    admin_cli.main()

    assert calls == ["purge"]


@pytest.mark.parametrize(("flags", "operator"), [([], True), (["--revoke"], False)])
def test_main_dispatches_user_set_operator(
    monkeypatch: pytest.MonkeyPatch, flags: list[str], operator: bool
) -> None:
    calls: list[tuple[str, bool]] = []

    async def fake_set_operator(email: str, value: bool) -> None:
        calls.append((email, value))

    monkeypatch.setattr(admin_cli, "_set_operator", fake_set_operator)
    monkeypatch.setattr(
        sys,
        "argv",
        ["studio-admin", "user", "set-operator", "--email", "ada@example.test", *flags],
    )

    admin_cli.main()

    assert calls == [("ada@example.test", operator)]
