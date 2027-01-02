from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import socket
import socketserver
import sys
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, TextIO
from uuid import UUID, uuid4

import httpx
from pydantic import ValidationError
from studio_contracts.local.bridge import (
    BRIDGE_COMMANDS,
    BridgeCommand,
    BridgeErrorMessage,
    BridgeRequest,
    BridgeResponse,
    check_capability,
)
from studio_contracts.local.code_graph import CodeReindexRequest, CodeSymbolQuery
from studio_contracts.local.common import (
    MAX_MESSAGE_BYTES,
    ComponentId,
    LocalContractModel,
    LocalError,
    LocalErrorCode,
)
from studio_contracts.local.daemon_control import (
    DaemonAction,
    DaemonControlOutcome,
    DaemonControlRequest,
    DaemonControlResult,
    DaemonHealth,
    DaemonHealthRequest,
    DaemonOwnership,
    DaemonRunState,
    DaemonStatus,
    instance_lock_key,
)
from studio_contracts.local.graph import GraphExpandRequest, GraphPageRequest
from studio_contracts.local.handshake import (
    HandshakeRequest,
    HandshakeResponse,
    PeerInfo,
    negotiate,
)
from studio_contracts.local.harness import (
    HarnessApplyRequest,
    HarnessPreviewRequest,
    HarnessRollbackRequest,
    HarnessStatusRequest,
    HarnessVerifyRequest,
)
from studio_contracts.local.identity import (
    IdentityEnrollOutcome,
    IdentityEnrollRequest,
    IdentityEnrollResult,
    IdentityForgetOutcome,
    IdentityForgetRequest,
    IdentityForgetResult,
    IdentityView,
    ProfileRef,
    SecretKind,
    SecretReference,
    SecretReferenceStatus,
    SecretStatus,
    SecretStore,
)
from studio_contracts.local.improvement_account import (
    ImprovementAccountRequest,
    ImprovementAccountView,
    ImprovementAnalystRequest,
    ImprovementResumeRequest,
    ImprovementTrialRequest,
)
from studio_contracts.local.knowledge import (
    KnowledgeGetDocumentRequest,
    KnowledgeInitVaultRequest,
    KnowledgeReindexRequest,
    KnowledgeSearchRequest,
)
from studio_contracts.local.launch import (
    LaunchSettingsRequest,
    LaunchSettingsSaveRequest,
    LaunchSettingsView,
)
from studio_contracts.local.library_hooks import (
    LibraryHookDisableRequest,
    LibraryHookEnableRequest,
    LibraryHookGetRequest,
    LibraryHooksListRequest,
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
    SyncCompareRequest,
    SyncHookDecisionRequest,
    SyncLegacyActionRequest,
    SyncMigrationApplyRequest,
    SyncMigrationPreviewRequest,
    SyncMigrationUndoRequest,
    SyncOverviewRequest,
    SyncPendingActionRequest,
    SyncPendingRequest,
    SyncResolveRequest,
    SyncRestoreRequest,
    SyncRevertRequest,
)
from studio_contracts.local.workspace import (
    WorkspaceConfirmRootsRequest,
    WorkspaceGetConfigRequest,
    WorkspaceSaveConfigRequest,
    WorkspaceScope,
    WorkspaceValidateRequest,
)
from studio_workspaces.app_origin import write_app_origin
from studio_workspaces.root_confirmation import RootConfirmationService
from studio_workspaces.store import WorkspaceStoreError
from studio_workspaces.watch_source import registry_watch_source
from studio_workspaces.workspace_bridge import WorkspaceBridge

from studio_client.config import ClientConfig, default_config_path, reload_git_watches
from studio_client.daemon.desktop_origin import DesktopOriginError, desktop_client_config
from studio_client.daemon.enrollment import EnrollmentError, enroll_machine
from studio_client.daemon.hooks_bridge import LibraryHooksBridge
from studio_client.daemon.hooks_check import check_hooks
from studio_client.daemon.launch_settings_bridge import get_launch_settings, save_launch_settings
from studio_client.daemon.local_features import (
    FEATURE_CAPABILITIES,
    LocalFeatureError,
    LocalFeatureRegistry,
)
from studio_client.daemon.logging import configure_daemon_logging
from studio_client.daemon.machine_identity import MachineResolver, resolve_machine_id
from studio_client.daemon.project_projections import (
    RepoTarget,
    apply_project_update,
    main_targets,
    project_projections_status,
)
from studio_client.daemon.runtime import (
    AlreadyRunningError,
    DaemonRuntime,
    GitWatchSource,
    InstanceLock,
    WorkspaceSource,
)
from studio_client.daemon.setup_bridge import SetupBridge
from studio_client.daemon.skills_bridge import (
    apply_skills,
    check_skills,
    configure_skills,
    preview_skills,
    skills_status,
)
from studio_client.daemon.sync_bridge import SyncBridge
from studio_client.data_format import DataFormatError, ensure_data_format
from studio_client.harness.credentials import workstation_name
from studio_client.outbox import OutboxIdentityError
from studio_client.tokens import KeyringTokenStore, TokenStore
from studio_client.usage.local import improvement_account

DAEMON_VERSION = "0.22.2"
WORKSPACE_CAPABILITIES: tuple[str, ...] = ("workspace.config",)
_WORKSPACE_COMMANDS = frozenset(
    {
        BridgeCommand.WORKSPACE_LIST,
        BridgeCommand.WORKSPACE_LIST_DETECTED,
        BridgeCommand.WORKSPACE_LIST_IGNORED,
        BridgeCommand.WORKSPACE_ADOPT,
        BridgeCommand.WORKSPACE_VALIDATE,
        BridgeCommand.WORKSPACE_GET_CONFIG,
        BridgeCommand.WORKSPACE_CONFIRM_ROOTS,
        BridgeCommand.WORKSPACE_GIT_STATUS,
        BridgeCommand.WORKSPACE_SAVE_CONFIG,
        BridgeCommand.WORKSPACE_DETACH,
    }
)
_WORKSPACE_STORE_MESSAGES = {
    LocalErrorCode.WORKSPACE_CONFIG_MISSING: "No workspace config is stored on this machine.",
    LocalErrorCode.WORKSPACE_CONFIG_INVALID: "The stored workspace config is invalid.",
    LocalErrorCode.WORKSPACE_INACCESSIBLE: "The workspace folder is inaccessible.",
    LocalErrorCode.WRONG_PROFILE: "The workspace belongs to another profile.",
    LocalErrorCode.INVALID_REQUEST: "The workspace request is invalid.",
}


def _workspace_error(exc: WorkspaceStoreError) -> LocalError:
    return LocalError(
        code=exc.code,
        message=_WORKSPACE_STORE_MESSAGES.get(exc.code, "The workspace request failed."),
        component=ComponentId.WORKSPACE,
        retryable=False,
    )


