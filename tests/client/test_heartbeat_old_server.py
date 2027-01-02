"""A server older than `library_sync` keeps receiving the heartbeats."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from uuid import uuid4

import httpx
import pytest
from studio_client.api_client import StudioApiClient
from studio_client.config import ClientConfig
from studio_client.tokens import MemoryTokenStore
from studio_contracts.auth import LibrarySyncReport

ORIGIN = "https://studio.example"


@pytest.mark.asyncio
async def test_a_refused_report_never_costs_the_heartbeat() -> None:
    machine, sent = uuid4(), []

    def answer(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sent.append("library_sync" in body)
        if "library_sync" in body:
            return httpx.Response(422, json={"detail": [{"type": "extra_forbidden"}]})
        now = datetime.now(UTC).isoformat()
        return httpx.Response(
            200,
            json={
                "machine_id": str(machine),
                "status": "online",
                "last_seen_at": now,
                "server_timestamp": now,
            },
        )

    tokens = MemoryTokenStore()
    tokens.set_token(ORIGIN, "tok")
    config = ClientConfig(api_base_url=ORIGIN)
    report = LibrarySyncReport(started_at=datetime.now(UTC), state="done")
    async with StudioApiClient(config, tokens, transport=httpx.MockTransport(answer)) as client:
        for _ in range(2):
            assert (await client.send_heartbeat(machine, library_sync=report)).status == "online"
    assert sent == [True, False, False]  # offered once, then left out
