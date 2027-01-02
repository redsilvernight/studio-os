from __future__ import annotations

import json
from dataclasses import dataclass
from enum import StrEnum
from typing import Annotated, Any, Literal, Self
from uuid import UUID

from pydantic import ConfigDict, Field, TypeAdapter, model_validator

from studio_contracts.local.code_graph import (
    CodeGraphStatus,
    CodeReindexRequest,
    CodeReindexResult,
    CodeSymbolQuery,
    CodeSymbolResult,
)
from studio_contracts.local.common import (
    MAX_MESSAGE_BYTES,
    ComponentId,
    ComponentState,
    CorrelationId,
    Identifier,
    LocalContractModel,
    LocalError,
    LocalErrorCode,
    OpaqueId,
    ShortText,
    UtcDatetime,
)
from studio_contracts.local.daemon_control import (
    DaemonAction,
    DaemonControlRequest,
    DaemonControlResult,
    DaemonHealth,
    DaemonHealthRequest,
    DaemonStatus,
)
from studio_contracts.local.graph import GraphExpandRequest, GraphPage, GraphPageRequest
from studio_contracts.local.handshake import HandshakeRequest, HandshakeResponse
from studio_contracts.local.harness import (
    HarnessApplyRequest,
    HarnessApplyResult,
    HarnessDetectResult,
    HarnessLaunchPreview,
    HarnessPlan,
    HarnessPreviewRequest,
    HarnessRollbackRequest,
    HarnessRollbackResult,
    HarnessStatus,
    HarnessStatusRequest,
    HarnessVerifyRequest,
    HarnessVerifyResult,
)
from studio_contracts.local.identity import (
    IdentityEnrollRequest,
    IdentityEnrollResult,
    IdentityForgetRequest,
    IdentityForgetResult,
    IdentityView,
)
from studio_contracts.local.improvement_account import (
    ImprovementAccountRequest,
    ImprovementAccountView,
    ImprovementAnalystRequest,
    ImprovementResumeRequest,
    ImprovementTrialRequest,
)
from studio_contracts.local.knowledge import (
    KnowledgeDocument,
    KnowledgeGetDocumentRequest,
    KnowledgeInitVaultRequest,
    KnowledgeInitVaultResult,
    KnowledgeReindexRequest,
    KnowledgeReindexResult,
    KnowledgeSearchRequest,
    KnowledgeSearchResult,
    KnowledgeStatus,
)
from studio_contracts.local.launch import (
    LaunchSettingsRequest,
    LaunchSettingsSaveRequest,
    LaunchSettingsView,
)
from studio_contracts.local.library_hooks import (
    LibraryHookChangeResult,
    LibraryHookDetail,
    LibraryHookDisableRequest,
    LibraryHookEnableRequest,
    LibraryHookGetRequest,
    LibraryHooksListRequest,
    LibraryHooksListResult,
)
from studio_contracts.local.machine_setup import (
    SetupApplyRequest,
    SetupApplyResult,
    SetupHooksCheckRequest,
    SetupHooksCheckResult,
    SetupPlan,
    SetupPlanRequest,
)
from studio_contracts.local.project_projections import (
    ProjectProjectionsApplyRequest,
    ProjectProjectionsApplyResult,
    ProjectProjectionsStatus,
)
from studio_contracts.local.publication import (
    PublicationPlan,
    PublicationPreviewRequest,
    PublicationPublishRequest,
    PublicationResult,
)
from studio_contracts.local.skills import (
    SkillsApplyRequest,
    SkillsApplyResult,
    SkillsCheckRequest,
    SkillsCheckResult,
    SkillsConfigureRequest,
    SkillsPreviewRequest,
    SkillsPreviewResult,
    SkillsSyncStatus,
)
from studio_contracts.local.sync import (
    SyncAutoLinkRequest,
    SyncChangeResult,
    SyncCompareRequest,
    SyncComparison,
    SyncHookDecisionRequest,
    SyncLegacyActionRequest,
    SyncMigrationApplyRequest,
    SyncMigrationPreview,
    SyncMigrationPreviewRequest,
    SyncMigrationUndoRequest,
    SyncOverview,
    SyncOverviewRequest,
    SyncPending,
    SyncPendingActionRequest,
    SyncPendingRequest,
    SyncResolveRequest,
    SyncRestoreRequest,
    SyncRevertRequest,
)
from studio_contracts.local.workspace import (
    DetectedRepositoryListResult,
    IgnoredWorkspaceListResult,
    LocalWorkspaceConfig,
    WorkspaceConfirmRootsRequest,
    WorkspaceConfirmRootsResult,
    WorkspaceDetachResult,
    WorkspaceGetConfigRequest,
    WorkspaceGitStatus,
    WorkspaceListResult,
    WorkspaceSaveConfigRequest,
    WorkspaceScope,
    WorkspaceStatus,
    WorkspaceValidateRequest,
)

