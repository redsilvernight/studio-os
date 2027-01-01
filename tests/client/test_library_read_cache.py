"""Les lectures Library concurrentes partagent une seule passe HTTP."""

from __future__ import annotations

import asyncio
import json
from collections import Counter

import httpx
import pytest
from studio_client import api_client
from studio_client.config import ClientConfig
from studio_client.tokens import MemoryTokenStore

from tests.client.test_daemon_library_sync import ORIGIN


@pytest.fixture(autouse=True, scope="module")
def _cleanup_transfer_storage() -> None:
    """Mock transport here: the shared fixture would connect to PostgreSQL."""


@pytest.fixture(autouse=True)
def _empty_cache() -> None:
    api_client.enable_library_read_cache()
    yield
    api_client.disable_library_read_cache()


def _client(transport: httpx.MockTransport, token: str = "tok") -> api_client.StudioApiClient:
    store = MemoryTokenStore()
    store.set_token(ORIGIN, token)
    return api_client.StudioApiClient(
        ClientConfig(api_base_url=ORIGIN), store, transport=transport
    )


def test_concurrent_readers_issue_one_request() -> None:
    calls: Counter[str] = Counter()

    def handler(request: httpx.Request) -> httpx.Response:
        calls[request.url.path] += 1
        return httpx.Response(200, json=[])

    transport = httpx.MockTransport(handler)

    async def run() -> None:
        async with asyncio.TaskGroup() as group:
            for _ in range(8):
                async def read() -> None:
                    async with _client(transport) as api:
                        assert await api.list_library_resources() == []

                group.create_task(read())

    asyncio.run(run())
    assert calls["/api/v1/library"] == 1


def test_cache_expires_and_sees_new_publication(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(api_client, "_READ_CACHE_TTL", 0.02)
    version = ["one"]

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[{"version": version[0]}])

    transport = httpx.MockTransport(handler)

    async def run() -> list[httpx.Response]:
        async with _client(transport) as api:
            first = await api._request("GET", "/api/v1/library")
            second = await api._request("GET", "/api/v1/library")
        version[0] = "two"
        await asyncio.sleep(0.03)
        async with _client(transport) as api:
            third = await api._request("GET", "/api/v1/library")
        return [first, second, third]

    first, second, third = asyncio.run(run())
    assert first.json() == second.json() == [{"version": "one"}]
    assert third.json() == [{"version": "two"}]


def test_a_library_write_invalidates_the_reads() -> None:
    calls: Counter[str] = Counter()

    def handler(request: httpx.Request) -> httpx.Response:
        calls[f"{request.method} {request.url.path}"] += 1
        if request.method == "GET":
            return httpx.Response(200, json=[{"version": calls["GET /api/v1/library"]}])
        return httpx.Response(201, json={"id": "new"})

    transport = httpx.MockTransport(handler)

    async def run() -> None:
        async with _client(transport) as api:
            assert (await api._request("GET", "/api/v1/library")).json() == [{"version": 1}]
            assert (await api._request("GET", "/api/v1/library")).json() == [{"version": 1}]
            await api._request("POST", "/api/v1/library", json={"kind": "rule"})
            assert (await api._request("GET", "/api/v1/library")).json() == [{"version": 2}]

    asyncio.run(run())
    assert calls["GET /api/v1/library"] == 2


def test_identities_do_not_share_reads() -> None:
    calls: Counter[str] = Counter()

    def handler(request: httpx.Request) -> httpx.Response:
        calls[request.headers.get("Authorization", "")] += 1
        return httpx.Response(200, json=[])

    transport = httpx.MockTransport(handler)

    async def run() -> None:
        for token in ("tok-a", "tok-b", "tok-a"):
            async with _client(transport, token) as api:
                await api.list_library_resources()

    asyncio.run(run())
    assert calls == {"Bearer tok-a": 1, "Bearer tok-b": 1}


def test_batch_get_is_cached_by_body() -> None:
    calls: Counter[str] = Counter()

    def handler(request: httpx.Request) -> httpx.Response:
        calls[request.content.decode()] += 1
        return httpx.Response(200, json={"items": []})

    transport = httpx.MockTransport(handler)
    a = json.dumps({"items": [{"resource_id": "1", "version": 1}]})
    b = json.dumps({"items": [{"resource_id": "1", "version": 2}]})

    async def run() -> None:
        async with _client(transport) as api:
            await api._request("POST", "/api/v1/library/versions/batch-get", json=json.loads(a))
            await api._request("POST", "/api/v1/library/versions/batch-get", json=json.loads(a))
            await api._request("POST", "/api/v1/library/versions/batch-get", json=json.loads(b))

    asyncio.run(run())
    assert set(calls.values()) == {1}
    assert len(calls) == 2
