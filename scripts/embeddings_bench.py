"""S7 — embeddings bench: is a search by meaning worth it, and does the VPS hold it?

Protocol and thresholds: `docs/EMBEDDINGS_BENCH_S7.md`. Nothing here is product
code: the semantic ranking is substituted into `prepare_project_context` for the
duration of one local run.

    quality  lexical / dense / hybrid on the three reference datasets
    index    time and memory to embed a synthetic corpus, pinned CPU
    load     5 users for 60 s: embed the request, then search PostgreSQL (pgvector)
    search   vector comparison alone: pgvector, plain Python, numpy
    serve    ONNX embeddings server (multilingual-e5-small), started by the above

`quality`, `index` and `load` start a server of their own (`llama-server` with
`--llama` and `--gguf`, or `serve` with `--onnx`) and stop it. PostgreSQL must be
local and disposable.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import random
import socket
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

DATASETS = ("context_scenarios", "context_layers_scenarios", "context_holdout_scenarios")
TUNING = DATASETS[:2]  # never tune on the holdout
CONTROL = "context_control_s8_scenarios"  # written before any e5 result: decides
RRF_K = 60
EMBED_MAX_CHARS = 1500
TAUS = [round(0.20 + 0.05 * i, 2) for i in range(13)]
DELTAS = [0.03, 0.08, 0.15, 1.0]
MODELS: dict[str, dict[str, Any]] = {
    "nomic": {"pooling": "mean", "query": "search_query: ", "doc": "search_document: "},
    "bge-m3": {"pooling": "cls", "query": "", "doc": ""},
    "qwen3": {
        "pooling": "last",
        "query": "Instruct: Given a work request, retrieve the project rules, decisions and"
        " notes that apply to it\nQuery: ",
        "doc": "",
    },
    # e5 cosines sit high (0.7 to 1): its own grid. Highest tau and smallest delta
    # come first, so that a tie keeps the most conservative setting.
    "e5-small": {
        "pooling": "mean",
        "query": "query: ",
        "doc": "passage: ",
        "engine": "onnx",
        "weight": 4,
        "variants": ("hybrid",),
        "taus": [round(0.92 - 0.02 * i, 2) for i in range(10)],
        "deltas": [0.01, 0.02, 0.04, 0.08, 1.0],
    },
}
E5_MAX_TOKENS = 512


# --- computation (tested) ---------------------------------------------------


def percentile(values: list[float], q: float) -> float:
    """Linear interpolation between the closest ranks, `q` in 0..100."""
    ordered = sorted(values)
    position = (len(ordered) - 1) * q / 100
    low = math.floor(position)
    high = math.ceil(position)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def rrf(*rankings: list[Any], k: int = RRF_K) -> dict[Any, float]:
    """Reciprocal rank fusion: each ranking adds `1 / (k + rank)` to its items."""
    fused: dict[Any, float] = {}
    for ranking in rankings:
        for rank, item in enumerate(ranking, 1):
            fused[item] = fused.get(item, 0.0) + 1 / (k + rank)
    return fused


def sign_test(wins: int, losses: int) -> float:
    """Two-sided p-value of a paired sign test (ties left out)."""
    n = wins + losses
    if not n:
        return 1.0
    tail = sum(math.comb(n, i) for i in range(min(wins, losses) + 1)) / 2**n
    return min(1.0, 2 * tail)


def select(
    lexical: list[Any], similarity: dict[Any, float], tau: float, delta: float, variant: str
) -> dict[Any, float]:
    """Kept candidates and their fused score. `lexical` is the ranked list the
    current search keeps; `similarity` covers every candidate of the section."""
    best = max(similarity.values(), default=0.0)
    dense = sorted(
        (item for item, sim in similarity.items() if sim >= tau and sim >= best - delta),
        key=lambda item: -similarity[item],
    )
    return rrf(dense) if variant == "dense" else rrf(lexical, dense)


# --- llama-server -----------------------------------------------------------


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def serve(args: argparse.Namespace) -> None:
    """`/health` and `/v1/embeddings` over onnxruntime, one request at a time, as
    `llama-server -np 1`. Needs `--with onnxruntime --with "tokenizers<1"`."""
    import psutil

    if args.cpus:
        psutil.Process().cpu_affinity(args.cpus)  # before onnxruntime starts threads

    import numpy
    import onnxruntime
    from tokenizers import Tokenizer

    tokenizer = Tokenizer.from_file(str(args.onnx.parent / "tokenizer.json"))
    tokenizer.enable_truncation(E5_MAX_TOKENS)
    tokenizer.no_padding()
    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = args.threads
    options.inter_op_num_threads = 1
    session = onnxruntime.InferenceSession(
        str(args.onnx), options, providers=["CPUExecutionProvider"]
    )
    wanted = {i.name for i in session.get_inputs()}
    lock = threading.Lock()

    def embed(text: str) -> list[float]:
        with lock:
            ids = numpy.array([tokenizer.encode(text).ids], dtype=numpy.int64)
            feed = {
                "input_ids": ids,
                "attention_mask": numpy.ones_like(ids),
                "token_type_ids": numpy.zeros_like(ids),
            }
            hidden = session.run(None, {k: v for k, v in feed.items() if k in wanted})[0]
        # One text, no padding: the masked mean is the mean over all its tokens.
        pooled = hidden[0].mean(axis=0)
        return (pooled / numpy.linalg.norm(pooled)).tolist()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True

        def reply(self, body: dict[str, Any]) -> None:
            payload = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self) -> None:
            self.reply({"pid": os.getpid()})

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.reply({"data": [{"embedding": embed(body["input"])}]})

        def log_message(self, *args: Any) -> None:
            pass

    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


@contextmanager
def llama_server(llama: Path, gguf: Path, model: str, cpus: list[int] | None, threads: int):
    """CPU-only server on a free port, optionally pinned; yields `(url, process)`.
    For an ONNX model, `gguf` is the `.onnx` file and `serve` is started."""
    import httpx
    import psutil

    port = _free_port()
    command = [str(llama), "-m", str(gguf), "--embeddings", "--pooling", MODELS[model]["pooling"]]
    command += ["-c", "2048", "-b", "2048", "-ub", "2048", "-np", "1", "-t", str(threads)]
    command += ["-tb", str(threads), "-ngl", "0", "--device", "none", "--load-mode", "none"]
    command += ["--cache-ram", "0", "--host", "127.0.0.1", "--port", str(port)]
    if MODELS[model].get("engine") == "onnx":
        command = [sys.executable, "-m", "scripts.embeddings_bench", "serve"]
        command += ["--onnx", str(gguf), "--port", str(port), "--threads", str(threads)]
        command += ["--cpus", ",".join(map(str, cpus or []))]
    env = {**os.environ, "CUDA_VISIBLE_DEVICES": "-1"}
    process = subprocess.Popen(
        command, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    try:
        handle = psutil.Process(process.pid)
        if cpus and MODELS[model].get("engine") != "onnx":
            handle.cpu_affinity(cpus)
        url = f"http://127.0.0.1:{port}"
        deadline = time.monotonic() + 120
        while True:
            try:
                health = httpx.get(f"{url}/health", timeout=1)
                if health.status_code == 200:
                    # A venv `python.exe` is a launcher: measure the real process.
                    handle = psutil.Process(health.json().get("pid", process.pid))
                    break
            except httpx.HTTPError:
                pass
            if process.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("llama-server did not start")
            time.sleep(0.2)
        yield url, handle
    finally:
        if handle.pid != process.pid and handle.is_running():
            handle.terminate()
        process.terminate()
        process.wait(timeout=30)


def peak_mib(process: Any) -> dict[str, int]:
    info = process.memory_info()
    peak = getattr(info, "peak_wset", info.rss)
    private = getattr(info, "private", info.rss)
    values = {"peak_mib": peak, "rss_mib": info.rss, "private_mib": private}
    return {name: round(value / 2**20) for name, value in values.items()}


class Embedder:
    """Cached, normalized embeddings of one server."""

    def __init__(self, url: str, model: str) -> None:
        import httpx

        self.client = httpx.Client(base_url=url, timeout=300)
        self.spec = MODELS[model]
        self.cache: dict[str, list[float]] = {}

    def __call__(self, text: str, kind: str = "doc") -> list[float]:
        full = self.spec[kind] + text[:EMBED_MAX_CHARS]
        if full not in self.cache:
            response = self.client.post("/v1/embeddings", json={"input": full})
            response.raise_for_status()
            vector = response.json()["data"][0]["embedding"]
            norm = math.sqrt(math.sumprod(vector, vector)) or 1.0
            self.cache[full] = [x / norm for x in vector]
        return self.cache[full]


# --- quality ----------------------------------------------------------------


class Ranking:
    """Replaces the search part of `prepare_project_context` while installed.

    `recording` runs the current search and keeps, per section, every candidate
    it scored; the next calls answer from the fusion of those candidates."""

    def __init__(self, embed: Embedder) -> None:
        self.embed = embed
        self.variant, self.tau, self.delta = "lexical", 0.0, 1.0
        self.recording = True
        self.objective = ""
        self.pools: dict[tuple[str, Any], dict[tuple[str, str], tuple[Any, ...]]] = {}
        self.chosen: dict[tuple[str, Any], dict[tuple[str, str], float]] = {}

    def similarity(self, text: str) -> float:
        return math.sumprod(self.embed(self.objective, "query"), self.embed(text))

    def _value(self, group: tuple[str, Any], key: tuple[str, str]) -> float:
        if group not in self.chosen:
            pool = self.pools.get(group, {})
            sims = {k: self.similarity(f"{k[0]}\n{k[1]}") for k in pool}
            fused = select(_lexical_order(group, pool), sims, self.tau, self.delta, self.variant)
            top = max(fused.values(), default=1.0)
            # 3..6: above every current bar, on the scale the recency decay expects.
            self.chosen[group] = {k: 3 + 3 * v / top for k, v in fused.items()}
        return self.chosen[group].get(key, 0.0)

    @contextmanager
    def installed(self):
        from studio_api.services import project_context as pc
        from studio_api.services import vault

        saved = {
            name: getattr(pc, name)
            for name in ("score", "_decision_score", "query_terms", "_rank_notes")
        }

        def group_of(frame: Any) -> tuple[str, Any]:
            return frame.f_code.co_name, frame.f_locals.get("kind")

        def query_terms(objective: str) -> list[str]:
            self.objective = objective
            return saved["query_terms"](objective)

        def score(terms: list[str], title: str, body: str = "") -> tuple[Any, list[str]]:
            value, matched = saved["score"](terms, title, body)
            group = group_of(sys._getframe(1))
            # Not a selector: `matched_terms` of a note, left as they are.
            if self.variant == "lexical" or group[0] in ("_note_item", "_rank_notes"):
                return value, matched
            if self.recording:
                self.pools.setdefault(group, {})[title, body] = (value,)
                return value, matched
            fused = self._value(group, (title, body))
            return fused, (matched or ["sens"]) if fused else []

        def decision_score(
            terms: list[str], weights: Any, title: str, body: str
        ) -> tuple[float, list[str], int]:
            value, matched, in_title = saved["_decision_score"](terms, weights, title, body)
            group = ("_rank_decisions", None)
            if self.variant == "lexical":
                return value, matched, in_title
            if self.recording:
                self.pools.setdefault(group, {})[title, body] = (value, len(matched), in_title)
                return value, matched, in_title
            fused = self._value(group, (title, body))
            return (fused, matched or ["sens"], 1) if fused else (0.0, [], 0)

        async def rank_notes(
            session: Any,
            principal: Any,
            project_id: Any,
            task_id: Any,
            paths: list[str],
            terms: list[str],
            slugs: Any,
        ) -> tuple[list[Any], list[Any], int, bool]:
            cited, hits, total, unavailable = await saved["_rank_notes"](
                session, principal, project_id, task_id, paths, terms, slugs
            )
            if self.variant == "lexical" or self.recording or unavailable:
                return cited, hits, total, unavailable
            return (
                cited,
                await self._notes(session, principal, project_id, cited, hits, vault),
                total,
                unavailable,
            )

        patched = {
            "score": score,
            "_decision_score": decision_score,
            "query_terms": query_terms,
            "_rank_notes": rank_notes,
        }
        for name, value in patched.items():
            setattr(pc, name, value)
        try:
            yield self
        finally:
            for name, value in saved.items():
                setattr(pc, name, value)

    async def _notes(
        self,
        session: Any,
        principal: Any,
        project_id: Any,
        cited: list[Any],
        hits: list[Any],
        vault: Any,
    ) -> list[Any]:
        """Anchored and linked notes first, as today; then the fused search over
        every note readable from the project."""
        from sqlalchemy import select as sql_select
        from studio_api.db.models.vault import VaultNoteModel
        from studio_api.services import project_context as pc
        from studio_contracts.vault import VaultSearchHit, VaultSearchReason

        statuses = pc._VAULT_STATUSES
        filters = vault._search_filters(principal, None, project_id, [], statuses, False)
        slugs = (await session.execute(sql_select(VaultNoteModel.slug).where(*filters))).scalars()
        notes = await vault.notes_by_slug(session, principal, project_id, list(slugs), statuses)
        every = [
            VaultSearchHit(note=note, reason=VaultSearchReason.LEXICAL, rank=0)
            for note in notes.values()
        ]
        mirrored = await pc._decision_mirrors(session, principal, every)
        structural = [hit for hit in hits if hit.reason is not VaultSearchReason.LEXICAL]
        taken = {hit.note.id for hit in [*cited, *structural]}
        found = {
            hit.note.slug: hit
            for hit in every
            if hit.note.id not in taken and hit.note.readable_id not in mirrored
        }
        lexical = [h.note.slug for h in hits if h.note.slug in found and h not in structural]
        sims = {
            slug: self.similarity(f"{hit.note.title}\n{hit.note.summary}")
            for slug, hit in found.items()
        }
        fused = select(lexical, sims, self.tau, self.delta, self.variant)
        return structural + [found[slug] for slug in sorted(fused, key=lambda s: -fused[s])]


def _lexical_order(
    group: tuple[str, Any], pool: dict[tuple[str, str], tuple[Any, ...]]
) -> list[tuple[str, str]]:
    """The candidates the current search would keep, best first (its own bars)."""
    name, kind = group
    if name == "_rank_decisions":
        passing = {
            k: v for k, (v, count, in_title) in pool.items() if v > 0 and (in_title or count >= 2)
        }
        bar = 0.25 * max(passing.values(), default=0.0)
        passing = {k: v for k, v in passing.items() if v >= bar}
    else:
        if name == "_rank_library":
            minimum = 1 if str(getattr(kind, "value", kind)) == "rule" else 2
        else:
            minimum = 3 if name in ("_select_related_tasks", "_select_ai_work") else 1
        passing = {k: entry[0] for k, entry in pool.items() if entry[0] >= minimum}
    return sorted(passing, key=lambda k: -passing[k])


async def evaluate_dataset(
    data: dict[str, Any],
    database_url: str,
    ranking: Ranking,
    configs: list[tuple[str, float, float]],
) -> dict[tuple[str, float, float], dict[str, Any]]:
    """Seed the dataset once, replay it under each `(variant, τ, δ)`, roll back."""
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
    from studio_api.services import entitlements
    from studio_api.services.project_context import prepare_project_context

    from scripts import context_harness_eval as harness

    bench = data["bench"]
    engine = create_async_engine(harness.local_database_url(database_url))
    try:
        async with engine.connect() as connection:
            transaction = await connection.begin()
            try:
                async with AsyncSession(
                    bind=connection,
                    expire_on_commit=False,
                    join_transaction_mode="create_savepoint",
                ) as session:
                    entitlements.reset_request_windows()
                    principal, seeded, keys = await harness._seed_bench(session, bench)

                    async def run(s: dict[str, Any]) -> Any:
                        entitlements.reset_request_windows()
                        return await prepare_project_context(
                            session,
                            principal,
                            seeded["projects"][s["project"]].id,
                            s["objective"],
                            task_id=seeded["tasks"][s["task"]] if s["task"] else None,
                            files=s["files"] or None,
                            **bench["selection"],
                        )

                    out: dict[tuple[str, float, float], list[dict[str, Any]]] = {}
                    for s in bench["scenarios"]:
                        ranking.pools = {}
                        ranking.variant, ranking.recording = "record", True
                        await run(s)
                        for config in configs:
                            ranking.variant, ranking.tau, ranking.delta = config
                            ranking.recording, ranking.chosen = False, {}
                            context = await run(s)
                            returned, chars = harness._bench_sections(context, keys)
                            out.setdefault(config, []).append(
                                {
                                    "id": s["id"],
                                    **harness.score_bench(s, returned, chars),
                                    "response_chars": len(context.model_dump_json()),
                                    "budget_chars": context.limits.chars_used,
                                }
                            )
                    return {c: harness.build_bench_metrics(r) for c, r in out.items()}
            finally:
                await transaction.rollback()
    finally:
        await engine.dispose()


def _tune(
    runs: dict[str, dict[Any, Any]], variant: str, weight: int = 2
) -> tuple[str, float, float]:
    """Best `(τ, δ)` on the tuning sets: no forbidden item more than today, no
    set losing a correct item, then the most `weight * correct - returned`
    (2: `correct - surplus`, as S7; 4: a correct item is worth 3 useless ones)."""

    def key(config: tuple[str, float, float]) -> tuple[int, int, int]:
        lost = forbidden = balance = 0
        for name in TUNING:
            now = runs[name][config]["global"]
            base = runs[name]["lexical", 0.0, 1.0]["global"]
            lost += max(0, base["tp"] - now["tp"])
            forbidden += max(0, now["forbidden_returned"] - base["forbidden_returned"])
            balance += weight * now["tp"] - now["returned"]
        return -forbidden, -lost, balance

    grid = [c for c in runs[TUNING[0]] if c[0] == variant]
    return max(grid, key=key)


def quality(args: argparse.Namespace) -> dict[str, Any]:
    """Without `--setting`, tune on the tuning sets, then read the other sets once.
    `--tune-only` stops before them; `--setting` replays a frozen `(τ, δ)`."""
    from scripts import context_harness_eval as harness

    spec = MODELS[args.model]
    lexical = ("lexical", 0.0, 1.0)
    variants = spec.get("variants", ("dense", "hybrid"))
    taus, deltas = spec.get("taus", TAUS), spec.get("deltas", DELTAS)
    weight = spec.get("weight", 2)
    frozen = [("hybrid", *args.setting)] if args.setting else []
    grid = [lexical] + (frozen or [(v, t, d) for v in variants for t in taus for d in deltas])
    names = list(TUNING)
    if not args.tune_only:
        names.append(DATASETS[2])
        if args.model == "e5-small":
            names.append(CONTROL)
    with llama_server(args.llama, args.onnx or args.gguf, args.model, None, 4) as (url, _):
        ranking = Ranking(Embedder(url, args.model))
        datasets = {
            name: harness.load_dataset(args.root / f"tests/eval/{name}.json") for name in names
        }

        def evaluate(name: str, configs: list[tuple[str, float, float]]) -> Any:
            return asyncio.run(
                evaluate_dataset(datasets[name], args.database_url, ranking, configs)
            )

        with ranking.installed():
            runs = {name: evaluate(name, grid) for name in TUNING}
            chosen = [lexical] + (frozen or [_tune(runs, v, weight) for v in variants])
            for name in names[len(TUNING) :]:
                runs[name] = evaluate(name, chosen)
    report: dict[str, Any] = {"model": args.model, "variants": {}}
    for config in chosen:
        sets: dict[str, Any] = {}
        wins = losses = 0
        for name in names:
            metrics = runs[name][config]
            total = metrics["global"]
            sets[name] = {k: total[k] for k in ("tp", "returned", "expected", "forbidden_returned")}
            pairs = [
                (now["total"]["tp"], base["total"]["tp"])
                for now, base in zip(
                    metrics["scenarios"], runs[name][lexical]["scenarios"], strict=True
                )
            ]
            won = sum(now > base for now, base in pairs)
            lost = sum(now < base for now, base in pairs)
            sets[name].update(wins=won, losses=lost)
            wins += won
            losses += lost
        report["variants"][config[0]] = {
            "tau": config[1],
            "delta": config[2],
            "sets": sets,
            "wins": wins,
            "losses": losses,
            "p": round(sign_test(wins, losses), 4),
        }
    return report


# --- synthetic corpus and costs ---------------------------------------------

_WORDS = (
    "serveur client projet tâche décision règle note synchronisation file attente hors ligne"
    " reprise transfert fichier jeton accès rôle base migration sauvegarde restauration"
    " tableau bord bouton modale couleur contraste clavier écran joueur niveau scène sprite"
    " son musique export build version branche revue test couverture latence mémoire cache"
    " index recherche contexte budget limite erreur journal alerte quota stockage envoi"
    " réception conflit verrou réservation agent session machine horloge événement ordre"
).split()


def synthetic(count: int, seed: int, low: int = 150, high: int = 1200) -> list[str]:
    """Deterministic French-like texts, never taken from a real project."""
    rng = random.Random(seed)
    texts = []
    for _ in range(count):
        size = int(rng.triangular(low, high, low + (high - low) / 3))
        words: list[str] = []
        while sum(map(len, words)) + len(words) < size:
            words.append(rng.choice(_WORDS))
        texts.append(" ".join(words).capitalize() + ".")
    return texts


def queries(count: int = 200) -> list[str]:
    """Four short requests for one long task brief."""
    short = synthetic(count, 7, 40, 200)
    long = synthetic(count // 5 + 1, 8, 400, 900)
    return [long[i // 5] if i % 5 == 0 else text for i, text in enumerate(short)]


def unit_vectors(count: int, dim: int, seed: int) -> list[list[float]]:
    rng = random.Random(seed)
    vectors = []
    for _ in range(count):
        v = [rng.gauss(0, 1) for _ in range(dim)]
        norm = math.sqrt(math.sumprod(v, v))
        vectors.append([x / norm for x in v])
    return vectors


def _literal(vector: list[float]) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in vector) + "]"


def _stats(values: list[float]) -> dict[str, float]:
    return {
        "n": len(values),
        "p50_ms": round(percentile(values, 50), 1),
        "p95_ms": round(percentile(values, 95), 1),
    }


def index(args: argparse.Namespace) -> dict[str, Any]:
    """One item at a time (what an added item costs), for `--seconds` at most."""
    import psutil

    texts = synthetic(2000, 1)
    background = psutil.cpu_percent(interval=3)
    model = args.onnx or args.gguf
    with llama_server(args.llama, model, args.model, args.cpus, len(args.cpus)) as (url, proc):
        embed = Embedder(url, args.model)
        embed("échauffement")
        times: list[float] = []
        start = time.perf_counter()
        for text in texts:
            before = time.perf_counter()
            dim = len(embed(text))
            times.append((time.perf_counter() - before) * 1000)
            if time.perf_counter() - start > args.seconds:
                break
        mean = (time.perf_counter() - start) / len(times)
        memory = peak_mib(proc)
    return {
        "model": args.model,
        "cpus": args.cpus,
        "background_cpu_percent": background,
        "dim": dim,
        "item": _stats(times),
        "minutes_3000": round(mean * 3000 / 60, 1),
        "minutes_20000": round(mean * 20000 / 60, 1),
        **memory,
    }


async def _fill(database_url: str, count: int, dim: int) -> str:
    """A throwaway table of random unit vectors; returns its name."""
    import asyncpg

    from scripts import context_harness_eval as harness

    url = harness.local_database_url(database_url).replace("+asyncpg", "")
    table = f"s7_items_{count}_{dim}"
    connection = await asyncpg.connect(url)
    try:
        await connection.execute("CREATE EXTENSION IF NOT EXISTS vector")
        if await connection.fetchval("SELECT to_regclass($1) IS NULL", table):
            await connection.execute(f"CREATE TABLE {table} (id int, v vector({dim}))")
            rows = [(i, _literal(v)) for i, v in enumerate(unit_vectors(count, dim, count))]
            await connection.executemany(f"INSERT INTO {table} VALUES ($1, $2::text::vector)", rows)
            await connection.execute(f"VACUUM ANALYZE {table}")
    finally:
        await connection.close()
    return table


def _nearest(table: str) -> str:
    return f"SELECT id FROM {table} ORDER BY v <=> $1::text::vector LIMIT 20"


async def _load(args: argparse.Namespace, url: str, dim: int) -> dict[str, Any]:
    import asyncpg
    import httpx

    from scripts import context_harness_eval as harness

    table = await _fill(args.database_url, args.corpus, dim)
    database = harness.local_database_url(args.database_url).replace("+asyncpg", "")
    pool = await asyncpg.create_pool(database, min_size=args.users, max_size=args.users)
    texts = queries()
    spec = MODELS[args.model]
    embed_ms: list[float] = []
    search_ms: list[float] = []
    total_ms: list[float] = []
    deadline = time.monotonic() + args.seconds

    async def user(number: int, client: Any) -> None:
        turn = number
        while time.monotonic() < deadline:
            start = time.perf_counter()
            response = await client.post(
                "/v1/embeddings", json={"input": spec["query"] + texts[turn % len(texts)]}
            )
            response.raise_for_status()
            vector = response.json()["data"][0]["embedding"]
            middle = time.perf_counter()
            await pool.fetch(_nearest(table), _literal(vector))
            end = time.perf_counter()
            embed_ms.append((middle - start) * 1000)
            search_ms.append((end - middle) * 1000)
            total_ms.append((end - start) * 1000)
            turn += args.users
            await asyncio.sleep(args.think)

    try:
        async with httpx.AsyncClient(base_url=url, timeout=300) as client:
            await asyncio.gather(*(user(n, client) for n in range(args.users)))
    finally:
        await pool.close()
    return {"embed": _stats(embed_ms), "search": _stats(search_ms), "total": _stats(total_ms)}


def load(args: argparse.Namespace) -> dict[str, Any]:
    import psutil

    # The load generator stays off the cores of the server under test.
    others = [c for c in range(psutil.cpu_count() or 1) if c > max(args.cpus) + 1]
    psutil.Process().cpu_affinity(others)
    background = psutil.cpu_percent(interval=3)
    model = args.onnx or args.gguf
    with llama_server(args.llama, model, args.model, args.cpus, len(args.cpus)) as (url, proc):
        dim = len(Embedder(url, args.model)("échauffement"))
        result = asyncio.run(_load(args, url, dim))
        memory = peak_mib(proc)
    return {
        "model": args.model,
        "cpus": args.cpus,
        "background_cpu_percent": background,
        "corpus": args.corpus,
        "users": args.users,
        **result,
        **memory,
    }


def search(args: argparse.Namespace) -> dict[str, Any]:
    """Comparison alone, one caller: PostgreSQL, or vectors held in memory."""
    import psutil

    psutil.Process().cpu_affinity(args.cpus)
    stored = unit_vectors(args.corpus, args.dim, args.corpus)
    asked = unit_vectors(30, args.dim, 3)
    result: dict[str, Any] = {"corpus": args.corpus, "dim": args.dim, "cpus": args.cpus}

    def timed(one: Any) -> dict[str, float]:
        times = []
        for q in asked:
            start = time.perf_counter()
            one(q)
            times.append((time.perf_counter() - start) * 1000)
        return _stats(times)

    if args.memory == "numpy":
        import numpy

        matrix = numpy.array(stored, dtype=numpy.float32)
        result["numpy_mib"] = round(matrix.nbytes / 2**20, 1)
        result["numpy"] = timed(
            lambda q: numpy.argsort(matrix @ numpy.array(q, dtype=numpy.float32))[-20:]
        )
        return result
    result["python"] = timed(
        lambda q: sorted(range(len(stored)), key=lambda i: -math.sumprod(q, stored[i]))[:20]
    )

    async def postgres() -> dict[str, Any]:
        import asyncpg

        from scripts import context_harness_eval as harness

        table = await _fill(args.database_url, args.corpus, args.dim)
        url = harness.local_database_url(args.database_url).replace("+asyncpg", "")
        connection = await asyncpg.connect(url)
        try:
            times = []
            for q in asked:
                start = time.perf_counter()
                await connection.fetch(_nearest(table), _literal(q))
                times.append((time.perf_counter() - start) * 1000)
            size = await connection.fetchval("SELECT pg_total_relation_size($1::regclass)", table)
            return {"pgvector": _stats(times), "table_mib": round(size / 2**20, 1)}
        finally:
            await connection.close()

    result.update(asyncio.run(postgres()))
    return result


def _setting(value: str) -> tuple[float, float]:
    tau, delta = value.split(",")
    return float(tau), float(delta)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("command", choices=("quality", "index", "load", "search", "serve"))
    ap.add_argument("--llama", type=Path, help="exécutable llama-server")
    ap.add_argument("--gguf", type=Path, help="modèle d'embeddings GGUF")
    ap.add_argument("--onnx", type=Path, help="modèle ONNX, tokenizer.json à côté")
    ap.add_argument("--port", type=int, help="serve : port local")
    ap.add_argument("--threads", type=int, default=1, help="serve : fils d'onnxruntime")
    ap.add_argument("--tune-only", action="store_true", help="quality : jeux de réglage seuls")
    ap.add_argument("--setting", type=_setting, help="quality : τ,δ figés")
    ap.add_argument("--model", choices=sorted(MODELS), help="réglages de ce modèle")
    ap.add_argument("--root", type=Path, default=Path("."))
    ap.add_argument("--database-url", default=os.environ.get("S7_DATABASE_URL"))
    ap.add_argument("--cpus", type=lambda v: [int(c) for c in v.split(",") if c], default=[0])
    ap.add_argument("--corpus", type=int, default=3000)
    ap.add_argument("--dim", type=int, default=1024)
    ap.add_argument("--users", type=int, default=5)
    ap.add_argument("--think", type=float, default=1.0)
    ap.add_argument("--seconds", type=float, default=60.0)
    ap.add_argument("--memory", choices=("python", "numpy"), default="python")
    args = ap.parse_args(argv)
    if args.command == "serve":
        if not (args.onnx and args.port):
            ap.error("--onnx et --port sont requis")
        serve(args)
        return 0
    if args.command != "search":
        onnx = MODELS.get(args.model or "", {}).get("engine") == "onnx"
        if not (args.model and (args.onnx if onnx else args.llama and args.gguf)):
            ap.error("--model avec --onnx, ou avec --llama et --gguf")
    needs_database = args.command in ("quality", "load") or (
        args.command == "search" and args.memory == "python"
    )
    if needs_database and not args.database_url:
        ap.error("--database-url (ou S7_DATABASE_URL) : base locale jetable")
    run = {"quality": quality, "index": index, "load": load, "search": search}[args.command]
    print(json.dumps(run(args), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
