/**
 * One simple Desktop status, with details on demand.
 *
 * The shell shows a single pill (« Tout est synchronisé », « Serveur injoignable »…) and
 * leaves the detail to Settings › Application. This module only summarises
 * states the contracts already define; it never invents a daemon or provider
 * state. Priority (first match wins): protocol incompatible, server
 * unreachable, session expired, daemon unavailable, restart pending, connected.
 */
import type { BridgeAnswer } from "./platform/contracts";
import type {
  DaemonHealth,
  DaemonRunState,
  RuntimeServiceCondition,
} from "./platform/generated/local-contracts.generated";
import type { ConnectionSnapshot } from "./connection";
import { connectionStatusHtml, type ConnectionAction, type ConnectionView } from "./shell";

export type CompatibilityState = "ok" | "incompatible" | "unknown";

/** What the local daemon reported (P1 `daemon.status`), or why it could not. */
export type DaemonSummary =
  | { kind: "unknown" }
  | { kind: "state"; state: DaemonRunState; health?: HealthSummary | null }
  | { kind: "error"; code: string };

/**
 * `daemon.health` (P4, additive) reduced to what the UI shows. `null` on the
 * summary means the daemon does not offer the capability (older daemon): the
 * health block is then simply absent, never an error.
 */
export interface HealthSummary {
  heartbeat: RuntimeServiceCondition;
  outboxReplay: RuntimeServiceCondition;
  gitWatchers: { total: number; healthy: number };
  observedAt: string;
}

export function summarizeHealth(health: DaemonHealth): HealthSummary {
  const watchers = health.git_watchers ?? [];
  return {
    heartbeat: health.heartbeat.condition,
    outboxReplay: health.outbox_replay.condition,
    gitWatchers: { total: watchers.length, healthy: watchers.filter((w) => w.condition === "healthy").length },
    observedAt: health.observed_at,
  };
}

const CONDITION_LABEL: Record<RuntimeServiceCondition, string> = {
  healthy: "Fonctionne",
  stale: "Données anciennes",
  offline: "Hors ligne",
  auth_error: "Authentification refusée",
  server_unavailable: "Serveur indisponible",
  disabled: "Désactivé",
  error: "Erreur",
};

export function conditionLabel(condition: RuntimeServiceCondition): string {
  return CONDITION_LABEL[condition];
}

/**
 * Error codes that are not a daemon answer but a Desktop supervisor state
 * (the Rust shell restarts the daemon a bounded number of times, then stops).
 */
export const DAEMON_RECOVERING = "daemon_recovering";
export const DAEMON_ABANDONED = "daemon_abandoned";

type StatusLevel = "ok" | "info" | "warn" | "error";
export type StatusReason =
  | "protocol_incompatible"
  | "server_unreachable"
  | "auth_expired"
  | "daemon_unavailable"
  | "daemon_recovering"
  | "restart_required"
  | "connecting"
  | "connected";

export interface ShellStatus {
  level: StatusLevel;
  reason: StatusReason;
  label: string;
}

export interface ShellStatusInput {
  connection: ConnectionSnapshot;
  daemon: DaemonSummary;
  compatibility: CompatibilityState;
  restartRequired: boolean;
}

const DAEMON_STATE_LABEL: Record<DaemonRunState, string> = {
  stopped: "Arrêté",
  starting: "Démarrage",
  running: "En marche",
  stopping: "Arrêt en cours",
  recovering: "Reprise en cours",
  crashed: "Arrêté de façon inattendue",
  unavailable: "Indisponible",
  incompatible: "Version incompatible",
};

function isDaemonRunState(value: unknown): value is DaemonRunState {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DAEMON_STATE_LABEL, value);
}

export function summarizeDaemonAnswer(answer: BridgeAnswer): DaemonSummary {
  if (!answer.ok) return { kind: "error", code: answer.error.code };
  const payload = answer.response.payload as { status?: { state?: unknown } | null };
  const state = payload.status?.state;
  if (isDaemonRunState(state)) return { kind: "state", state };
  return { kind: "unknown" };
}

