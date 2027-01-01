from __future__ import annotations

import uuid
from datetime import UTC, datetime

import bcrypt
from fastapi import HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from studio_api.db.models.account_token import AccountTokenModel
from studio_api.db.models.machine import MachineModel
from studio_api.db.models.studio import INTERNAL_STUDIO_ID, StudioMembershipModel, StudioRole
from studio_api.db.models.user import UserModel
from studio_api.security import generate_machine_token, hash_token
from studio_api.security_log import security_event
from studio_api.services import entitlements as entitlements_service
from studio_api.services import event_stream
from studio_api.services import improvements as improvements_service


def normalize_email(email: str) -> str:
    """Canonical form stored and compared (DU-0/A); migration 0016 applies the
    same rule to existing rows."""
    return email.strip().lower()


async def get_user_by_email(session: AsyncSession, email: str) -> UserModel | None:
    result = await session.execute(
        select(UserModel).where(func.lower(UserModel.email) == func.lower(normalize_email(email)))
    )
    return result.scalar_one_or_none()


async def list_users(
    session: AsyncSession,
    query: str | None,
    limit: int,
    studio_id: uuid.UUID | None = None,
    offset: int = 0,
) -> tuple[list[UserModel], int]:
    """Case-insensitive substring match on display name or email; `%` and `_`
    in `query` are literal. `studio_id` bounds the list to that studio's members.
    Returns the requested page and the total number of matching accounts."""
    stmt = select(UserModel)
    if studio_id is not None:
        stmt = stmt.where(
            UserModel.id.in_(
                select(StudioMembershipModel.user_id).where(
                    StudioMembershipModel.studio_id == studio_id
                )
            )
        )
    needle = (query or "").strip()
    if needle:
        pattern = "%" + needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        stmt = stmt.where(
            UserModel.display_name.ilike(pattern, escape="\\")
            | UserModel.email.ilike(pattern, escape="\\")
        )
    total = await session.scalar(select(func.count()).select_from(stmt.subquery()))
    result = await session.execute(
        stmt.order_by(UserModel.display_name, UserModel.email, UserModel.id)
        .offset(offset)
        .limit(limit)
    )
    return list(result.scalars().all()), int(total or 0)


async def users_by_id(session: AsyncSession, ids: set[uuid.UUID]) -> dict[uuid.UUID, UserModel]:
    if not ids:
        return {}
    result = await session.execute(select(UserModel).where(UserModel.id.in_(ids)))
    return {user.id: user for user in result.scalars()}


async def get_machine(session: AsyncSession, machine_id: uuid.UUID) -> MachineModel | None:
    return await session.get(MachineModel, machine_id)


async def list_machines(
    session: AsyncSession, owner_email: str | None = None
) -> list[tuple[MachineModel, UserModel]]:
    """Admin-facing listing: the machine UUID is only ever printed once at
    creation, so an operator that kept only the token has no other way to
    recover it (`get_machine_by_token` covers that case)."""
    stmt = select(MachineModel, UserModel).join(
        UserModel, MachineModel.owner_user_id == UserModel.id
    )
    if owner_email is not None:
        stmt = stmt.where(func.lower(UserModel.email) == func.lower(normalize_email(owner_email)))
    stmt = stmt.order_by(MachineModel.created_at)
    result = await session.execute(stmt)
    return [(machine, owner) for machine, owner in result.all()]


async def list_active_machines(
    session: AsyncSession,
    owner_user_id: uuid.UUID | None = None,
    studio_id: uuid.UUID | None = None,
) -> list[MachineModel]:
    """`owner_user_id=None` lists every owner's machines (instance operator
    only); `studio_id` bounds that list to owners who are members of the studio
    (a studio manager never sees another studio's machines)."""
    stmt = select(MachineModel).where(MachineModel.credential_revoked_at.is_(None))
    if owner_user_id is not None:
        stmt = stmt.where(MachineModel.owner_user_id == owner_user_id)
    if studio_id is not None:
        stmt = stmt.where(
            MachineModel.owner_user_id.in_(
                select(StudioMembershipModel.user_id).where(
                    StudioMembershipModel.studio_id == studio_id
                )
            )
        )
    result = await session.execute(stmt.order_by(MachineModel.created_at))
    return list(result.scalars().all())


