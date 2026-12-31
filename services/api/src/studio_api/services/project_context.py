"""Bounded, deterministic project context for an agent's first call (DEC-0080).

A read-only *selection* over shared state the existing services already
expose — never a second source of truth. Every row is obtained through the
same service function the normal surfaces use (`projects`, `tasks`,
`decisions`, `library`, `ai_work`, `claims`, `vault`), so visibility,
shadowing and scope rules are those services' rules, not re-implemented
here. No SQL of its own, no write, no LLM, no embedding.

Wire models and budget constants live in `studio_contracts.project_context`
(P2 canonical contract) and are re-exported here unchanged, so the MCP
payload stays compatible.

Relevance is only what Studi'OS can establish and explain:

* foundational decisions — always, whatever the objective, before anything else;
* explicit references — the decisions and notes the objective or the requested task
  names by id or slug, never left out (`citations`);
* structural links — the requested task, decisions and recent AI work
  attached to it, claims on it or overlapping the given `files`,
  project-scope Library definitions, vault notes anchored to the task or to
  a declared path and the notes one link away from them;
* lexical overlap — exact token match between the objective and an item's
  title/body (stop words and short tokens dropped, no stemming); for decisions
  each term counts for its rarity in the vault, so a term every decision shares
  stops being evidence (P07).

A lexical match must also reach `CONTEXT_MIN_SCORE` (related tasks, AI work) or its
section's own bar (rules, skills, decisions, notes), and AI work fades with age
(P03-notes-seuil): nothing rather than noise.
Structural links never pay that bar.

Every item selected by one of the last two says which (`why`).
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata
import uuid
from collections.abc import Mapping, Sequence
from itertools import takewhile
from pathlib import PurePosixPath
from typing import Any, Literal

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from studio_contracts.library import (
    LibraryKind,
    LibraryResolution,
    applies_to_match,
    parse_rule_content,
    parse_skill_content,
)
from studio_contracts.project_context import (
    AIWORK_BUDGET_SHARE,
    AIWORK_LIST_CAP,
    DECISIONS_BUDGET_SHARE,
    DEFAULT_LIMIT,
    DEFAULT_MAX_CHARS,
    FOUNDATIONAL_BUDGET_SHARE,
    FOUNDATIONAL_TITLE_CAP,
    ITEM_TEXT_CAP,
    LIBRARY_BUDGET_SHARE,
    LIBRARY_SCAN_CAP,
    MAX_FILES,
    MAX_KNOWN_IDS,
    MAX_LIMIT,
    MAX_MATCHED_TERMS_SHOWN,
    MAX_MAX_CHARS,
    MAX_PATH_CHARS,
    MAX_QUERY_TERMS,
    MAX_SOURCE_REFERENCES,
    MIN_MAX_CHARS,
    MIN_TERM_LENGTH,
    MIN_TEXT_CHARS,
    NOTE_SUMMARY_CAP,
    NOTES_BUDGET_SHARE,
    OBJECTIVE_MAX_CHARS,
    PROJECT_DESCRIPTION_CAP,
    ROADMAP_BUDGET_SHARE,
    TASK_LINKS_BUDGET_SHARE,
    TASK_LINKS_CAP,
    ActiveWork,
    AIWorkItem,
    ClaimItem,
    ContextLimits,
    DecisionItem,
    FoundationalItem,
    LibraryItem,
    NoteItem,
    PreparedContext,
    ProjectRef,
    TaskItem,
    TaskLinkItem,
    Trust,
)
from studio_contracts.roadmaps import TaskBrief
from studio_contracts.task_links import TaskLinkKind
from studio_contracts.vault import (
    VAULT_SEARCH_LIMIT_MAX,
    VAULT_SEARCH_SNIPPET_MAX,
    VaultNoteStatus,
    VaultNoteType,
    VaultSearchHit,
    VaultSearchReason,
)

from studio_api.db.models.ai_work import AIWorkLogModel
from studio_api.db.models.claim import ResourceClaimModel
from studio_api.db.models.decision import DecisionModel
from studio_api.db.models.task import TaskModel
from studio_api.services import ai_work as ai_work_service
from studio_api.services import claims as claims_service
from studio_api.services import decisions as decisions_service
from studio_api.services import library as library_service
from studio_api.services import projects as projects_service
from studio_api.services import task_links as task_links_service
from studio_api.services import tasks as tasks_service
from studio_api.services import vault as vault_service
from studio_api.services.authz import Principal, studio_clause
from studio_api.services.context_why import Reason, Why
from studio_api.services.project_context_roadmap import (
    RoadmapItem,
    RoadmapOverview,
    RoadmapSelection,
    TaskLocation,
    select_roadmap,
)

__all__ = [
    # Canonical contract re-exports (live in studio_contracts.project_context).
    "AIWORK_BUDGET_SHARE",
    "AIWORK_LIST_CAP",
    "DEFAULT_LIMIT",
    "DEFAULT_MAX_CHARS",
    "ITEM_TEXT_CAP",
    "LIBRARY_BUDGET_SHARE",
    "LIBRARY_SCAN_CAP",
    "MAX_FILES",
    "MAX_KNOWN_IDS",
    "MAX_LIMIT",
    "MAX_MATCHED_TERMS_SHOWN",
    "MAX_MAX_CHARS",
    "MAX_PATH_CHARS",
    "MAX_QUERY_TERMS",
    "MAX_SOURCE_REFERENCES",
    "MIN_MAX_CHARS",
    "MIN_TERM_LENGTH",
    "MIN_TEXT_CHARS",
    "NOTES_BUDGET_SHARE",
    "NOTE_SUMMARY_CAP",
    "OBJECTIVE_MAX_CHARS",
    "PROJECT_DESCRIPTION_CAP",
    "ROADMAP_BUDGET_SHARE",
    "ActiveWork",
    "AIWorkItem",
    "ClaimItem",
    "ContextLimits",
    "DecisionItem",
    "FoundationalItem",
    "LibraryItem",
    "NoteItem",
    "PreparedContext",
    "ProjectRef",
    "RoadmapItem",
    "RoadmapOverview",
    "TaskItem",
    "TaskLocation",
    # Selection entry points.
    "prepare_project_context",
    "query_terms",
    "score",
    "source_references",
    "task_files",
    "task_references",
    "task_text",
    "tokens",
]

_TOKEN_RE = re.compile(r"[^\W_]+")
_SOURCE_RE = re.compile(r"^\s*(?:[-*]\s*)?sources?\s*:\s*(.+?)\s*$", re.IGNORECASE)
_DECISION_ID_RE = re.compile(r"\bDEC-\d{4,}\b", re.IGNORECASE)
# The lookbehind keeps it linear: one try per run, not one per character.
_SLUG_RE = re.compile(r"(?<![a-z0-9])[a-z0-9]+(?:[-_/][a-z0-9]+)+")
_STOPWORDS = frozenset(
    (
        # English
        "the and for with from that this into onto about over under than then "
        "when where what which while will would should could can may must not "
        "are was were been being has have had our your their its any all "
        "each other some such only also use using used new add fix "
        # French
        "les des une aux pour par sur dans avec sans sous entre vers chez "
        "que qui quoi dont est sont etre avoir fait faire mais donc car "
        "ces cet cette son ses leur leurs mon mes ton tes nos vos notre votre "
        "plus tout tous toute toutes aussi comme lors puis ainsi "
        "aux du de la le un en et ou ne pas non tres ete deja apres avant"
    ).split()
)


def _invalid(message: str) -> HTTPException:
    return HTTPException(
        status.HTTP_400_BAD_REQUEST, detail={"error_code": "invalid_argument", "message": message}
    )


def _not_found(message: str) -> HTTPException:
    return HTTPException(
        status.HTTP_404_NOT_FOUND, detail={"error_code": "not_found", "message": message}
    )


def tokens(text: str) -> list[str]:
    """Lowercased alphanumeric tokens in order of appearance (`_`, `.`, `-`
    and every other separator split)."""
    return _TOKEN_RE.findall(text.lower())


def _fold(token: str) -> str:
    """`token` without its accents (« être » → « etre »)."""
    return "".join(c for c in unicodedata.normalize("NFKD", token) if not unicodedata.combining(c))


def stem(token: str) -> str:
    """Matching form of a token (P03-termes): accents folded, then one plural
    `s` and one final `e` dropped while at least 4 characters remain, so
    « roadmaps »/« roadmap », « décisions »/« decision » and « contexte »/
    « context » meet. Applied to both sides of every comparison; the terms a
    response shows keep their surface form.
    shortcut: suffix stripping, no dictionary — improve with a real stemmer if
    the harness shows false merges."""
    folded = _fold(token)
    if len(folded) > 4 and folded.endswith("s") and not folded.endswith("ss"):
        folded = folded[:-1]
    if len(folded) > 4 and folded.endswith("e"):
        folded = folded[:-1]
    return folded


def stems(text: str) -> set[str]:
    return {stem(token) for token in tokens(text)}


def query_terms(objective: str) -> list[str]:
    """Distinct objective terms in order of first appearance: at least
    `MIN_TERM_LENGTH` characters, not purely numeric, not a stop word (compared
    without accents, so « être »/« très » are dropped too), one per
    `stem` (the first variant wins), capped at `MAX_QUERY_TERMS`."""
    seen: dict[str, str] = {}
    for token in tokens(objective):
        if len(token) < MIN_TERM_LENGTH or token.isdigit() or _fold(token) in _STOPWORDS:
            continue
        seen.setdefault(stem(token), token)
        if len(seen) == MAX_QUERY_TERMS:
            break
    return list(seen.values())


def score(terms: list[str], title: str, body: str = "") -> tuple[int, list[str]]:
    """A term found in the title is worth 3, in the body 1 (never both),
    compared by `stem`. Returns `(score, matched terms in query order)`."""
    title_stems = stems(title)
    body_stems = stems(body)
    total = 0
    matched: list[str] = []
    for term in terms:
        key = stem(term)
        if key in title_stems:
            total += 3
            matched.append(term)
        elif key in body_stems:
            total += 1
            matched.append(term)
    return total, matched


# Share of what is left when a task is picked that its structured fields may take:
# 20 criteria of 500 characters would otherwise drain the description and the rest.
TASK_BRIEF_BUDGET_SHARE = 0.4
# Minimum `score` of a purely lexical related task or AI work entry
# (P03-notes-seuil): one term in the title, or three distinct terms elsewhere.
# Below it the item is noise and is not returned.
CONTEXT_MIN_SCORE = 3
# Same bar as the decisions for a skill: one term in the title, or two distinct
# terms elsewhere. A rule needs a single term: it is an obligation, so a missing one
# costs more than one read for nothing.
SKILL_MIN_SCORE = 2
RULE_MIN_SCORE = 1
# Names looked up per kind, each a query parameter (PostgreSQL takes 32 767).
# shortcut: a reference named after that many others is not seen; look the names up
# in batches if a task ever holds that many.
MAX_CITATION_CANDIDATES = 2_000
# Distinct objective terms a purely lexical vault note must carry in its title
# or summary. Stricter than for decisions, where one title term is enough: among
# notes, one shared word (« dashboard », « budget ») is noise. An objective with
# fewer terms than this asks for all of them.
NOTES_MIN_MATCHED_TERMS = 2
# Age at which the lexical score of an AI work entry is halved; it must keep
# half of `CONTEXT_MIN_SCORE`, so an entry just at the bar lasts one half-life.
# Ages are counted from the project's newest entry, not from the clock: same
# state, same answer.
AIWORK_HALF_LIFE_DAYS = 30


def focused_terms(terms: list[str], documents: Sequence[str]) -> list[str]:
    """Drop the terms found in a strict majority of `documents` — generic for
    that corpus (« studio », « library ») — as long as one term is
    discriminating (in at most a fifth of them). Five documents at least."""
    if len(documents) < 5:
        return terms
    counts = {term: 0 for term in terms}
    for document in documents:
        present = stems(document)
        for term in terms:
            counts[term] += stem(term) in present
    if not any(0 < count <= len(documents) * 0.2 for count in counts.values()):
        return terms
    return [term for term in terms if counts[term] * 2 <= len(documents)]


def source_references(description: str | None) -> list[str]:
    if not description:
        return []
    references: list[str] = []
    for line in description.splitlines():
        match = _SOURCE_RE.match(line)
        if match is None:
            continue
        for part in re.split(r"[;,]", match.group(1)):
            value = part.strip().strip("\"'`").strip()
            if value and len(value) <= MAX_PATH_CHARS and value not in references:
                references.append(value)
            if len(references) == MAX_SOURCE_REFERENCES:
                break
        if len(references) == MAX_SOURCE_REFERENCES:
            break
    return references


def task_references(task: TaskModel) -> list[str]:
    """The task's own references, then those named in its description."""
    named = [*(task.source_references or []), *source_references(task.description)]
    return list(dict.fromkeys(named))[:MAX_SOURCE_REFERENCES]