DEFAULT_REQUEST_LIMIT_BYTES = 65_536
DEFAULT_TIMEOUT_MS = 30_000
LONG_TIMEOUT_MS = 300_000

FORBIDDEN_PRIMITIVE_TERMS = (
    "exec",
    "shell",
    "spawn",
    "process",
    "filesystem",
    "fs.",
    "http",
    "proxy",
    "eval",
    "raw",
    "stdin",
    "command_line",
)


class EmptyPayload(LocalContractModel):
    pass


class BridgeCommand(StrEnum):
    """The complete, closed set of things the Desktop may ask the local side to
    do. Adding a command is a contract change; nothing outside this list is
    reachable, and no member executes user-supplied code, touches an arbitrary
    path, spawns a process or forwards a network request."""

    RUNTIME_HANDSHAKE = "runtime.handshake"
    DAEMON_STATUS = "daemon.status"
    DAEMON_ATTACH = "daemon.attach"
    DAEMON_START = "daemon.start"
    DAEMON_STOP = "daemon.stop"
    DAEMON_RESTART = "daemon.restart"
    DAEMON_HEALTH = "daemon.health"
    IDENTITY_GET_VIEW = "identity.get_view"
    IDENTITY_ENROLL = "identity.enroll"
    IDENTITY_FORGET = "identity.forget"
    WORKSPACE_VALIDATE = "workspace.validate"
    WORKSPACE_LIST = "workspace.list"
    WORKSPACE_LIST_DETECTED = "workspace.list_detected"
    WORKSPACE_LIST_IGNORED = "workspace.list_ignored"
    WORKSPACE_ADOPT = "workspace.adopt"
    WORKSPACE_GET_CONFIG = "workspace.get_config"
    WORKSPACE_CONFIRM_ROOTS = "workspace.confirm_roots"
    WORKSPACE_GIT_STATUS = "workspace.git_status"
    WORKSPACE_SAVE_CONFIG = "workspace.save_config"
    WORKSPACE_DETACH = "workspace.detach"
    KNOWLEDGE_STATUS = "knowledge.status"
    KNOWLEDGE_INIT_VAULT = "knowledge.init_vault"
    KNOWLEDGE_SEARCH = "knowledge.search"
    KNOWLEDGE_GET_DOCUMENT = "knowledge.get_document"
    KNOWLEDGE_GRAPH_PAGE = "knowledge.graph_page"
    KNOWLEDGE_GRAPH_EXPAND = "knowledge.graph_expand"
    KNOWLEDGE_REINDEX = "knowledge.reindex"
    CODE_GRAPH_STATUS = "code_graph.status"
    CODE_GRAPH_FIND_SYMBOLS = "code_graph.find_symbols"
    CODE_GRAPH_GRAPH_PAGE = "code_graph.graph_page"
    CODE_GRAPH_GRAPH_EXPAND = "code_graph.graph_expand"
    CODE_GRAPH_REINDEX = "code_graph.reindex"
    HARNESS_DETECT = "harness.detect"
    HARNESS_STATUS = "harness.status"
    HARNESS_PREVIEW = "harness.preview"
    HARNESS_APPLY = "harness.apply"
    HARNESS_ROLLBACK = "harness.rollback"
    HARNESS_VERIFY = "harness.verify"
    HARNESS_LAUNCH_PREVIEW = "harness.launch_preview"
    SKILLS_CHECK = "skills.check"
    SKILLS_PREVIEW = "skills.preview"
    SKILLS_APPLY = "skills.apply"
    SKILLS_STATUS = "skills.status"
    SKILLS_CONFIGURE = "skills.configure"
    PROJECT_PROJECTIONS_STATUS = "project_projections.status"
    PROJECT_PROJECTIONS_APPLY = "project_projections.apply"
    SETUP_PLAN = "setup.plan"
    SETUP_APPLY = "setup.apply"
    SETUP_HOOKS_CHECK = "hooks.check"
    LIBRARY_HOOKS_LIST = "library_hooks.list"
    LIBRARY_HOOKS_GET = "library_hooks.get"
    LIBRARY_HOOKS_ENABLE = "library_hooks.enable"
    LIBRARY_HOOKS_DISABLE = "library_hooks.disable"
    LAUNCH_GET_SETTINGS = "launch.get_settings"
    LAUNCH_SAVE_SETTINGS = "launch.save_settings"
    IMPROVEMENT_GET_ACCOUNT = "improvement.get_account"
    IMPROVEMENT_RESUME = "improvement.resume"
    IMPROVEMENT_SET_ANALYST = "improvement.set_analyst"
    IMPROVEMENT_DECIDE_TRIAL = "improvement.decide_trial"
    SYNC_OVERVIEW = "sync.overview"
    SYNC_COMPARE = "sync.compare"
    SYNC_RESOLVE = "sync.resolve"
    SYNC_REVERT = "sync.revert"
    SYNC_RESTORE = "sync.restore"
    SYNC_MIGRATION_PREVIEW = "sync.migration_preview"
    SYNC_MIGRATION_APPLY = "sync.migration_apply"
    SYNC_MIGRATION_UNDO = "sync.migration_undo"
    SYNC_PENDING = "sync.pending"
    SYNC_PENDING_ACTION = "sync.pending_action"
    SYNC_LEGACY_ACTION = "sync.legacy_action"
    SYNC_AUTO_LINK = "sync.auto_link"
    SYNC_HOOK_DECISION = "sync.hook_decision"
    PUBLICATION_PREVIEW = "publication.preview"
    PUBLICATION_PUBLISH = "publication.publish"