async def get_machine_by_token(
    session: AsyncSession, token: str
) -> tuple[MachineModel, UserModel] | None:
    """Resolve a machine from its opaque token by comparing the stored hash:
    the token itself is never logged nor persisted, only compared."""
    result = await session.execute(
        select(MachineModel, UserModel)
        .join(UserModel, MachineModel.owner_user_id == UserModel.id)
        .where(MachineModel.credential_hash == hash_token(token))
    )
    row = result.first()
    if row is None:
        return None
    return row[0], row[1]


async def bootstrap_admin(session: AsyncSession, display_name: str, email: str) -> UserModel:
    """CLI-only entry point (DEC-0011): creates the very first admin before any
    machine token exists to authenticate an API call."""
    existing = await session.execute(select(UserModel).where(UserModel.role == "admin"))
    if existing.scalar_one_or_none() is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "an admin user already exists")
    return await create_user(session, display_name, email, role="admin", operator=True)


async def create_user(
    session: AsyncSession,
    display_name: str,
    email: str,
    role: str,
    *,
    operator: bool = False,
) -> UserModel:
    if await get_user_by_email(session, email) is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "email already registered")
    user = UserModel(
        display_name=display_name,
        email=normalize_email(email),
        role=role,
        is_operator=operator,
        email_verified_at=datetime.now(UTC),
    )
    session.add(user)
    try:
        await session.flush()
        await join_internal_studio(session, user)
        await session.commit()
    except IntegrityError as exc:
        await session.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, "email already registered") from exc
    await session.refresh(user)
    return user


async def join_internal_studio(session: AsyncSession, user: UserModel) -> None:
    """Every account belongs to a studio, or its Principal cannot be loaded.
    Until studios are created at sign-up, a new account joins the internal one
    with the 0046 backfill's rule: `owner` for a global admin, `member`
    otherwise. Idempotent; the caller commits."""
    # Single membership write path: the studio's member ceiling is applied
    # before the insert, by the entitlements module only. Checked before the
    # idempotence guard: a caller that reaches this path is provisioning a new
    # account, never a no-op re-join, so a full studio refuses even when a
    # test harness happens to have pre-created the membership row.
    await entitlements_service.enforce_capacity(
        session, INTERNAL_STUDIO_ID, entitlements_service.MEMBERS, 1
    )
    if (
        await session.scalar(
            select(StudioMembershipModel.studio_id).where(
                StudioMembershipModel.studio_id == INTERNAL_STUDIO_ID,
                StudioMembershipModel.user_id == user.id,
            )
        )
        is not None
    ):
        return
    await session.execute(
        pg_insert(StudioMembershipModel)
        .values(
            studio_id=INTERNAL_STUDIO_ID,
            user_id=user.id,
            role=StudioRole.OWNER.value if user.role == "admin" else StudioRole.MEMBER.value,
        )
        .on_conflict_do_nothing()
    )
    await improvements_service.managers_changed(session, INTERNAL_STUDIO_ID)


async def check_workstation(
    session: AsyncSession,
    owner_user_id: uuid.UUID,
    workstation_id: uuid.UUID,
    machine_id: uuid.UUID | None = None,
) -> MachineModel:
    """A workstation another User owns answers 404 exactly like a missing
    one; a revoked, attached or self workstation is `409 workstation_invalid`."""
    workstation = await session.get(MachineModel, workstation_id)
    if workstation is None or workstation.owner_user_id != owner_user_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "workstation not found")
    if (
        workstation.credential_revoked_at is not None
        or workstation.workstation_id is not None
        or workstation.id == machine_id
    ):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "error_code": "workstation_invalid",
                "message": "the workstation must be an active, unattached machine",
            },
        )
    if machine_id is not None:
        attached = await session.scalar(
            select(MachineModel.id).where(MachineModel.workstation_id == machine_id).limit(1)
        )
        if attached is not None:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                detail={
                    "error_code": "workstation_invalid",
                    "message": "a workstation with attached machines cannot be attached",
                },
            )
    return workstation


