"""P00-baseline — référence coût/friction d'un poste et couverture du registre d'usage.

Lecture seule : compare les transcripts Claude Code locaux aux entrées du
registre de production (DEC-0197, DEC-0251) sur des jours UTC complets, puis
mesure coût, contexte par appel, concentration et erreurs par cause. Seuls des
compteurs sortent du script : aucun texte, chemin ni identifiant de session.

La fenêtre ne contient que des jours terminés : deux exécutions donnent les
mêmes chiffres tant que les transcripts ne sont pas supprimés.

Usage:
    uv run python -m scripts.improvement_baseline --since 2026-12-02 --until 2027-01-01
    uv run python -m scripts.improvement_baseline ... --offline   # sans le registre
"""

from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import sys
import time as clock
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
from studio_client.config import ClientConfig
from studio_client.tokens import origin_of, resolve_token
from studio_client.usage.local.base import BilledTokens, parse_timestamp, safe_counter
from studio_client.usage.local.pricing import BUNDLED_PRICE_TABLE, ModelRate, PriceTable

COLLECTOR = "studio-local-claude-code"
PAGE = 500
MAX_WAITS = 4
MILLION = Decimal(1_000_000)

# Tarifs publics lus le 2027-01-01 (platform.claude.com/docs/en/about-claude/pricing).
# La grille embarquée n'a pas de ligne 5.6 et applique le prix d'Opus 5 et de Sonnet 5.
PUBLIC_PRICE_TABLE = PriceTable(
    price_list_id="public-usd-2027-01-01",
    effective_from=datetime(2027, 1, 1, tzinfo=UTC),
    rates=(
        ("claude-opus-5-6", ModelRate(Decimal(4), Decimal(20), Decimal("0.2"), Decimal(5))),
        ("claude-sonnet-5-6", ModelRate(Decimal(2), Decimal(10), Decimal("0.1"), Decimal("2.5"))),
        *BUNDLED_PRICE_TABLE.rates,
    ),
)

# Liste fermée, première règle qui correspond. L'ordre compte.
ERROR_CAUSES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("auto_mode_hook_changed_call", re.compile(r"no verdict.*hook changed this call", re.S)),
    ("auto_mode_other_call", re.compile(r"no verdict.*another call in this respon", re.S)),
    ("auto_mode_no_verdict", re.compile(r"classifier gave no verdict")),
    ("permission_denied", re.compile(r"Permission for this action was denied|user doesn't want")),
    ("file_not_read_first", re.compile(r"File has not been read yet|modified since read")),
    ("invalid_tool_input", re.compile(r"InputValidationError|failed to deserialize parameters")),
    ("shell_syntax", re.compile(r"unexpected EOF|syntax error|ParserError")),
    ("timeout", re.compile(r"timed out|timeout", re.I)),
    ("not_found", re.compile(r"not found|No such file|cannot find|does not exist", re.I)),
    ("command_failed", re.compile(r"^\s*Exit code \d+")),
)


def error_cause(text: str) -> str:
    return next((name for name, pattern in ERROR_CAUSES if pattern.search(text)), "other")


@dataclass
class Call:
    day: date
    ts: datetime
    model: str | None
    tokens: BilledTokens
    cache_write_1h: int = 0

    @property
    def context(self) -> int:
        t = self.tokens
        return (t.input or 0) + (t.cache_read or 0) + (t.cache_write or 0)


@dataclass
class Transcript:
    native_id: str
    subagent: bool
    calls: dict[str, Call] = field(default_factory=dict)
    # Sortie de la première ligne d'un message : c'est celle que retient le lecteur actuel.
    first_output: dict[str, int] = field(default_factory=dict)
    claimed: bool = False
    tools: Counter[str] = field(default_factory=Counter)
    errors: Counter[str] = field(default_factory=Counter)


def iter_docs(path: Path) -> Iterator[dict[str, Any]]:
    with path.open(encoding="utf-8", errors="replace") as handle:
        for line in handle:
            try:
                doc = json.loads(line)
            except ValueError:
                continue
            if isinstance(doc, dict):
                yield doc


