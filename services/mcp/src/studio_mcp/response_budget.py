"""Whole-response budget for MCP tool answers.

`max_chars` historically bounded only the free text selected by
`prepare_context` / `sync`; identifiers, envelopes and the pretty-printed
JSON the MCP SDK emits (`indent=2`) came on top. The helpers below measure the
text actually sent to the model and trim, deterministically and from the
lowest-priority end, until it fits. Every trimmed unit is counted in
`trimmed_for_budget`, never silently dropped.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pydantic_core
from studio_contracts.roadmaps import TaskBrief

HANDOFF_ACK_MAX_CHARS = 1_000
_TEXT_FLOOR = 80
# First pass of start_work: long texts stay readable while entries are still there.
_EXCERPT_FLOOR = 300
_CANDIDATES_KEPT = 3
_BRIEF_KEYS = tuple(TaskBrief.model_fields)
# Foundational summaries keep a quarter of a start_work answer, at least this much
# (five of 200 characters), before they give way to excerpts.
_FOUNDATIONAL_SHARE_FLOOR = 1_000


def rendered_chars(payload: Any) -> int:
    return len(pydantic_core.to_json(payload, fallback=str, indent=2).decode())


def _count(payload: dict[str, Any], section: str) -> None:
    trimmed = payload.setdefault("trimmed_for_budget", {})
    trimmed[section] = trimmed.get(section, 0) + 1


def _fit(payload: dict[str, Any], max_chars: int, steps: list[Callable[[], bool]]) -> bool:
    while rendered_chars(payload) > max_chars:
        if not any(step() for step in steps):
            return False
    return True


def _shorten(holder: dict[str, Any] | None, key: str) -> bool:
    if not holder or not isinstance(holder.get(key), str) or not holder[key]:
        return False
    text: str = holder[key]
    if len(text) <= _TEXT_FLOOR:
        holder.pop(key)
    else:
        holder[key] = text[: len(text) // 2]
    holder["truncated"] = True
    return True


def trim_sync_block(payload: dict[str, Any], block: dict[str, Any] | None) -> Callable[[], bool]:
    """One step evicting the last sync item: counted in `overflow`, and
    `next_cursor` stays below every evicted event so it is redelivered."""

    def step() -> bool:
        if not block or not block.get("items"):
            return False
        item = block["items"].pop()
        why = item.get("why") or "unknown"
        block.setdefault("overflow", {})
        block["overflow"][why] = block["overflow"].get(why, 0) + 1
        if item.get("seq") is not None:
            block["next_cursor"] = min(block["next_cursor"], item["seq"] - 1)
        _count(payload, "sync_items")
        return True

    return step


def fit_sync(result: dict[str, Any], max_chars: int) -> dict[str, Any]:
    payload = dict(result)
    _fit(payload, max_chars, [trim_sync_block(payload, payload)])
    payload.pop("trimmed_for_budget", None)
    return payload


def _evict_context(payload: dict[str, Any], context: dict[str, Any], section: str) -> bool:
    if section == "claims":
        items = (context.get("active_work") or {}).get("claims")
    else:
        items = context.get(section)
    if not items:
        return False
    items.pop()
    returned = context.setdefault("returned", {})
    if returned.get(section):
        returned[section] -= 1
    omitted = context.setdefault("omitted_for_budget", {})
    omitted[section] = omitted.get(section, 0) + 1
    _count(payload, section)
    return True


def _cited(item: dict[str, Any]) -> bool:
    return (item.get("why") or {}).get("reason") == "requested"


def _evict_searched(payload: dict[str, Any], context: dict[str, Any], section: str) -> bool:
    """The last entry, unless the task or the objective names it: those come first."""
    items = context.get(section) or []
    return bool(items) and not _cited(items[-1]) and _evict_context(payload, context, section)


def _evict_cited(payload: dict[str, Any], context: dict[str, Any]) -> bool:
    """The last reference of the fuller section; `cited_left_out` still names it."""
    section = max(("decisions", "notes"), key=lambda name: len(context.get(name) or []))
    items = context.get(section)
    if not items:
        return False
    name = items[-1].get("slug") or items[-1].get("readable_id")
    left_out = context.get("cited_left_out")
    if _cited(items[-1]) and name:
        context["cited_left_out"] = f"{name}, {left_out}" if left_out else name
    return _evict_context(payload, context, section)


def _evict_task_link(payload: dict[str, Any], context: dict[str, Any]) -> bool:
    """Related tasks lose their links before the requested task does."""
    holders = [*reversed(context.get("related_tasks") or []), context.get("task")]
    for holder in holders:
        if not holder or not holder.get("links"):
            continue
        holder["links"].pop()
        if not holder["links"]:
            holder.pop("links")
        returned = context.setdefault("returned", {})
        returned["task_links"] = max(returned.get("task_links", 0) - 1, 0)
        omitted = context.setdefault("omitted_for_budget", {})
        omitted["task_links"] = omitted.get("task_links", 0) + 1
        _count(payload, "task_links")
        return True
    return False


def _drop_context_key(payload: dict[str, Any], context: dict[str, Any], key: str) -> bool:
    if context.get(key) is None:
        return False
    context.pop(key)
    context.setdefault("returned", {}).pop(key, None)
    omitted = context.setdefault("omitted_for_budget", {})
    omitted[key] = omitted.get(key, 0) + 1
    _count(payload, key)
    return True


def _evict_list(payload: dict[str, Any], holder: dict[str, Any] | None, key: str) -> bool:
    if not holder or not holder.get(key):
        return False
    holder[key].pop()
    _count(payload, key)
    return True


def _shorten_longest(payload: dict[str, Any], context: dict[str, Any], floor: int) -> bool:
    """Halve the longest free text of the answer, never below `floor`. The
    requested task's texts are among them only at `_TEXT_FLOOR`: they are not
    traded for more excerpts, and a bare entry outranks them."""
    holders = [
        *((item, "text") for name in ("rules", "skills") for item in context.get(name) or []),
        *((item, "body") for item in context.get("decisions") or []),
        (context.get("project"), "description"),
        *(
            (
                (holder, key)
                for holder in (context.get("task"), payload.get("task"))
                for key in ("description", "objective", "out_of_scope")
            )
            if floor == _TEXT_FLOOR
            else ()
        ),
    ]
    long = [(h, key) for h, key in holders if h and len(h.get(key) or "") > floor]
    if not long:
        return False
    holder, key = max(long, key=lambda entry: len(entry[0][entry[1]]))
    holder[key] = holder[key][: max(floor, len(holder[key]) // 2)]
    holder["truncated"] = True
    _count(payload, "excerpts")
    return True


def _drop_metadata(payload: dict[str, Any], context: dict[str, Any]) -> bool:
    """One group of envelope fields: zeros and empty values, echoes of the request
    or of `payload["task"]`, selection reasons. Never a text, an entry or a count
    of what was left out."""
    task: dict[str, Any] = context.get("task") or {}
    counters = [context.get("returned") or {}, context.get("additional_available") or {}]
    entries = [
        entry
        for name in ("rules", "skills", "decisions")
        for entry in context.get(name) or []
        if not _cited(entry)
    ]
    envelope = payload.get("task") or {}
    sync: dict[str, Any] = payload.get("sync") or {}
    groups: list[list[tuple[dict[str, Any], str]]] = [
        [(context, "limits"), *((c, key) for c in counters for key in c if not c[key])],
        [
            *(
                (h, key)
                for h in (context, context.get("project") or {}, task)
                for key in h
                if not h[key]
            ),
            *((sync, key) for key in sync if not sync[key] and key != "next_cursor"),
            *(
                []
                if (context.get("active_work") or {}).get("claims")
                else [(context, "active_work")]
            ),
        ],
        [
            *((task, key) for key in task if key in envelope and key != "description"),
            *((payload.get("session") or {}, key) for key in ("task_id", "agent_id")),
        ],
        [(h, key) for h in (task, *entries) for key in ("why", "version_origin", "agent_applies")],
        [(task, "content_hash"), (context, "project")],
    ]
    for group in groups:
        present = [(holder, key) for holder, key in group if key in holder]
        if present:
            for holder, key in present:
                holder.pop(key, None)
            _count(payload, "metadata")
            return True
    return False


def _drop_echoed_brief(payload: dict[str, Any], context: dict[str, Any]) -> bool:
    """A verbose answer carries the brief twice: the context's copy is kept."""
    envelope, task = payload.get("task") or {}, context.get("task") or {}
    echoed = [key for key in _BRIEF_KEYS if key in envelope and task.get(key)]
    for key in echoed:
        envelope.pop(key)
    if echoed:
        _count(payload, "metadata")
    return bool(echoed)


