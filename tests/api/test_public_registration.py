"""Public registration and account recovery (A4, DU-0/A / DEC-0109): closed by
default, non-discriminating answers, hashed single-use secrets, required
Idempotency-Key, no privilege through public endpoints."""

from __future__ import annotations

import hashlib
import logging
import re
import uuid
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.account_token import AccountTokenModel, AccountTokenPurpose
from studio_api.db.models.project_membership import ProjectMembershipModel
from studio_api.db.models.user import UserModel
from studio_api.mailer import (
    FileEmailSender,
    OutgoingEmail,
    email_settings_problems,
    get_email_sender,
)
from studio_api.main import app
from studio_api.services import accounts as accounts_service
from studio_api.services import provisioning as provisioning_service
from studio_api.settings import Settings, get_settings

pytestmark = pytest.mark.isolation

PASSWORD = "correct horse battery"
OTHER_PASSWORD = "another long password"
_TOKEN_RE = re.compile(r"#token=([A-Za-z0-9_-]+)")


class Outbox:
    enabled = True

    def __init__(self) -> None:
        self.messages: list[OutgoingEmail] = []

    async def send(self, message: OutgoingEmail) -> None:
        self.messages.append(message)

    def to(self, email: str) -> list[OutgoingEmail]:
        return [m for m in self.messages if m.to == email]

    def last_secret(self, email: str) -> str:
        match = _TOKEN_RE.search(self.to(email)[-1].body)
        assert match is not None
        return match.group(1)


class DisabledOutbox(Outbox):
    enabled = False


def _settings(**overrides: object) -> Settings:
    values: dict[str, object] = {
        "environment": "test",
        "public_registration_enabled": True,
        "email_backend": "file",
        "email_from": "studio@example.test",
        "account_email_cooldown_seconds": 0,
        # Quotas are exercised in test_registration_abuse.py; this module sends
        # more registrations than production defaults allow in one window.
        "registration_ip_limit": 0,
        "registration_domain_limit": 0,
    }
    values.update(overrides)
    return Settings(**values)  # type: ignore[arg-type]


@pytest.fixture
def outbox() -> Iterator[Outbox]:
    box = Outbox()
    app.dependency_overrides[get_email_sender] = lambda: box
    yield box
    app.dependency_overrides.pop(get_email_sender, None)


@pytest.fixture
def open_instance(outbox: Outbox) -> Iterator[Settings]:
    settings = _settings()
    app.dependency_overrides[get_settings] = lambda: settings
    yield settings
    app.dependency_overrides.pop(get_settings, None)


@pytest_asyncio.fixture
async def active_user(db_session: AsyncSession) -> AsyncIterator[UserModel]:
    user = await provisioning_service.create_user(
        db_session, "Active", f"{uuid.uuid4()}@example.test", "developer"
    )
    yield await provisioning_service.set_user_password(db_session, user.email, PASSWORD)


def _email() -> str:
    return f"{uuid.uuid4()}@example.test"


def _key() -> dict[str, str]:
    return {"Idempotency-Key": str(uuid.uuid4())}


async def _register(client: AsyncClient, email: str, **extra: object) -> tuple[int, object]:
    response = await client.post(
        "/api/v1/auth/register", json={"email": email, **extra}, headers=_key()
    )
    return response.status_code, response.json()


async def _verify(
    client: AsyncClient, secret: str, password: str = PASSWORD, display_name: str = "Ada"
) -> tuple[int, object]:
    response = await client.post(
        "/api/v1/auth/verify-email",
        json={"token": secret, "password": password, "display_name": display_name},
    )
    return response.status_code, response.json()


async def _login(client: AsyncClient, email: str, password: str) -> int:
    response = await client.post("/api/v1/auth/token", json={"email": email, "password": password})
    return response.status_code