_SYNC_COMMANDS = frozenset(
    command for command in BridgeCommand if command.value.startswith("sync.")
)
SERVED = frozenset(
    {
        BridgeCommand.RUNTIME_HANDSHAKE,
        BridgeCommand.DAEMON_STATUS,
        BridgeCommand.DAEMON_ATTACH,
        BridgeCommand.DAEMON_START,
        BridgeCommand.DAEMON_STOP,
        BridgeCommand.DAEMON_RESTART,
        BridgeCommand.DAEMON_HEALTH,
        BridgeCommand.IDENTITY_GET_VIEW,
        BridgeCommand.IDENTITY_ENROLL,
        BridgeCommand.IDENTITY_FORGET,
        BridgeCommand.WORKSPACE_LIST,
        BridgeCommand.WORKSPACE_LIST_DETECTED,
        BridgeCommand.WORKSPACE_LIST_IGNORED,
        BridgeCommand.WORKSPACE_ADOPT,
        BridgeCommand.WORKSPACE_VALIDATE,
        BridgeCommand.WORKSPACE_GET_CONFIG,
        BridgeCommand.WORKSPACE_CONFIRM_ROOTS,
        BridgeCommand.WORKSPACE_GIT_STATUS,
        BridgeCommand.WORKSPACE_SAVE_CONFIG,
        BridgeCommand.WORKSPACE_DETACH,
        BridgeCommand.KNOWLEDGE_STATUS,
        BridgeCommand.KNOWLEDGE_INIT_VAULT,
        BridgeCommand.KNOWLEDGE_SEARCH,
        BridgeCommand.KNOWLEDGE_GET_DOCUMENT,
        BridgeCommand.KNOWLEDGE_GRAPH_PAGE,
        BridgeCommand.KNOWLEDGE_GRAPH_EXPAND,
        BridgeCommand.KNOWLEDGE_REINDEX,
        BridgeCommand.CODE_GRAPH_STATUS,
        BridgeCommand.CODE_GRAPH_FIND_SYMBOLS,
        BridgeCommand.CODE_GRAPH_GRAPH_PAGE,
        BridgeCommand.CODE_GRAPH_GRAPH_EXPAND,
        BridgeCommand.CODE_GRAPH_REINDEX,
        BridgeCommand.HARNESS_DETECT,
        BridgeCommand.HARNESS_STATUS,
        BridgeCommand.HARNESS_PREVIEW,
        BridgeCommand.HARNESS_APPLY,
        BridgeCommand.HARNESS_ROLLBACK,
        BridgeCommand.HARNESS_VERIFY,
        BridgeCommand.HARNESS_LAUNCH_PREVIEW,
        BridgeCommand.SKILLS_CHECK,
        BridgeCommand.SKILLS_PREVIEW,
        BridgeCommand.SKILLS_APPLY,
        BridgeCommand.SKILLS_STATUS,
        BridgeCommand.SKILLS_CONFIGURE,
        BridgeCommand.PROJECT_PROJECTIONS_STATUS,
        BridgeCommand.PROJECT_PROJECTIONS_APPLY,
        BridgeCommand.SETUP_PLAN,
        BridgeCommand.SETUP_APPLY,
        BridgeCommand.SETUP_HOOKS_CHECK,
        BridgeCommand.LIBRARY_HOOKS_LIST,
        BridgeCommand.LIBRARY_HOOKS_GET,
        BridgeCommand.LIBRARY_HOOKS_ENABLE,
        BridgeCommand.LIBRARY_HOOKS_DISABLE,
        BridgeCommand.LAUNCH_GET_SETTINGS,
        BridgeCommand.LAUNCH_SAVE_SETTINGS,
        BridgeCommand.IMPROVEMENT_GET_ACCOUNT,
        BridgeCommand.IMPROVEMENT_RESUME,
        BridgeCommand.IMPROVEMENT_SET_ANALYST,
        BridgeCommand.IMPROVEMENT_DECIDE_TRIAL,
        *_SYNC_COMMANDS,
    }
)
_LOCAL_FEATURE_COMMANDS = frozenset(
    {
        BridgeCommand.KNOWLEDGE_STATUS,
        BridgeCommand.KNOWLEDGE_INIT_VAULT,
        BridgeCommand.KNOWLEDGE_SEARCH,
        BridgeCommand.KNOWLEDGE_GET_DOCUMENT,
        BridgeCommand.KNOWLEDGE_GRAPH_PAGE,
        BridgeCommand.KNOWLEDGE_GRAPH_EXPAND,
        BridgeCommand.KNOWLEDGE_REINDEX,
        BridgeCommand.CODE_GRAPH_STATUS,
        BridgeCommand.CODE_GRAPH_FIND_SYMBOLS,
        BridgeCommand.CODE_GRAPH_GRAPH_PAGE,
        BridgeCommand.CODE_GRAPH_GRAPH_EXPAND,
        BridgeCommand.CODE_GRAPH_REINDEX,
        BridgeCommand.HARNESS_DETECT,
        BridgeCommand.HARNESS_STATUS,
        BridgeCommand.HARNESS_PREVIEW,
        BridgeCommand.HARNESS_APPLY,
        BridgeCommand.HARNESS_ROLLBACK,
        BridgeCommand.HARNESS_VERIFY,
        BridgeCommand.HARNESS_LAUNCH_PREVIEW,
    }
)
_LOGGER = logging.getLogger("studio_client.daemon.service")


def _now() -> datetime:
    return datetime.now(UTC)


def _message_id() -> str:
    return f"daemon-{uuid4().hex[:16]}"