async def task_files(session: AsyncSession, principal: Principal, task: TaskModel) -> list[str]:
    """Files a task points at, used when the caller names none: its files
    and source references, then what its latest AI work with changed files touched.
    Deduplicated and cut to the `files` bounds."""
    works = await ai_work_service.list_ai_work(
        session, principal, project_id=task.project_id, task_id=task.id
    )
    latest = max(
        (work for work in works if work.changed_files),
        key=lambda work: (work.started_at, str(work.id)),
        default=None,
    )
    paths = [*(task.files or []), *task_references(task)]
    if latest is not None:
        paths += latest.changed_files
    usable = [path.strip() for path in paths if 0 < len(path.strip()) <= MAX_PATH_CHARS]
    return list(dict.fromkeys(usable))[:MAX_FILES]


def citations(objective: str, task: TaskModel | None) -> tuple[list[str], list[str]]:
    """`(decision ids, possible note slugs)` named by the objective or the task, its
    source references first. A slug is only a candidate until a note carries it: in
    running text it must hold a separator, else every word would be one."""
    references = task_references(task) if task else []
    texts = [*references, objective]
    if task is not None:
        texts += [task.title, task_text(task), *(task.acceptance_criteria or [])]
    text = "\n".join(texts)
    decisions = [match.upper() for match in _DECISION_ID_RE.findall(text)]
    slugs = [reference.removesuffix(".md") for reference in references]
    slugs += _SLUG_RE.findall(text)
    return (
        list(dict.fromkeys(decisions))[:MAX_CITATION_CANDIDATES],
        list(dict.fromkeys(slugs))[:MAX_CITATION_CANDIDATES],
    )


def task_text(task: TaskModel) -> str:
    return "\n".join(part for part in (task.objective, task.description) if part)


def _task_objective(task: TaskModel) -> str:
    """Title, then the file names of the source references and files, then the
    objective and description. The names come early so the term caps cannot drop them; the
    directories stay out so generic segments do not crowd the terms."""
    names = dict.fromkeys(
        PurePosixPath(reference.replace("\\", "/")).stem
        for reference in [*task_references(task), *(task.files or [])]
        if " " not in reference
    )
    parts = [task.title, " ".join(list(names)[:5]), task_text(task)]
    return "\n".join(part for part in parts if part)[:OBJECTIVE_MAX_CHARS].strip()


