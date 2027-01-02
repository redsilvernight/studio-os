"""Continuous improvement: what makes two tasks comparable, and their quality,
then the suggestions themselves.

The classification rules are deterministic and call no model. They prefer
`unknown` to a guess: an unknown task is never compared with another one
(docs/IMPROVEMENT_CONTRACT.md, section 6).
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from collections.abc import Iterable
from datetime import datetime
from decimal import Decimal
from enum import StrEnum
from pathlib import PurePosixPath
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, Field, StringConstraints, model_validator

from studio_contracts.common import ContractModel, VersionedModel
from studio_contracts.completion import WorkKind
from studio_contracts.library import DependencySelection, LibraryKind, LibraryScope


class TaskKind(StrEnum):
    FIX = "fix"
    SCREEN = "screen"
    API = "api"
    """Any server code, not only the routes."""
    GAME = "game"
    INFRA = "infra"
    """Deployment, containers, system scripts, automation settings."""
    CODE = "code"
    """Other software: client, bot, desktop application, tooling."""
    ASSET_2D = "asset_2d"
    ASSET_3D = "asset_3d"
    SOUND = "sound"
    DOCUMENTATION = "documentation"
    RELEASE = "release"
    AUDIT = "audit"
    UNKNOWN = "unknown"


class TaskSize(StrEnum):
    SMALL = "small"
    MEDIUM = "medium"
    LARGE = "large"
    UNKNOWN = "unknown"


class TaskQuality(ContractModel):
    """Outcome of a task, never mixed with its cost. `None` = not recorded."""

    reviews: int | None = None
    changes_requested: int | None = None
    failed_checks: int | None = None
    reopenings: int | None = None
    linked_fixes: int = 0


class TaskProfile(ContractModel):
    task_id: UUID
    kind: TaskKind
    kind_is_human: bool = False
    """The kind was set by a person: the rules no longer apply to it."""
    fixed_area: TaskKind | None = None
    """What a `fix` repaired, told by its files; `None` for any other kind.
    Fixing a screen and fixing a server are not comparable work."""
    size: TaskSize
    quality: TaskQuality


class TaskKindUpdate(ContractModel):
    kind: TaskKind | None
    """`null` gives the task back to the rules."""


# What the title says about the nature of the work, which files cannot tell:
# each pattern is read at the start of a clause ("audit the rights and fix them").
_TITLE_RULES: tuple[tuple[TaskKind, re.Pattern[str]], ...] = (
    (
        TaskKind.FIX,
        re.compile(r"(corrig\w+|correcti(on|f)s?|hotfix|fix|repar(er|ation)|bugs?|regressions?)\b"),
    ),
    (
        TaskKind.AUDIT,
        re.compile(r"(audit\w*|inventori\w+|inventaire|diagnosti\w+|etudier|etude)\b"),
    ),
    (TaskKind.DOCUMENTATION, re.compile(r"(rediger|documenter|documentation)\b")),
    (
        TaskKind.RELEASE,
        re.compile(r"(publier|release|deployer|deploiement|mise en (production|ligne))\b"),
    ),
)
# Only opens a title: measuring after a fix or a delivery is part of it.
_MEASURE = re.compile(r"(mesurer?|((executer|lancer|rejouer)\s+(\S+\s+)?)?benchmarks?)\b")
_STEP = re.compile(r"^p\d+\S*\s*[:—–-]\s*|^p\d+-\S+\s+")
_CLAUSE = re.compile(r"\s*(?:\b(?:et|puis)\b|[:,;+—–])\s*")

_SUFFIXES: dict[str, TaskKind] = {
    suffix: kind
    for kind, suffixes in {
        TaskKind.SCREEN: "css scss html tsx jsx vue svelte",
        TaskKind.ASSET_2D: "png jpg jpeg webp svg gif aseprite",
        TaskKind.ASSET_3D: "glb gltf blend fbx obj",
        TaskKind.SOUND: "wav ogg mp3 flac",
        TaskKind.DOCUMENTATION: "md txt pdf",
        TaskKind.CODE: "py ts js mjs cjs rs cs go java kt sql php",
        TaskKind.GAME: "gd gdshader tscn tres",
        TaskKind.INFRA: "ps1 sh yml yaml toml conf",
    }.items()
    for suffix in suffixes.split()
}
_TEST = re.compile(r"(^|/)(tests?|e2e|__tests__)/|(^|/)test_|[._](test|spec)\.")
# Written by a tool beside the real change.
_GENERATED = re.compile(r"\.(import|uid|lock|gitignore|gitkeep)$|(-|\.)lock\.(json|yaml)$")
_SCREEN = re.compile(r"(^|/)(frontend|dashboards?|views?|components?|templates|ui|screens?)/")
_GAME_SCREEN = re.compile(r"(^|/)(ui|hud|views?|screens?)/")
_API = re.compile(r"(^|/)(api|backend|routers?|routes|migrations|alembic|controllers)/|\.sql$")
_INFRA = re.compile(r"(^|/)(infra|deploy|docker|\.github)/|(^|/)(dockerfile|docker-compose)[^/]*$")
_SOFTWARE = frozenset({TaskKind.CODE, TaskKind.GAME, TaskKind.INFRA})
_MAJORITY = 0.6


def _plain(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text.replace("’", "'").lower())
    return "".join(char for char in folded if not unicodedata.combining(char)).strip()


def _file_kind(path: str) -> TaskKind | None:
    kind = _SUFFIXES.get(PurePosixPath(path.removesuffix(".example")).suffix.lstrip("."))
    if kind is not TaskKind.DOCUMENTATION and _INFRA.search(path):
        return TaskKind.INFRA
    if kind is TaskKind.GAME:  # its "components" are rules as often as widgets
        return TaskKind.SCREEN if _GAME_SCREEN.search(path) else kind
    if kind in _SOFTWARE and _SCREEN.search(path):
        return TaskKind.SCREEN
    if kind in _SOFTWARE and _API.search(path):
        return TaskKind.API
    return kind


def _title_kinds(title: str) -> set[TaskKind]:
    """Empty when the title does not start by naming the work. Later clauses
    only contradict it: "add the table and documentation" stays a code task."""
    plain = _STEP.sub("", _plain(title))
    clauses = [
        {kind for kind, pattern in _TITLE_RULES if pattern.match(clause)}
        for clause in _CLAUSE.split(plain)
    ]
    if _MEASURE.match(plain):
        clauses[0].add(TaskKind.AUDIT)
    # "Screen: fix the menu": what precedes the colon is only the subject.
    named = clauses[0] or ({TaskKind.FIX} if TaskKind.FIX in set().union(*clauses) else set())
    return named | set().union(*clauses) if named else set()


def files_kind(files: Iterable[str]) -> TaskKind:
    paths = [path.replace("\\", "/").lower() for path in files]
    paths = [path for path in paths if not _GENERATED.search(path)]
    # A delivery documents itself: documentation only counts when alone.
    paths = [path for path in paths if _file_kind(path) is not TaskKind.DOCUMENTATION] or paths
    # Tests follow the code they check; alone, they are the work itself.
    paths = [path for path in paths if not _TEST.search(path)] or paths
    kinds = Counter(kind for path in paths if (kind := _file_kind(path)) is not None)
    if not kinds:
        return TaskKind.UNKNOWN
    kind, count = kinds.most_common(1)[0]
    # A file of no known family counts against: it may be the real work.
    if count >= _MAJORITY * len(paths):
        return kind
    # A program and its settings or scripts, none of them dominant.
    if kinds[TaskKind.CODE] and sum(kinds[software] for software in _SOFTWARE) >= _MAJORITY * len(
        paths
    ):
        return TaskKind.CODE
    return TaskKind.UNKNOWN


def classify_task(title: str, files: Iterable[str], work_kind: WorkKind | None = None) -> TaskKind:
    """`files`: what the task changed; `work_kind`: the kind of its completion
    evidence. Two contradictory title words give `unknown`, never a choice."""
    said = _title_kinds(title)
    if said:
        return said.pop() if len(said) == 1 else TaskKind.UNKNOWN
    if work_kind in {"audit", "diagnostic"}:
        return TaskKind.AUDIT
    return files_kind(files)


def task_size(files: Iterable[str]) -> TaskSize:
    count = len(set(files))
    if count == 0:
        return TaskSize.UNKNOWN
    return TaskSize.SMALL if count <= 3 else TaskSize.MEDIUM if count <= 10 else TaskSize.LARGE


# --- Suggestions (docs/IMPROVEMENT_CONTRACT.md, sections 1 to 5 and 9) --------

IMPROVEMENT_MAX_BYTES = 64 * 1024
"""Serialized size of one suggestion; over it the deposit is refused, never cut."""
IMPROVEMENT_PAGE_MAX = 100

ImprovementScope = Literal[LibraryScope.USER, LibraryScope.PROJECT, LibraryScope.STUDIO]


class ImprovementState(StrEnum):
    PROPOSED = "proposed"
    DEFERRED = "deferred"
    REFUSED = "refused"
    APPROVED = "approved"
    APPLIED = "applied"
    CONFIRMED = "confirmed"
    INCONCLUSIVE = "inconclusive"
    REVERTED = "reverted"
    FAILED = "failed"


class ImprovementRisk(StrEnum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


class ImprovementAction(StrEnum):
    CREATE_DEFINITION = "create_definition"
    NEW_DEFINITION_VERSION = "new_definition_version"
    DISABLE_DEFINITION = "disable_definition"
    DELETE_DEFINITION = "delete_definition"
    LOCAL_SETTING = "local_setting"
    REPOSITORY_PR = "repository_pr"


# ASCII only: another alphabet could imitate a protected key.
_DefinitionKey = Annotated[
    str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$", max_length=200)
]


class DefinitionWrite(ContractModel):
    """The whole proposed version, as the library would store it."""

    action: Literal[ImprovementAction.CREATE_DEFINITION, ImprovementAction.NEW_DEFINITION_VERSION]
    kind: LibraryKind
    stable_key: _DefinitionKey
    base_version: int | None = Field(default=None, ge=1)
    """Active version the change was written against; absent for a creation."""
    title: str = Field(min_length=1, max_length=300)
    description: str | None = Field(default=None, max_length=2000)
    content: dict[str, object]
    dependencies: list[DependencySelection] = Field(default_factory=list, max_length=100)

    @model_validator(mode="after")
    def _base_version_matches_action(self) -> DefinitionWrite:
        if (self.action is ImprovementAction.CREATE_DEFINITION) != (self.base_version is None):
            raise ValueError("base_version is required for a new version, and only for it")
        return self


class DefinitionRetirement(ContractModel):
    """Only the version reference: the reader computes the diff."""

    action: Literal[ImprovementAction.DISABLE_DEFINITION, ImprovementAction.DELETE_DEFINITION]
    kind: LibraryKind
    stable_key: _DefinitionKey
    base_version: int = Field(ge=1)


class LocalSettingChange(ContractModel):
    """Never the content of the setting: the workstation owns it."""

    action: Literal[ImprovementAction.LOCAL_SETTING]
    hook_key: _DefinitionKey
    setting: Literal["disable", "restrict"]
    machine_id: UUID


class RepositoryPatch(ContractModel):
    """A unified Git diff. Approving it covers the branch, its push and the
    pull request, never the merge."""

    action: Literal[ImprovementAction.REPOSITORY_PR]
    branch: str = Field(pattern=r"^task/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
    base_commit: str = Field(pattern=r"^[0-9a-f]{40}$")
    diff: str = Field(min_length=1)


ImprovementChange = Annotated[
    DefinitionWrite | DefinitionRetirement | LocalSettingChange | RepositoryPatch,
    Field(discriminator="action"),
]

_Usd = Annotated[Decimal, Field(ge=0, max_digits=12, decimal_places=4)]


class ImprovementEvidence(ContractModel):
    """Counters only: never a name, a workstation or a transcript."""

    window_days: int = Field(ge=1, le=366)
    occurrences: int = Field(ge=1)
    sessions: int = Field(ge=1)
    tasks: int | None = Field(default=None, ge=0)
    people: int | None = Field(default=None, ge=3)
    """Told from 3 people only: under it, the count would point at someone."""
    avoidable_usd: _Usd | None = None
    """Measured over the window; `None` = unknown, never zero."""


_Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
_Summary = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
_Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]


class ImprovementCreate(ContractModel):
    scope: ImprovementScope
    project_id: UUID | None = None
    cause: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:|-]{0,159}$")
    """Cause code of the detector, never free text."""
    title: _Title
    summary: _Summary
    risk: ImprovementRisk
    change: ImprovementChange
    evidence: ImprovementEvidence
    spent_usd: _Usd | None = None
    """Cost of finding and testing it; `None` = unknown, never zero."""
    expected_gain_usd_30d: _Usd | None = None
    """Low estimate."""

    @model_validator(mode="after")
    def _scope_context(self) -> ImprovementCreate:
        if (self.scope == LibraryScope.PROJECT) != (self.project_id is not None):
            raise ValueError("project_id is required for the project scope, and only for it")
        if isinstance(self.change, LocalSettingChange) and self.scope != LibraryScope.USER:
            raise ValueError("a local setting is a personal suggestion")
        if isinstance(self.change, RepositoryPatch) and self.scope != LibraryScope.PROJECT:
            raise ValueError("a repository change is a project suggestion")
        return self


class ImprovementUpdate(ContractModel):
    """A human edit: same action and same target. It cancels the approvals."""

    expected_version: int
    title: _Title | None = None
    summary: _Summary | None = None
    change: ImprovementChange | None = None


class ImprovementApprove(ContractModel):
    expected_version: int
    confirm_warning: bool = False
    """Separate confirmation, required when `review.warning_terms` is not empty."""


class ImprovementRefuse(ContractModel):
    expected_version: int
    reason: _Reason


class ImprovementDefer(ContractModel):
    expected_version: int
    until: AwareDatetime


class ImprovementReopen(ContractModel):
    expected_version: int


_PullRequestUrl = Annotated[
    str,
    StringConstraints(
        pattern=r"^https://github\.com/[\w.-]+/[\w.-]+/pull/[1-9]\d*$", max_length=300
    ),
]


class ImprovementExecution(ContractModel):
    """What the workstation in charge of an approved local setting or repository
    change tells, and then, with the same words, of its way back. `started` comes
    first: one workstation at a time, and the forbidden zones are read again."""

    expected_version: int
    status: Literal["started", "pull_request", "applied", "failed"]
    reason: Annotated[str, StringConstraints(pattern=r"^[a-z_]{1,60}$")] | None = None
    """Code of a failure, never a text: a message may hold a path or a secret."""
    pull_request_url: _PullRequestUrl | None = None

    @model_validator(mode="after")
    def _fields_match_status(self) -> ImprovementExecution:
        if (self.status == "failed") != (self.reason is not None):
            raise ValueError("reason is required for a failure, and only for it")
        if (self.status == "pull_request") != (self.pull_request_url is not None):
            raise ValueError("pull_request_url is required for a pull request, and only for it")
        return self


class MeasuredChange(ContractModel):
    """Relative change after the application, as a 95 % interval: -0.3 is 30 %
    less. Ratios and counters only."""

    before: int = Field(ge=0)
    after: int = Field(ge=0)
    """Sessions or similar tasks compared on each side."""
    low: float = Field(ge=-1, allow_inf_nan=False)
    high: float = Field(ge=-1, allow_inf_nan=False)

    @model_validator(mode="after")
    def _ordered(self) -> MeasuredChange:
        if self.low > self.high:
            raise ValueError("low is above high")
        return self


class ImprovementMeasure(ContractModel):
    """What one workstation that had found the cause sees since the application,
    against as many days before."""

    expected_version: int
    window_days: int = Field(ge=14, le=366)
    cause: MeasuredChange | None = None
    """Errors per call; `None` when the cause is a cost."""
    cost: MeasuredChange | None = None
    """Cost of finished tasks of the same kind and size; `None`: none to compare."""
    same_model: bool
    """Another main model since: the change proves nothing."""
    gain_usd_30d: _Usd | None = None
    """Low estimate; `None` = nothing measured, never zero."""


class ImprovementVerdict(StrEnum):
    CONFIRMED = "confirmed"
    INCONCLUSIVE = "inconclusive"
    DEGRADED = "degraded"


class ImprovementResult(ContractModel):
    measured_at: datetime
    stage_days: int
    window_days: int
    verdict: ImprovementVerdict | None = None
    """`None`: too early, or too few sessions or tasks. The measure goes on."""
    attributable: bool
    """False when something else changed meanwhile: no gain, no automatic return."""
    cause: MeasuredChange | None = None
    cost: MeasuredChange | None = None


class ImprovementRevert(ContractModel):
    expected_version: int


class ImprovementApproval(ContractModel):
    user_id: UUID
    name: str
    approved_at: datetime


class DefinitionRef(ContractModel):
    scope: LibraryScope
    kind: LibraryKind
    stable_key: str


class DefinitionText(ContractModel):
    title: str
    description: str | None = None
    content: dict[str, object]
    dependencies: list[str] = []


class DefinitionComparison(ContractModel):
    """Effective definition before and after, for the people concerned."""

    before: DefinitionText | None = None
    after: DefinitionText | None = None


class ImprovementReview(ContractModel):
    """What the human must see before deciding, computed at reading time."""

    warning_terms: list[str] = []
    """Sensitive words found on a changed line. A help, not a guarantee."""
    affected_definitions: list[DefinitionRef] = []
    """Hidden by the creation, or visible again after the retirement."""
    base_changed: bool = False
    refusal: str | None = None
    """Why an approval would be refused now: the definitions moved since."""
    comparisons: list[DefinitionComparison] = []
    """Empty for a local setting and for a repository change, which is a diff."""
    affected_members: int = 0
    """People of this studio who would receive the change."""
    affected_machines: int = 0
    """Their connected workstations in this studio."""
    missing_approvals: int = 0
    """An approver who lost the role no longer counts."""
    possible_approvers: list[str] = []
    """Studio scope: the managers who have not approved yet."""


class ImprovementSyncState(StrEnum):
    """What one workstation did of an applied definition change."""

    SYNCED = "synced"
    PENDING = "pending"
    """Offline, or not read the library since."""
    TO_APPROVE = "to_approve"
    """A hook runs only after the consent of its workstation."""
    CONFLICT = "conflict"
    """Edited there: its owner chooses."""
    FAILED = "failed"
    DISABLED = "disabled"
    """Automatic synchronization is switched off."""


class ImprovementMachineSync(ContractModel):
    name: str
    state: ImprovementSyncState


class ImprovementDeployment(ContractModel):
    """Follow-up of an applied library change. Other people's workstations are
    only counted (section 8)."""

    applied_at: datetime
    version: int | None = None
    """Active version created; `None` for a retirement."""
    previous_version: int | None = None
    own_machines: list[ImprovementMachineSync] = []
    machines: dict[ImprovementSyncState, int] = {}
    """Every workstation concerned, the reader's included."""


