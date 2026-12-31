"""P02 harness — precision/recall of the context Studio OS injects, per scenario
of `tests/eval/context_scenarios.json` and globally.

Replays every scenario against the live MCP server, reading only:
- `prepare_context` and `start_work_with_task` call `studio_prepare_context`
  (with the scenario's `task_id` for the latter: same selection as `start_work`,
  without the claim nor the session it would create; its budget is not shared
  with the task/session/sync envelope, so it is an optimistic bound);
- `start_work_without_task` calls `studio_start_work` without `task_id`, which
  claims nothing and writes nothing.

Compared per scenario: rules and skills (stable_key, minus the always-injected
rules), decisions (DEC-NNNN), vault notes (slug or readable id), the primary
roadmap and, without a task, the candidate tasks. Precision = hits / returned,
recall = hits / expected; the global figures are micro-averaged.

Usage (token from STUDIO_TOKEN or the machine keyring, never printed):
    uv run python -m scripts.context_harness_eval --agent-id <uuid> [--json out.json]

Reference bench (`--bench`): seeds the synthetic corpus of the dataset's `bench`
key into a local, migrated PostgreSQL (STUDIO_TEST_DATABASE_URL), runs
`prepare_project_context` for each of its scenarios and rolls everything back.
It also reports forbidden items returned and the size of each section.
    pwsh scripts/test-env.ps1 -StartServices -Migrate
    uv run python -m scripts.context_harness_eval --bench --json tests/eval/context_baseline.json
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

DATASET_RELATIVE_PATH = "tests/eval/context_scenarios.json"
LAYERS_DATASET_RELATIVE_PATH = "tests/eval/context_layers_scenarios.json"
DATASET_FORMAT = "studio.eval.context-scenarios/v1"
METRICS_FORMAT = "studio.eval.context-harness/v1"
DEFAULT_MCP_URL = "https://studio.flosrent.fr/mcp"
ALWAYS_INJECTED = {"core", "studio-protocol"}
CATEGORIES = ("rules", "skills", "decisions", "notes", "roadmap", "candidates")
BENCH_FORMAT = "studio.eval.context-bench/v1"
BENCH_SECTIONS = (
    "rules",
    "skills",
    "decisions",
    "notes",
    "related_tasks",
    "ai_work",
    "roadmap",
)
DEFAULT_BENCH_DATABASE_URL = "postgresql+asyncpg://studio:studio@127.0.0.1:5432/studio_os_test"
BENCH_EPOCH = datetime(2026, 1, 1, tzinfo=UTC)


def load_dataset(path: Path) -> dict[str, Any]:
    data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    if data.get("format") != DATASET_FORMAT:
        raise ValueError(f"{path}: unexpected format {data.get('format')!r}")
    return data


def _note_key(value: str) -> str:
    """Notes are expected by slug, sometimes with their vault folder prefix."""
    return value.rsplit("/", 1)[-1]


def expected_sets(scenario: dict[str, Any]) -> dict[str, set[str]]:
    exp = scenario["expected"]
    return {
        "rules": set(exp["rules"]),
        "skills": set(exp["skills"]),
        "decisions": set(exp["decisions"]),
        "notes": {_note_key(n) for n in exp["notes"]},
        "roadmap": {exp["roadmap"]} if exp["roadmap"] else set(),
        "candidates": set(exp.get("candidate_task_ids") or []),
    }


def returned_sets(context: dict[str, Any], candidates: list[dict[str, Any]]) -> dict[str, set[str]]:
    """What the server injected, keyed like `expected_sets`."""
    roadmap = context.get("roadmap")
    return {
        "rules": {r["stable_key"] for r in context.get("rules", [])} - ALWAYS_INJECTED,
        "skills": {s["stable_key"] for s in context.get("skills", [])},
        "decisions": {
            d["readable_id"]
            for section in ("foundational", "decisions")
            for d in context.get(section, [])
        },
        "notes": {_note_key(n["slug"]) for n in context.get("notes", [])},
        "roadmap": {roadmap["roadmap_id"]} if roadmap else set(),
        "candidates": {c["task_id"] for c in candidates},
    }


def score(expected: dict[str, set[str]], returned: dict[str, set[str]]) -> dict[str, Any]:
    """Per-category hit/returned/expected counts plus missing and extra ids."""
    counts: dict[str, dict[str, int]] = {}
    missing: dict[str, list[str]] = {}
    extra: dict[str, list[str]] = {}
    for cat in CATEGORIES:
        exp, ret = expected[cat], returned[cat]
        hits = exp & ret
        extras = ret - exp
        counts[cat] = {"tp": len(hits), "returned": len(ret), "expected": len(exp)}
        if exp - ret:
            missing[cat] = sorted(exp - ret)
        if extras:
            extra[cat] = sorted(extras)
    return {"counts": counts, "missing": missing, "extra": extra}


def ratios(tp: int, returned: int, expected: int) -> tuple[float | None, float | None]:
    precision = tp / returned if returned else None
    recall = tp / expected if expected else None
    return precision, recall


def _sum(counts: list[dict[str, int]]) -> dict[str, int]:
    return {k: sum(c[k] for c in counts) for k in ("tp", "returned", "expected")}


def build_metrics(results: list[dict[str, Any]]) -> dict[str, Any]:
    scenarios = []
    for r in results:
        total = _sum(list(r["counts"].values()))
        p, rc = ratios(**total)
        scenarios.append({**r, "total": total, "precision": p, "recall": rc})
    by_category = {}
    for cat in CATEGORIES:
        c = _sum([r["counts"][cat] for r in results])
        p, rc = ratios(**c)
        by_category[cat] = {**c, "precision": p, "recall": rc}
    glob = _sum([s["total"] for s in scenarios])
    p, rc = ratios(**glob)
    return {
        "format": METRICS_FORMAT,
        "scenarios": scenarios,
        "by_category": by_category,
        "global": {**glob, "precision": p, "recall": rc},
    }


def _pct(value: float | None) -> str:
    return "   -" if value is None else f"{value * 100:3.0f}%"


def render(metrics: dict[str, Any]) -> str:
    lines = ["id   mode                     P     R    hit/ret/exp"]
    for s in metrics["scenarios"]:
        t = s["total"]
        line = (
            f"{s['id']:<4} {s['mode']:<23} {_pct(s['precision'])} {_pct(s['recall'])}"
            f"  {t['tp']}/{t['returned']}/{t['expected']}"
        )
        if s.get("error"):
            line += f"  ERREUR {s['error']}"
        if s.get("unreplayed"):
            line += f"  non rejoué: {', '.join(s['unreplayed'])}"
        lines.append(line)
    lines.append("")
    for cat, c in metrics["by_category"].items():
        lines.append(
            f"{cat:<11} P {_pct(c['precision'])}  R {_pct(c['recall'])}"
            f"  {c['tp']}/{c['returned']}/{c['expected']}"
        )
    g = metrics["global"]
    lines.append(
        f"GLOBAL      P {_pct(g['precision'])}  R {_pct(g['recall'])}"
        f"  {g['tp']}/{g['returned']}/{g['expected']}"
    )
    return "\n".join(lines)


# --- live replay (MCP, read only) -----------------------------------------


def _payload(result: Any) -> dict[str, Any]:
    if result.is_error:
        text = result.content[0].text if result.content else "erreur MCP"
        raise RuntimeError(text[:200])
    data = result.structured_content
    if data is None:
        data = json.loads(result.content[0].text)
    if set(data) == {"result"}:  # FastMCP wraps non-object returns
        data = data["result"]
    if "error_code" in data:
        raise RuntimeError(f"{data['error_code']}: {data.get('message', '')}"[:200])
    return dict(data)


def tool_call(scenario: dict[str, Any], project_id: str, agent_id: str, selection: dict[str, int]):
    """(tool name, arguments) for one scenario — never a mutating call."""
    args: dict[str, Any] = {
        "project_id": project_id,
        "objective": scenario["objective"],
        "files": scenario["files"],
        "limit": selection["limit"],
        "max_chars": selection["max_chars"],
    }
    mode = scenario["mode"]
    if mode == "prepare_context":
        return "studio_prepare_context", args
    if mode == "start_work_with_task":
        return "studio_prepare_context", {**args, "task_id": scenario["task_id"]}
    if mode == "start_work_without_task":
        return "studio_start_work", {**args, "agent_id": agent_id}
    raise ValueError(f"{scenario['id']}: unknown mode {mode!r}")


async def replay(data: dict[str, Any], url: str, token: str, agent_id: str) -> list[dict[str, Any]]:
    from mcp import ClientSession
    from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

    results = []
    http = create_mcp_http_client(headers={"Authorization": f"Bearer {token}"})
    async with http, streamable_http_client(url, http_client=http) as streams:
        read, write = streams[0], streams[1]
        async with ClientSession(read, write) as session:
            await session.initialize()
            for s in data["scenarios"]:
                name, args = tool_call(s, data["project_id"], agent_id, data["selection"])
                entry: dict[str, Any] = {"id": s["id"], "mode": s["mode"]}
                # shortcut: roadmap_setup fixtures need a seeded test base; on the live
                # project the fictive roadmap is absent, so the exclusion is not replayed.
                if "roadmap_setup" in s:
                    entry["unreplayed"] = ["excluded_roadmap_refs"]
                try:
                    payload = _payload(await session.call_tool(name, args))
                except Exception as exc:  # one scenario failing never hides the others
                    entry["error"] = str(exc)
                    payload = {}
                context = payload.get("prepared_context", payload)
                returned = returned_sets(context, payload.get("candidates", []))
                entry.update(score(expected_sets(s), returned))
                # Why an expected item is missing: budget trimming vs. selection.
                entry["omitted_for_budget"] = context.get("omitted_for_budget", {})
                entry["trimmed_for_budget"] = payload.get("trimmed_for_budget", {})
                results.append(entry)
    return results


# --- reference bench (local PostgreSQL, synthetic corpus) ------------------


def local_database_url(url: str) -> str:
    """The bench writes (then rolls back): a local server only, never production."""
    parts = urlsplit(url)
    if parts.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError(f"bench refusé : base non locale ({parts.hostname})")
    if parts.query:  # `?host=` would override the hostname just checked
        raise ValueError("bench refusé : paramètres interdits dans l'URL de la base")
    return url.replace("@localhost", "@127.0.0.1")


def score_bench(
    scenario: dict[str, Any], returned: dict[str, set[str]], chars: dict[str, int]
) -> dict[str, Any]:
    counts: dict[str, dict[str, int]] = {}
    detail: dict[str, dict[str, list[str]]] = {"missing": {}, "extra": {}, "forbidden_hits": {}}
    for section in BENCH_SECTIONS:
        exp = set(scenario["expected"].get(section, []))
        forbidden = set(scenario["forbidden"].get(section, []))
        ret = returned.get(section, set())
        counts[section] = {
            "tp": len(exp & ret),
            "returned": len(ret),
            "expected": len(exp),
            "forbidden_returned": len(forbidden & ret),
            "forbidden": len(forbidden),
            "chars": chars.get(section, 0),
        }
        for name, ids in (
            ("missing", exp - ret),
            ("extra", ret - exp),
            ("forbidden_hits", forbidden & ret),
        ):
            if ids:
                detail[name][section] = sorted(ids)
    return {"counts": counts, **detail}


def _bench_total(counts: list[dict[str, int]]) -> dict[str, Any]:
    keys = ("tp", "returned", "expected", "forbidden_returned", "forbidden", "chars")
    total: dict[str, Any] = {k: sum(c[k] for c in counts) for k in keys}
    total["precision"], total["recall"] = ratios(total["tp"], total["returned"], total["expected"])
    return total


def build_bench_metrics(results: list[dict[str, Any]]) -> dict[str, Any]:
    scenarios = [{**r, "total": _bench_total(list(r["counts"].values()))} for r in results]
    by_section = {s: _bench_total([r["counts"][s] for r in results]) for s in BENCH_SECTIONS}
    n = len(results) or 1
    for section in by_section.values():
        section["avg_chars"] = round(section["chars"] / n)
    overall = _bench_total([s["total"] for s in scenarios])
    overall["avg_chars"] = round(overall["chars"] / n)
    overall["avg_response_chars"] = round(sum(r["response_chars"] for r in results) / n)
    overall["avg_budget_chars"] = round(sum(r["budget_chars"] for r in results) / n)
    return {
        "format": BENCH_FORMAT,
        "scenario_count": len(results),
        "global": overall,
        "by_section": by_section,
        "scenarios": scenarios,
    }


def render_bench(metrics: dict[str, Any]) -> str:
    def line(label: str, t: dict[str, Any], chars: int) -> str:
        return (
            f"{label:<14} P {_pct(t['precision'])}  R {_pct(t['recall'])}"
            f"  {t['tp']}/{t['returned']}/{t['expected']}"
            f"  interdits {t['forbidden_returned']}/{t['forbidden']}  {chars} car."
        )

    lines = [line(s["id"], s["total"], s["response_chars"]) for s in metrics["scenarios"]]
    lines.append("")
    lines += [line(name, t, t["avg_chars"]) for name, t in metrics["by_section"].items()]
    g = metrics["global"]
    lines.append(line("GLOBAL", g, g["avg_chars"]))
    lines.append(
        f"par scénario : réponse complète {g['avg_response_chars']} car.,"
        f" texte libre décompté du budget {g['avg_budget_chars']} car."
    )
    return "\n".join(lines)


async def _seed_bench(
    session: Any, bench: dict[str, Any]
) -> tuple[Any, dict[str, Any], dict[Any, str]]:
    """Write the synthetic corpus through the normal services (in the caller's
    transaction). Returns `(principal, projects by key, server id -> corpus key)`."""
    from sqlalchemy import update
    from studio_api.db.models.agent import AgentModel
    from studio_api.db.models.studio import INTERNAL_STUDIO_ID
    from studio_api.db.models.vault import VaultNoteModel
    from studio_api.services import (
        ai_work,
        decisions,
        library,
        projects,
        provisioning,
        roadmap_structure,
        roadmaps,
        tasks,
        vault,
    )
    from studio_api.services.authz import load_principal
    from studio_contracts.ai_work import AIWorkLogCreate
    from studio_contracts.decisions import DecisionCreate
    from studio_contracts.library import LibraryKind, LibraryResourceCreate, LibraryScope
    from studio_contracts.roadmaps import (
        LinkTask,
        RoadmapImport,
        RoadmapTransition,
        TransitionRequest,
    )
    from studio_contracts.tasks import TaskCreate
    from studio_contracts.vault import VaultNoteCreate

    user = await provisioning.create_user(session, "Bench", "bench@example.test", "admin")
    machine, _ = await provisioning.create_machine(session, user.id, "bench-machine")
    principal = await load_principal(session, machine)
    agent = AgentModel(
        studio_id=INTERNAL_STUDIO_ID,
        machine_id=machine.id,
        display_name="bench",
        agent_kind="claude_code",
    )
    session.add(agent)
    await session.flush()
    keys: dict[Any, str] = {}

    async def add_library(kind: str, item: dict[str, Any], project_id: Any) -> None:
        content: dict[str, Any] = {
            "content_schema": f"studio.library.{kind}/v1",
            "text": item["text"],
        }
        if item.get("applies_to"):
            content.update(content_schema="studio.library.rule/v2", applies_to=item["applies_to"])
        resource, _ = await library.create_resource(
            session,
            principal,
            LibraryResourceCreate(
                kind=LibraryKind(kind),
                stable_key=item["key"],
                scope=LibraryScope.PROJECT if project_id else LibraryScope.STUDIO,
                project_id=project_id,
                title=item["title"],
                content=content,
            ),
        )
        await session.refresh(resource)
        await library.activate_resource_version(session, principal, resource, 1, resource.version)

    async def add_note(item: dict[str, Any], project_id: Any) -> None:
        note = await vault.create_note(
            session,
            principal,
            VaultNoteCreate.model_validate(
                {
                    "scope": "project" if project_id else "studio",
                    "project_id": project_id,
                    "slug": item["key"],
                    "title": item["title"],
                    "summary": item["summary"],
                    "body": item["summary"],
                    "status": "proposed",
                    "anchors": item.get("anchors", []),
                }
            ),
        )
        # Ranks equal notes: fixed and distinct, like the decisions' dates below.
        note.updated_at = BENCH_EPOCH + timedelta(hours=len(keys))
        keys[note.id] = item["key"]

    # Creation dates rank equal decisions: fixed, so that a replay is identical.
    async def add_decision(item: dict[str, Any], project_id: Any, rank: int) -> None:
        row = await decisions.create_decision(
            session,
            principal,
            DecisionCreate(
                project_id=project_id,
                title=item["title"],
                body=item["body"],
                proposed_by_type="agent",
                proposed_by_id=user.id,
            ),
        )
        row.status = item["status"]
        row.created_at = BENCH_EPOCH + timedelta(hours=rank)
        # A fixed number lets a task of the corpus cite the decision.
        if cited := item.get("readable_id"):
            mirrored = VaultNoteModel.readable_id == row.readable_id
            await session.execute(update(VaultNoteModel).where(mirrored).values(readable_id=cited))
            row.readable_id = cited
        if item.get("foundational"):
            row.foundational_status = "validated"
            row.foundational_summary = item["foundational"]
            row.foundational_validated_at = row.created_at
        keys[row.id] = item["key"]

    studio = bench["studio"]
    for kind in ("rule", "skill"):
        for item in studio[f"{kind}s"]:
            await add_library(kind, item, None)
    for item in studio["notes"]:
        await add_note(item, None)
    for rank, item in enumerate(studio.get("decisions", [])):
        await add_decision(item, None, rank)

    by_key: dict[str, Any] = {}
    task_ids: dict[str, Any] = {}
    for spec in bench["projects"]:
        project = await projects.create_project(
            session,
            f"bench-{spec['key']}",
            spec["name"],
            spec["description"],
            creator=user,
        )
        by_key[spec["key"]] = project
        for kind in ("rule", "skill"):
            for item in spec[f"{kind}s"]:
                await add_library(kind, item, project.id)
        for item in spec["notes"]:
            await add_note(item, project.id)
        for item in spec["tasks"]:
            task = await tasks.create_task(
                session,
                principal,
                TaskCreate(
                    project_id=project.id,
                    **{name: value for name, value in item.items() if name != "key"},
                ),
            )
            task_ids[item["key"]] = task.id
            keys[task.id] = item["key"]
        for rank, item in enumerate(spec["decisions"]):
            await add_decision(item, project.id, rank)
        for item in spec["ai_work"]:
            work = await ai_work.create_ai_work(
                session,
                principal,
                AIWorkLogCreate(
                    project_id=project.id,
                    agent_id=agent.id,
                    task_id=task_ids.get(item["task"]),
                    summary=item["summary"],
                ),
            )
            work.started_at = BENCH_EPOCH - timedelta(days=item["age_days"])
            keys[work.id] = item["key"]
        await session.commit()
        plans = [plan for plan in (spec.get("roadmap"), *spec.get("more_roadmaps", [])) if plan]
        for plan in plans:
            steps = [
                {"key": f"e{i}", "title": step if isinstance(step, str) else step["title"]}
                for i, step in enumerate(plan["steps"])
            ]
            roadmap = await roadmaps.import_roadmap(
                session,
                principal,
                RoadmapImport(
                    project_id=project.id,
                    document={
                        "format": "studio.roadmap/v1",
                        "title": plan["title"],
                        "objective": plan["objective"],
                        "phases": [{"key": "p", "title": "Phase", "steps": steps}],
                    },
                ),
            )
            for _ in range(2):  # draft -> proposed -> active
                roadmap = await roadmaps.transition_roadmap(
                    session,
                    principal,
                    roadmap.id,
                    TransitionRequest(
                        transition=RoadmapTransition.ACTIVATE, expected_version=roadmap.version
                    ),
                )
            keys[roadmap.id] = plan["key"]
            for i, step in enumerate(plan["steps"]):
                for task_key in [] if isinstance(step, str) else step["tasks"]:
                    await roadmap_structure.link_task(
                        session,
                        principal,
                        roadmap.id,
                        f"e{i}",
                        LinkTask(task_id=task_ids[task_key]),
                    )
    return principal, {"projects": by_key, "tasks": task_ids}, keys


def _bench_sections(
    context: Any, keys: dict[Any, str]
) -> tuple[dict[str, set[str]], dict[str, int]]:
    """Returned corpus keys and serialized size of each section of one answer."""
    roadmaps = ([context.roadmap] if context.roadmap else []) + list(context.other_active_roadmaps)
    sections: dict[str, list[tuple[str, Any]]] = {
        "rules": [(r.stable_key, r) for r in context.rules],
        "skills": [(s.stable_key, s) for s in context.skills],
        "decisions": [(keys[d.id], d) for d in (*context.foundational, *context.decisions)],
        "notes": [(keys[n.id], n) for n in context.notes],
        "related_tasks": [(keys[t.id], t) for t in context.related_tasks],
        "ai_work": [(keys[w.id], w) for w in context.ai_work],
        "roadmap": [(keys[r.roadmap_id], r) for r in roadmaps],
    }
    returned = {name: {key for key, _ in rows} for name, rows in sections.items()}
    chars = {
        name: sum(len(item.model_dump_json()) for _, item in rows)
        for name, rows in sections.items()
    }
    return returned, chars


async def run_bench(data: dict[str, Any], database_url: str) -> list[dict[str, Any]]:
    """Seed, replay every bench scenario, roll back: nothing is left behind."""
    from sqlalchemy import func, select
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
    from studio_api.db.models.library import LibraryResourceModel
    from studio_api.db.models.vault import VaultNoteModel
    from studio_api.services import entitlements
    from studio_api.services.project_context import prepare_project_context

    bench = data["bench"]
    engine = create_async_engine(local_database_url(database_url))
    try:
        async with engine.connect() as connection:
            transaction = await connection.begin()
            try:
                async with AsyncSession(
                    bind=connection,
                    expire_on_commit=False,
                    join_transaction_mode="create_savepoint",
                ) as session:
                    for model in (LibraryResourceModel, VaultNoteModel):
                        if await session.scalar(select(func.count()).select_from(model)):
                            raise ValueError(
                                f"bench refusé : la table {model.__tablename__} n'est pas vide"
                            )
                    entitlements.reset_request_windows()
                    principal, seeded, keys = await _seed_bench(session, bench)
                    results = []
                    for s in bench["scenarios"]:
                        context = await prepare_project_context(
                            session,
                            principal,
                            seeded["projects"][s["project"]].id,
                            s["objective"],
                            task_id=seeded["tasks"][s["task"]] if s["task"] else None,
                            # A scenario without files is a caller that names none.
                            files=s["files"] or None,
                            **bench["selection"],
                        )
                        returned, chars = _bench_sections(context, keys)
                        results.append(
                            {
                                "id": s["id"],
                                "project": s["project"],
                                "tags": s["tags"],
                                **score_bench(s, returned, chars),
                                "response_chars": len(context.model_dump_json()),
                                "budget_chars": context.limits.chars_used,
                                "omitted_for_budget": context.omitted_for_budget,
                            }
                        )
                    return results
            finally:
                await transaction.rollback()
    finally:
        await engine.dispose()


def _resolve_token(url: str) -> str:
    token = os.environ.get("STUDIO_TOKEN")
    if token:
        return token
    from studio_client.tokens import origin_of, resolve_token

    return resolve_token(origin_of(url))


def _write_json(path: Path | None, metrics: dict[str, Any]) -> None:
    if path:
        text = json.dumps(metrics, ensure_ascii=False, indent=2) + "\n"
        path.write_text(text, encoding="utf-8", newline="\n")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--root", type=Path, default=Path("."))
    ap.add_argument("--mcp-url", default=os.environ.get("STUDIO_MCP_URL", DEFAULT_MCP_URL))
    ap.add_argument("--agent-id", default=os.environ.get("STUDIO_AGENT_ID"))
    ap.add_argument("--json", type=Path, help="écrit aussi les métriques complètes")
    ap.add_argument("--bench", action="store_true", help="banc de référence sur base locale")
    ap.add_argument(
        "--dataset",
        default=DATASET_RELATIVE_PATH,
        help=f"jeu rejoué par --bench ({LAYERS_DATASET_RELATIVE_PATH} : couches)",
    )
    ap.add_argument(
        "--database-url",
        default=os.environ.get("STUDIO_TEST_DATABASE_URL", DEFAULT_BENCH_DATABASE_URL),
        help="base locale migrée utilisée par --bench",
    )
    args = ap.parse_args(argv)
    if args.bench:
        data = load_dataset(args.root / args.dataset)
        metrics = build_bench_metrics(asyncio.run(run_bench(data, args.database_url)))
        print(render_bench(metrics))
        _write_json(args.json, metrics)
        return 0
    if not args.agent_id:
        print("--agent-id (ou STUDIO_AGENT_ID) est requis pour start_work.")
        return 2
    data = load_dataset(args.root / DATASET_RELATIVE_PATH)
    results = asyncio.run(replay(data, args.mcp_url, _resolve_token(args.mcp_url), args.agent_id))
    metrics = build_metrics(results)
    print(render(metrics))
    _write_json(args.json, metrics)
    return 1 if any(r.get("error") for r in results) else 0


if __name__ == "__main__":
    sys.exit(main())
