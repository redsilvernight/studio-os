"""A deletion landing while an upload is in flight must win: no upload route
may bring a `deleted` transfer back, and whatever the late bytes left in
storage is removed."""

from __future__ import annotations

import base64
import hashlib
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from botocore.exceptions import ClientError, EndpointConnectionError
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession
from studio_api.db.models.studio import INTERNAL_STUDIO_ID, StudioModel
from studio_api.db.models.transfer import TransferModel
from studio_api.main import app
from studio_api.services import transfers as transfers_service
from studio_api.storage.provider import StorageProvider, get_storage

pytestmark = pytest.mark.infra("minio")

_PAYLOAD = b"late bytes" * 100
_MD5 = base64.b64encode(hashlib.md5(_PAYLOAD).digest()).decode()


async def _create(client: AsyncClient, headers: dict[str, str], size_bytes: int) -> str:
    response = await client.post(
        "/api/v1/transfers",
        headers=headers,
        json={
            "category": "temporary",
            "filename": "report.bin",
            "content_type": "application/octet-stream",
            "size_bytes": size_bytes,
        },
    )
    assert response.status_code == 201
    return str(response.json()["id"])


async def _delete(client: AsyncClient, headers: dict[str, str], transfer_id: str) -> None:
    response = await client.delete(f"/api/v1/transfers/{transfer_id}", headers=headers)
    assert response.status_code == 204


def _assert_deleted(response: httpx.Response) -> None:
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["error_code"] == "transfer_deleted"


async def _assert_stays_deleted(db_session: AsyncSession, transfer_id: str) -> str:
    transfer = await db_session.get(TransferModel, transfer_id, populate_existing=True)
    assert transfer is not None
    assert transfer.status == "deleted"
    return transfer.object_key


async def test_put_landing_after_delete_is_refused_and_purged(
    client: AsyncClient, auth_headers: dict[str, str], db_session: AsyncSession
) -> None:
    transfer_id = await _create(client, auth_headers, len(_PAYLOAD))
    initiate = await client.post(
        f"/api/v1/transfers/{transfer_id}/upload/initiate",
        headers=auth_headers,
        json={"content_md5": _MD5},
    )
    assert initiate.status_code == 200

    await _delete(client, auth_headers, transfer_id)
    # The presigned URL outlives the deletion: the held PUT still succeeds.
    async with httpx.AsyncClient() as raw:
        put = await raw.put(
            initiate.json()["upload_url"],
            content=_PAYLOAD,
            headers={"Content-Type": "application/octet-stream", "Content-MD5": _MD5},
        )
    assert put.status_code == 200

    complete = await client.post(
        f"/api/v1/transfers/{transfer_id}/upload/complete",
        headers=auth_headers,
        json={"size_bytes": len(_PAYLOAD), "sha256": hashlib.sha256(_PAYLOAD).hexdigest()},
    )
    _assert_deleted(complete)
    object_key = await _assert_stays_deleted(db_session, transfer_id)
    with pytest.raises(ClientError):
        await get_storage().head_object(object_key)


async def test_initiate_on_deleted_transfer_is_refused(
    client: AsyncClient, auth_headers: dict[str, str], db_session: AsyncSession
) -> None:
    transfer_id = await _create(client, auth_headers, len(_PAYLOAD))
    await _delete(client, auth_headers, transfer_id)

    initiate = await client.post(
        f"/api/v1/transfers/{transfer_id}/upload/initiate",
        headers=auth_headers,
        json={"content_md5": _MD5},
    )
    _assert_deleted(initiate)
    await _assert_stays_deleted(db_session, transfer_id)