def _content_hash(value: object) -> str:
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _why(reason: Reason, matched: list[str]) -> Why:
    return Why(reason=reason, matched_terms=matched[:MAX_MATCHED_TERMS_SHOWN])


class _Budget:
    """Character budget over free-text fields (task/decision/rule/skill bodies,
    project description). Each text is first capped at `ITEM_TEXT_CAP`; when the
    remainder cannot hold it, it is cut to the remainder if that is at least
    `MIN_TEXT_CHARS`, otherwise the item is refused. Identifiers, titles and
    other fixed fields are bounded by the per-kind item cap instead."""

    def __init__(self, max_chars: int) -> None:
        self.remaining = max_chars
        self.used = 0

    def take(self, text: str, cap: int = ITEM_TEXT_CAP) -> tuple[str, bool] | None:
        capped = text[:cap]
        truncated = len(text) > cap
        if len(capped) > self.remaining:
            if self.remaining < MIN_TEXT_CHARS:
                return None
            capped = capped[: self.remaining]
            truncated = True
        self.remaining -= len(capped)
        self.used += len(capped)
        return capped, truncated

    def take_whole(self, text: str) -> bool:
        """Spend `len(text)` only if all of it fits — for identifiers, which are
        never cut."""
        if len(text) > self.remaining:
            return False
        self.remaining -= len(text)
        self.used += len(text)
        return True

    def mark(self) -> int:
        return self.used

    def rollback(self, mark: int) -> None:
        """Refund everything spent since `mark` (a section that failed)."""
        self.remaining += self.used - mark
        self.used = mark

    def slice(self, ceiling: int) -> _BudgetSlice:
        return _BudgetSlice(self, ceiling)


class _BudgetSlice(_Budget):
    """A ceiling over the shared budget: every character spent is charged to
    both, so `chars_used` stays the true total while one section cannot take
    more than its share of what is left."""

    def __init__(self, parent: _Budget, ceiling: int) -> None:
        super().__init__(min(ceiling, parent.remaining))
        self._parent = parent

    def take(self, text: str, cap: int = ITEM_TEXT_CAP) -> tuple[str, bool] | None:
        taken = super().take(text, cap)
        if taken is not None:
            self._parent.remaining -= len(taken[0])
            self._parent.used += len(taken[0])
        return taken

    def take_whole(self, text: str) -> bool:
        if not super().take_whole(text):
            return False
        self._parent.remaining -= len(text)
        self._parent.used += len(text)
        return True

    def rollback(self, mark: int) -> None:
        refund = self.used - mark
        super().rollback(mark)
        self._parent.remaining += refund
        self._parent.used -= refund


def _brief_chars(task: TaskModel) -> int:
    texts = [task.objective or "", task.out_of_scope or ""]
    items = [*(task.acceptance_criteria or []), *(task.files or [])]
    return sum(len(text[:ITEM_TEXT_CAP]) for text in texts) + sum(map(len, items))


def _brief_ceiling(budget: _Budget) -> int:
    return max(MIN_TEXT_CHARS, int(budget.remaining * TASK_BRIEF_BUDGET_SHARE))


def _take_brief(task: TaskModel, budget: _Budget) -> tuple[dict[str, Any], bool]:
    """The structured fields that fit, most useful first; a criterion or a path
    is never cut. `True` when something was left out."""
    fields: dict[str, Any] = {}
    truncated = False
    for name in ("objective", "out_of_scope", "acceptance_criteria", "files"):
        value = getattr(task, name)
        if not value:
            continue
        if isinstance(value, str):
            taken = budget.take(value)
            fields[name] = taken[0] if taken else None
            truncated |= taken is None or taken[1]
            continue
        kept = list(takewhile(budget.take_whole, value))
        fields[name] = kept
        truncated |= len(kept) < len(value)
    return fields, truncated


def _task_item(
    task: TaskModel,
    principal: Principal,
    why: Why,
    budget: _Budget,
    known_ids: Mapping[uuid.UUID, str],
) -> TaskItem | None:
    stored = {name: value for name in TaskBrief.model_fields if (value := getattr(task, name))}
    # Without a brief, the hash agents already hold stays valid.
    content_hash = _content_hash(
        [task.description or "", stored] if stored else task.description or ""
    )
    if known_ids.get(task.id) == content_hash:
        return TaskItem(
            id=task.id,
            readable_id=task.readable_id,
            title=task.title,
            status=task.status,
            claimed_by_machine_id=task.claimed_by_machine_id,
            claimed_by_self=task.claimed_by_machine_id == principal.machine.id,
            content_hash=content_hash,
            unchanged=True,
            why=why,
        )
    brief, brief_truncated = _take_brief(task, budget.slice(_brief_ceiling(budget)))
    taken = budget.take(task.description or "")
    if taken is None and not any(brief.values()):
        return None
    text, truncated = taken or ("", True)
    truncated |= brief_truncated
    references: list[str] = []
    for reference in task_references(task):
        if not budget.take_whole(reference):
            truncated = True
            break
        references.append(reference)
    return TaskItem(
        id=task.id,
        readable_id=task.readable_id,
        title=task.title,
        status=task.status,
        description=text or None,
        source_references=references,
        **brief,
        truncated=truncated,
        claimed_by_machine_id=task.claimed_by_machine_id,
        claimed_by_self=task.claimed_by_machine_id == principal.machine.id,
        content_hash=content_hash,
        why=why,
    )


async def _select_related_tasks(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    task_id: uuid.UUID | None,
    terms: list[str],
    limit: int,
    budget: _Budget,
    omitted: dict[str, int],
    known_ids: Mapping[uuid.UUID, str],
) -> tuple[list[TaskItem], int]:
    active = await projects_service.get_active_tasks(session, principal, project_id)
    candidates = [t for t in active if t.id != task_id]
    terms = focused_terms(terms, [f"{row.title} {task_text(row)}" for row in active])
    ranked: list[tuple[int, str, str, TaskModel, list[str]]] = []
    for candidate in candidates:
        value, matched = score(terms, candidate.title, task_text(candidate))
        if value >= CONTEXT_MIN_SCORE:
            ranked.append((value, candidate.title, str(candidate.id), candidate, matched))
    ranked.sort(key=lambda row: (-row[0], row[1], row[2]))

    related: list[TaskItem] = []
    # 20 % of the budget left once the library reserve is held (P03-budget):
    # computing it on max_chars would starve the linked handoff selected next.
    related_budget = (
        budget.slice(int((budget.remaining + budget.used) * 0.2)) if task_id is not None else budget
    )
    for _, _, _, candidate, matched in ranked:
        if len(related) == limit:
            break
        item = _task_item(candidate, principal, _why("lexical", matched), related_budget, known_ids)
        if item is None:
            omitted["related_tasks"] = omitted.get("related_tasks", 0) + 1
            continue
        related.append(item)
    return related, len(candidates)