def read_transcript(
    docs: Iterable[dict[str, Any]], native_id: str, subagent: bool, since: date, until: date
) -> Transcript:
    """Une réponse du modèle compte une fois (`message.id`), sous sa dernière forme."""
    result = Transcript(native_id=native_id, subagent=subagent)
    seen_tools: set[str] = set()
    seen_results: set[str] = set()
    for doc in docs:
        ts = parse_timestamp(doc.get("timestamp"))
        message = doc.get("message")
        if ts is None or not isinstance(message, dict) or not since <= ts.date() < until:
            continue
        raw = message.get("content")
        blocks = [b for b in raw if isinstance(b, dict)] if isinstance(raw, list) else []
        if doc.get("type") == "assistant":
            for block in blocks:
                tool_id, name = block.get("id"), block.get("name")
                if block.get("type") != "tool_use" or not isinstance(name, str):
                    continue
                if tool_id in seen_tools:
                    continue
                seen_tools.add(str(tool_id))
                result.tools[name] += 1
                args = block.get("input")
                if "studio_" in name and isinstance(args, dict):
                    result.claimed |= bool(args.get("task_id") and args.get("project_id"))
            usage, message_id = message.get("usage"), message.get("id")
            if not isinstance(usage, dict) or not isinstance(message_id, str):
                continue
            tokens = BilledTokens(
                input=safe_counter(usage.get("input_tokens")),
                output=safe_counter(usage.get("output_tokens")),
                cache_read=safe_counter(usage.get("cache_read_input_tokens")),
                cache_write=safe_counter(usage.get("cache_creation_input_tokens")),
            )
            if not tokens.total():
                continue
            result.first_output.setdefault(message_id, tokens.output or 0)
            first = result.calls.get(message_id)
            result.calls[message_id] = Call(
                day=first.day if first else ts.date(),
                ts=first.ts if first else ts,
                model=message.get("model"),
                tokens=tokens,
                cache_write_1h=(usage.get("cache_creation") or {}).get("ephemeral_1h_input_tokens")
                or 0,
            )
        elif doc.get("type") == "user":
            for block in blocks:
                result_id = str(block.get("tool_use_id"))
                if block.get("type") != "tool_result" or not block.get("is_error"):
                    continue
                if result_id in seen_results:
                    continue
                seen_results.add(result_id)
                body = block.get("content")
                text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
                result.errors[error_cause(text)] += 1
    return result


def long_path(path: Path) -> Path:
    """Les transcripts de sous-agents dépassent souvent 260 caractères sous Windows."""
    absolute = str(path.resolve())
    if os.name == "nt" and not absolute.startswith("\\\\?\\"):
        return Path("\\\\?\\" + absolute)
    return Path(absolute)


def load_transcripts(root: Path, since: date, until: date) -> list[Transcript]:
    floor = datetime.combine(since, time(), UTC).timestamp()
    found: list[Transcript] = []
    for folder, _, names in os.walk(long_path(root)):
        for name in sorted(names):
            path = Path(folder) / name
            if path.suffix != ".jsonl" or path.stat().st_mtime < floor:
                continue
            subagent = "subagents" in path.parts
            item = read_transcript(iter_docs(path), path.stem, subagent, since, until)
            if item.calls:
                found.append(item)
    return sorted(found, key=lambda item: (item.subagent, item.native_id))


def drop_replayed(transcripts: list[Transcript]) -> int:
    """Une session reprise ou dupliquée recopie son historique : la réponse reste
    attribuée au transcript dont le premier appel est le plus ancien."""
    owner: set[str] = set()
    dropped = 0
    for item in sorted(
        transcripts, key=lambda t: (min(c.ts for c in t.calls.values()), t.native_id)
    ):
        for message_id in list(item.calls):
            if message_id in owner:
                del item.calls[message_id]
                dropped += 1
            else:
                owner.add(message_id)
    return dropped


def hour_surcharge(model: str | None, tokens: int, table: PriceTable) -> Decimal:
    """Écriture de cache d'une heure : 2 fois l'entrée ; la grille n'a que le tarif 5 min."""
    rate = table.rate_for(model)
    return Decimal(0) if rate is None else tokens * (2 * rate.input - rate.cache_write) / MILLION


def cost_of(calls: Iterable[Call], table: PriceTable) -> tuple[Decimal, int]:
    """Coût estimé et nombre d'appels sans prix (jamais comptés comme zéro)."""
    total, unknown = Decimal(0), 0
    for call in calls:
        value = table.estimate(call.model, call.tokens)
        if value is None:
            unknown += 1
        else:
            total += value + hour_surcharge(call.model, call.cache_write_1h, table)
    return total, unknown


def clean_token(raw: str) -> str:
    """Un en-tête invalide ferait afficher le jeton dans la trace de httpx."""
    token = raw.strip()
    if not token or not token.isascii() or not token.isprintable():
        raise SystemExit("jeton machine invalide : relancer `studio-client login`")
    return token