@pytest.mark.parametrize("route", ["refresh-parts", "complete"])
async def test_multipart_routes_refuse_a_deleted_transfer(
    client: AsyncClient, auth_headers: dict[str, str], db_session: AsyncSession, route: str
) -> None:
    await db_session.execute(
        update(StudioModel).where(StudioModel.id == INTERNAL_STUDIO_ID).values(plan="pro")
    )
    await db_session.flush()
    size = transfers_service.MULTIPART_THRESHOLD_BYTES + 1
    transfer_id = await _create(client, auth_headers, size)
    initiate = await client.post(
        f"/api/v1/transfers/{transfer_id}/upload/initiate", headers=auth_headers
    )
    assert initiate.status_code == 200
    upload_id = initiate.json()["upload_id"]
    await _delete(client, auth_headers, transfer_id)
    object_key = await _assert_stays_deleted(db_session, transfer_id)
    # A multipart upload left behind (initiate racing the delete).
    storage = get_storage()
    await storage.create_multipart_upload(object_key, "application/octet-stream")

    body: dict[str, object] = {"upload_id": upload_id}
    if route == "complete":
        body |= {"size_bytes": size, "sha256": "0" * 64, "parts": {"1": "etag"}}
    response = await client.post(
        f"/api/v1/transfers/{transfer_id}/upload/{route}", headers=auth_headers, json=body
    )
    _assert_deleted(response)
    await _assert_stays_deleted(db_session, transfer_id)
    assert await storage.list_multipart_uploads(prefix=object_key) == []


async def _put_after_delete(
    client: AsyncClient, headers: dict[str, str], db_session: AsyncSession
) -> str:
    transfer_id = await _create(client, headers, len(_PAYLOAD))
    initiate = await client.post(
        f"/api/v1/transfers/{transfer_id}/upload/initiate",
        headers=headers,
        json={"content_md5": _MD5},
    )
    await _delete(client, headers, transfer_id)
    async with httpx.AsyncClient() as raw:
        put = await raw.put(
            initiate.json()["upload_url"],
            content=_PAYLOAD,
            headers={"Content-Type": "application/octet-stream", "Content-MD5": _MD5},
        )
    assert put.status_code == 200
    return await _assert_stays_deleted(db_session, transfer_id)


async def test_worker_purges_bytes_that_landed_after_deletion_with_no_later_call(
    client: AsyncClient, auth_headers: dict[str, str], db_session: AsyncSession
) -> None:
    object_key = await _put_after_delete(client, auth_headers, db_session)

    assert await transfers_service.expire_transfers(db_session, get_storage()) == []

    with pytest.raises(ClientError):
        await get_storage().head_object(object_key)


async def test_worker_stops_sweeping_old_deletions(
    client: AsyncClient, auth_headers: dict[str, str], db_session: AsyncSession
) -> None:
    object_key = await _put_after_delete(client, auth_headers, db_session)
    await db_session.execute(
        update(TransferModel)
        .where(TransferModel.object_key == object_key)
        .values(deleted_at=datetime.now(UTC) - timedelta(days=8))
    )

    await transfers_service.expire_transfers(db_session, get_storage())

    assert await get_storage().head_object(object_key)


async def test_upload_route_reports_storage_unavailable_when_the_purge_fails(
    client: AsyncClient,
    auth_headers: dict[str, str],
    db_session: AsyncSession,
) -> None:
    transfer_id = await _create(client, auth_headers, len(_PAYLOAD))
    await _delete(client, auth_headers, transfer_id)

    failure = EndpointConnectionError(endpoint_url="http://storage.test")
    with patch.object(StorageProvider, "delete_object", AsyncMock(side_effect=failure)):
        response = await client.post(
            f"/api/v1/transfers/{transfer_id}/upload/initiate",
            headers=auth_headers,
            json={"content_md5": _MD5},
        )

    assert response.status_code == 503, response.text
    assert response.json()["detail"] == {
        "error_code": "storage_unavailable",
        "resource": "transfer",
        "action": "upload",
    }


@pytest.mark.parametrize("route", ["initiate", "refresh-parts", "complete"])
def test_upload_routes_document_storage_unavailable(route: str) -> None:
    operation = app.openapi()["paths"][f"/api/v1/transfers/{{transfer_id}}/upload/{route}"]["post"]
    assert "503" in operation["responses"]


async def test_failed_orphan_sweep_does_not_block_the_worker(
    client: AsyncClient, auth_headers: dict[str, str], db_session: AsyncSession
) -> None:
    transfer_id = await _create(client, auth_headers, len(_PAYLOAD))
    await _delete(client, auth_headers, transfer_id)

    failure = EndpointConnectionError(endpoint_url="http://storage.test")
    with patch.object(StorageProvider, "delete_object", AsyncMock(side_effect=failure)):
        assert await transfers_service.expire_transfers(db_session, get_storage()) == []