class BridgeEventName(StrEnum):
    DAEMON_STATE_CHANGED = "daemon.state_changed"
    COMPONENT_STATE_CHANGED = "component.state_changed"
    WORKSPACE_CHANGED = "workspace.changed"
    IDENTITY_CHANGED = "identity.changed"


@dataclass(frozen=True)
class CommandSpec:
    command: BridgeCommand
    request: type[LocalContractModel]
    response: type[LocalContractModel]
    capability: str | None
    mutating: bool = False
    cancellable: bool = False
    timeout_ms: int = DEFAULT_TIMEOUT_MS
    max_request_bytes: int = DEFAULT_REQUEST_LIMIT_BYTES
    max_response_bytes: int = MAX_MESSAGE_BYTES


def _spec(
    command: BridgeCommand,
    request: type[LocalContractModel],
    response: type[LocalContractModel],
    capability: str | None,
    **options: Any,
) -> tuple[BridgeCommand, CommandSpec]:
    return command, CommandSpec(command, request, response, capability, **options)


BRIDGE_COMMANDS: dict[BridgeCommand, CommandSpec] = dict(
    (
        _spec(BridgeCommand.RUNTIME_HANDSHAKE, HandshakeRequest, HandshakeResponse, None),
        _spec(
            BridgeCommand.DAEMON_STATUS, DaemonControlRequest, DaemonControlResult, "daemon.control"
        ),
        _spec(
            BridgeCommand.DAEMON_ATTACH,
            DaemonControlRequest,
            DaemonControlResult,
            "daemon.control",
            mutating=True,
        ),
        _spec(
            BridgeCommand.DAEMON_START,
            DaemonControlRequest,
            DaemonControlResult,
            "daemon.control",
            mutating=True,
        ),
        _spec(
            BridgeCommand.DAEMON_STOP,
            DaemonControlRequest,
            DaemonControlResult,
            "daemon.control",
            mutating=True,
        ),
        _spec(
            BridgeCommand.DAEMON_RESTART,
            DaemonControlRequest,
            DaemonControlResult,
            "daemon.control",
            mutating=True,
        ),
        _spec(
            BridgeCommand.DAEMON_HEALTH,
            DaemonHealthRequest,
            DaemonHealth,
            "daemon.health",
        ),
        _spec(BridgeCommand.IDENTITY_GET_VIEW, EmptyPayload, IdentityView, "identity.view"),
        _spec(
            BridgeCommand.IDENTITY_ENROLL,
            IdentityEnrollRequest,
            IdentityEnrollResult,
            "identity.enroll",
            mutating=True,
        ),
        _spec(
            BridgeCommand.IDENTITY_FORGET,
            IdentityForgetRequest,
            IdentityForgetResult,
            "identity.enroll",
            mutating=True,
        ),
        _spec(
            BridgeCommand.WORKSPACE_LIST,
            EmptyPayload,
            WorkspaceListResult,
            "workspace.config",
        ),
        _spec(
            BridgeCommand.WORKSPACE_LIST_DETECTED,
            EmptyPayload,
            DetectedRepositoryListResult,
            "workspace.config",
        ),
        _spec(
            BridgeCommand.WORKSPACE_LIST_IGNORED,
            EmptyPayload,
            IgnoredWorkspaceListResult,
            "workspace.config",
        ),
        _spec(
            BridgeCommand.WORKSPACE_ADOPT,
            WorkspaceScope,
            LocalWorkspaceConfig,
            "workspace.config",
            mutating=True,
        ),
        _spec(
            BridgeCommand.WORKSPACE_VALIDATE,
            WorkspaceValidateRequest,
            WorkspaceStatus,
            "workspace.config",
        ),
        _spec(
            BridgeCommand.WORKSPACE_GET_CONFIG,
            WorkspaceGetConfigRequest,
            LocalWorkspaceConfig,
            "workspace.config",
        ),
        _spec(
            BridgeCommand.WORKSPACE_CONFIRM_ROOTS,
            WorkspaceConfirmRootsRequest,
            WorkspaceConfirmRootsResult,
            "workspace.config",
        ),
        _spec(
            BridgeCommand.WORKSPACE_GIT_STATUS,
            WorkspaceScope,
            WorkspaceGitStatus,
            "workspace.config",
        ),
        _spec(
            BridgeCommand.WORKSPACE_SAVE_CONFIG,
            WorkspaceSaveConfigRequest,
            LocalWorkspaceConfig,
            "workspace.config",
            mutating=True,
        ),
        _spec(
            BridgeCommand.WORKSPACE_DETACH,
            WorkspaceScope,
            WorkspaceDetachResult,
            "workspace.config",
            mutating=True,
        ),
        _spec(BridgeCommand.KNOWLEDGE_STATUS, WorkspaceScope, KnowledgeStatus, "knowledge.read"),
        _spec(
            BridgeCommand.KNOWLEDGE_INIT_VAULT,
            KnowledgeInitVaultRequest,
            KnowledgeInitVaultResult,
            "knowledge.init",
            mutating=True,
        ),
        _spec(
            BridgeCommand.KNOWLEDGE_SEARCH,
            KnowledgeSearchRequest,
            KnowledgeSearchResult,
            "knowledge.read",
            cancellable=True,
        ),
        _spec(
            BridgeCommand.KNOWLEDGE_GET_DOCUMENT,
            KnowledgeGetDocumentRequest,
            KnowledgeDocument,
            "knowledge.read",
        ),
        _spec(BridgeCommand.KNOWLEDGE_GRAPH_PAGE, GraphPageRequest, GraphPage, "knowledge.graph"),
        _spec(
            BridgeCommand.KNOWLEDGE_GRAPH_EXPAND, GraphExpandRequest, GraphPage, "knowledge.graph"
        ),
        _spec(
            BridgeCommand.KNOWLEDGE_REINDEX,
            KnowledgeReindexRequest,
            KnowledgeReindexResult,
            "knowledge.index",
            mutating=True,
            cancellable=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(BridgeCommand.CODE_GRAPH_STATUS, WorkspaceScope, CodeGraphStatus, "code_graph.read"),
        _spec(
            BridgeCommand.CODE_GRAPH_FIND_SYMBOLS,
            CodeSymbolQuery,
            CodeSymbolResult,
            "code_graph.read",
            cancellable=True,
        ),
        _spec(BridgeCommand.CODE_GRAPH_GRAPH_PAGE, GraphPageRequest, GraphPage, "code_graph.graph"),
        _spec(
            BridgeCommand.CODE_GRAPH_GRAPH_EXPAND, GraphExpandRequest, GraphPage, "code_graph.graph"
        ),
        _spec(
            BridgeCommand.CODE_GRAPH_REINDEX,
            CodeReindexRequest,
            CodeReindexResult,
            "code_graph.index",
            mutating=True,
            cancellable=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(BridgeCommand.HARNESS_DETECT, WorkspaceScope, HarnessDetectResult, "harness.read"),
        _spec(BridgeCommand.HARNESS_STATUS, HarnessStatusRequest, HarnessStatus, "harness.read"),
        _spec(
            BridgeCommand.HARNESS_LAUNCH_PREVIEW,
            HarnessStatusRequest,
            HarnessLaunchPreview,
            "harness.launch_preview",
        ),
        _spec(BridgeCommand.HARNESS_PREVIEW, HarnessPreviewRequest, HarnessPlan, "harness.plan"),
        _spec(
            BridgeCommand.HARNESS_APPLY,
            HarnessApplyRequest,
            HarnessApplyResult,
            "harness.apply",
            mutating=True,
        ),
        _spec(
            BridgeCommand.HARNESS_ROLLBACK,
            HarnessRollbackRequest,
            HarnessRollbackResult,
            "harness.apply",
            mutating=True,
        ),
        _spec(
            BridgeCommand.HARNESS_VERIFY,
            HarnessVerifyRequest,
            HarnessVerifyResult,
            "harness.verify",
        ),
        _spec(BridgeCommand.SKILLS_CHECK, SkillsCheckRequest, SkillsCheckResult, "skills.read"),
        _spec(
            BridgeCommand.SKILLS_PREVIEW,
            SkillsPreviewRequest,
            SkillsPreviewResult,
            "skills.read",
        ),
        _spec(
            BridgeCommand.SKILLS_APPLY,
            SkillsApplyRequest,
            SkillsApplyResult,
            "skills.apply",
            mutating=True,
        ),
        _spec(BridgeCommand.SKILLS_STATUS, EmptyPayload, SkillsSyncStatus, "skills.read"),
        _spec(
            BridgeCommand.SKILLS_CONFIGURE,
            SkillsConfigureRequest,
            SkillsSyncStatus,
            "skills.apply",
            mutating=True,
        ),
        _spec(
            BridgeCommand.PROJECT_PROJECTIONS_STATUS,
            EmptyPayload,
            ProjectProjectionsStatus,
            "skills.read",
        ),
        _spec(
            BridgeCommand.PROJECT_PROJECTIONS_APPLY,
            ProjectProjectionsApplyRequest,
            ProjectProjectionsApplyResult,
            "skills.apply",
            mutating=True,
        ),
        _spec(BridgeCommand.SETUP_PLAN, SetupPlanRequest, SetupPlan, "setup.plan"),
        _spec(
            BridgeCommand.SETUP_APPLY,
            SetupApplyRequest,
            SetupApplyResult,
            "setup.apply",
            mutating=True,
        ),
        _spec(
            BridgeCommand.SETUP_HOOKS_CHECK,
            SetupHooksCheckRequest,
            SetupHooksCheckResult,
            "setup.plan",
        ),
        _spec(
            BridgeCommand.LIBRARY_HOOKS_LIST,
            LibraryHooksListRequest,
            LibraryHooksListResult,
            "hooks.manage",
        ),
        _spec(
            BridgeCommand.LIBRARY_HOOKS_GET,
            LibraryHookGetRequest,
            LibraryHookDetail,
            "hooks.manage",
        ),
        _spec(
            BridgeCommand.LIBRARY_HOOKS_ENABLE,
            LibraryHookEnableRequest,
            LibraryHookChangeResult,
            "hooks.manage",
            mutating=True,
        ),
        _spec(
            BridgeCommand.LIBRARY_HOOKS_DISABLE,
            LibraryHookDisableRequest,
            LibraryHookChangeResult,
            "hooks.manage",
            mutating=True,
        ),
        _spec(
            BridgeCommand.LAUNCH_GET_SETTINGS,
            LaunchSettingsRequest,
            LaunchSettingsView,
            "launch.settings",
        ),
        _spec(
            BridgeCommand.LAUNCH_SAVE_SETTINGS,
            LaunchSettingsSaveRequest,
            LaunchSettingsView,
            "launch.settings",
            mutating=True,
        ),
        _spec(
            BridgeCommand.IMPROVEMENT_GET_ACCOUNT,
            ImprovementAccountRequest,
            ImprovementAccountView,
            "improvement.account",
        ),
        _spec(
            BridgeCommand.IMPROVEMENT_RESUME,
            ImprovementResumeRequest,
            ImprovementAccountView,
            "improvement.account",
            mutating=True,
        ),
        _spec(
            BridgeCommand.IMPROVEMENT_SET_ANALYST,
            ImprovementAnalystRequest,
            ImprovementAccountView,
            "improvement.account",
            mutating=True,
        ),
        _spec(
            BridgeCommand.IMPROVEMENT_DECIDE_TRIAL,
            ImprovementTrialRequest,
            ImprovementAccountView,
            "improvement.account",
            mutating=True,
        ),
        _spec(
            BridgeCommand.SYNC_OVERVIEW,
            SyncOverviewRequest,
            SyncOverview,
            "sync.manage",
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_COMPARE,
            SyncCompareRequest,
            SyncComparison,
            "sync.manage",
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_RESOLVE,
            SyncResolveRequest,
            SyncChangeResult,
            "sync.manage",
            mutating=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_REVERT,
            SyncRevertRequest,
            SyncChangeResult,
            "sync.manage",
            mutating=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_RESTORE,
            SyncRestoreRequest,
            SyncChangeResult,
            "sync.manage",
            mutating=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_MIGRATION_PREVIEW,
            SyncMigrationPreviewRequest,
            SyncMigrationPreview,
            "sync.manage",
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_MIGRATION_APPLY,
            SyncMigrationApplyRequest,
            SyncChangeResult,
            "sync.manage",
            mutating=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_MIGRATION_UNDO,
            SyncMigrationUndoRequest,
            SyncChangeResult,
            "sync.manage",
            mutating=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_PENDING,
            SyncPendingRequest,
            SyncPending,
            "sync.manage",
        ),
        _spec(
            BridgeCommand.SYNC_PENDING_ACTION,
            SyncPendingActionRequest,
            SyncPending,
            "sync.manage",
            mutating=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.SYNC_LEGACY_ACTION,
            SyncLegacyActionRequest,
            SyncChangeResult,
            "sync.manage",
            mutating=True,
        ),
        _spec(
            BridgeCommand.SYNC_AUTO_LINK,
            SyncAutoLinkRequest,
            SyncAutoLinkRequest,
            "sync.manage",
            mutating=True,
        ),
        _spec(
            BridgeCommand.SYNC_HOOK_DECISION,
            SyncHookDecisionRequest,
            SyncChangeResult,
            "sync.manage",
            mutating=True,
            timeout_ms=LONG_TIMEOUT_MS,
        ),
        _spec(
            BridgeCommand.PUBLICATION_PREVIEW,
            PublicationPreviewRequest,
            PublicationPlan,
            "publication.plan",
        ),
        _spec(
            BridgeCommand.PUBLICATION_PUBLISH,
            PublicationPublishRequest,
            PublicationResult,
            "publication.publish",
            mutating=True,
        ),
    )
)

DAEMON_COMMAND_ACTION: dict[BridgeCommand, DaemonAction] = {
    BridgeCommand.DAEMON_STATUS: DaemonAction.STATUS,
    BridgeCommand.DAEMON_ATTACH: DaemonAction.ATTACH,
    BridgeCommand.DAEMON_START: DaemonAction.START,
    BridgeCommand.DAEMON_STOP: DaemonAction.STOP,
    BridgeCommand.DAEMON_RESTART: DaemonAction.RESTART,
}


class ComponentStateChanged(LocalContractModel):
    component: ComponentId
    state: ComponentState
    workspace_id: UUID | None = None
    error: LocalError | None = None


BRIDGE_EVENTS: dict[BridgeEventName, type[LocalContractModel]] = {
    BridgeEventName.DAEMON_STATE_CHANGED: DaemonStatus,
    BridgeEventName.COMPONENT_STATE_CHANGED: ComponentStateChanged,
    BridgeEventName.WORKSPACE_CHANGED: WorkspaceStatus,
    BridgeEventName.IDENTITY_CHANGED: IdentityView,
}

JsonObject = dict[str, Any]


def _payload_bytes(payload: JsonObject) -> int:
    return len(json.dumps(payload, separators=(",", ":"), default=str).encode())


class _Envelope(LocalContractModel):
    protocol: Literal["studio.local/v1"] = "studio.local/v1"
    message_id: OpaqueId
    correlation_id: CorrelationId
    sent_at: UtcDatetime


class BridgeRequest(_Envelope):
    # A request may carry the single write-only secret input (DEC-0130): a
    # validation error must never echo the payload it rejected.
    model_config = ConfigDict(frozen=True, hide_input_in_errors=True)

    kind: Literal["request"] = "request"
    command: BridgeCommand
    payload: JsonObject = Field(default={}, repr=False)
    deadline_ms: int | None = Field(default=None, ge=100, le=LONG_TIMEOUT_MS)

    @model_validator(mode="after")
    def _payload_matches_spec(self) -> Self:
        spec = BRIDGE_COMMANDS[self.command]
        if _payload_bytes(self.payload) > spec.max_request_bytes:
            raise ValueError(f"request payload exceeds {spec.max_request_bytes} bytes")
        if self.deadline_ms is not None and self.deadline_ms > spec.timeout_ms:
            raise ValueError(f"deadline exceeds the {spec.timeout_ms} ms limit of this command")
        typed = spec.request.model_validate(self.payload)
        expected_action = DAEMON_COMMAND_ACTION.get(self.command)
        if expected_action is not None and getattr(typed, "action", None) != expected_action:
            raise ValueError(f"{self.command.value} requires action {expected_action.value}")
        return self


class BridgeResponse(_Envelope):
    kind: Literal["response"] = "response"
    request_id: OpaqueId
    command: BridgeCommand
    payload: JsonObject

    @model_validator(mode="after")
    def _payload_matches_spec(self) -> Self:
        spec = BRIDGE_COMMANDS[self.command]
        if _payload_bytes(self.payload) > spec.max_response_bytes:
            raise ValueError(f"response payload exceeds {spec.max_response_bytes} bytes")
        spec.response.model_validate(self.payload)
        return self


class BridgeErrorMessage(_Envelope):
    kind: Literal["error"] = "error"
    request_id: OpaqueId | None = None
    error: LocalError

    @model_validator(mode="after")
    def _error_correlates(self) -> Self:
        if self.error.correlation_id not in (None, self.correlation_id):
            raise ValueError("error correlation id differs from the envelope")
        return self


class BridgeEvent(_Envelope):
    kind: Literal["event"] = "event"
    event: BridgeEventName
    payload: JsonObject

    @model_validator(mode="after")
    def _payload_matches_event(self) -> Self:
        if _payload_bytes(self.payload) > DEFAULT_REQUEST_LIMIT_BYTES:
            raise ValueError("event payload too large")
        BRIDGE_EVENTS[self.event].model_validate(self.payload)
        return self


class BridgeProgress(_Envelope):
    kind: Literal["progress"] = "progress"
    request_id: OpaqueId
    phase: Identifier
    completed: int = Field(ge=0)
    total: int | None = Field(default=None, ge=0)
    message: ShortText | None = None

    @model_validator(mode="after")
    def _bounded(self) -> Self:
        if self.total is not None and self.completed > self.total:
            raise ValueError("completed exceeds total")
        return self


class BridgeCancel(_Envelope):
    kind: Literal["cancel"] = "cancel"
    request_id: OpaqueId


BridgeMessage = Annotated[
    BridgeRequest
    | BridgeResponse
    | BridgeErrorMessage
    | BridgeEvent
    | BridgeProgress
    | BridgeCancel,
    Field(discriminator="kind"),
]
BRIDGE_MESSAGE_ADAPTER: TypeAdapter[BridgeMessage] = TypeAdapter(
    BridgeMessage, config=ConfigDict(hide_input_in_errors=True)
)


def check_capability(command: BridgeCommand, granted: set[str]) -> LocalError | None:
    """Gate applied by the receiver before dispatch: a command whose capability
    was not negotiated is refused, never attempted."""
    spec = BRIDGE_COMMANDS[command]
    if spec.capability is None or spec.capability in granted:
        return None
    return LocalError(
        code=LocalErrorCode.CAPABILITY_MISSING,
        message="This command needs a capability that was not negotiated.",
        component=ComponentId.BRIDGE,
        retryable=False,
        details={"capability": spec.capability},
    )


def check_reply_correlation(request: BridgeRequest, reply: BridgeMessage) -> None:
    if isinstance(reply, BridgeRequest | BridgeCancel):
        raise ValueError("a request or a cancellation is not a reply")
    if isinstance(reply, BridgeResponse | BridgeProgress):
        if reply.request_id != request.message_id:
            raise ValueError("reply does not answer this request")
    if isinstance(reply, BridgeErrorMessage) and reply.request_id not in (None, request.message_id):
        raise ValueError("error does not answer this request")
    if reply.correlation_id != request.correlation_id:
        raise ValueError("reply carries another correlation id")


def allowlist_violations() -> list[str]:
    """Names in the command/event allowlist that look like a generic execution,
    filesystem, process or network primitive. Must always be empty."""
    names = [c.value for c in BridgeCommand] + [e.value for e in BridgeEventName]
    return [n for n in names if any(term in n for term in FORBIDDEN_PRIMITIVE_TERMS)]
