"""Smallest brief a task needs before an autonomous launch is accepted."""

from __future__ import annotations

from typing import Any

READY_BRIEF: dict[str, Any] = {
    "objective": "Expected result",
    "acceptance_criteria": ["Observable proof"],
}