class ImprovementSummary(VersionedModel):
    id: UUID
    scope: LibraryScope
    project_id: UUID | None = None
    state: ImprovementState
    action: ImprovementAction
    cause: str
    title: str
    summary: str
    risk: ImprovementRisk
    evidence: ImprovementEvidence | None = None
    spent_usd: Decimal | None = None
    expected_gain_usd_30d: Decimal | None = None
    repayment_days: int | None = None
    """Days of the expected gain that pay back `spent_usd`. `None`: one of the
    two is unknown, or nothing is expected."""
    state_reason: str | None = None
    deferred_until: datetime | None = None
    state_changed_at: datetime
    applied_at: datetime | None = None
    measure_due: bool = False
    """A measure is expected from a workstation that had found the cause."""
    result: ImprovementResult | None = None
    """Last measure."""
    measured_gain_usd_30d: Decimal | None = None
    """Only once the gain is confirmed."""
    revert_requested_at: datetime | None = None
    """A workstation must undo it: a local setting, or a cancelling pull request."""


class ImprovementTotals(ContractModel):
    """The shared suggestions the caller may read, in the active studio. The
    budget of a subscription and its personal suggestions are never in it."""

    suggestions: int
    spent_usd: Decimal
    """Known costs only: read it with `unknown_costs`."""
    unknown_costs: int
    expected_gain_usd_30d: Decimal
    """Open suggestions, the lowest estimate once per cause. Known gains only."""
    unknown_gains: int
    measured_gain_usd_30d: Decimal = Decimal(0)
    """Confirmed suggestions, the lowest gain once per cause."""