async def _attach_task_links(
    session: AsyncSession,
    project_id: uuid.UUID,
    items: list[tuple[TaskItem, TaskLocation]],
    budget: _Budget,
    omitted: dict[str, int],
) -> tuple[int, int]:
    """Fill `links` on the returned tasks; `(returned, left over by the cap)`.
    A task already in the package is referenced, never repeated."""
    locations = {item.id: location for item, location in items}
    rows = await task_links_service.links_touching(session, project_id, list(locations))
    if not rows:
        return 0, 0
    outside = {end for row in rows for end in (row.from_task_id, row.to_task_id)} - set(locations)
    others: dict[uuid.UUID, TaskModel] = {}
    if outside:
        stmt = select(TaskModel).where(
            TaskModel.id.in_(outside), TaskModel.project_id == project_id
        )
        others = {task.id: task for task in (await session.execute(stmt)).scalars().all()}
    returned = additional = 0
    for item, _ in items:
        for row in rows:
            if item.id not in (row.from_task_id, row.to_task_id):
                continue
            outgoing = row.from_task_id == item.id
            other_id = row.to_task_id if outgoing else row.from_task_id
            relation: Literal["follows", "followed_by", "related"]
            if row.kind == TaskLinkKind.RELATED.value:
                relation = "related"
            else:
                relation = "follows" if outgoing else "followed_by"
            if len(item.links) == TASK_LINKS_CAP:
                additional += 1
                continue
            if other_id in locations:
                link = TaskLinkItem(relation=relation, id=other_id, in_context=locations[other_id])
            else:
                other = others.get(other_id)
                if other is None:
                    continue
                link = TaskLinkItem(
                    relation=relation, id=other_id, title=other.title, status=other.status
                )
            if not budget.take_whole(f"{other_id}{link.title or ''}"):
                omitted["task_links"] = omitted.get("task_links", 0) + 1
                continue
            item.links.append(link)
            returned += 1
    return returned, additional


# Decision relevance (P07, `docs/DEC_RELEVANCE_P07.md`): the corpus an objective
# is matched against is the decision vault itself, so a term most decisions carry
# ("statut", "serveur", "studio") tells nothing about any one of them. Terms are
# therefore weighted by their inverse document frequency over the *candidate*
# decisions, and a candidate only ships if it is a real match — two distinct
# objective terms, or one of them in its title, which is its topic — and reaches
# `DECISION_MIN_RELATIVE_SCORE` of the best candidate's score. Both knobs are
# dimensionless: the weights scale with the vault, the ratio with the query.
DECISION_TITLE_WEIGHT = 4.0
DECISION_MIN_MATCHED_TERMS = 2
DECISION_MIN_RELATIVE_SCORE = 0.25


def _decision_term_weights(rows: list[DecisionModel]) -> dict[str, float]:
    """Inverse document frequency of every token over the candidate decisions:
    `log((N + 1) / (df + 0.5))`, positive even for a term every decision shares.
    Deterministic and computed from the rows already in hand — no extra query."""
    occurrences: dict[str, int] = {}
    for row in rows:
        for token in stems(row.title) | stems(row.body):
            occurrences[token] = occurrences.get(token, 0) + 1
    return {
        token: math.log((len(rows) + 1) / (count + 0.5)) for token, count in occurrences.items()
    }


def _decision_score(
    terms: list[str], weights: Mapping[str, float], title: str, body: str
) -> tuple[float, list[str], int]:
    """Weighted lexical score of one decision: a term found in the title is worth
    `DECISION_TITLE_WEIGHT` times its weight, in the body one (never both).
    Returns `(score, matched terms in query order, matched terms in the title)`."""
    title_tokens = stems(title)
    body_tokens = stems(body)
    total = 0.0
    matched: list[str] = []
    in_title = 0
    for term in terms:
        key = stem(term)
        weight = weights.get(key, 0.0)
        if key in title_tokens:
            total += weight * DECISION_TITLE_WEIGHT
            matched.append(term)
            in_title += 1
        elif key in body_tokens:
            total += weight
            matched.append(term)
    return total, matched, in_title


async def _foundational(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    budget: _Budget,
    omitted: dict[str, int],
) -> list[FoundationalItem]:
    """Every foundational decision of the project and its studio. An entry is
    never left out; only a summary beyond the ceiling is, flagged and counted."""
    total = budget.remaining
    ceiling = budget.slice(
        min(int(total * FOUNDATIONAL_BUDGET_SHARE), max(0, total - MIN_MAX_CHARS))
    )
    items: list[FoundationalItem] = []
    for row in await decisions_service.list_foundational(session, principal, project_id):
        summary = row.foundational_summary or ""
        carried = ceiling.take_whole(summary)
        if not carried:
            omitted["foundational"] = omitted.get("foundational", 0) + 1
        items.append(
            FoundationalItem(
                id=row.id,
                readable_id=row.readable_id,
                scope="project" if row.project_id else "studio",
                title=row.title[:FOUNDATIONAL_TITLE_CAP],
                summary=summary if carried else "",
                truncated=not carried,
            )
        )
    return items


_RankedDecision = tuple[DecisionModel, Why]


async def _rank_decisions(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    task_id: uuid.UUID | None,
    terms: list[str],
    cited: Sequence[str],
    foundational_ids: set[uuid.UUID],
) -> tuple[list[_RankedDecision], list[_RankedDecision], int]:
    """`(references, found, total)`, not yet budgeted. References are the `cited`
    decisions, in citation order, then those linked to the requested task; found are
    the lexical ones whose weighted overlap reaches a fraction of the best
    candidate's. Superseded decisions are never context, foundational
    ones already have their section."""

    def usable(rows: Sequence[DecisionModel]) -> list[DecisionModel]:
        return [
            d
            for d in rows
            if d.status not in ("superseded", "refused") and d.id not in foundational_ids
        ]

    rows = usable(await decisions_service.list_decisions(session, principal, project_id=project_id))
    by_id = {row.readable_id: row for row in rows}
    if missing := [name for name in cited if name not in by_id]:
        # A studio decision applies to the project without being in its list.
        elsewhere = await decisions_service.list_decisions(session, principal, readable_ids=missing)
        by_id.update((row.readable_id, row) for row in usable(elsewhere) if row.project_id is None)
    every_named = [by_id[name] for name in cited if name in by_id]
    named = every_named[:MAX_LIMIT]
    references = [(row, _why("requested", [row.readable_id])) for row in named]
    named_ids = {row.id for row in named}
    total = len(rows) + sum(row.project_id is None for row in every_named)

    terms = focused_terms(terms, [f"{row.title} {row.body}" for row in rows])
    weights = _decision_term_weights(rows)
    linked: list[tuple[DecisionModel, float, list[str]]] = []
    found: list[tuple[DecisionModel, float, list[str]]] = []
    for row in rows:
        if row.id in named_ids:
            continue
        value, matched, in_title = _decision_score(terms, weights, row.title, row.body)
        if task_id is not None and row.task_id == task_id:
            # A link outranks any lexical score, so it never pays the bar.
            linked.append((row, value, matched))
        elif value > 0.0 and (in_title or len(matched) >= DECISION_MIN_MATCHED_TERMS):
            found.append((row, value, matched))

    def order(entry: tuple[DecisionModel, float, list[str]]) -> tuple[int, float, float, str]:
        row, value, _ = entry
        accepted = 0 if row.status == "accepted" else 1
        return accepted, -value, -row.created_at.timestamp(), row.readable_id

    bar = DECISION_MIN_RELATIVE_SCORE * max((value for _, value, _ in found), default=0.0)
    references += [
        (row, _why("linked_to_task", matched)) for row, _, matched in sorted(linked, key=order)
    ]
    return (
        references,
        [
            (row, _why("lexical", matched))
            for row, value, matched in sorted(found, key=order)
            if value >= bar
        ],
        total,
    )


