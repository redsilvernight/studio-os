from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, model_validator


def _has_nul(value: Any) -> bool:
    if isinstance(value, str):
        return "\x00" in value
    if isinstance(value, dict):
        return any(_has_nul(k) or _has_nul(v) for k, v in value.items())
    if isinstance(value, list | tuple):
        return any(_has_nul(v) for v in value)
    return False


class NulFreeModel(BaseModel):
    """Base for every inbound request body: PostgreSQL text/jsonb cannot hold NUL, so
    reject it (422) instead of a 500 at commit."""

    @model_validator(mode="before")
    @classmethod
    def _reject_nul(cls, data: Any) -> Any:
        if isinstance(data, dict) and _has_nul(data):
            raise ValueError("NUL characters are not allowed")
        return data


def reject_nul(value: str | None) -> str | None:
    """PostgreSQL text cannot hold NUL: reject it (422) instead of a 500 at commit."""
    if value is not None and "\x00" in value:
        raise ValueError("value must not contain NUL characters")
    return value


def normalize_reason(value: str | None) -> str | None:
    """Status reason: NUL rejected, surrounding blanks stripped, blank means no reason."""
    value = reject_nul(value)
    return (value.strip() or None) if value is not None else None


class ContractModel(NulFreeModel):
    """Base for every schema that crosses an API/event/MCP boundary (TECH/02-05_*.md)."""

    model_config = ConfigDict(extra="forbid", from_attributes=True)


class TimestampedModel(ContractModel):
    created_at: datetime
    updated_at: datetime


class VersionedModel(TimestampedModel):
    """Optimistic concurrency per AUTH_SYNC_CONTRACT: version int, 409 + server
    version on a stale write."""

    version: int


class Page[T](ContractModel):
    items: list[T]
    limit: int
    offset: int
    total: int | None = None


class IdempotentCreate(ContractModel):
    """Marker for creation payloads accepted on a replayable POST. The actual
    idempotency key travels in the `Idempotency-Key` HTTP header, not a body
    field (.claude/rules/contracts.md) — this base carries no field of its own."""