def fetch_ledger(since: date, until: date) -> list[dict[str, Any]]:
    config = ClientConfig()
    base = str(config.api_base_url).rstrip("/")
    headers = {"Authorization": f"Bearer {clean_token(resolve_token(origin_of(base)))}"}
    entries: dict[str, dict[str, Any]] = {}
    with httpx.Client(base_url=base, headers=headers, timeout=60) as client:
        me = client.get("/api/v1/machines/me")
        me.raise_for_status()
        cursor = datetime.combine(since, time(), UTC).isoformat()
        waits = 0
        while True:
            response = client.get("/api/v1/usage", params={"since": cursor, "limit": PAGE})
            if response.status_code == 429 and waits < MAX_WAITS:
                waits += 1
                clock.sleep(min(float(response.headers.get("Retry-After", 5)), 30))
                continue
            response.raise_for_status()
            page = response.json()
            entries.update({row["id"]: row for row in page})
            if len(page) < PAGE:
                break
            if page[-1]["updated_at"] == cursor:
                raise RuntimeError("plus de 500 entrées partagent le même updated_at")
            cursor = page[-1]["updated_at"]
    low, high = since.strftime("%Y%m%d"), until.strftime("%Y%m%d")
    return [
        row
        for row in entries.values()
        if row["machine_id"] == me.json()["id"]
        and row["provenance"]["collector"] == COLLECTOR
        and low <= row["source_event_id"].rsplit(".", 1)[1] < high
    ]


def _value(row: dict[str, Any], name: str) -> Decimal:
    return Decimal(str((row.get(name) or {}).get("value") or 0))


def pct(part: float | Decimal, whole: float | Decimal) -> float | None:
    return round(float(part) / float(whole) * 100, 1) if whole else None


def median(values: list[float]) -> float | None:
    return round(statistics.median(values), 4) if values else None


def coverage(
    mains: list[Transcript], ledger: list[dict[str, Any]], table: PriceTable
) -> dict[str, Any]:
    recorded: dict[str, Decimal] = defaultdict(Decimal)
    with_task: set[str] = set()
    for row in ledger:
        native = row["source_event_id"].split(".")[2]
        recorded[native] += sum(
            (_value(row, name) for name in ("tokens_in", "tokens_out", "tokens_cached")), Decimal(0)
        )
        if row["task_id"]:
            with_task.add(native)
    local = {
        item.native_id[:48]: sum(call.tokens.total() or 0 for call in item.calls.values())
        for item in mains
        if item.calls
    }
    present = local.keys() & recorded.keys()
    return {
        "local_sessions": len(local),
        "present": len(present),
        "absent": len(local.keys() - recorded.keys()),
        "ledger_only": len(recorded.keys() - local.keys()),
        "present_without_task": len(present - with_task),
        "absent_cost": round(
            float(
                sum(
                    cost_of(i.calls.values(), table)[0]
                    for i in mains
                    if i.calls and i.native_id[:48] not in recorded
                )
            ),
            2,
        ),
        "recorded_to_local_ratio_min_max": [
            round(pick(float(recorded[k]) / local[k] for k in present), 2) for pick in (min, max)
        ]
        if present
        else None,
        "absent_but_claimed_task": sum(
            1 for i in mains if i.calls and i.claimed and i.native_id[:48] not in recorded
        ),
        "token_share_of_present_pct": pct(sum(local[k] for k in present), sum(local.values())),
        "recorded_vs_local_tokens_on_present_pct": pct(
            sum(recorded[k] for k in present), sum(local[k] for k in present)
        ),
        "recorded_cost": round(float(sum(_value(row, "cost") for row in ledger)), 2),
        "repriced_cost": round(float(sum(repriced(row, table) or 0 for row in ledger)), 2),
        "repriced_cost_without_task": round(
            float(sum(repriced(row, table) or 0 for row in ledger if not row["task_id"])), 2
        ),
        "sessions_within_5pct": sum(
            1 for k in present if abs(float(recorded[k]) - local[k]) <= 0.05 * local[k]
        ),
    }


def repriced(row: dict[str, Any], table: PriceTable) -> Decimal | None:
    """Coût d'une entrée au tarif public. Le registre fond entrée et écritures de
    cache : tout `tokens_in` est compté en écriture d'une heure, ce que les
    transcripts principaux confirment (`cache_writes_1h_share_pct`)."""
    rate = table.rate_for(row["provenance"]["model"])
    if rate is None:
        return None
    return (
        _value(row, "tokens_in") * 2 * rate.input
        + _value(row, "tokens_out") * rate.output
        + _value(row, "tokens_cached") * rate.cache_read
    ) / MILLION


def task_costs(ledger: list[dict[str, Any]], table: PriceTable) -> dict[str, Any]:
    costs: dict[str, Decimal] = defaultdict(Decimal)
    unknown = 0
    for row in ledger:
        value = repriced(row, table)
        if value is None:
            unknown += 1
        elif row["task_id"]:
            costs[row["task_id"]] += value
    values = sorted(float(v) for v in costs.values())
    return {
        "tasks": len(values),
        "median": median(values),
        "p90": round(values[int(len(values) * 0.9)], 4) if values else None,
        "max": round(values[-1], 4) if values else None,
        "over_2x_median": sum(1 for v in values if v > 2 * statistics.median(values)),
        "excess_over_2x_median": round(
            sum(max(0.0, v - 2 * statistics.median(values)) for v in values), 2
        ),
        "entries_without_cost": unknown,
        "recorded_price_lists": sorted(
            {r["pricing"]["price_list_id"] for r in ledger if r.get("pricing")}
        ),
    }


