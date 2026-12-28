"""Operator seeding of the platform catalog from the Core package (no database)."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

import pytest
from studio_api.services import library as library_service
from studio_contracts.library import content_validation_errors

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import library_import as li  # noqa: E402


def test_core_package_is_published_dependencies_first(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[tuple[str, str], int] = {}

    async def fake(session: Any, **kwargs: Any) -> tuple[None, int]:
        assert content_validation_errors(kwargs["kind"], kwargs["content"]) == []
        for pin in kwargs["dependencies"]:
            assert seen[(pin.kind.value, pin.stable_key)] == pin.version
        seen[(kwargs["kind"].value, kwargs["stable_key"])] = 1
        return None, 1

    monkeypatch.setattr(library_service, "publish_platform_resource", fake)
    plan = li.load_plan("core")

    assert len(asyncio.run(li.publish_platform(None, plan))) == len(plan.items) == len(seen)