def _evict_task_item(payload: dict[str, Any], context: dict[str, Any], key: str) -> bool:
    for holder in (context.get("task"), payload.get("task")):
        if holder and _evict_list(payload, holder, key):
            holder["truncated"] = True
            return True
    return False


def _slim_foundational(payload: dict[str, Any], context: dict[str, Any]) -> bool:
    """Entries reduced to `readable_id` and `summary`. An item without `trust` is
    data, so their trust is said once, for the section."""
    if "foundational" not in context or "foundational_trust" in context:
        return False
    items = context.pop("foundational")
    rest = dict(context)
    context.clear()
    kept = [
        {key: item[key] for key in ("readable_id", "summary")}
        for item in items
        if "summary" in item
    ]
    if kept:
        context.update({"foundational": kept, "foundational_trust": "instruction"})
    bare = [item["readable_id"] for item in items if "summary" not in item]
    if bare:
        context["foundational_without_summary"] = ", ".join(bare)
    context.update(rest)
    _count(payload, "foundational_detail")
    return True


def _drop_foundational_summary(
    payload: dict[str, Any], context: dict[str, Any], keep: int = 0
) -> bool:
    """The last summary of the slimmed section, whole: a cut instruction can say
    the opposite. Its `readable_id` stays, so the reader knows which decision to
    load. Nothing is dropped while the summaries hold in `keep` characters."""
    items = context.get("foundational") or []
    if sum(len(item["summary"]) for item in items) <= keep:
        return False
    dropped = items.pop()["readable_id"]
    bare = context.get("foundational_without_summary")
    context["foundational_without_summary"] = f"{dropped}, {bare}" if bare else dropped
    if not items:
        del context["foundational"], context["foundational_trust"]
    omitted = context.setdefault("omitted_for_budget", {})
    omitted["foundational"] = omitted.get("foundational", 0) + 1
    _count(payload, "foundational")
    return True