class Improvement(ImprovementSummary):
    change: ImprovementChange | None = None
    """`None` once the details of a finished suggestion are purged."""
    approvals: list[ImprovementApproval] = []
    approvals_required: int = 1
    review: ImprovementReview | None = None
    deployment: ImprovementDeployment | None = None
    pull_request_url: str | None = None
    revert_pull_request_url: str | None = None


# --- Refused by the server and by the workstation (sections 4 and 5) -------------

PROTECTED_KEYS: dict[LibraryKind, frozenset[str]] = {
    LibraryKind.RULE: frozenset(
        {
            "core",
            "git-flow",
            "routing",
            "studio-protocol",
            "studio-workflow",
            "sandbox-recette",
        }
    ),
    LibraryKind.HOOK: frozenset({"git-guard", "protect-files", "stop-check", "session-start"}),
    LibraryKind.AGENT_DEFINITION: frozenset({"reviewer", "verifier", "improvement-analyst"}),
    **dict.fromkeys(
        (LibraryKind.SKILL, LibraryKind.WORKFLOW),
        frozenset(
            {
                "studio-task",
                "studio-handoff",
                "studio-decision",
                "studio-library",
                "release",
                "review-pr",
            }
        ),
    ),
}


def is_protected(kind: LibraryKind, stable_key: str) -> bool:
    """`reviewer_` or `improvement.analyst` may be written to the file of the
    protected key: only letters and digits are compared."""
    name = re.sub(r"[^a-z0-9]+", "-", stable_key.casefold()).strip("-")
    return name in PROTECTED_KEYS.get(kind, frozenset())


_PRIVATE_PATH = re.compile(
    r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]+\S"  # C:\… C:/… and C:\\… in code
    r"|(?<![\w.:/\\])\\\\[\w.-]+\\\w"  # \\server\share
    r"|(?<![\w.}/])/(?:mnt/)?[A-Za-z]/\w"  # /c/Users/…
    r"|\bfile:/+\S"
    r"|(?<![\w.}/])/(?:home|users|root)/\w"
    r"|(?<![\w/])~[\\/]\S",
    re.IGNORECASE,
)
# Installed by the harnesses, the same for everyone; `projects` names private folders.
_GENERIC_PATH = re.compile(r"(?<![\w/])~/(?:\.claude|\.codex|\.agents)/(?!projects\b)[\w./*<>-]*")


def private_path(text: str) -> bool:
    return _PRIVATE_PATH.search(_GENERIC_PATH.sub("", text)) is not None
