"""Structured brief of a task: bounds, blanks, and an empty brief off the wire."""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from pydantic import ValidationError
from studio_contracts.handoff import HandoffRequest
from studio_contracts.roadmaps import TaskPlanItem
from studio_contracts.tasks import TaskCreate, TaskUpdate

BRIEF: dict[str, Any] = {
    "objective": "Ship it",
    "acceptance_criteria": ["Green tests"],
    "files": ["src/app.py"],
    "source_references": ["docs/plan.md"],
    "out_of_scope": "The billing page",
}
TOO_BIG = [
    ("objective", "x" * 2001),
    ("out_of_scope", "x" * 2001),
    ("acceptance_criteria", ["x"] * 21),
    ("acceptance_criteria", ["x" * 501]),
    ("files", ["x"] * 21),
    ("files", ["x" * 501]),
    ("source_references", ["x"] * 11),
    ("source_references", ["x" * 501]),
]


def _create(**fields: Any) -> TaskCreate:
    return TaskCreate.model_validate({"project_id": uuid.uuid4(), "title": "T", **fields})


@pytest.mark.parametrize(("field", "value"), TOO_BIG)
def test_every_field_is_bounded_everywhere(field: str, value: object) -> None:
    with pytest.raises(ValidationError):
        _create(**{field: value})
    with pytest.raises(ValidationError):
        TaskUpdate.model_validate({field: value})
    with pytest.raises(ValidationError):
        TaskPlanItem.model_validate({"hydration_key": "k", "title": "T", field: value})


def test_blanks_are_stripped_and_an_empty_brief_is_not_sent() -> None:
    task = _create(objective="  goal ", acceptance_criteria=[" a ", "  ", ""], out_of_scope=" ")
    assert (task.objective, task.acceptance_criteria) == ("goal", ["a"])
    assert "out_of_scope" not in task.model_dump()
    assert not set(BRIEF) & set(_create().model_dump())
    assert not set(BRIEF) & set(TaskPlanItem(hydration_key="k", title="T").model_dump(mode="json"))


@pytest.mark.parametrize("field", ["acceptance_criteria", "files", "source_references"])
def test_a_line_break_in_an_entry_becomes_a_space(field: str) -> None:
    value = {field: ["one\ntwo", " a\r\nb  c\n", "\n"]}
    for model in (
        _create(**value),
        TaskUpdate.model_validate(value),
        TaskPlanItem.model_validate({"hydration_key": "k", "title": "T", **value}),
    ):
        assert getattr(model, field) == ["one two", "a b  c"]
    assert _create(objective="one\ntwo").objective == "one\ntwo"


def test_a_handoff_never_sends_an_unset_brief_field() -> None:
    def sent(**fields: Any) -> dict[str, Any]:
        request = HandoffRequest.model_validate(
            {
                "project_id": uuid.uuid4(),
                "session_id": uuid.uuid4(),
                "task_status": {"status": "blocked", **fields},
            }
        )
        status: dict[str, Any] = request.model_dump(mode="json")["task_status"]
        return {name: status[name] for name in BRIEF if name in status}

    cleared = {name: "" if isinstance(value, str) else [] for name, value in BRIEF.items()}
    assert sent() == {}
    assert sent(**dict.fromkeys(BRIEF)) == {}
    assert sent(**cleared) == cleared
    assert sent(**BRIEF) == BRIEF


def test_an_update_can_clear_a_field() -> None:
    update = TaskUpdate.model_validate({"objective": "", "files": []})
    assert update.model_dump(mode="json", exclude_unset=True) == {"objective": "", "files": []}
