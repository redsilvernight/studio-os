"""`improvement.get_account` / `improvement.resume`: for the owner of the workstation."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from pydantic import ValidationError
from studio_client.config import ClientConfig
from studio_client.daemon.service import BridgeService, DaemonController
from studio_client.tokens import MemoryTokenStore
from studio_client.usage.local.improvement_account import (
    ExpenseKind,
    enable_analyst,
    keep_trial,
    open_account,
    record_expense,
)
from studio_contracts.local.improvement_account import ImprovementTrial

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
    empty = _ask(service, "improvement.get_account", {})["payload"]
    assert (empty["periods"], empty["analyses_blocked_by"]) == ([], None)

    now = datetime.now(UTC)
    with open_account(tmp_path) as store:
        for age in (65, 32):
            at = now - timedelta(days=age)
            record_expense(store, f"e{age}", ExpenseKind.ANALYSIS, at, Decimal(5))

    raw = _ask(service, "improvement.get_account", {})
    assert raw["kind"] == "response", raw
    view = raw["payload"]
    assert view["analyses_blocked_by"] == "stopped"
    assert [period["spent_usd"] for period in view["periods"]] == ["0.00", "5.00", "5.00"]
    resumed = _ask(service, "improvement.resume", {"confirmed": True})["payload"]
    assert resumed["analyses_blocked_by"] is None
    again = _ask(service, "improvement.get_account", {})["payload"]
    assert again["analyses_blocked_by"] is None


def test_the_owner_agrees_to_the_analyses_and_withdraws(tmp_path: Path) -> None:
    config = ClientConfig(
        api_base_url="https://studio.example/api/v1", profile_id="main", machine_id=uuid4()
    )
    controller = DaemonController(config, data_root=tmp_path, token_store=MemoryTokenStore())
    service = BridgeService(controller)
    _negotiate(service, ["daemon.control", "improvement.account"])

    def enabled() -> Any:
        return _ask(service, "improvement.get_account", {})["payload"]["analyst_enabled"]

    assert enabled() is False
    with pytest.raises(ValidationError):
        _ask(service, "improvement.set_analyst", {"enabled": True, "confirmed": False})
    assert enabled() is False
    for wanted in (True, False):
        payload = {"enabled": wanted, "confirmed": True}
        answer = _ask(service, "improvement.set_analyst", payload)["payload"]
        assert (answer["analyst_enabled"], enabled()) == (wanted, wanted)


def test_the_owner_answers_the_text_that_is_shown(tmp_path: Path) -> None:
    config = ClientConfig(
        api_base_url="https://studio.example/api/v1", profile_id="main", machine_id=uuid4()
    )
    controller = DaemonController(config, data_root=tmp_path, token_store=MemoryTokenStore())
    service = BridgeService(controller)
    _negotiate(service, ["daemon.control", "improvement.account"])
    now = datetime.now(UTC)
    trial = ImprovementTrial(
        id=uuid4(),
        kind="rule",
        stable_key="code",
        scope="user",
        is_new=True,
        title="t",
        summary="s",
        risk="low",
        before="",
        after="a",
        estimated_usd="1.66",
        expires_at=now + timedelta(days=1),
    )
    with open_account(tmp_path) as store:
        enable_analyst(store, now, True)
        keep_trial(store, now, trial, {})

    def answer(trial_id: Any, accepted: bool) -> Any:
        payload = {"trial_id": str(trial_id), "accepted": accepted, "confirmed": True}
        raw = _ask(service, "improvement.decide_trial", payload)
        assert raw["kind"] == "response", raw["error"]
        return raw["payload"]["trial"]

    with pytest.raises(ValidationError):
        payload = {"trial_id": str(trial.id), "accepted": True, "confirmed": False}
        _ask(service, "improvement.decide_trial", payload)
    assert answer(uuid4(), False)["accepted"] is False
    assert answer(trial.id, True)["accepted"] is True
    assert answer(trial.id, False) is None
    end = _ask(service, "improvement.get_account", {})["payload"]["last_trial"]
    assert (end["id"], end["state"]) == (str(trial.id), "refused")