def _pick_decisions(
    ranked: list[_RankedDecision],
    picked: list[DecisionItem],
    limit: int,
    budget: _Budget,
    omitted: dict[str, int],
    known_ids: Mapping[uuid.UUID, str],
) -> None:
    """Add to `picked` what `limit` and the budget allow. A cited decision always has
    its entry: past them, without its text. Nothing is silently dropped: the ones left
    out stay counted in `additional_available`."""
    for row, why in ranked:
        cited = why.reason == "requested"
        if len(picked) >= limit and not cited:
            break
        content_hash = _content_hash(row.body)
        unchanged = known_ids.get(row.id) == content_hash
        taken = ("", False) if unchanged else budget.take(row.body)
        if taken is None:
            omitted["decisions"] = omitted.get("decisions", 0) + 1
            if not cited:
                continue
        body, truncated = taken or ("", True)
        trust: Trust = "instruction" if row.status == "accepted" else "data"
        picked.append(
            DecisionItem(
                id=row.id,
                readable_id=row.readable_id,
                title=row.title,
                status=row.status,
                task_id=row.task_id,
                body=body,
                content_hash=content_hash,
                unchanged=unchanged,
                truncated=truncated,
                trust=trust,
                why=why,
            )
        )


_SCOPE_RANK = {"project": 0, "user": 1, "studio": 2, "platform": 3}


async def _rank_library(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    kind: LibraryKind,
    terms: list[str],
    applicable: frozenset[tuple[str, int]] = frozenset(),
    paths: Sequence[str] = (),
) -> tuple[list[LibraryItem], int, bool]:
    """Effective definitions of one textual kind for this project, ranked but
    not yet budgeted (`_pick_library` does that): ranking first lets the
    caller hold back the library reserve only when there is something to
    spend it on.

    Candidate keys come from `library.list_resources` (already visibility
    filtered — another user's private rows never appear), then each key is
    resolved by `library.resolve_definition` (shadowing User > Project > Studio,
    project locks, unusable versions rejected). Deprecated definitions are not
    recommended as context and are left out of the counts.

    A definition selected by its words alone must reach `SKILL_MIN_SCORE` or
    `RULE_MIN_SCORE`.

    `applicable` holds `(stable_key, version)` pairs from a resolved agent
    definition (P3.3): they are kept even without lexical overlap and sort
    first, flagged `agent_applies` — but they still compete for `limit` and
    budget. Resolution says what applies; disclosure decides what ships.

    A `rule/v2` whose `applies_to` globs match one of `paths` (P03) is kept
    even without lexical overlap, sorts right after the agent's definitions
    and carries reason `applies_to`, its first `matched_terms` entry being
    the glob that matched."""
    keys: set[str] = set()
    active_versions: dict[uuid.UUID, int] = {}
    capped = False
    for scope, scope_project in (
        ("project", project_id),
        ("studio", None),
        ("user", None),
        ("platform", None),
    ):
        rows = await library_service.list_resources(
            session,
            principal,
            kind=kind.value,
            scope=scope,
            project_id=scope_project,
            limit=LIBRARY_SCAN_CAP,
            own_user_only=True,
        )
        capped = capped or len(rows) == LIBRARY_SCAN_CAP
        keys.update(r.stable_key for r in rows)
        active_versions.update((r.id, r.active_version) for r in rows)

    found: list[tuple[str, LibraryResolution, str, str, str, str | None]] = []
    for key in sorted(keys):
        try:
            resolved = await library_service.resolve_definition(
                session, principal, kind, key, project_id
            )
        except HTTPException:
            continue  # unusable or invisible: same silence as the normal surfaces
        if resolved.deprecated:
            continue
        version_row = await library_service.get_version(
            session, resolved.resource_id, resolved.version
        )
        if version_row is None:
            continue
        parse = parse_rule_content if kind is LibraryKind.RULE else parse_skill_content
        try:
            content = parse(version_row.content)
        except ValueError:
            continue
        on_path = applies_to_match(getattr(content, "applies_to", ()), paths)
        found.append(
            (
                key,
                resolved,
                version_row.title,
                f"{version_row.description or ''} {content.text}",
                content.text,
                on_path,
            )
        )

    # A term most definitions of this kind carry (« studio », « library ») says
    # nothing about any one of them (P03-termes).
    terms = focused_terms(terms, [f"{key} {title} {body}" for key, _, title, body, *_ in found])
    minimum = RULE_MIN_SCORE if kind is LibraryKind.RULE else SKILL_MIN_SCORE
    ranked: list[tuple[int, int, int, int, str, LibraryItem]] = []
    for key, resolved, title, body, text, on_path in found:
        value, matched = score(terms, f"{key} {title}", body)
        scope_value = resolved.scope.value
        applies = (key, resolved.version) in applicable
        structural = scope_value == "project" or applies or on_path is not None
        if value < minimum and not structural:
            continue
        reason: Reason = "applies_to" if on_path else "lexical" if value > 0 else "project_scope"
        if on_path:
            matched = [on_path, *matched]
        item = LibraryItem(
            kind=kind.value,  # type: ignore[arg-type]
            stable_key=key,
            title=title,
            scope=scope_value,
            version=resolved.version,
            version_origin=resolved.version_origin.value,
            text=text,
            # Any writing member can lock a project on any version, even one
            # never activated: only the active version is an instruction.
            trust="instruction"
            if active_versions.get(resolved.resource_id) == resolved.version
            else "data",
            why=_why(reason, matched),
            agent_applies=applies,
        )
        ranked.append(
            (
                0 if applies else 1,
                0 if on_path else 1,
                -value,
                _SCOPE_RANK.get(scope_value, 9),
                key,
                item,
            )
        )
    ranked.sort(key=lambda entry: entry[:5])
    return [item for *_, item in ranked], len(found), capped


def _pick_library(
    kind: LibraryKind,
    ranked: list[LibraryItem],
    limit: int,
    budget: _Budget,
    omitted: dict[str, int],
) -> list[LibraryItem]:
    picked: list[LibraryItem] = []
    for item in ranked:
        if len(picked) == limit:
            break
        taken = budget.take(item.text)
        if taken is None:
            name = f"{kind.value}s"
            omitted[name] = omitted.get(name, 0) + 1
            continue
        item.text, item.truncated = taken
        picked.append(item)
    return picked


def _claim_item(claim: ResourceClaimModel, principal: Principal, why: Why) -> ClaimItem:
    return ClaimItem(
        id=claim.id,
        resource_path=claim.resource_path,
        resource_type=claim.resource_type,
        task_id=claim.task_id,
        claimed_by_machine_id=claim.claimed_by_machine_id,
        claimed_by_self=claim.claimed_by_machine_id == principal.machine.id,
        expires_at=claim.expires_at,
        why=why,
    )


async def _select_claims(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    task_id: uuid.UUID | None,
    files: list[str],
    limit: int,
) -> tuple[list[ClaimItem], int]:
    """Active (TTL-live) claims tied to the work at hand: those on the requested
    task, and — held by another machine — those overlapping `files` under the
    exact rule claims themselves use. Claims warn, they never block."""
    claims = await projects_service.get_active_claims(session, principal, project_id)
    ranked: list[tuple[int, str, str, ResourceClaimModel, Why]] = []
    for claim in claims:
        is_other = claim.claimed_by_machine_id != principal.machine.id
        conflicts = is_other and any(
            claims_service.paths_conflict(claim.resource_path, claim.resource_type, path, "file")
            for path in files
        )
        if conflicts:
            ranked.append((0, claim.resource_path, str(claim.id), claim, _why("path_conflict", [])))
        elif task_id is not None and claim.task_id == task_id:
            ranked.append((1, claim.resource_path, str(claim.id), claim, _why("task_claim", [])))
    ranked.sort(key=lambda entry: entry[:3])
    picked = [_claim_item(claim, principal, why) for *_, claim, why in ranked[:limit]]
    return picked, len(claims)


def _cap_str_list(values: list[str], cap: int = AIWORK_LIST_CAP) -> tuple[list[str], bool]:
    """Bound a string list for the wire: first `cap` entries plus whether the
    rest was cut. Pure and deterministic — unit-tested without a database."""
    if len(values) > cap:
        return values[:cap], True
    return list(values), False