async def _jwt(client: AsyncClient, email: str, password: str) -> dict[str, str]:
    response = await client.post("/api/v1/auth/token", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


# --- Flag -------------------------------------------------------------------


async def test_closed_by_default_every_registration_route_is_unavailable(
    client: AsyncClient, outbox: Outbox, active_user: UserModel
) -> None:
    assert Settings().public_registration_enabled is False
    for path, body in (
        ("/api/v1/auth/register", {"email": _email()}),
        ("/api/v1/auth/resend-verification", {"email": active_user.email}),
        (
            "/api/v1/auth/verify-email",
            {"token": "x" * 43, "password": PASSWORD, "display_name": "A"},
        ),
    ):
        response = await client.post(path, json=body, headers=_key())
        assert response.status_code == 404, path
        assert response.json() == {"detail": {"error_code": "registration_unavailable"}}
    assert outbox.messages == []
    assert await _login(client, active_user.email, PASSWORD) == 200


async def test_recovery_needs_an_email_backend(client: AsyncClient, active_user: UserModel) -> None:
    app.dependency_overrides[get_email_sender] = DisabledOutbox
    try:
        for path, body in (
            ("/api/v1/auth/forgot-password", {"email": active_user.email}),
            ("/api/v1/auth/reset-password", {"token": "x" * 43, "new_password": OTHER_PASSWORD}),
        ):
            response = await client.post(path, json=body, headers=_key())
            assert response.status_code == 404, path
            assert response.json() == {"detail": {"error_code": "password_recovery_unavailable"}}
    finally:
        app.dependency_overrides.pop(get_email_sender, None)


async def test_registration_closes_and_reopens_without_touching_existing_accounts(
    client: AsyncClient,
    open_instance: Settings,
    outbox: Outbox,
    active_user: UserModel,
) -> None:
    """C3 (DEC-0137 / DU-11): signups can be closed then reopened on a running
    instance; the accounts created while open keep working throughout, and the
    temporary closure only refuses the three registration routes."""
    first = _email()
    pending = _email()
    assert await _register(client, first) == (202, {"status": "accepted"})
    assert await _verify(client, outbox.last_secret(first)) == (200, {"status": "verified"})
    first_jwt = await _jwt(client, first, PASSWORD)
    assert await _register(client, pending) == (202, {"status": "accepted"})

    closed = _settings(public_registration_enabled=False)
    app.dependency_overrides[get_settings] = lambda: closed
    try:
        assert await _register(client, _email()) == (
            404,
            {"detail": {"error_code": "registration_unavailable"}},
        )
        assert (await _verify(client, outbox.last_secret(pending)))[0] == 404
        assert await _login(client, first, PASSWORD) == 200
        assert await _login(client, active_user.email, PASSWORD) == 200
        assert (await client.get("/api/v1/auth/me", headers=first_jwt)).status_code == 200
    finally:
        app.dependency_overrides[get_settings] = lambda: open_instance

    reopened = _email()
    assert await _register(client, reopened) == (202, {"status": "accepted"})
    assert await _verify(client, outbox.last_secret(reopened), display_name="Grace") == (
        200,
        {"status": "verified"},
    )
    assert await _verify(client, outbox.last_secret(pending), display_name="Pending") == (
        200,
        {"status": "verified"},
    )
    assert await _login(client, reopened, PASSWORD) == 200
    assert await _login(client, first, PASSWORD) == 200
    assert (await client.get("/api/v1/auth/me", headers=first_jwt)).status_code == 200


def test_startup_refuses_inconsistent_email_settings() -> None:
    assert email_settings_problems(Settings()) == []
    assert email_settings_problems(_settings()) == []
    assert email_settings_problems(_settings(email_backend="disabled"))
    assert email_settings_problems(_settings(email_from=None))
    assert email_settings_problems(_settings(email_backend="smtp", smtp_host=None))
    assert email_settings_problems(
        _settings(email_backend="smtp", smtp_host="smtp.example.test", smtp_username="u")
    )
    assert email_settings_problems(_settings(environment="production"))
    assert email_settings_problems(
        _settings(
            environment="production",
            email_backend="smtp",
            smtp_host="smtp.example.test",
            public_base_url="http://studio.example.test",
        )
    )
    assert (
        email_settings_problems(
            _settings(
                environment="production",
                email_backend="smtp",
                smtp_host="smtp.example.test",
                public_base_url="https://studio.example.test",
            )
        )
        == []
    )


# --- Registration and verification ------------------------------------------


@pytest.mark.parametrize("email", ["a@b", "a@.com", "a@b.", "a@b..c", "a b@c.d", "@c.d"])
async def test_register_refuses_a_malformed_address(
    client: AsyncClient, open_instance: Settings, outbox: Outbox, email: str
) -> None:
    status_code, _ = await _register(client, email)
    assert status_code == 422
    assert outbox.messages == []


async def test_preview_tells_whether_the_link_is_still_usable_without_consuming_it(
    client: AsyncClient, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    await _register(client, email)
    secret = outbox.last_secret(email)

    async def preview(token: str) -> tuple[int, object]:
        response = await client.post("/api/v1/auth/verify-email/preview", json={"token": token})
        return response.status_code, response.json()

    assert await preview(secret) == (200, {"valid": True})
    assert await preview(secret) == (200, {"valid": True})
    assert await preview("y" * 43) == (200, {"valid": False})
    assert (await _verify(client, secret))[0] == 200
    assert await preview(secret) == (200, {"valid": False})


async def test_preview_is_unavailable_when_registration_is_closed(client: AsyncClient) -> None:
    response = await client.post("/api/v1/auth/verify-email/preview", json={"token": "x" * 43})
    assert response.status_code == 404


async def test_register_verify_then_login(
    client: AsyncClient, db_session: AsyncSession, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    assert await _register(client, email) == (202, {"status": "accepted"})

    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    assert (user.role, user.status, user.password_hash) == ("developer", "pending", None)
    assert await _login(client, email, PASSWORD) == 401

    secret = outbox.last_secret(email)
    assert "/verify-email#token=" in outbox.to(email)[0].body
    assert await _verify(client, secret, display_name="  Ada Lovelace ") == (
        200,
        {"status": "verified"},
    )
    await db_session.refresh(user)
    assert (user.status, user.display_name) == ("active", "Ada Lovelace")
    assert await _login(client, email, PASSWORD) == 200

    replay = await _verify(client, secret, display_name="  Ada Lovelace ")
    assert replay == (200, {"status": "verified"})
    other_password = await _verify(client, secret, OTHER_PASSWORD, "  Ada Lovelace ")
    assert other_password[0] == 409
    assert await _login(client, email, PASSWORD) == 200

    unknown = await _verify(client, "y" * 43)
    assert unknown == (
        400,
        {
            "detail": {
                "error_code": "invalid_or_expired_token",
                "message": "this link is invalid, expired or already used",
            }
        },
    )


async def test_self_registered_account_gets_no_privilege_by_field_injection(
    client: AsyncClient, db_session: AsyncSession, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    status_code, _ = await _register(
        client,
        email,
        password=PASSWORD,
        display_name="Mallory",
        role="admin",
        status="active",
        email_verified_at="2026-01-01T00:00:00Z",
        disabled_at=None,
        auth_version=99,
        project_id=str(uuid.uuid4()),
        memberships=[{"project_id": str(uuid.uuid4()), "role": "developer"}],
        id=str(uuid.uuid4()),
    )
    assert status_code == 202
    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None
    assert (user.role, user.status, user.auth_version) == ("developer", "pending", 0)
    assert user.password_hash is None
    injected = await client.post(
        "/api/v1/auth/verify-email",
        json={
            "token": outbox.last_secret(email),
            "password": PASSWORD,
            "display_name": "Ada",
            "role": "admin",
            "project_id": str(uuid.uuid4()),
        },
    )
    assert injected.status_code == 200
    await db_session.refresh(user)
    assert (user.role, user.status) == ("developer", "active")
    memberships = await db_session.execute(
        select(func.count())
        .select_from(ProjectMembershipModel)
        .where(ProjectMembershipModel.user_id == user.id)
    )
    assert memberships.scalar_one() == 0
    headers = await _jwt(client, email, PASSWORD)
    me = await client.get("/api/v1/auth/me", headers=headers)
    assert me.json()["role"] == "developer"
    denied = await client.post(
        "/api/v1/users",
        json={"display_name": "X", "email": _email(), "role": "admin"},
        headers=headers,
    )
    assert denied.status_code == 403


async def test_register_answers_the_same_for_existing_and_new_addresses(
    client: AsyncClient,
    db_session: AsyncSession,
    open_instance: Settings,
    outbox: Outbox,
    active_user: UserModel,
) -> None:
    new = await _register(client, _email())
    existing = await _register(client, active_user.email.upper())
    assert new == existing == (202, {"status": "accepted"})
    assert outbox.to(active_user.email) == []
    await db_session.refresh(active_user)
    assert provisioning_service.check_password(PASSWORD, active_user.password_hash or "")


async def test_resend_only_reaches_pending_accounts(
    client: AsyncClient, open_instance: Settings, outbox: Outbox, active_user: UserModel
) -> None:
    email = _email()
    await _register(client, email)
    first = outbox.last_secret(email)
    responses = []
    for address in (email, active_user.email, _email()):
        response = await client.post(
            "/api/v1/auth/resend-verification", json={"email": address}, headers=_key()
        )
        responses.append((response.status_code, response.json()))
    assert responses == [(202, {"status": "accepted"})] * 3
    assert len(outbox.to(email)) == 2
    assert outbox.to(active_user.email) == []

    assert (await _verify(client, first))[0] == 400
    assert (await _verify(client, outbox.last_secret(email)))[0] == 200
    assert await _login(client, email, PASSWORD) == 200


async def test_a_stranger_registering_an_address_never_knows_its_password(
    client: AsyncClient, db_session: AsyncSession, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    await _register(client, email, password="stranger password!!", display_name="<a href=x>")
    user = await provisioning_service.get_user_by_email(db_session, email)
    assert user is not None and user.password_hash is None
    stranger_mail = outbox.to(email)[0].body
    assert "<a href" not in stranger_mail and "stranger" not in stranger_mail
    stranger_link = outbox.last_secret(email)

    await _register(client, email)
    owner_link = outbox.last_secret(email)
    assert (await _verify(client, stranger_link, "stranger password!!"))[0] == 400
    assert (await _verify(client, owner_link))[0] == 200
    assert await _login(client, email, "stranger password!!") == 401
    assert await _login(client, email, PASSWORD) == 200


async def test_an_active_account_cannot_be_verified_again(
    client: AsyncClient, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    await _register(client, email)
    first = outbox.last_secret(email)
    assert (await _verify(client, first))[0] == 200
    await client.post("/api/v1/auth/resend-verification", json={"email": email}, headers=_key())
    assert len(outbox.to(email)) == 1
    assert (await _verify(client, first, OTHER_PASSWORD))[0] == 409
    assert await _login(client, email, PASSWORD) == 200


async def test_cooldown_silently_limits_repeated_emails(
    client: AsyncClient, outbox: Outbox, open_instance: Settings
) -> None:
    settings = _settings(account_email_cooldown_seconds=3600)
    app.dependency_overrides[get_settings] = lambda: settings
    email = _email()
    await _register(client, email)
    response = await client.post(
        "/api/v1/auth/resend-verification", json={"email": email}, headers=_key()
    )
    assert (response.status_code, response.json()) == (202, {"status": "accepted"})
    assert len(outbox.to(email)) == 1


# --- Idempotency ------------------------------------------------------------


async def test_register_resend_forgot_require_an_idempotency_key(
    client: AsyncClient, open_instance: Settings, active_user: UserModel
) -> None:
    for path, body in (
        ("/api/v1/auth/register", {"email": _email()}),
        ("/api/v1/auth/resend-verification", {"email": _email()}),
        ("/api/v1/auth/forgot-password", {"email": active_user.email}),
    ):
        response = await client.post(path, json=body)
        assert response.status_code == 400, path
        assert response.json() == {"detail": {"error_code": "idempotency_key_required"}}


async def test_register_replay_creates_nothing_more(
    client: AsyncClient, db_session: AsyncSession, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    headers = _key()
    body = {"email": email}
    first = await client.post("/api/v1/auth/register", json=body, headers=headers)
    replay = await client.post("/api/v1/auth/register", json=body, headers=headers)
    assert (first.status_code, first.json()) == (replay.status_code, replay.json())
    assert len(outbox.to(email)) == 1
    tokens = await db_session.execute(
        select(func.count())
        .select_from(AccountTokenModel)
        .join(UserModel, UserModel.id == AccountTokenModel.user_id)
        .where(UserModel.email == email)
    )
    assert tokens.scalar_one() == 1

    mismatch = await client.post("/api/v1/auth/register", json={"email": _email()}, headers=headers)
    assert mismatch.status_code == 409
    assert mismatch.json()["detail"]["error_code"] == "idempotency_key_payload_mismatch"


# --- Secrets ----------------------------------------------------------------


async def test_secrets_are_hashed_single_use_expiring_and_never_logged(
    client: AsyncClient,
    db_session: AsyncSession,
    open_instance: Settings,
    outbox: Outbox,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    email = _email()
    await _register(client, email)
    secret = outbox.last_secret(email)
    assert len(secret) >= 43

    rows = (
        (
            await db_session.execute(
                select(AccountTokenModel)
                .join(UserModel, UserModel.id == AccountTokenModel.user_id)
                .where(UserModel.email == email)
            )
        )
        .scalars()
        .all()
    )
    assert [row.token_hash for row in rows] == [hashlib.sha256(secret.encode()).hexdigest()]
    assert rows[0].purpose == AccountTokenPurpose.EMAIL_VERIFICATION

    await db_session.execute(
        update(AccountTokenModel)
        .where(AccountTokenModel.id == rows[0].id)
        .values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
    )
    assert (await _verify(client, secret))[0] == 400

    await client.post("/api/v1/auth/resend-verification", json={"email": email}, headers=_key())
    fresh = outbox.last_secret(email)
    assert (
        await accounts_service._consume(db_session, fresh, AccountTokenPurpose.EMAIL_VERIFICATION)
        is not None
    )
    assert (
        await accounts_service._consume(db_session, fresh, AccountTokenPurpose.EMAIL_VERIFICATION)
        is None
    )
    assert (
        await accounts_service._consume(db_session, fresh, AccountTokenPurpose.PASSWORD_RESET)
        is None
    )

    for value in (secret, fresh, PASSWORD):
        assert value not in caplog.text


# --- Recovery ---------------------------------------------------------------


async def test_forgot_answers_the_same_and_skips_disabled_accounts(
    client: AsyncClient,
    db_session: AsyncSession,
    open_instance: Settings,
    outbox: Outbox,
    active_user: UserModel,
) -> None:
    disabled = await provisioning_service.create_user(db_session, "Disabled", _email(), "developer")
    await provisioning_service.disable_account(db_session, disabled)
    answers = []
    for address in (active_user.email, _email(), disabled.email):
        response = await client.post(
            "/api/v1/auth/forgot-password", json={"email": address}, headers=_key()
        )
        answers.append((response.status_code, response.json()))
    assert answers == [(202, {"status": "accepted"})] * 3
    assert len(outbox.to(active_user.email)) == 1
    assert outbox.to(disabled.email) == []


async def test_forgot_works_with_registration_closed(
    client: AsyncClient, outbox: Outbox, active_user: UserModel
) -> None:
    response = await client.post(
        "/api/v1/auth/forgot-password", json={"email": active_user.email}, headers=_key()
    )
    assert response.status_code == 202
    assert len(outbox.to(active_user.email)) == 1


async def test_reset_and_verify_refuse_disabled_account(
    client: AsyncClient,
    db_session: AsyncSession,
    open_instance: Settings,
    outbox: Outbox,
    active_user: UserModel,
) -> None:
    await client.post(
        "/api/v1/auth/forgot-password", json={"email": active_user.email}, headers=_key()
    )
    reset_secret = outbox.last_secret(active_user.email)
    await provisioning_service.disable_account(db_session, active_user)
    reset = await client.post(
        "/api/v1/auth/reset-password",
        json={"token": reset_secret, "new_password": OTHER_PASSWORD},
    )
    assert reset.status_code == 400
    assert reset.json() == {
        "detail": {
            "error_code": "invalid_or_expired_token",
            "message": "this link is invalid, expired or already used",
        }
    }
    await db_session.refresh(active_user)
    await provisioning_service.enable_account(db_session, active_user)
    assert await _login(client, active_user.email, PASSWORD) == 200
    assert await _login(client, active_user.email, OTHER_PASSWORD) == 401

    pending = _email()
    assert await _register(client, pending) == (202, {"status": "accepted"})
    verify_secret = outbox.last_secret(pending)
    pending_user = await provisioning_service.get_user_by_email(db_session, pending)
    assert pending_user is not None
    await provisioning_service.disable_account(db_session, pending_user)
    assert (await _verify(client, verify_secret)) == (
        400,
        {
            "detail": {
                "error_code": "invalid_or_expired_token",
                "message": "this link is invalid, expired or already used",
            }
        },
    )


async def test_reset_password_revokes_sessions_and_replays(
    client: AsyncClient, open_instance: Settings, outbox: Outbox, active_user: UserModel
) -> None:
    old_jwt = await _jwt(client, active_user.email, PASSWORD)
    await client.post(
        "/api/v1/auth/forgot-password", json={"email": active_user.email}, headers=_key()
    )
    secret = outbox.last_secret(active_user.email)
    assert "/reset-password#token=" in outbox.to(active_user.email)[-1].body
    body = {"token": secret, "new_password": OTHER_PASSWORD}

    reset = await client.post("/api/v1/auth/reset-password", json=body)
    assert (reset.status_code, reset.json()) == (200, {"status": "password_reset"})
    assert (await client.get("/api/v1/auth/me", headers=old_jwt)).status_code == 401
    assert await _login(client, active_user.email, PASSWORD) == 401
    assert await _login(client, active_user.email, OTHER_PASSWORD) == 200

    replay = await client.post("/api/v1/auth/reset-password", json=body)
    assert (replay.status_code, replay.json()) == (200, {"status": "password_reset"})
    other = await client.post(
        "/api/v1/auth/reset-password", json={"token": secret, "new_password": "third password!!"}
    )
    assert other.status_code == 409
    assert await _login(client, active_user.email, OTHER_PASSWORD) == 200


async def test_reset_verifies_a_pending_account(
    client: AsyncClient, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    await _register(client, email)
    await client.post("/api/v1/auth/forgot-password", json={"email": email}, headers=_key())
    reset = await client.post(
        "/api/v1/auth/reset-password",
        json={"token": outbox.last_secret(email), "new_password": OTHER_PASSWORD},
    )
    assert reset.status_code == 200
    assert await _login(client, email, OTHER_PASSWORD) == 200


async def test_new_passwords_follow_the_policy(
    client: AsyncClient, open_instance: Settings, outbox: Outbox
) -> None:
    email = _email()
    await _register(client, email)
    secret = outbox.last_secret(email)
    for password in ("short", "é" * 37):
        assert (await _verify(client, secret, password))[0] == 422
        reset = await client.post(
            "/api/v1/auth/reset-password", json={"token": secret, "new_password": password}
        )
        assert reset.status_code == 422
    assert (await _verify(client, secret, display_name="   "))[0] == 422
    assert (await _verify(client, secret))[0] == 200


async def test_change_password_requires_the_current_one_and_revokes_sessions(
    client: AsyncClient, active_user: UserModel
) -> None:
    headers = await _jwt(client, active_user.email, PASSWORD)
    wrong = await client.post(
        "/api/v1/auth/change-password",
        json={"current_password": "not the password", "new_password": OTHER_PASSWORD},
        headers=headers,
    )
    assert wrong.status_code == 400
    assert wrong.json()["detail"]["error_code"] == "invalid_current_password"

    changed = await client.post(
        "/api/v1/auth/change-password",
        json={"current_password": PASSWORD, "new_password": OTHER_PASSWORD},
        headers=headers,
    )
    assert (changed.status_code, changed.json()) == (200, {"status": "password_changed"})
    assert (await client.get("/api/v1/auth/me", headers=headers)).status_code == 401
    assert await _login(client, active_user.email, OTHER_PASSWORD) == 200


async def test_change_password_needs_authentication(client: AsyncClient) -> None:
    response = await client.post(
        "/api/v1/auth/change-password",
        json={"current_password": PASSWORD, "new_password": OTHER_PASSWORD},
    )
    assert response.status_code == 401


# --- Mailer -----------------------------------------------------------------


async def test_file_backend_writes_eml(tmp_path: Path) -> None:
    sender = FileEmailSender(str(tmp_path), "studio@example.test")
    await sender.send(OutgoingEmail("ada@example.test", "Sujet", "Corps", "email_verification"))
    files = list(tmp_path.glob("*-email_verification-*.eml"))
    assert len(files) == 1
    content = files[0].read_text(encoding="utf-8")
    assert "To: ada@example.test" in content and "Corps" in content


@pytest.mark.parametrize("accept_terms", [True, False])
async def test_verify_records_the_terms_acceptance(
    client: AsyncClient,
    db_session: AsyncSession,
    open_instance: Settings,
    outbox: Outbox,
    accept_terms: bool,
) -> None:
    email = _email()
    await _register(client, email)
    response = await client.post(
        "/api/v1/auth/verify-email",
        json={
            "token": outbox.last_secret(email),
            "password": "correct horse battery",
            "display_name": "Ada",
            "accept_terms": accept_terms,
        },
    )
    assert response.status_code == 200, response.text
    accepted_at = await db_session.scalar(
        select(UserModel.terms_accepted_at).where(UserModel.email == email)
    )
    assert (accepted_at is not None) is accept_terms