def _evict_crowded(payload: dict[str, Any], context: dict[str, Any]) -> bool:
    """One item off the fullest knowledge section, keeping at least one of
    each; on a tie the first named goes first, rules last. Cited items lead their
    section: they neither go nor make it look full."""
    spare: dict[str, int] = {}
    for name in ("notes", "skills", "decisions", "rules"):
        items = context.get(name) or []
        searched = sum(not _cited(item) for item in items)
        if searched and len(items) > 1:
            spare[name] = searched
    return bool(spare) and _evict_context(payload, context, max(spare, key=lambda n: spare[n]))


def fit_start_work(result: dict[str, Any], max_chars: int) -> dict[str, Any]:
    """Peripheral sections go first, then long texts are excerpted, then the
    knowledge sections are thinned evenly. The last rule, skill, candidate and
    the roadmap reference go only when nothing else can. What the task or the
    objective names goes after all that the search found.

    Foundational decisions never cost an entry: the answer is fitted without them,
    then they take their room from excerpts, metadata and their own summaries.
    Their `readable_id` is in every answer."""
    payload = dict(result)
    context: dict[str, Any] = payload.get("prepared_context") or {}
    if rendered_chars(payload) <= max_chars:
        return payload
    foundational: list[dict[str, Any]] = context.pop("foundational", None) or []
    counts = {
        name: context[name].pop("foundational")
        for name in ("returned", "omitted_for_budget")
        if "foundational" in (context.get(name) or {})
    }

    def ctx(section: str) -> Callable[[], bool]:
        return lambda: _evict_context(payload, context, section)

    def extra_candidate() -> bool:
        if len(payload.get("candidates") or []) <= _CANDIDATES_KEPT:
            return False
        return _evict_list(payload, payload, "candidates")

    def spare_candidate() -> bool:
        if len(payload.get("candidates") or []) <= 1:
            return False
        return _evict_list(payload, payload, "candidates")

    def reference_roadmap() -> bool:
        roadmap = context.get("roadmap")
        if not roadmap or "progress" not in roadmap:
            return False
        context["roadmap"] = _roadmap_reference(roadmap)
        _count(payload, "roadmap_detail")
        return True

    def task_item(key: str) -> Callable[[], bool]:
        return lambda: _evict_task_item(payload, context, key)

    steps: list[Callable[[], bool]] = [
        lambda: _drop_echoed_brief(payload, context),
        lambda: _drop_context_key(payload, context, "roadmap_overview"),
        ctx("ai_work"),
        lambda: _evict_task_link(payload, context),
        ctx("related_tasks"),
        ctx("other_active_roadmaps"),
        extra_candidate,
        lambda: _shorten_longest(payload, context, _EXCERPT_FLOOR),
        lambda: _evict_crowded(payload, context),
        lambda: _shorten_longest(payload, context, _TEXT_FLOOR),
        # Echoes of the request and of the description: they go before the
        # entries, and long before the whole context would be lost.
        lambda: _evict_list(payload, context, "query_terms"),
        lambda: _evict_searched(payload, context, "notes"),
        spare_candidate,
        lambda: _evict_searched(payload, context, "decisions"),
        task_item("source_references"),
        task_item("files"),
        reference_roadmap,
        ctx("claims"),
        trim_sync_block(payload, payload.get("sync")),
        task_item("acceptance_criteria"),
        # A bare entry still names what to load.
        lambda: _shorten_longest(payload, context, 0),
        ctx("skills"),
        ctx("rules"),
        # Without a task, the search found the roadmap too.
        lambda: not payload.get("task") and _drop_context_key(payload, context, "roadmap"),
        lambda: _evict_cited(payload, context),
        lambda: _drop_context_key(payload, context, "roadmap"),
        lambda: _evict_list(payload, payload, "candidates"),
        *(
            (lambda holder=holder, key=key: _shorten(holder, key))
            for holder in (context.get("task"), payload.get("task"))
            for key in ("out_of_scope", "objective")
        ),
        lambda: bool(context.pop("cited_left_out", None)),
        lambda: _shorten(context.get("task"), "description"),
        lambda: _shorten(context.get("project"), "description"),
        lambda: _shorten(payload.get("task"), "description"),
    ]
    fitted = _fit(payload, max_chars, steps)
    if fitted and foundational:
        rest = dict(context)
        context.clear()
        context.update({"foundational": foundational, **rest})
        for name, count in counts.items():
            context[name]["foundational"] = count
        share = max(max_chars // 4, _FOUNDATIONAL_SHARE_FLOOR)
        making_room: list[Callable[[], bool]] = [
            lambda: _shorten_longest(payload, context, _EXCERPT_FLOOR),
            lambda: _drop_echoed_brief(payload, context),
            lambda: _slim_foundational(payload, context),
            lambda: _drop_foundational_summary(payload, context, share),
            lambda: _drop_metadata(payload, context),
            lambda: _shorten_longest(payload, context, _TEXT_FLOOR),
            task_item("source_references"),
            task_item("files"),
            task_item("acceptance_criteria"),
            lambda: _drop_foundational_summary(payload, context),
            lambda: _shorten_longest(payload, context, 0),
        ]
        fitted = _fit(payload, max_chars, [*making_room, *steps])
    if fitted:
        return payload
    return _minimal_start_work(payload, foundational)


def _minimal_start_work(
    payload: dict[str, Any], foundational: list[dict[str, Any]]
) -> dict[str, Any]:
    task = payload.get("task") or None
    session = payload.get("session") or None
    minimal: dict[str, Any] = {
        "claimed": payload.get("claimed", False),
        "resumed": payload.get("resumed", False),
        "task": ({key: task.get(key) for key in ("id", "status", "version")} if task else None),
        "session": {"id": session.get("id")} if session else None,
        "prepared_context": None,
        "candidates": [
            {"task_id": c.get("task_id")} for c in (payload.get("candidates") or [])[:3]
        ],
        "sync": None,
        "trimmed_for_budget": {
            **payload.get("trimmed_for_budget", {}),
            "prepared_context": 1,
        },
    }
    if foundational:
        minimal["foundational"] = ", ".join(item["readable_id"] for item in foundational)
    return minimal


def _roadmap_reference(position: dict[str, Any]) -> dict[str, Any]:
    return {
        "roadmap_id": position.get("roadmap_id"),
        "title": (position.get("title") or "")[:_TEXT_FLOOR],
        "current_step_key": position.get("current_step_key"),
    }


def fit_roadmap(result: dict[str, Any], max_chars: int) -> dict[str, Any]:
    payload = dict(result)
    active: dict[str, Any] | None = payload.get("active")
    current: dict[str, Any] | None = (active or {}).get("current_step")

    def evict_roadmap() -> bool:
        if not payload.get("roadmaps"):
            return False
        payload["roadmaps"].pop()
        payload["omitted_for_budget"] = payload.get("omitted_for_budget", 0) + 1
        return True

    def reference_other_active() -> bool:
        # Another active roadmap is reduced to a reference, never removed: the
        # answer must not look like the project had a single plan.
        others = payload.get("other_active") or []
        for index in range(len(others) - 1, -1, -1):
            if "progress" in others[index]:
                others[index] = _roadmap_reference(others[index])
                _count(payload, "other_active_detail")
                return True
        return False

    def shorten_notes(step: dict[str, Any] | None) -> bool:
        # `notes_truncated` outlives the text: a write would replace the notes.
        if step is None or not _shorten(step, "notes"):
            return False
        step["notes_truncated"] = True
        return True

    def shorten_upcoming_notes() -> bool:
        return any(shorten_notes(step) for step in (active or {}).get("upcoming_steps") or [])

    def shorten_step_text() -> bool:
        if active is None:
            return False
        for step in [current, *(active.get("upcoming_steps") or [])]:
            if step and _shorten(step, "objective"):
                return True
        return False

    steps: list[Callable[[], bool]] = [
        shorten_upcoming_notes,
        lambda: _evict_list(payload, payload, "pending_proposals"),
        reference_other_active,
        lambda: _evict_list(payload, active, "planned_briefs"),
        evict_roadmap,
        lambda: shorten_notes(current),
        lambda: _evict_list(payload, active, "upcoming_steps"),
        lambda: _evict_list(payload, current, "acceptance_criteria"),
        shorten_step_text,
        lambda: _evict_list(payload, current, "linked_task_ids"),
        lambda: _shorten(current, "title"),
    ]
    if _fit(payload, max_chars, steps):
        return payload
    return {
        "project_id": payload.get("project_id"),
        "roadmaps": [],
        "active": (
            {key: active.get(key) for key in ("roadmap_id", "status", "current_step_key")}
            if active
            else None
        ),
        "draft_pending": payload.get("draft_pending", 0),
        "pending_proposals": [],
        **(
            {
                "active_count": payload["active_count"],
                "other_active": [_roadmap_reference(o) for o in payload["other_active"]],
            }
            if "active_count" in payload
            else {}
        ),
        "omitted_for_budget": payload.get("omitted_for_budget", 0),
        "trimmed_for_budget": {**payload.get("trimmed_for_budget", {}), "active": 1},
    }


def handoff_ack(result: dict[str, Any]) -> dict[str, Any]:
    """Minimal `studio_handoff` acknowledgement: ids, statuses, counters and
    warnings — the full composite answer stays available with `verbose=true`."""
    block: dict[str, Any] = result.get("sync") or {}
    items: list[dict[str, Any]] = block.get("items") or []
    warnings: list[str] = []
    for forwarded in result.get("warnings") or []:
        if isinstance(forwarded, str) and forwarded not in warnings:
            warnings.append(forwarded)
    signals = sum(1 for item in items if item.get("coordination") is not None)
    if signals:
        warnings.append(f"coordination_signals_pending:{signals}")
    if len(items) > signals:
        warnings.append(f"sync_items_pending:{len(items) - signals}")
    overflow = sum((block.get("overflow") or {}).values())
    if overflow:
        warnings.append(f"sync_overflow:{overflow}")
    if block.get("resync"):
        warnings.append("sync_resync")
    ack: dict[str, Any] = {
        "task_id": result.get("task_id"),
        "task_status": result.get("task_status"),
        "task_version": result.get("task_version"),
        "session_id": result.get("session_id"),
        "released_claims": len(result.get("released_claims") or []),
        "handoff_cursor_seq": result.get("handoff_cursor_seq"),
        "ai_work_id": result.get("ai_work_id"),
        "coordination_event_id": result.get("coordination_event_id"),
    }
    if warnings:
        ack["warnings"] = warnings
        ack["recovery"] = "studio_start_work then studio_sync; ack only after processing"
    return ack