def _peek_correlation_id(line: str) -> str | None:
    """Best-effort correlation id for a line that failed `BridgeRequest`
    validation. The shell rejects any answer whose correlation id does not
    echo the request's, so a request with a well-formed envelope but an
    invalid payload must still get its correlation id back, not "unknown"."""
    try:
        data = json.loads(line)
    except (json.JSONDecodeError, TypeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    correlation_id = data.get("correlation_id")
    return correlation_id if isinstance(correlation_id, str) else None


class DaemonController:
    def __init__(
        self,
        config: ClientConfig,
        *,
        data_root: Path | None = None,
        workspace_source: WorkspaceSource | None = None,
        local_features: LocalFeatureRegistry | None = None,
        workspace_bridge: WorkspaceBridge | None = None,
        machine_resolver: MachineResolver = resolve_machine_id,
        token_store: TokenStore | None = None,
        enroll_transport: httpx.BaseTransport | None = None,
        git_watch_source: GitWatchSource | None = None,
        skills_home: Callable[[], Path] = Path.home,
    ) -> None:
        self.config = config
        self._skills_home = skills_home
        self._token_store: TokenStore = token_store or KeyringTokenStore("studio-os")
        self._enroll_transport = enroll_transport
        self.data_root = data_root or default_config_path().parent
        self._machine_resolver = machine_resolver
        self._workspace_source = workspace_source
        self._git_watch_source = git_watch_source
        self.local_features = local_features
        self.workspace_bridge = workspace_bridge
        self._setup = SetupBridge(
            config,
            self._token_store,
            home=skills_home,
            roots=self._workspace_roots,
            targets=lambda: main_targets(self._project_repo_targets()),
        )
        self.library_hooks = LibraryHooksBridge(
            config,
            self._token_store,
            home=skills_home,
            targets=self._project_repo_targets,
        )
        self._runtime: DaemonRuntime | None = None
        self.sync = SyncBridge(
            config,
            self._token_store,
            home=skills_home,
            data_root=self.data_root,
            targets=self._project_repo_targets,
            runtime=lambda: self._runtime,
            hooks=self.library_hooks,
        )
        self._thread: threading.Thread | None = None
        self._failure: BaseException | None = None
        self._lock = threading.RLock()

    def _run_runtime(self, runtime: DaemonRuntime) -> None:
        try:
            asyncio.run(runtime.run())
        except BaseException as exc:  # noqa: BLE001
            with self._lock:
                self._failure = exc
            _LOGGER.exception("daemon runtime stopped unexpectedly")

    def _status(self) -> DaemonStatus:
        with self._lock:
            runtime = self._runtime
            thread = self._thread
            failure = self._failure
        if runtime is None or thread is None:
            return DaemonStatus(state=DaemonRunState.STOPPED)
        health_status = runtime.health().status
        if thread.is_alive():
            if health_status.state is DaemonRunState.STOPPED:
                return DaemonStatus(state=DaemonRunState.STARTING)
            return health_status
        if isinstance(failure, AlreadyRunningError):
            return DaemonStatus(state=DaemonRunState.UNAVAILABLE)
        if isinstance(failure, OutboxIdentityError):
            from studio_contracts.local.daemon_control import CrashInfo

            return DaemonStatus(
                state=DaemonRunState.CRASHED,
                last_crash=CrashInfo(
                    crashed_at=_now(),
                    recoveries_attempted=0,
                    error=LocalError(
                        code=LocalErrorCode.IDENTITY_MISMATCH,
                        message=(
                            "A legacy outbox holds queued work without an identity. "
                            "Review it in the Dashboard (Réglages › Synchronisation › Envois)."
                        ),
                        component=ComponentId.DAEMON,
                        retryable=False,
                    ),
                ),
            )
        if failure is not None:
            from studio_contracts.local.daemon_control import CrashInfo

            return DaemonStatus(
                state=DaemonRunState.CRASHED,
                last_crash=CrashInfo(
                    crashed_at=_now(),
                    recoveries_attempted=0,
                    error=LocalError(
                        code=LocalErrorCode.INTERNAL_ERROR,
                        message="The daemon runtime stopped unexpectedly.",
                        component=ComponentId.DAEMON,
                        retryable=True,
                    ),
                ),
            )
        return DaemonStatus(state=DaemonRunState.STOPPED)

    def control(self, request: DaemonControlRequest) -> DaemonControlResult:
        if request.profile != self._profile():
            return self._result(
                request,
                DaemonControlOutcome.IDENTITY_MISMATCH,
                LocalErrorCode.IDENTITY_MISMATCH,
                "The requested profile does not match the daemon configuration.",
            )
        current = self._status()
        if request.expected_instance_id is not None and (
            current.instance is None or current.instance.instance_id != request.expected_instance_id
        ):
            return self._result(
                request,
                DaemonControlOutcome.FAILED,
                LocalErrorCode.INVALID_REQUEST,
                "The daemon instance changed; refresh status before retrying.",
            )
        if (
            request.action in {DaemonAction.STOP, DaemonAction.RESTART}
            and current.instance is not None
            and current.instance.ownership is DaemonOwnership.EXTERNAL
            and not request.confirm_external
        ):
            return self._result(
                request,
                DaemonControlOutcome.FAILED,
                LocalErrorCode.INVALID_REQUEST,
                "Stopping an externally owned daemon requires explicit confirmation.",
            )
        if request.action is DaemonAction.STATUS:
            return DaemonControlResult(
                action=request.action,
                outcome=DaemonControlOutcome.OK,
                status=self._status(),
            )
        if request.action in {DaemonAction.START, DaemonAction.ATTACH}:
            return self._start_or_attach(request)
        if request.action is DaemonAction.STOP:
            return self._stop(request)
        if request.action is DaemonAction.RESTART:
            stopped = self._stop(request)
            if stopped.outcome is DaemonControlOutcome.FAILED:
                return stopped
            return self._start_or_attach(request)
        return self._result(
            request,
            DaemonControlOutcome.FAILED,
            LocalErrorCode.INVALID_REQUEST,
            "Unsupported daemon action.",
        )

    def health(self, request: DaemonHealthRequest) -> DaemonHealth:
        if request.profile != self._profile():
            raise ValueError("profile mismatch")
        with self._lock:
            runtime = self._runtime
        if runtime is None:
            runtime = DaemonRuntime(
                self.config,
                data_root=self.data_root,
                ownership=DaemonOwnership.DESKTOP_STARTED,
            )
        health = runtime.health()
        if (
            request.expected_instance_id is not None
            and health.status.instance is not None
            and request.expected_instance_id != health.status.instance.instance_id
        ):
            raise ValueError("instance mismatch")
        return health

    def skills_check(self) -> SkillsCheckResult:
        return check_skills(self.config, self._token_store, home=self._skills_home())

    def hooks_check(self) -> SetupHooksCheckResult:
        return check_hooks(self.config, self._token_store, home=self._skills_home())

    def skills_preview(self, request: SkillsPreviewRequest | None = None) -> SkillsPreviewResult:
        selection = request.selection if request is not None else None
        return preview_skills(
            self.config,
            self._token_store,
            home=self._skills_home(),
            selection=(
                {
                    ("agent_definition" if kind.value == "agent" else kind.value): keys
                    for kind, keys in selection.items()
                }
                if selection is not None
                else None
            ),
        )

    def skills_apply(self, request: SkillsApplyRequest) -> SkillsApplyResult:
        return apply_skills(
            self.config,
            self._token_store,
            request,
            home=self._skills_home(),
            data_root=self.data_root,
        )

    def skills_configure(self, request: SkillsConfigureRequest) -> SkillsSyncStatus:
        return configure_skills(
            self.config,
            self._token_store,
            request,
            home=self._skills_home(),
            data_root=self.data_root,
        )

    def skills_status(self) -> SkillsSyncStatus:
        return skills_status(
            self.config,
            self._token_store,
            home=self._skills_home(),
            data_root=self.data_root,
        )

    def project_projections_status(self) -> ProjectProjectionsStatus:
        return project_projections_status(self.data_root)

    def project_projections_apply(
        self, request: ProjectProjectionsApplyRequest
    ) -> ProjectProjectionsApplyResult:
        runtime = self._runtime
        if runtime is None:
            raise ValueError("the daemon runtime is not running")
        return apply_project_update(
            self.config,
            self._token_store,
            runtime.project_repo_targets(),
            self.data_root,
            request.workspace_id,
            home=self._skills_home(),
        )

    def _project_repo_targets(self) -> list[RepoTarget]:
        runtime = self._runtime
        return [] if runtime is None else runtime.project_repo_targets()

    def _workspace_roots(self) -> tuple[Path, ...]:
        features = self.local_features
        return () if features is None else features.workspace_roots()

    def setup_plan(self) -> SetupPlan:
        return self._setup.plan()

    def setup_apply(self, request: SetupApplyRequest) -> SetupApplyResult:
        return self._setup.apply(request)

    def launch_settings(self) -> LaunchSettingsView:
        return get_launch_settings(self.config, self.data_root)

    def save_launch_settings(self, request: LaunchSettingsSaveRequest) -> LaunchSettingsView:
        return save_launch_settings(self.config, self.data_root, request)

    def improvement_account(
        self,
        resume: bool = False,
        analyst: bool | None = None,
        trial: ImprovementTrialRequest | None = None,
    ) -> ImprovementAccountView:
        now = datetime.now(UTC)
        with improvement_account.open_account(self.data_root) as store:
            if resume:
                improvement_account.resume(store, now)
            if analyst is not None:
                improvement_account.enable_analyst(store, now, analyst)
            if trial is not None:
                improvement_account.decide_trial(store, now, trial.trial_id, trial.accepted)
            return improvement_account.account_view(store, now)

    def identity_view(self) -> IdentityView:
        profile = self._profile()
        reference = SecretReference(
            ref_id=f"sr-machine-{profile.profile_id}",
            kind=SecretKind.MACHINE_CREDENTIAL,
            store=SecretStore.OS_KEYRING,
            lookup_key=f"studio-os.machine.{profile.profile_id}",
            profile=profile,
        )
        try:
            present = self._token_store.get_token(profile.server_origin) is not None
            status = SecretStatus.PRESENT if present else SecretStatus.ABSENT
            error = None
            if not present:
                error = LocalError(
                    code=LocalErrorCode.SECRET_ABSENT,
                    message="No machine credential is stored.",
                    component=ComponentId.SECRET_STORE,
                    retryable=False,
                )
        except Exception:  # noqa: BLE001
            status = SecretStatus.KEYRING_UNAVAILABLE
            error = LocalError(
                code=LocalErrorCode.KEYRING_UNAVAILABLE,
                message="The OS keyring is not usable.",
                component=ComponentId.SECRET_STORE,
                retryable=False,
            )
        return IdentityView(
            profile=profile,
            secrets=[
                SecretReferenceStatus(
                    reference=reference,
                    status=status,
                    checked_at=_now(),
                    error=error,
                )
            ],
            workstation_name=workstation_name(),
        )

    def enroll(self, request: IdentityEnrollRequest) -> IdentityEnrollResult:
        """A5 self-service enrollment (DEC-0130): see `daemon.enrollment`."""
        outcome = enroll_machine(
            self.config,
            self._profile(),
            request,
            self._token_store,
            transport=self._enroll_transport,
        )
        if outcome.machine_id is not None:
            self._adopt_enrolled_identity(outcome.machine_id)
        return IdentityEnrollResult(
            outcome=IdentityEnrollOutcome.ENROLLED
            if outcome.machine_id is not None
            else IdentityEnrollOutcome.ALREADY_ENROLLED,
            machine_id=outcome.machine_id,
            view=self.identity_view(),
        )

    def forget_identity(self, request: IdentityForgetRequest) -> IdentityForgetResult:
        profile = self._profile()
        if request.profile != profile:
            raise EnrollmentError(
                LocalError(
                    code=LocalErrorCode.WRONG_PROFILE,
                    message="The profile belongs to another server than this daemon's.",
                    component=ComponentId.DAEMON,
                    retryable=False,
                )
            )
        with self._lock:
            had_identity = self.config.machine_id is not None
            running = self._thread is not None and self._thread.is_alive()
        if running:
            self._stop(DaemonControlRequest(action=DaemonAction.STOP, profile=profile))
        try:
            had_token = self._token_store.get_token(profile.server_origin) is not None
            self._token_store.clear_token(profile.server_origin)
        except Exception:  # noqa: BLE001
            _LOGGER.warning("machine credential not cleared", exc_info=True)
            had_token = False
        try:
            from studio_client.daemon.machine_identity import _cache_path

            _cache_path(self.config, self.data_root).unlink(missing_ok=True)
        except OSError:
            _LOGGER.warning("machine identity cache not removable", exc_info=True)
        with self._lock:
            self.config = self.config.model_copy(update={"machine_id": None})
        forgotten = had_identity or had_token
        return IdentityForgetResult(
            outcome=IdentityForgetOutcome.FORGOTTEN
            if forgotten
            else IdentityForgetOutcome.NOTHING_TO_FORGET,
            view=self.identity_view(),
        )

    def _adopt_enrolled_identity(self, machine_id: UUID) -> None:
        with self._lock:
            previous = self.config.machine_id
            running = self._thread is not None and self._thread.is_alive()
            if previous == machine_id and running:
                return
            self.config = self.config.model_copy(update={"machine_id": machine_id})
            should_start = running or previous is None
        try:
            from studio_client.daemon.machine_identity import _cache_path, _fingerprint

            token = self._token_store.get_token(self._profile().server_origin)
            if token:
                from studio_client.daemon.machine_identity import _write_cache

                _write_cache(
                    _cache_path(self.config, self.data_root), _fingerprint(token), machine_id
                )
        except Exception:  # noqa: BLE001
            _LOGGER.warning("enrolled identity cache not writable", exc_info=True)
        if not should_start:
            return
        if running:
            self._stop(DaemonControlRequest(action=DaemonAction.STOP, profile=self._profile()))
        result = self._start_or_attach(
            DaemonControlRequest(action=DaemonAction.START, profile=self._profile())
        )
        if result.outcome not in {DaemonControlOutcome.OK, DaemonControlOutcome.ALREADY_RUNNING}:
            _LOGGER.warning("daemon did not start after enrollment: %s", result.outcome)

    def close(self, *, persist: bool = False) -> None:
        if persist:
            return
        request = DaemonControlRequest(action=DaemonAction.STOP, profile=self._profile())
        self._stop(request)

    def _profile(self) -> ProfileRef:
        from studio_client.daemon.runtime import server_origin

        return ProfileRef(
            profile_id=self.config.profile_id,
            server_origin=server_origin(self.config.api_base_url),
        )

    async def _refresh_local_features(self) -> None:
        features = self.local_features
        if features is not None:
            await features.refresh_async(self._profile())

    def _start_or_attach(self, request: DaemonControlRequest) -> DaemonControlResult:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                outcome = (
                    DaemonControlOutcome.ALREADY_RUNNING
                    if request.action is DaemonAction.START
                    else DaemonControlOutcome.OK
                )
                error = None
                if outcome is DaemonControlOutcome.ALREADY_RUNNING:
                    error = LocalError(
                        code=LocalErrorCode.DAEMON_ALREADY_RUNNING,
                        message="A daemon already runs for this profile; attach to it.",
                        component=ComponentId.DAEMON,
                        retryable=False,
                    )
                return DaemonControlResult(
                    action=request.action,
                    outcome=outcome,
                    status=self._status(),
                    error=error,
                )
            if self.config.machine_id is None:
                machine_id = self._machine_resolver(self.config, self.data_root)
                if machine_id is not None:
                    self.config = self.config.model_copy(update={"machine_id": machine_id})
            if self.config.machine_id is None:
                return self._result(
                    request,
                    DaemonControlOutcome.UNAVAILABLE,
                    LocalErrorCode.DAEMON_UNAVAILABLE,
                    "This machine's identity is unknown (no stored credential or "
                    "server unreachable); the daemon runtime cannot start.",
                )
            runtime = DaemonRuntime(
                self.config,
                data_root=self.data_root,
                ownership=DaemonOwnership.DESKTOP_STARTED,
                workspace_source=self._workspace_source,
                git_watch_source=self._git_watch_source,
                git_change_listener=(
                    None if self.local_features is None else self.local_features.on_git_change
                ),
                workspace_refresh_listener=(
                    None if self.local_features is None else self._refresh_local_features
                ),
                token_store=self._token_store,
                skills_home=self._skills_home,
            )
            self._runtime = runtime
            self._failure = None
            self._thread = threading.Thread(
                target=self._run_runtime,
                args=(runtime,),
                name="studio-daemon-runtime",
                daemon=False,
            )
            self._thread.start()
        return DaemonControlResult(
            action=request.action,
            outcome=DaemonControlOutcome.OK,
            status=self._status(),
        )

    def _stop(self, request: DaemonControlRequest) -> DaemonControlResult:
        with self._lock:
            runtime = self._runtime
            thread = self._thread
        if runtime is None or thread is None or not thread.is_alive():
            return DaemonControlResult(
                action=request.action,
                outcome=DaemonControlOutcome.NOT_RUNNING,
                status=DaemonStatus(state=DaemonRunState.STOPPED),
            )
        timeout_seconds = request.timeout_ms / 1000
        drain_budget = timeout_seconds / 2 if request.drain_outbox else 0
        drained = runtime.request_stop(
            drain_outbox=request.drain_outbox,
            timeout_seconds=drain_budget,
        )
        thread.join(timeout_seconds - drain_budget)
        if thread.is_alive():
            return self._result(
                request,
                DaemonControlOutcome.FAILED,
                LocalErrorCode.TIMEOUT,
                "The daemon did not stop within the requested timeout.",
            )
        with self._lock:
            self._runtime = None
            self._thread = None
        if not drained:
            return self._result(
                request,
                DaemonControlOutcome.FAILED,
                LocalErrorCode.TIMEOUT,
                "The daemon stopped, but its outbox could not be drained in time.",
            )
        return DaemonControlResult(
            action=request.action,
            outcome=DaemonControlOutcome.OK,
            status=DaemonStatus(state=DaemonRunState.STOPPED),
        )

    def _result(
        self,
        request: DaemonControlRequest,
        outcome: DaemonControlOutcome,
        code: LocalErrorCode,
        message: str,
    ) -> DaemonControlResult:
        return DaemonControlResult(
            action=request.action,
            outcome=outcome,
            status=self._status(),
            error=LocalError(
                code=code,
                message=message,
                component=ComponentId.DAEMON,
                retryable=False,
            ),
        )


class BridgeService:
    def __init__(self, controller: DaemonController) -> None:
        self.controller = controller
        self._granted_capabilities: set[str] = set()

    def handle_line(self, line: str) -> dict[str, Any]:
        if len(line.encode("utf-8")) > MAX_MESSAGE_BYTES:
            return self._error(None, None, LocalErrorCode.INVALID_REQUEST, "Request too large.")
        try:
            request = BridgeRequest.model_validate_json(line)
        except ValidationError:
            return self._error(
                None,
                _peek_correlation_id(line),
                LocalErrorCode.INVALID_REQUEST,
                "Invalid request.",
            )
        if request.command not in SERVED:
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.NOT_SUPPORTED,
                "Command is not served by the daemon.",
            )
        capability_error = check_capability(request.command, self._granted_capabilities)
        if capability_error is not None:
            return self._local_error(request, capability_error)
        if (
            request.command is BridgeCommand.SKILLS_APPLY
            and request.payload.get("resolutions") is not None
            and "skills.resolve" not in self._granted_capabilities
        ):
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.CAPABILITY_MISSING,
                "Targeted skill resolutions require the skills.resolve capability.",
            )
        if (
            request.command is BridgeCommand.SKILLS_APPLY
            and any(
                isinstance(resolution, dict) and resolution.get("kind", "skill") != "skill"
                for resolution in request.payload.get("resolutions") or []
            )
            and "skills.definitions" not in self._granted_capabilities
        ):
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.CAPABILITY_MISSING,
                "Rule and agent resolutions require the skills.definitions capability.",
            )
        if (
            request.command is BridgeCommand.SKILLS_APPLY
            and any(
                isinstance(resolution, dict) and resolution.get("choice") == "publish"
                for resolution in request.payload.get("resolutions") or []
            )
            and "skills.publish" not in self._granted_capabilities
        ):
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.CAPABILITY_MISSING,
                "The publish choice requires the skills.publish capability.",
            )
        if request.command in _LOCAL_FEATURE_COMMANDS and self.controller.local_features is None:
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.NOT_SUPPORTED,
                "This daemon does not host local knowledge, code graph or harness features.",
            )
        if request.command in _WORKSPACE_COMMANDS and self.controller.workspace_bridge is None:
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.NOT_SUPPORTED,
                "This daemon does not host workspace configuration.",
            )
        try:
            payload = self._answer(request)
        except (ValidationError, ValueError):
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.INVALID_REQUEST,
                "The request payload is invalid.",
            )
        except WorkspaceStoreError as error:
            return self._local_error(request, _workspace_error(error))
        except LocalFeatureError as error:
            return self._local_error(request, error.error)
        except EnrollmentError as error:
            return self._local_error(request, error.error)
        except OutboxIdentityError:
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.IDENTITY_MISMATCH,
                "Queued work belongs to another identity.",
            )
        except Exception:  # noqa: BLE001
            _LOGGER.exception("bridge request failed")
            return self._error(
                request,
                request.correlation_id,
                LocalErrorCode.INTERNAL_ERROR,
                "The daemon could not complete the request.",
            )
        if isinstance(payload, HandshakeResponse):
            self._granted_capabilities = set(payload.granted_capabilities)
        payload_data = payload.model_dump(mode="json")
        if (
            request.command is BridgeCommand.SKILLS_PREVIEW
            and "skills.resolve" not in self._granted_capabilities
        ):
            for entry in payload_data["skills"]:
                entry.pop("preview_hash", None)
        if (
            request.command is BridgeCommand.SKILLS_PREVIEW
            and "skills.definitions" not in self._granted_capabilities
        ):
            payload_data["skills"] = [
                entry for entry in payload_data["skills"] if entry.get("kind") == "skill"
            ]
            for entry in payload_data["skills"]:
                entry.pop("kind", None)
        response = BridgeResponse(
            message_id=_message_id(),
            correlation_id=request.correlation_id,
            request_id=request.message_id,
            sent_at=_now(),
            command=request.command,
            payload=payload_data,
        )
        return response.model_dump(mode="json")

    @staticmethod
    def _local_error(request: BridgeRequest, error: LocalError) -> dict[str, Any]:
        response = BridgeErrorMessage(
            message_id=_message_id(),
            correlation_id=request.correlation_id,
            request_id=request.message_id,
            sent_at=_now(),
            error=error.model_copy(update={"correlation_id": request.correlation_id}),
        )
        return response.model_dump(mode="json")

    def _answer(self, request: BridgeRequest) -> LocalContractModel:
        if request.command is BridgeCommand.RUNTIME_HANDSHAKE:
            return negotiate(
                HandshakeRequest.model_validate(request.payload),
                PeerInfo.model_validate(
                    {
                        "role": "daemon",
                        "protocol": {
                            "minimum": {"major": 1, "minor": 0},
                            "maximum": {"major": 1, "minor": 0},
                        },
                        "component_version": DAEMON_VERSION,
                        "capabilities": [
                            "daemon.control",
                            "daemon.health",
                            "identity.view",
                            "identity.enroll",
                            "skills.read",
                            "skills.apply",
                            "skills.resolve",
                            "skills.definitions",
                            "skills.publish",
                            "setup.plan",
                            "setup.apply",
                            "hooks.manage",
                            "sync.manage",
                            "launch.settings",
                            "improvement.account",
                            *(
                                WORKSPACE_CAPABILITIES
                                if self.controller.workspace_bridge is not None
                                else ()
                            ),
                            *(
                                FEATURE_CAPABILITIES
                                if self.controller.local_features is not None
                                else ()
                            ),
                        ],
                    }
                ),
                correlation_id=request.correlation_id,
            )
        if request.command is BridgeCommand.DAEMON_HEALTH:
            return self.controller.health(DaemonHealthRequest.model_validate(request.payload))
        if request.command is BridgeCommand.IDENTITY_GET_VIEW:
            return self.controller.identity_view()
        if request.command is BridgeCommand.IDENTITY_ENROLL:
            return self.controller.enroll(IdentityEnrollRequest.model_validate(request.payload))
        if request.command is BridgeCommand.IDENTITY_FORGET:
            return self.controller.forget_identity(
                IdentityForgetRequest.model_validate(request.payload)
            )
        if request.command is BridgeCommand.SKILLS_CHECK:
            SkillsCheckRequest.model_validate(request.payload)
            return self.controller.skills_check()
        if request.command is BridgeCommand.SETUP_HOOKS_CHECK:
            SetupHooksCheckRequest.model_validate(request.payload)
            return self.controller.hooks_check()
        if request.command is BridgeCommand.SKILLS_PREVIEW:
            preview_request = SkillsPreviewRequest.model_validate(request.payload)
            return self.controller.skills_preview(preview_request)
        if request.command is BridgeCommand.SKILLS_APPLY:
            apply_request = SkillsApplyRequest.model_validate(request.payload)
            return self.controller.skills_apply(apply_request)
        if request.command is BridgeCommand.SKILLS_CONFIGURE:
            return self.controller.skills_configure(
                SkillsConfigureRequest.model_validate(request.payload)
            )
        if request.command is BridgeCommand.SKILLS_STATUS:
            from studio_contracts.local.bridge import EmptyPayload

            EmptyPayload.model_validate(request.payload)
            return self.controller.skills_status()
        if request.command is BridgeCommand.PROJECT_PROJECTIONS_STATUS:
            from studio_contracts.local.bridge import EmptyPayload

            EmptyPayload.model_validate(request.payload)
            return self.controller.project_projections_status()
        if request.command is BridgeCommand.PROJECT_PROJECTIONS_APPLY:
            return self.controller.project_projections_apply(
                ProjectProjectionsApplyRequest.model_validate(request.payload)
            )
        if request.command is BridgeCommand.SETUP_PLAN:
            SetupPlanRequest.model_validate(request.payload)
            return self.controller.setup_plan()
        if request.command is BridgeCommand.SETUP_APPLY:
            return self.controller.setup_apply(SetupApplyRequest.model_validate(request.payload))
        if request.command is BridgeCommand.LIBRARY_HOOKS_LIST:
            LibraryHooksListRequest.model_validate(request.payload)
            return self.controller.library_hooks.list()
        if request.command is BridgeCommand.LIBRARY_HOOKS_GET:
            return self.controller.library_hooks.get(
                LibraryHookGetRequest.model_validate(request.payload)
            )
        if request.command is BridgeCommand.LIBRARY_HOOKS_ENABLE:
            return self.controller.library_hooks.enable(
                LibraryHookEnableRequest.model_validate(request.payload)
            )
        if request.command is BridgeCommand.LIBRARY_HOOKS_DISABLE:
            return self.controller.library_hooks.disable(
                LibraryHookDisableRequest.model_validate(request.payload)
            )
        if request.command is BridgeCommand.LAUNCH_GET_SETTINGS:
            LaunchSettingsRequest.model_validate(request.payload)
            return self.controller.launch_settings()
        if request.command is BridgeCommand.LAUNCH_SAVE_SETTINGS:
            return self.controller.save_launch_settings(
                LaunchSettingsSaveRequest.model_validate(request.payload)
            )
        if request.command is BridgeCommand.IMPROVEMENT_GET_ACCOUNT:
            ImprovementAccountRequest.model_validate(request.payload)
            return self.controller.improvement_account()
        if request.command is BridgeCommand.IMPROVEMENT_RESUME:
            ImprovementResumeRequest.model_validate(request.payload)
            return self.controller.improvement_account(resume=True)
        if request.command is BridgeCommand.IMPROVEMENT_SET_ANALYST:
            wanted = ImprovementAnalystRequest.model_validate(request.payload)
            return self.controller.improvement_account(analyst=wanted.enabled)
        if request.command is BridgeCommand.IMPROVEMENT_DECIDE_TRIAL:
            decision = ImprovementTrialRequest.model_validate(request.payload)
            return self.controller.improvement_account(trial=decision)
        if request.command in _SYNC_COMMANDS:
            return self._sync(request)
        if request.command in _WORKSPACE_COMMANDS:
            return self._workspace(request)
        if request.command in _LOCAL_FEATURE_COMMANDS:
            return self._local_feature(request)
        return self.controller.control(DaemonControlRequest.model_validate(request.payload))

    def _sync(self, request: BridgeRequest) -> LocalContractModel:
        sync = self.controller.sync
        payload = BRIDGE_COMMANDS[request.command].request.model_validate(request.payload)
        match payload:
            case SyncOverviewRequest():
                return sync.overview()
            case SyncCompareRequest():
                return sync.compare(payload.target)
            case SyncResolveRequest():
                return sync.resolve(payload)
            case SyncRevertRequest():
                return sync.revert(payload)
            case SyncRestoreRequest():
                return sync.restore(payload)
            case SyncMigrationPreviewRequest():
                return sync.migration_preview(payload.workspace_id)
            case SyncMigrationApplyRequest():
                return sync.migration_apply(payload)
            case SyncMigrationUndoRequest():
                return sync.migration_undo(payload)
            case SyncPendingRequest():
                return sync.pending()
            case SyncPendingActionRequest():
                return sync.pending_action(payload)
            case SyncLegacyActionRequest():
                return sync.legacy_action(payload)
            case SyncAutoLinkRequest():
                return sync.auto_link(payload)
            case SyncHookDecisionRequest():
                return sync.hook_decision(payload)
        raise AssertionError(request.command)

    def _workspace(self, request: BridgeRequest) -> LocalContractModel:
        bridge = self.controller.workspace_bridge
        assert bridge is not None
        payload = request.payload
        profile = self.controller._profile()
        if request.command is BridgeCommand.WORKSPACE_LIST:
            return bridge.list(profile)
        if request.command is BridgeCommand.WORKSPACE_LIST_DETECTED:
            return bridge.list_detected(profile)
        if request.command is BridgeCommand.WORKSPACE_LIST_IGNORED:
            return bridge.list_ignored(profile)
        if request.command is BridgeCommand.WORKSPACE_VALIDATE:
            return bridge.validate(
                WorkspaceValidateRequest.model_validate(payload).workspace_id, profile
            )
        if request.command is BridgeCommand.WORKSPACE_GET_CONFIG:
            return bridge.get_config(
                WorkspaceGetConfigRequest.model_validate(payload).workspace_id, profile
            )
        if request.command is BridgeCommand.WORKSPACE_CONFIRM_ROOTS:
            return bridge.confirm(WorkspaceConfirmRootsRequest.model_validate(payload))
        if request.command is BridgeCommand.WORKSPACE_GIT_STATUS:
            return bridge.git_status(WorkspaceScope.model_validate(payload), profile)
        result: LocalContractModel
        if request.command is BridgeCommand.WORKSPACE_DETACH:
            result = bridge.detach(WorkspaceScope.model_validate(payload), profile)
        elif request.command is BridgeCommand.WORKSPACE_ADOPT:
            result = bridge.adopt(WorkspaceScope.model_validate(payload), profile)
        else:
            result = bridge.save(WorkspaceSaveConfigRequest.model_validate(payload), profile)
        features = self.controller.local_features
        if features is not None:
            features.refresh(profile)
        return result

    def _local_feature(self, request: BridgeRequest) -> LocalContractModel:
        features = self.controller.local_features
        assert features is not None
        payload = request.payload
        if request.command is BridgeCommand.KNOWLEDGE_STATUS:
            return features.knowledge_status(WorkspaceScope.model_validate(payload))
        if request.command is BridgeCommand.KNOWLEDGE_INIT_VAULT:
            return features.knowledge_init_vault(KnowledgeInitVaultRequest.model_validate(payload))
        if request.command is BridgeCommand.KNOWLEDGE_SEARCH:
            return features.knowledge_search(KnowledgeSearchRequest.model_validate(payload))
        if request.command is BridgeCommand.KNOWLEDGE_GET_DOCUMENT:
            return features.knowledge_get_document(
                KnowledgeGetDocumentRequest.model_validate(payload)
            )
        if request.command is BridgeCommand.KNOWLEDGE_GRAPH_PAGE:
            return features.knowledge_graph_page(GraphPageRequest.model_validate(payload))
        if request.command is BridgeCommand.KNOWLEDGE_GRAPH_EXPAND:
            return features.knowledge_graph_expand(GraphExpandRequest.model_validate(payload))
        if request.command is BridgeCommand.KNOWLEDGE_REINDEX:
            return features.knowledge_reindex(KnowledgeReindexRequest.model_validate(payload))
        if request.command is BridgeCommand.CODE_GRAPH_STATUS:
            return features.code_graph_status(WorkspaceScope.model_validate(payload))
        if request.command is BridgeCommand.CODE_GRAPH_FIND_SYMBOLS:
            return features.code_graph_search_symbols(CodeSymbolQuery.model_validate(payload))
        if request.command is BridgeCommand.CODE_GRAPH_GRAPH_PAGE:
            return features.code_graph_graph_page(GraphPageRequest.model_validate(payload))
        if request.command is BridgeCommand.CODE_GRAPH_GRAPH_EXPAND:
            return features.code_graph_graph_expand(GraphExpandRequest.model_validate(payload))
        if request.command is BridgeCommand.HARNESS_DETECT:
            return features.harness_detect(WorkspaceScope.model_validate(payload))
        if request.command is BridgeCommand.HARNESS_STATUS:
            return features.harness_status(HarnessStatusRequest.model_validate(payload))
        if request.command is BridgeCommand.HARNESS_LAUNCH_PREVIEW:
            return features.harness_launch_preview(HarnessStatusRequest.model_validate(payload))
        if request.command is BridgeCommand.HARNESS_PREVIEW:
            return features.harness_preview(HarnessPreviewRequest.model_validate(payload))
        if request.command is BridgeCommand.HARNESS_APPLY:
            return features.harness_apply(HarnessApplyRequest.model_validate(payload))
        if request.command is BridgeCommand.HARNESS_ROLLBACK:
            return features.harness_rollback(HarnessRollbackRequest.model_validate(payload))
        if request.command is BridgeCommand.HARNESS_VERIFY:
            return features.harness_verify(HarnessVerifyRequest.model_validate(payload))
        return features.code_graph_reindex(CodeReindexRequest.model_validate(payload))

    @staticmethod
    def _error(
        request: BridgeRequest | None,
        correlation_id: str | None,
        code: LocalErrorCode,
        message: str,
    ) -> dict[str, Any]:
        response = BridgeErrorMessage(
            message_id=_message_id(),
            correlation_id=correlation_id or "unknown",
            request_id=request.message_id if request else None,
            sent_at=_now(),
            error=LocalError(
                code=code,
                message=message,
                component=ComponentId.DAEMON,
                retryable=False,
                correlation_id=correlation_id,
            ),
        )
        return response.model_dump(mode="json")