export function daemonLabel(daemon: DaemonSummary): string {
  switch (daemon.kind) {
    case "state":
      return DAEMON_STATE_LABEL[daemon.state];
    case "error":
      if (daemon.code === "not_supported") return "Non disponible dans cette version";
      if (daemon.code === "daemon_unavailable") return "Indisponible";
      if (daemon.code === DAEMON_RECOVERING) return "Reprise en cours";
      if (daemon.code === DAEMON_ABANDONED) return "Abandonné après plusieurs arrêts";
      if (daemon.code === "capability_missing") return "Fonction non négociée";
      if (daemon.code === "daemon_crashed") return "Arrêté de façon inattendue";
      if (daemon.code === "protocol_incompatible") return "Version incompatible";
      if (daemon.code === "feature_disabled") return "Désactivé";
      return "Erreur";
    default:
      return "Inconnu";
  }
}

/** Does the daemon summary deserve the user's attention? `not_supported` does not. */
export function daemonNeedsAttention(daemon: DaemonSummary): boolean {
  if (daemon.kind === "state") {
    return daemon.state === "unavailable" || daemon.state === "crashed" || daemon.state === "incompatible";
  }
  if (daemon.kind === "error") {
    return !["not_supported", "feature_disabled", DAEMON_RECOVERING].includes(daemon.code);
  }
  return false;
}

/** The supervisor is restarting the daemon: a transient state, not an alarm. */
export function daemonRecovering(daemon: DaemonSummary): boolean {
  return (
    (daemon.kind === "state" && (daemon.state === "recovering" || daemon.state === "starting")) ||
    (daemon.kind === "error" && daemon.code === DAEMON_RECOVERING)
  );
}

function daemonIncompatible(daemon: DaemonSummary): boolean {
  return (
    (daemon.kind === "state" && daemon.state === "incompatible") ||
    (daemon.kind === "error" && daemon.code === "protocol_incompatible")
  );
}

export function summarizeShellStatus(input: ShellStatusInput): ShellStatus {
  if (input.compatibility === "incompatible" || daemonIncompatible(input.daemon)) {
    return { level: "error", reason: "protocol_incompatible", label: "Version incompatible" };
  }
  if (input.connection.state === "unreachable") {
    return { level: "error", reason: "server_unreachable", label: "Serveur injoignable" };
  }
  if (input.connection.state === "auth_expired") {
    return { level: "warn", reason: "auth_expired", label: "Session expirée" };
  }
  if (daemonNeedsAttention(input.daemon)) {
    return { level: "warn", reason: "daemon_unavailable", label: "Assistant local indisponible" };
  }
  if (daemonRecovering(input.daemon)) {
    const starting = input.daemon.kind === "state" && input.daemon.state === "starting";
    return {
      level: "info",
      reason: "daemon_recovering",
      label: starting ? "Assistant local en démarrage" : "Assistant local en reprise",
    };
  }
  if (input.restartRequired) {
    return { level: "info", reason: "restart_required", label: "Redémarrage requis" };
  }
  if (input.connection.state === "connected") {
    return { level: "ok", reason: "connected", label: "Tout est synchronisé" };
  }
  return { level: "info", reason: "connecting", label: "Connexion…" };
}

/**
 * The explicit next step shown beside a degraded status (P03-status), or
 * `null` when everything works or the state resolves on its own.
 */
export function statusAction(reason: StatusReason): ConnectionAction | null {
  switch (reason) {
    case "server_unreachable":
      return { kind: "retry", label: "Réessayer" };
    case "auth_expired":
      return { kind: "reconnect", label: "Se reconnecter" };
    case "protocol_incompatible":
    case "daemon_unavailable":
    case "restart_required":
      return { kind: "detail", label: "Voir le détail" };
    default:
      return null;
  }
}

const SERVER_DOWN_NEXT_STEP =
  "Vérifiez votre connexion réseau puis réessayez. Si cela persiste, le serveur Studio OS est sans doute arrêté : prévenez la personne qui l'administre.";

