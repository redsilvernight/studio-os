"""NUL in any request-body text field answers 422, never a 500 at commit."""

from __future__ import annotations

import pytest
from httpx import AsyncClient

NUL = "a\u0000b"


@pytest.mark.parametrize(
    ("path", "payload"),
    [
        ("/api/v1/auth/token", {"email": NUL, "password": "x"}),
        ("/api/v1/auth/token", {"email": "a@example.test", "password": NUL}),
        ("/api/v1/auth/refresh", {"refresh_token": NUL}),
    ],
)
async def test_unauthenticated_body_rejects_nul(
    client: AsyncClient, path: str, payload: dict[str, str]
) -> None:
    response = await client.post(path, json=payload)
    assert response.status_code == 422


@pytest.mark.parametrize(
    ("suffix", "payload"),
    [
        ("break-glass/requests", {"reason": NUL}),
        ("invitations", {"email": "a@example.test", "role": NUL}),
        ("invitations", {"email": NUL}),
    ],
)
async def test_studio_body_rejects_nul(
    client: AsyncClient, admin_auth_headers: dict[str, str], suffix: str, payload: dict[str, str]
) -> None:
    created = await client.post(
        "/api/v1/studios", json={"name": "Atelier NUL"}, headers=admin_auth_headers
    )
    studio_id = created.json()["id"]
    response = await client.post(
        f"/api/v1/studios/{studio_id}/{suffix}", json=payload, headers=admin_auth_headers
    )
    assert response.status_code == 422


async def test_create_studio_rejects_nul(
    client: AsyncClient, admin_auth_headers: dict[str, str]
) -> None:
    response = await client.post("/api/v1/studios", json={"name": NUL}, headers=admin_auth_headers)
    assert response.status_code == 422