class SharedBridgeService:
    def __init__(self, controller: DaemonController) -> None:
        self.controller = controller
        self.local = BridgeService(controller)
        key = instance_lock_key(controller._profile())
        control_root = controller.data_root / "control"
        control_root.mkdir(parents=True, exist_ok=True)
        self.registry_path = control_root / f"{key}.json"
        self._instance_lock = InstanceLock(control_root / f"{key}.lock")
        self._owner = self._instance_lock.acquire()
        self._server: socketserver.ThreadingTCPServer | None = None
        self._thread: threading.Thread | None = None
        self._token: str | None = None
        self._sessions: dict[str, BridgeService] = {}
        self._sessions_lock = threading.Lock()
        self._session_id = secrets.token_urlsafe(24)
        if self._owner:
            self._start_server()

    def handle_line(self, line: str) -> dict[str, Any]:
        if self._owner:
            return self.local.handle_line(line)
        return self._proxy(line)

    def close(self, *, persist: bool) -> None:
        if not self._owner:
            return
        if persist:
            while self.controller._status().state not in {
                DaemonRunState.STOPPED,
                DaemonRunState.CRASHED,
                DaemonRunState.UNAVAILABLE,
            }:
                time.sleep(0.2)
        self.controller.close(persist=False)
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=2)
        self.registry_path.unlink(missing_ok=True)
        self._instance_lock.release()

    def _start_server(self) -> None:
        self._token = secrets.token_urlsafe(32)
        sessions = self._sessions
        sessions_lock = self._sessions_lock
        controller = self.controller
        token = self._token

        class Handler(socketserver.StreamRequestHandler):
            def handle(handler_self) -> None:
                raw = handler_self.rfile.readline(MAX_MESSAGE_BYTES + 1024)
                try:
                    envelope = json.loads(raw)
                    if not secrets.compare_digest(envelope.get("token", ""), token):
                        return
                    line = envelope["line"]
                    session_id = envelope["session_id"]
                    if not isinstance(line, str) or not isinstance(session_id, str):
                        return
                    with sessions_lock:
                        session_service = sessions.setdefault(session_id, BridgeService(controller))
                    answer = session_service.handle_line(line)
                    handler_self.wfile.write(
                        json.dumps(answer, separators=(",", ":")).encode() + b"\n"
                    )
                except (json.JSONDecodeError, KeyError, TypeError):
                    return

        class Server(socketserver.ThreadingTCPServer):
            allow_reuse_address = False
            daemon_threads = True

        server = Server(("127.0.0.1", 0), Handler)
        self._server = server
        registry = {
            "pid": os.getpid(),
            "port": server.server_address[1],
            "token": token,
        }
        temporary = self.registry_path.with_suffix(".tmp")
        temporary.write_text(json.dumps(registry), encoding="utf-8")
        try:
            temporary.chmod(0o600)
        except OSError:
            pass
        temporary.replace(self.registry_path)
        self._thread = threading.Thread(
            target=server.serve_forever,
            name="studio-daemon-control",
            daemon=True,
        )
        self._thread.start()

    def _proxy(self, line: str) -> dict[str, Any]:
        deadline = time.monotonic() + 2
        while True:
            try:
                registry = json.loads(self.registry_path.read_text(encoding="utf-8"))
                with socket.create_connection(
                    ("127.0.0.1", int(registry["port"])), timeout=2
                ) as connection:
                    envelope = json.dumps(
                        {
                            "token": registry["token"],
                            "session_id": self._session_id,
                            "line": line,
                        },
                        separators=(",", ":"),
                    ).encode()
                    connection.sendall(envelope + b"\n")
                    response = connection.makefile("rb").readline(MAX_MESSAGE_BYTES + 1)
                if not response or len(response) > MAX_MESSAGE_BYTES:
                    raise OSError("invalid daemon control response")
                parsed = json.loads(response)
                if not isinstance(parsed, dict):
                    raise OSError("invalid daemon control response")
                return parsed
            except (OSError, ValueError, KeyError, json.JSONDecodeError):
                if time.monotonic() >= deadline:
                    return BridgeService._error(
                        None,
                        None,
                        LocalErrorCode.DAEMON_UNAVAILABLE,
                        "The existing daemon control endpoint is unavailable.",
                    )
                time.sleep(0.05)