function serverErrorNextStep(detail: string | null): string {
  if (detail && detail.startsWith("http_5")) {
    return `Le serveur répond par une erreur (${detail.slice(5)}) : il redémarre ou est en maintenance. Réessayez dans quelques minutes ; si cela dure, prévenez la personne qui l'administre.`;
  }
  if (detail && detail.startsWith("http_")) {
    return `Le serveur répond de façon inattendue (${detail.slice(5)}) : vérifiez l'adresse du serveur dans Paramètres › Application.`;
  }
  return SERVER_DOWN_NEXT_STEP;
}

/**
 * The human next step for the derived status, one sentence, or `null` when
 * nothing is expected from the user. Derived from the same inputs as the
 * status: never a second connection state.
 */
export function statusNextStep(
  status: ShellStatus,
  connection: ConnectionSnapshot,
  daemon: DaemonSummary,
): string | null {
  switch (status.reason) {
    case "protocol_incompatible":
      return "Mettez à jour Studio OS Desktop : Paramètres › Application › Rechercher une mise à jour. Les fonctions locales restent suspendues d'ici là.";
    case "server_unreachable":
      return serverErrorNextStep(connection.detail);
    case "auth_expired":
      return "Reconnectez-vous pour reprendre ; le travail local en attente est conservé.";
    case "daemon_unavailable":
      if (daemon.kind === "error" && daemon.code === DAEMON_ABANDONED) {
        return "L'assistant local s'est arrêté plusieurs fois de suite : redémarrez l'application. Si cela revient, exportez un diagnostic (Détails techniques) et joignez-le à votre signalement.";
      }
      return "L'assistant local ne répond pas : redémarrez l'application. Le tableau de bord reste utilisable en attendant.";
    case "daemon_recovering":
      return "Patientez quelques secondes : l'assistant local redémarre de lui-même.";
    case "restart_required":
      return "Redémarrez l'application pour utiliser la nouvelle adresse du serveur.";
    case "connected":
      if (daemon.kind === "state" && daemon.health?.heartbeat === "auth_error") {
        return "Le serveur ne reconnaît plus cet appareil : relancez l'assistant de configuration pour le reconnecter.";
      }
      return null;
    default:
      return null;
  }
}

/**
 * Health detail on demand (tooltip): server, local assistant and, when the
 * daemon reports it, synchronisation — kept apart, never merged into one word.
 */
export function statusDetail(connection: ConnectionSnapshot, daemon: DaemonSummary): string {
  const parts = [`Serveur : ${serverStateLabel(connection)}`, `Assistant local : ${daemonLabel(daemon)}`];
  if (daemon.kind === "state" && daemon.health) {
    parts.push(`Synchronisation : ${conditionLabel(daemon.health.outboxReplay)}`);
  }
  return parts.join(" · ");
}

/** The shell's single connection status, linked to the detail page (C4). */
export function shellConnectionView(status: ShellStatus, detail?: string, nextStep?: string | null): ConnectionView {
  const parts = [status.label, detail, nextStep ?? undefined].filter((part): part is string => part !== undefined);
  return {
    level: status.level,
    label: status.label,
    reason: status.reason,
    href: "#/reglages/application",
    title: parts.length > 1 ? parts.join(" — ") : undefined,
    action: statusAction(status.reason),
  };
}

/** The status element: a link to the detail page, never an alarm bell. */
export function shellStatusHtml(status: ShellStatus): string {
  return connectionStatusHtml(shellConnectionView(status));
}

export function serverStateLabel(connection: ConnectionSnapshot): string {
  switch (connection.state) {
    case "connected":
      return "Joignable";
    case "unreachable":
      return connection.detail && connection.detail.startsWith("http_")
        ? `Réponse inattendue (${connection.detail.slice(5)})`
        : "Injoignable";
    case "auth_expired":
      return "Joignable · session expirée";
    case "connecting":
      return "Vérification…";
    default:
      return "Non vérifié";
  }
}
