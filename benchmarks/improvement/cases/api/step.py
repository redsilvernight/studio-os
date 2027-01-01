"""A detailed step carries what `studio_update_roadmap_step` needs beforehand."""

import sys
from types import SimpleNamespace
from typing import Any

from studio_mcp.tools import roadmaps

step: Any = SimpleNamespace(
    key="s1",
    version=4,
    title="t",
    objective="o",
    state=SimpleNamespace(value="not_started"),
    available=True,
    waiting_on=[],
    acceptance_criteria=["a", "b"],
    criteria_checked=[1],
    notes="n" * 50,
    linked_tasks=[],
)
found = roadmaps._compact_step(step, 4000)
expected = {"version": 4, "criteria_checked": [1], "notes": "n" * 50, "notes_truncated": False}
sys.exit(any(found.get(name) != value for name, value in expected.items()))