async def create_machine(
    session: AsyncSession,
    owner_user_id: uuid.UUID,
    display_name: str,
    workstation_id: uuid.UUID | None = None,
    studio_id: uuid.UUID | None = None,
) -> tuple[MachineModel, str]:
    owner = await session.get(UserModel, owner_user_id)
    if owner is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "owner user not found")
    if workstation_id is not None:
        await check_workstation(session, owner_user_id, workstation_id)
    if studio_id is not None:
        # HTTP registration only: the ceiling is read from plan_limits by the
        # entitlements module before any credential is generated.
        await entitlements_service.enforce_capacity(
            session, studio_id, entitlements_service.MACHINES, 1
        )
    token = generate_machine_token()
    machine = MachineModel(
        owner_user_id=owner_user_id,
        display_name=display_name,
        credential_hash=hash_token(token),
        workstation_id=workstation_id,
    )
    session.add(machine)
    await session.commit()
    await session.refresh(machine)
    return machine, token


async def revoke_machine(session: AsyncSession, machine: MachineModel) -> MachineModel:
    if machine.credential_revoked_at is None:
        machine.credential_revoked_at = datetime.now(UTC)
        machine.version += 1
        await session.commit()
        await session.refresh(machine)
        security_event(
            "credential.machine_revoked",
            outcome="success",
            machine_id=machine.id,
            owner_user_id=machine.owner_user_id,
        )
    return machine


async def rotate_machine_credential(
    session: AsyncSession, machine: MachineModel
) -> tuple[MachineModel, str]:
    if machine.credential_revoked_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "machine credential is revoked")
    token = generate_machine_token()
    machine.credential_hash = hash_token(token)
    machine.version += 1
    await session.commit()
    await session.refresh(machine)
    security_event(
        "credential.machine_adopted",
        outcome="success",
        machine_id=machine.id,
        owner_user_id=machine.owner_user_id,
    )
    return machine, token


async def update_machine(
    session: AsyncSession, machine: MachineModel, display_name: str
) -> MachineModel:
    if machine.display_name != display_name:
        machine.display_name = display_name
        machine.version += 1
        await session.commit()
        await session.refresh(machine)
        security_event(
            "machine.renamed",
            outcome="success",
            machine_id=machine.id,
            owner_user_id=machine.owner_user_id,
        )
    return machine


async def set_machine_workstation(
    session: AsyncSession, machine: MachineModel, workstation_id: uuid.UUID | None
) -> MachineModel:
    if workstation_id is not None:
        await check_workstation(session, machine.owner_user_id, workstation_id, machine.id)
    if machine.workstation_id != workstation_id:
        machine.workstation_id = workstation_id
        machine.version += 1
        await session.commit()
        await session.refresh(machine)
        security_event(
            "machine.workstation_changed",
            outcome="success",
            machine_id=machine.id,
            owner_user_id=machine.owner_user_id,
        )
    return machine


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def check_password(password: str, password_hash: str) -> bool:
    return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))


async def set_user_password(session: AsyncSession, email: str, password: str) -> UserModel:
    user = await get_user_by_email(session, email)
    if user is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "user not found")
    user.password_hash = hash_password(password)
    revoke_sessions_in_place(user)
    await session.commit()
    await session.refresh(user)
    security_event("credential.password_set", outcome="success", user_id=user.id)
    return user


def revoke_sessions_in_place(user: UserModel) -> None:
    user.auth_version += 1
    user.version += 1


async def _require_user(session: AsyncSession, email: str) -> UserModel:
    user = await get_user_by_email(session, email)
    if user is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "user not found")
    return user


async def get_user_or_404(session: AsyncSession, user_id: uuid.UUID) -> UserModel:
    user = await session.get(UserModel, user_id)
    if user is None:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            detail={"error_code": "not_found", "message": f"user {user_id} not found"},
        )
    return user