def _ai_work_item(
    work: AIWorkLogModel,
    why: Why,
    budget: _Budget,
    known_ids: Mapping[uuid.UUID, str],
) -> AIWorkItem | None:
    """One work entry as context: the summary spends free-text budget, the
    file/test lists are count-bounded instead. `None` means the section ran
    out of budget and the entry is counted, not silently dropped."""
    content_hash = _content_hash(
        {
            "summary": work.summary or "",
            "changed_files": list(work.changed_files or []),
            "tests_run": list(work.tests_run or []),
        }
    )
    if known_ids.get(work.id) == content_hash:
        return AIWorkItem(
            id=work.id,
            status=work.status,
            summary="",
            started_at=work.started_at,
            ended_at=work.ended_at,
            content_hash=content_hash,
            unchanged=True,
            why=why,
        )
    taken = budget.take(work.summary or "")
    if taken is None:
        return None
    summary, summary_cut = taken
    changed_files, files_cut = _cap_str_list(list(work.changed_files or []))
    tests_run, tests_cut = _cap_str_list(list(work.tests_run or []))
    return AIWorkItem(
        id=work.id,
        status=work.status,
        summary=summary,
        truncated=summary_cut or files_cut or tests_cut,
        changed_files=changed_files,
        tests_run=tests_run,
        started_at=work.started_at,
        ended_at=work.ended_at,
        content_hash=content_hash,
        why=why,
    )


async def _select_ai_work(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    task_id: uuid.UUID | None,
    terms: list[str],
    limit: int,
    budget: _Budget,
    omitted: dict[str, int],
    known_ids: Mapping[uuid.UUID, str],
) -> tuple[list[AIWorkItem], int]:
    """Recent work relevant to the resume: entries on the requested task first
    (newest first — the handoff packet lives here), then entries whose summary
    lexically overlaps the objective (at least `CONTEXT_MIN_SCORE`), ranked and
    dropped by the score halved every `AIWORK_HALF_LIFE_DAYS`. Bounded by
    `limit` and its own budget slice, so the section can neither starve nor
    swamp the rest."""
    rows = await ai_work_service.list_ai_work(session, principal, project_id=project_id)
    terms = focused_terms(terms, [row.summary or "" for row in rows])
    linked: list[tuple[float, str, AIWorkLogModel]] = []
    lexical: list[tuple[float, float, str, AIWorkLogModel, list[str]]] = []
    newest = max((row.started_at for row in rows), default=None)
    for row in rows:
        if task_id is not None and row.task_id == task_id:
            linked.append((-row.started_at.timestamp(), str(row.id), row))
        else:
            value, matched = score(terms, "", row.summary or "")
            assert newest is not None
            age_days = (newest - row.started_at).total_seconds() / 86_400
            decayed = value * 0.5 ** (age_days / AIWORK_HALF_LIFE_DAYS)
            if value >= CONTEXT_MIN_SCORE and decayed >= CONTEXT_MIN_SCORE / 2:
                lexical.append((-decayed, -row.started_at.timestamp(), str(row.id), row, matched))
    linked.sort(key=lambda entry: entry[:2])
    lexical.sort(key=lambda entry: entry[:3])

    picked: list[AIWorkItem] = []
    for _, _, row in linked:
        if len(picked) == limit:
            break
        item = _ai_work_item(row, _why("linked_to_task", []), budget, known_ids)
        if item is None:
            omitted["ai_work"] = omitted.get("ai_work", 0) + 1
            continue
        picked.append(item)
    for _, _, _, row, matched in lexical:
        if len(picked) == limit:
            break
        item = _ai_work_item(row, _why("lexical", matched), budget, known_ids)
        if item is None:
            omitted["ai_work"] = omitted.get("ai_work", 0) + 1
            continue
        picked.append(item)
    return picked, len(rows)


_VAULT_REASONS: dict[VaultSearchReason, Reason] = {
    VaultSearchReason.ANCHOR: "vault_anchor",
    VaultSearchReason.LINKED: "vault_link",
    VaultSearchReason.LEXICAL: "lexical",
}
_VAULT_STATUSES = [VaultNoteStatus.VALIDATED, VaultNoteStatus.PROPOSED]
# The read is bounded by `limit` hits and by these caps; the budget slice then
# decides what ships and what is counted as cut.
_VAULT_ITEM_MAX_CHARS = NOTE_SUMMARY_CAP + VAULT_SEARCH_SNIPPET_MAX


def _note_item(
    hit: VaultSearchHit,
    terms: list[str],
    budget: _Budget,
    known_ids: Mapping[uuid.UUID, str],
    cited: bool = False,
) -> NoteItem | None:
    """One vault hit as context: the summary and the search snippet spend free
    text budget, the body never ships — the full note is one
    `GET /vault/notes/{id}` away. `None` means the section ran out of budget and
    the note is counted, not silently dropped; a `cited` one keeps its entry."""
    note = hit.note
    content_hash = note.content_hash
    why = (
        _why("requested", [note.slug])
        if cited
        else _why(_VAULT_REASONS[hit.reason], score(terms, note.title, note.summary)[1])
    )
    if known_ids.get(note.id) == content_hash:
        return NoteItem(
            id=note.id,
            scope=note.scope.value,
            readable_id=note.readable_id,
            slug=note.slug,
            note_type=note.note_type.value,
            title=note.title,
            status=note.status.value,
            summary="",
            snippet="",
            content_hash=content_hash,
            unchanged=True,
            why=why,
        )
    mark = budget.mark()
    summary = budget.take(note.summary, NOTE_SUMMARY_CAP)
    snippet = budget.take(hit.snippet) if summary is not None else None
    if summary is None or snippet is None:
        budget.rollback(mark)
        if not cited:
            return None
        summary = snippet = ("", True)
    return NoteItem(
        id=note.id,
        scope=note.scope.value,
        readable_id=note.readable_id,
        slug=note.slug,
        note_type=note.note_type.value,
        title=note.title,
        status=note.status.value,
        summary=summary[0],
        snippet=snippet[0],
        content_hash=content_hash,
        truncated=summary[1] or snippet[1],
        why=why,
    )


async def _decision_mirrors(
    session: AsyncSession, principal: Principal, hits: list[VaultSearchHit]
) -> set[str]:
    """Readable ids of the decision notes that mirror a server Decision
    (DEC-0193): the `decisions` section already carries them. Bounded by the
    active studio: another studio's Decision never hides a note."""
    ids = [
        hit.note.readable_id
        for hit in hits
        if hit.note.note_type is VaultNoteType.DECISION and hit.note.readable_id
    ]
    if not ids:
        return set()
    result = await session.execute(
        select(DecisionModel.readable_id).where(
            studio_clause(principal, DecisionModel.studio_id),
            DecisionModel.readable_id.in_(ids),
        )
    )
    return set(result.scalars().all())


