"""`improvement.get_account` / `improvement.resume`: for the owner of the workstation."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

from studio_client.config import ClientConfig
from studio_client.daemon.service import BridgeService, DaemonController
from studio_client.outbox import OutboxStore, connect
from studio_client.tokens import MemoryTokenStore
from studio_client.usage.local.improvement_account import ExpenseKind, record_expense

from tests.client.test_daemon_launch_settings_bridge import _line, _negotiate


def _ask(service: BridgeService, command: str, payload: dict[str, Any]) -> dict[str, Any]:
    answer: dict[str, Any] = service.handle_line(_line(command, payload))
    return answer


def test_the_owner_reads_why_it_stopped_and_resumes(tmp_path: Path) -> None:
    config = ClientConfig(
        api_base_url="https://studio.example/api/v1", profile_id="main", machine_id=uuid4()
    )
    controller = DaemonController(config, data_root=tmp_path, token_store=MemoryTokenStore())
    service = BridgeService(controller)
    assert _ask(service, "improvement.get_account", {})["kind"] != "response"  # not negotiated
    _negotiate(service, ["daemon.control", "improvement.account"])
    assert _ask(service, "improvement.get_account", {})["kind"] != "response"  # no daemon

    path = tmp_path / "outbox.db"
    writer = connect(path)
    store = OutboxStore(writer)
    now = datetime.now(UTC)
    for age in (65, 32):
        at = now - timedelta(days=age)
        record_expense(store, f"e{age}", ExpenseKind.ANALYSIS, at, Decimal(5))
    writer.commit()
    controller._runtime = SimpleNamespace(outbox_path=path)  # type: ignore[assignment]

    raw = _ask(service, "improvement.get_account", {})
    assert raw["kind"] == "response", raw
    view = raw["payload"]
    assert view["analyses_blocked_by"] == "stopped"
    assert [period["spent_usd"] for period in view["periods"]] == ["0.00", "5.00", "5.00"]
    resumed = _ask(service, "improvement.resume", {"confirmed": True})["payload"]
    assert resumed["analyses_blocked_by"] is None
    again = _ask(service, "improvement.get_account", {})["payload"]
    assert again["analyses_blocked_by"] is None
    writer.close()