def ensure_utf8_stdio(source: TextIO, destination: TextIO) -> None:
    for stream in (source, destination):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="strict")
            except Exception:
                pass


def serve_streams(
    service: BridgeService | SharedBridgeService,
    source: TextIO,
    destination: TextIO,
) -> None:
    ensure_utf8_stdio(source, destination)
    for line in source:
        if not line.strip():
            continue
        answer = service.handle_line(line)
        destination.write(json.dumps(answer, separators=(",", ":")) + "\n")
        destination.flush()


def main(
    workspace_source: WorkspaceSource | None = None,
    local_features: LocalFeatureRegistry | None = None,
    workspace_bridge: WorkspaceBridge | None = None,
) -> int:
    data_root = default_config_path().parent
    configure_daemon_logging(data_root)
    try:
        ensure_data_format(data_root)
    except DataFormatError as exc:
        _LOGGER.error("refusing to start: %s", exc)
        return 3
    try:
        desktop_config = desktop_client_config()
    except DesktopOriginError:
        _LOGGER.error("refusing to start: the desktop server origin is invalid")
        return 2
    config = desktop_config or ClientConfig()  # type: ignore[call-arg]
    if desktop_config is not None:
        from studio_client.daemon.runtime import server_origin

        try:
            write_app_origin(data_root, server_origin(desktop_config.api_base_url))
        except OSError:
            _LOGGER.warning("could not record the server origin of the app", exc_info=True)
    if workspace_bridge is None:
        workspace_bridge = WorkspaceBridge(data_root, RootConfirmationService())
    if workspace_source is None:
        workspace_source = registry_watch_source(data_root)
    controller = DaemonController(
        config,
        data_root=data_root,
        workspace_source=workspace_source,
        local_features=local_features,
        workspace_bridge=workspace_bridge,
        git_watch_source=lambda: reload_git_watches(config.api_base_url),
    )
    if local_features is not None:
        local_features.start(controller._profile())
    service = SharedBridgeService(controller)
    persist = os.environ.get("STUDIO_DAEMON_PERSIST") == "1"
    if service._owner and os.environ.get("STUDIO_DAEMON_AUTOSTART") == "1":
        controller.control(
            DaemonControlRequest(action=DaemonAction.START, profile=controller._profile())
        )
    try:
        serve_streams(service, sys.stdin, sys.stdout)
    finally:
        service.close(persist=persist)
        if local_features is not None:
            local_features.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