async def _rank_notes(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    task_id: uuid.UUID | None,
    paths: list[str],
    terms: list[str],
    slugs: Sequence[str],
) -> tuple[list[VaultSearchHit], list[VaultSearchHit], int, bool]:
    """`(cited, found, total, unavailable)`: the notes named by `slugs`, then the
    relevant ones readable from this project (P07, DEC-0187 D6), not
    yet budgeted: its own notes plus the studio ones, `validated` and `proposed`
    only — never a draft, a superseded or an archived note. Anchors, then one
    link away, then full text, in the ranking `vault.search_notes` already
    applies to `GET /vault/search`; a full-text hit whose title and summary
    carry fewer than `NOTES_MIN_MATCHED_TERMS` terms (or than the objective
    has) is dropped, and not counted as available. The whole search page is read
    because decision mirrors, left out here, would otherwise take every one of
    the `limit` slots.

    The read runs in a savepoint and never fails the context: an unreadable
    vault leaves the rest of the answer intact and is flagged `unavailable`."""
    if not terms and not paths and not slugs and task_id is None:
        return [], [], 0, False
    try:
        async with session.begin_nested():
            found = await vault_service.search_notes(
                session,
                principal,
                q=" ".join(terms) or None,
                scope=None,
                project_id=project_id,
                note_types=[],
                statuses=_VAULT_STATUSES,
                include_superseded=False,
                paths=paths,
                task_id=task_id,
                limit=VAULT_SEARCH_LIMIT_MAX,
                max_chars=VAULT_SEARCH_LIMIT_MAX * _VAULT_ITEM_MAX_CHARS,
            )
            named = (
                await vault_service.notes_by_slug(
                    session, principal, project_id, slugs, _VAULT_STATUSES
                )
                if slugs
                else {}
            )
            cited = [
                VaultSearchHit(note=named[slug], reason=VaultSearchReason.LEXICAL, rank=0)
                for slug in slugs
                if slug in named
            ]
            mirrored = await _decision_mirrors(session, principal, [*cited, *found.items])
    except Exception:  # noqa: BLE001 - the vault is optional: whatever fails, the rest answers
        return [], [], 0, True
    every_cited = [hit for hit in cited if hit.note.readable_id not in mirrored]
    cited = every_cited[:MAX_LIMIT]
    cited_ids = {hit.note.id for hit in cited}
    required = min(NOTES_MIN_MATCHED_TERMS, len(terms))
    readable = [
        hit
        for hit in found.items
        if hit.note.readable_id not in mirrored and hit.note.id not in cited_ids
    ]
    hits = [
        hit
        for hit in readable
        if hit.reason is not VaultSearchReason.LEXICAL
        or len(score(terms, hit.note.title, hit.note.summary)[1]) >= required
    ]
    # Not `found.total`: past the page read, nothing says whether a note passes
    # the threshold. shortcut: available notes are counted up to
    # VAULT_SEARCH_LIMIT_MAX; filter in `search_notes` if an exact total matters.
    return cited, hits, len({hit.note.id for hit in [*every_cited, *hits]}), False


def _pick_notes(
    hits: list[VaultSearchHit],
    picked: list[NoteItem],
    terms: list[str],
    limit: int,
    budget: _Budget,
    omitted: dict[str, int],
    known_ids: Mapping[uuid.UUID, str],
    cited: bool = False,
) -> None:
    """Add to `picked` what `limit` and the budget allow; every `cited` note enters."""
    for hit in hits:
        if len(picked) >= limit and not cited:
            break
        item = _note_item(hit, terms, budget, known_ids, cited)
        if item is None or (item.truncated and not item.summary):
            omitted["notes"] = omitted.get("notes", 0) + 1
        if item is not None:
            picked.append(item)


def _reference_known_tasks(roadmap: RoadmapSelection, related: set[uuid.UUID]) -> None:
    """A step's task already in `related_tasks` is a bare reference there."""
    for item in [roadmap.item, *roadmap.others]:
        for step in (item.current_step, item.task_step) if item else ():
            for linked in step.linked_tasks if step else []:
                if linked.id in related:
                    linked.title = linked.status = None
                    linked.in_context = "related_tasks"


def _clean_files(files: list[str] | None) -> list[str]:
    if files is None:
        return []
    if len(files) > MAX_FILES:
        raise _invalid(f"files accepts at most {MAX_FILES} paths")
    cleaned: list[str] = []
    for raw in files:
        path = raw.strip()
        if not path or len(path) > MAX_PATH_CHARS:
            raise _invalid(f"each file must be 1..{MAX_PATH_CHARS} characters")
        cleaned.append(path)
    return sorted(set(cleaned))


async def _applicable_library(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    agent_stable_key: str,
) -> frozenset[tuple[str, int]]:
    """`(stable_key, version)` pairs the resolved agent definition applies
    (P3.3). Resolution failures propagate — an unknown agent is a 404, never
    a silent fallback to lexical-only selection (fail-closed)."""
    from studio_api.services import resolution as resolution_service

    resolved = await resolution_service.resolve_full(
        session, principal, LibraryKind.AGENT_DEFINITION, agent_stable_key, project_id
    )
    return frozenset(
        [(r.stable_key, r.version) for r in resolved.rules]
        + [(s.stable_key, s.version) for s in resolved.skills]
    )