def build_report(
    transcripts: list[Transcript], table: PriceTable, ledger: list[dict[str, Any]] | None
) -> dict[str, Any]:
    first_output = sum(sum(t.first_output.values()) for t in transcripts)
    last_output = sum(c.tokens.output or 0 for t in transcripts for c in t.calls.values())
    replayed = drop_replayed(transcripts)
    mains = [t for t in transcripts if not t.subagent and t.calls]
    subs = [t for t in transcripts if t.subagent and t.calls]
    calls = [c for t in mains for c in t.calls.values()]
    everything = [c for t in mains + subs for c in t.calls.values()]
    main_cost, main_unknown = cost_of(calls, table)
    sub_cost, sub_unknown = cost_of((c for t in subs for c in t.calls.values()), table)
    session_costs = sorted(
        (float(cost_of(t.calls.values(), table)[0]) for t in mains), reverse=True
    )
    sub_costs = [float(cost_of(t.calls.values(), table)[0]) for t in subs]
    top = session_costs[: max(1, len(session_costs) // 10)]
    buckets = {
        name: round(
            float(
                sum(
                    (table.estimate(c.model, BilledTokens(**{name: getattr(c.tokens, name)})) or 0)
                    for c in calls
                    if getattr(c.tokens, name) is not None
                )
            ),
            2,
        )
        for name in ("input", "output", "cache_read", "cache_write")
    }
    buckets["cache_write"] = round(
        buckets["cache_write"]
        + float(sum(hour_surcharge(c.model, c.cache_write_1h, table) for c in calls)),
        2,
    )
    tools = sum((t.tools for t in transcripts), Counter())
    errors = sum((t.errors for t in transcripts), Counter())
    return {
        "price_list": table.price_list_id,
        "currency": table.currency,
        "sessions": len(mains),
        "subagents": len(subs),
        "main_calls": len(calls),
        "replayed_responses_removed": replayed,
        "output_tokens_first_line": first_output,
        "output_tokens_last_line": last_output,
        "main_cost": round(float(main_cost), 2),
        "subagent_cost": round(float(sub_cost), 2),
        "subagent_cost_share_pct": pct(sub_cost, main_cost + sub_cost),
        "cost_by_model": {
            model: round(
                float(cost_of((c for c in everything if str(c.model) == model), table)[0]), 2
            )
            for model in sorted({str(c.model) for c in everything})
        },
        "calls_without_price": main_unknown + sub_unknown,
        "main_cost_by_bucket": buckets,
        "cache_writes_1h_share_pct": pct(
            sum(c.cache_write_1h for c in calls), sum(c.tokens.cache_write or 0 for c in calls)
        ),
        "session_cost_median": median(session_costs),
        "subagent_cost_median": median(sub_costs),
        "top_10pct_sessions_cost_share_pct": pct(sum(top), sum(session_costs)),
        "context_per_call_mean": round(statistics.fmean(c.context for c in calls))
        if calls
        else None,
        "context_per_call_median": median([float(c.context) for c in calls]),
        "context_first_call_median": median(
            [float(min(t.calls.values(), key=lambda c: c.ts).context) for t in mains]
        ),
        "tool_calls": sum(tools.values()),
        "tool_errors": sum(errors.values()),
        "errors_by_cause": dict(errors.most_common()),
        "ledger_coverage": None if ledger is None else coverage(mains, ledger, table),
        "ledger_task_cost": None if ledger is None else task_costs(ledger, table),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Référence 30 jours et couverture du registre")
    parser.add_argument("--since", type=date.fromisoformat, required=True)
    parser.add_argument("--until", type=date.fromisoformat, required=True, help="jour exclu")
    parser.add_argument("--root", type=Path, default=Path.home() / ".claude" / "projects")
    parser.add_argument("--offline", action="store_true", help="ne pas lire le registre")
    args = parser.parse_args(argv)
    if not args.since < args.until <= datetime.now(UTC).date():
        parser.error("la fenêtre doit contenir uniquement des jours UTC terminés")
    ledger = None if args.offline else fetch_ledger(args.since, args.until)
    report = build_report(
        load_transcripts(args.root, args.since, args.until), PUBLIC_PRICE_TABLE, ledger
    )
    json.dump(report, sys.stdout, indent=2, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