def ensure_not_self(actor: UserModel, target_user_id: uuid.UUID, action: str) -> None:
    """No endpoint lets a User change its own role, state or access (A3):
    checked before any lookup, so the answer never depends on the target."""
    if actor.id == target_user_id:
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            detail={
                "error_code": "self_modification_forbidden",
                "message": "an account cannot change its own role, state or access",
                "resource": "user",
                "action": action,
            },
        )


async def revoke_sessions_of(session: AsyncSession, user: UserModel) -> UserModel:
    revoke_sessions_in_place(user)
    await session.commit()
    await session.refresh(user)
    event_stream.revalidate_user(user.id)
    security_event("credential.sessions_revoked", outcome="success", user_id=user.id)
    return user


async def disable_account(session: AsyncSession, user: UserModel) -> UserModel:
    """Idempotent. Bumps `auth_version` (every JWT dies) and blocks every
    machine of the User while `disabled_at` stays set; open event streams
    are revalidated at once. Outstanding account secrets stop working."""
    if user.disabled_at is None:
        now = datetime.now(UTC)
        user_id = user.id  # lu avant toute expiration : pas d'IO paresseux sous asyncio
        user.disabled_at = now
        revoke_sessions_in_place(user)
        await session.execute(
            update(AccountTokenModel)
            .where(
                AccountTokenModel.user_id == user_id,
                AccountTokenModel.consumed_at.is_(None),
                AccountTokenModel.expires_at > now,
            )
            .values(expires_at=now)
        )
        await session.commit()
        await session.refresh(user)
        event_stream.revalidate_user(user.id)
        security_event("account.disabled", outcome="success", user_id=user.id)
    return user


async def enable_account(session: AsyncSession, user: UserModel) -> UserModel:
    """Idempotent. Clears `disabled_at` without touching `auth_version`
    (earlier JWTs stay invalid); an unverified User stays `pending`."""
    if user.disabled_at is not None:
        user.disabled_at = None
        user.version += 1
        await session.commit()
        await session.refresh(user)
        security_event("account.enabled", outcome="success", user_id=user.id)
    return user


async def revoke_user_sessions(session: AsyncSession, email: str) -> UserModel:
    return await revoke_sessions_of(session, await _require_user(session, email))


async def disable_user(session: AsyncSession, email: str) -> UserModel:
    return await disable_account(session, await _require_user(session, email))


async def enable_user(session: AsyncSession, email: str) -> UserModel:
    return await enable_account(session, await _require_user(session, email))


async def set_operator(session: AsyncSession, email: str, operator: bool) -> UserModel:
    """Grant or withdraw the instance-operator flag (never gives content access)."""
    user = await _require_user(session, email)
    user.is_operator = operator
    await session.flush()
    return user


_DUMMY_PASSWORD_HASH = hash_password("studio-os-dummy-password")
"""Checked against when the email is unknown or has no password, so every
login attempt pays one bcrypt verification (no user-enumeration by timing)."""


async def verify_user_password(
    session: AsyncSession, email: str, password: str
) -> UserModel | None:
    user = await get_user_by_email(session, email)
    password_hash = user.password_hash if user is not None else None
    if password_hash is None:
        check_password(password, _DUMMY_PASSWORD_HASH)
        return None
    if not check_password(password, password_hash):
        return None
    if user is None or not user.is_active:
        return None
    return user


async def get_or_create_dashboard_machine(session: AsyncSession, user: UserModel) -> MachineModel:
    """Return a dedicated dashboard machine for the user, creating it if needed.

    The dashboard authenticates humans via JWT; the API still reasons in terms
    of machines, so a stable machine row acts as the dashboard's identity.
    """
    result = await session.execute(
        select(MachineModel).where(
            MachineModel.owner_user_id == user.id,
            MachineModel.display_name == "dashboard",
            MachineModel.credential_revoked_at.is_(None),
        )
    )
    machine = result.scalar_one_or_none()
    if machine is not None:
        return machine
    machine, _token = await create_machine(session, user.id, "dashboard")
    return machine