async def prepare_project_context(
    session: AsyncSession,
    principal: Principal,
    project_id: uuid.UUID,
    objective: str | None,
    task_id: uuid.UUID | None = None,
    files: list[str] | None = None,
    limit: int = DEFAULT_LIMIT,
    max_chars: int = DEFAULT_MAX_CHARS,
    agent_stable_key: str | None = None,
    known_ids: Mapping[uuid.UUID, str] | None = None,
) -> PreparedContext:
    """Select the shared context relevant to `objective` on one project.

    Read-only and open to every authenticated role, exactly like the
    `get`/`list` surfaces it composes. Identical shared state and identical
    arguments always produce an identical result (no clock other than claim
    TTLs, no randomness).

    `agent_stable_key` names the agent working (P3.3): its resolved
    rules/skills sort first and are flagged `agent_applies`, still bounded
    by `limit` and budget — resolution says what applies, disclosure
    decides what ships.

    Without `files`, a `task_id` brings the files the task points at; `[]` brings none."""
    known_ids = known_ids or {}
    if not 1 <= limit <= MAX_LIMIT:
        raise _invalid(f"limit must be within 1..{MAX_LIMIT}")
    if not MIN_MAX_CHARS <= max_chars <= MAX_MAX_CHARS:
        raise _invalid(f"max_chars must be within {MIN_MAX_CHARS}..{MAX_MAX_CHARS}")
    if len(known_ids) > MAX_KNOWN_IDS:
        raise _invalid(f"known_ids accepts at most {MAX_KNOWN_IDS} ids")
    paths = _clean_files(files)

    project = await projects_service.get_project(session, principal, project_id)

    wanted = None if task_id is None else await tasks_service.get_task(session, task_id)
    # Missing and foreign-project ids are one and the same answer: the
    # facade never reveals that a task exists in another project.
    if task_id is not None and (wanted is None or wanted.project_id != project_id):
        raise _not_found(f"task {task_id} not found in project {project_id}")
    if wanted is not None and files is None:
        paths = _clean_files(await task_files(session, principal, wanted))
    if objective is None or (wanted is not None and not objective.strip()):
        if wanted is None:
            raise _invalid("objective is required when task_id is omitted")
        objective = _task_objective(wanted)
    else:
        objective = objective.strip()
    if not objective or len(objective) > OBJECTIVE_MAX_CHARS:
        raise _invalid(f"objective must be 1..{OBJECTIVE_MAX_CHARS} characters")

    terms = query_terms(objective)
    cited_decisions, cited_slugs = citations(objective, wanted)
    budget = _Budget(max_chars)
    omitted: dict[str, int] = {}
    applicable: frozenset[tuple[str, int]] = frozenset()
    if agent_stable_key is not None:
        applicable = await _applicable_library(session, principal, project_id, agent_stable_key)

    foundational = await _foundational(session, principal, project_id, budget, omitted)
    # The shares below apply to what the foundational decisions leave.
    available = budget.remaining
    # The anchor of the request is never refused (see the library reserve below).
    described = budget.take(project.description or "", PROJECT_DESCRIPTION_CAP)
    assert described is not None
    project_ref = ProjectRef(
        id=project.id,
        slug=project.slug,
        name=project.name,
        description=described[0] or None,
        truncated=described[1],
    )
    # Rules/skills are picked last, so every earlier section could drain them
    # (P03-budget): their share is held back here and released just before them —
    # but only when there is a candidate to spend it on, otherwise tasks and
    # decisions keep it. Description cap (400) plus this reserve (250) on the
    # smallest budget (1000) still leaves the requested task at least MIN_TEXT_CHARS.
    rule_ranked, rules_total, rules_capped = await _rank_library(
        session, principal, project_id, LibraryKind.RULE, terms, applicable, paths
    )
    skill_ranked, skills_total, skills_capped = await _rank_library(
        session, principal, project_id, LibraryKind.SKILL, terms, applicable
    )
    library_reserve = (
        min(int(available * LIBRARY_BUDGET_SHARE), budget.remaining)
        if rule_ranked or skill_ranked
        else 0
    )
    budget.remaining -= library_reserve
    # Same for the notes and decisions the search finds, selected after sections that
    # would drain them.
    cited_notes, note_hits, notes_total, notes_unavailable = await _rank_notes(
        session, principal, project_id, task_id, paths, terms, cited_slugs
    )
    references, found_decisions, decisions_total = await _rank_decisions(
        session,
        principal,
        project_id,
        task_id,
        terms,
        cited_decisions,
        {f.id for f in foundational},
    )
    # Never at the expense of the requested task's description, and only when
    # the share can hold the first item: else it would cut text for nothing.
    task_need = 0
    if wanted is not None:
        task_need = (
            len((wanted.description or "")[:ITEM_TEXT_CAP])
            + sum(map(len, task_references(wanted)))
            + min(_brief_chars(wanted), _brief_ceiling(budget))
        )
    notes_reserve = max(0, min(int(available * NOTES_BUDGET_SHARE), budget.remaining - task_need))
    if not note_hits or _note_item(note_hits[0], terms, _Budget(notes_reserve), known_ids) is None:
        notes_reserve = 0
    budget.remaining -= notes_reserve
    decisions_reserve = max(
        0, min(int(available * DECISIONS_BUDGET_SHARE), budget.remaining - task_need)
    )
    if not found_decisions or _Budget(decisions_reserve).take(found_decisions[0][0].body) is None:
        decisions_reserve = 0
    budget.remaining -= decisions_reserve

    # Layer 2: the requested task, then its roadmap step, under its own ceiling so
    # the Roadmap can neither starve nor swamp the rest.
    task: TaskItem | None = None
    if wanted is not None:
        task = _task_item(wanted, principal, _why("requested", []), budget, known_ids)
        if task is None:
            omitted["task"] = 1
    roadmap = await select_roadmap(
        session,
        principal,
        project_id,
        task_id,
        {task.id: "task"} if task is not None else {},
        limit,
        budget.slice(int(available * ROADMAP_BUDGET_SHARE)),
        terms,
    )
    for name, count in roadmap.omitted.items():
        omitted[name] = omitted.get(name, 0) + count
    # Layer 3: a reference outranks the search, so it may spend the search's reserves.
    budget.remaining += notes_reserve + decisions_reserve
    decisions: list[DecisionItem] = []
    notes: list[NoteItem] = []
    _pick_decisions(references, decisions, limit, budget, omitted, known_ids)
    _pick_notes(cited_notes, notes, terms, limit, budget, omitted, known_ids, cited=True)
    notes_reserve = min(notes_reserve, budget.remaining)
    budget.remaining -= notes_reserve
    decisions_reserve = min(decisions_reserve, budget.remaining)
    budget.remaining -= decisions_reserve

    # Layer 4: what the search finds.
    related, related_total = await _select_related_tasks(
        session, principal, project_id, task_id, terms, limit, budget, omitted, known_ids
    )
    _reference_known_tasks(roadmap, {t.id for t in related})
    linkable: list[tuple[TaskItem, TaskLocation]] = [(t, "related_tasks") for t in related]
    if task is not None:
        linkable.insert(0, (task, "task"))
    links_returned, links_left = await _attach_task_links(
        session,
        project_id,
        linkable,
        budget.slice(int(available * TASK_LINKS_BUDGET_SHARE)),
        omitted,
    )
    claims, claims_total = await _select_claims(
        session, principal, project_id, task_id, paths, limit
    )
    ai_work, ai_work_total = await _select_ai_work(
        session,
        principal,
        project_id,
        task_id,
        terms,
        limit,
        budget.slice(int(available * AIWORK_BUDGET_SHARE)),
        omitted,
        known_ids,
    )
    budget.remaining += decisions_reserve
    _pick_decisions(found_decisions, decisions, limit, budget, omitted, known_ids)
    budget.remaining += notes_reserve
    _pick_notes(
        note_hits,
        notes,
        terms,
        limit,
        budget.slice(int(available * NOTES_BUDGET_SHARE)),
        omitted,
        known_ids,
    )
    # Half the reserve stays held while rules run, so skills always get theirs;
    # whatever rules leave over flows on to skills. Below 1600 chars half the
    # reserve cannot hold one rule (MIN_TEXT_CHARS): rules get that floor first.
    rules_share = max(library_reserve - library_reserve // 2, min(MIN_TEXT_CHARS, library_reserve))
    if not skill_ranked:
        rules_share = library_reserve
    skills_reserve = library_reserve - rules_share
    budget.remaining += rules_share
    rules = _pick_library(LibraryKind.RULE, rule_ranked, limit, budget, omitted)
    budget.remaining += skills_reserve
    skills = _pick_library(LibraryKind.SKILL, skill_ranked, limit, budget, omitted)

    returned = {
        "task": 1 if task else 0,
        "related_tasks": len(related),
        "decisions": len(decisions),
        "rules": len(rules),
        "skills": len(skills),
        "ai_work": len(ai_work),
        "claims": len(claims),
    }
    additional = {
        "related_tasks": related_total - len(related),
        "decisions": decisions_total - len(decisions),
        "rules": rules_total - len(rules),
        "skills": skills_total - len(skills),
        "ai_work": ai_work_total - len(ai_work),
        "claims": claims_total - len(claims),
    }
    if foundational:
        returned["foundational"] = len(foundational)
    if roadmap.item is not None:
        returned["roadmap"] = 1
    if roadmap.others:
        returned["other_active_roadmaps"] = len(roadmap.others)
    for name, count in roadmap.additional.items():
        additional[name] = count
    # The vault counters appear only when it exposes at least one readable note:
    # a project with nothing in its vault answers exactly as before P07.
    if notes_total or notes:
        returned["notes"] = len(notes)
        additional["notes"] = notes_total - len(notes)
    # Link counters appear only when a returned task actually has links.
    if links_returned or links_left or omitted.get("task_links"):
        returned["task_links"] = links_returned
        additional["task_links"] = links_left
    unavailable_sections = ["roadmap"] if roadmap.unavailable else []
    if notes_unavailable:
        unavailable_sections.append("vault")
    return PreparedContext(
        foundational=foundational,
        project=project_ref,
        query_terms=terms,
        task=task,
        related_tasks=related,
        decisions=decisions,
        notes=notes,
        rules=rules,
        skills=skills,
        ai_work=ai_work,
        active_work=ActiveWork(claims=claims),
        roadmap=roadmap.item,
        other_active_roadmaps=roadmap.others,
        roadmap_overview=roadmap.overview,
        unavailable=unavailable_sections,
        returned=returned,
        additional_available=additional,
        omitted_for_budget=dict(sorted(omitted.items())),
        limits=ContextLimits(
            limit=limit,
            max_chars=max_chars,
            chars_used=budget.used,
            item_text_cap=ITEM_TEXT_CAP,
            library_scan_capped=rules_capped or skills_capped,
            roadmap_scan_capped=roadmap.scan_capped,
        ),
    )
