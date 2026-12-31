/**
 * Ce que l'on sait de la synchronisation, et ce qu'il faut en dire. Une seule
 * lecture pour l'écran, le pied de barre et les pages voisines : le verdict ne
 * peut pas différer d'un endroit à l'autre.
 */
import type { Platform } from "./platform";
import type {
  LibraryHookSummary,
  LibraryHooksListResult,
  LocalError,
  SkillsSyncStatus,
  SyncItem,
  SyncOverview,
  SyncPending,
  SyncProject,
  SyncProjectFile,
  SyncRetired,
  SyncTarget,
} from "./platform/generated/local-contracts.generated";
import { getDesktopShell } from "./desktopShell";
import { call, type HarnessOutcome } from "./harnessApi";
import { daemonNeedsAttention } from "./shellStatus";
import { getSkillsSyncStatus } from "./skillsApi";
import { isPendingInstall, needsChoice, syncOverview, syncPending } from "./syncApi";

export interface SyncFacts {
  overview: SyncOverview | null;
  overviewError: LocalError | null;
  status: SkillsSyncStatus | null;
  hooks: LibraryHooksListResult | null;
  hooksError: LocalError | null;
  pending: SyncPending | null;
  assistantStopped: boolean;
  sessionExpired: boolean;
  offline: boolean;
  outdatedApp: boolean;
}

export type Verdict =
  | "paused"
  | "update"
  | "offline"
  | "failed"
  | "decide"
  | "settle"
  | "retry"
  | "stopped"
  | "running"
  | "ok";

const EXPIRED = new Set(["secret_absent", "secret_revoked"]);
const STOPPED = new Set(["daemon_unavailable"]);

function read<T>(outcome: HarnessOutcome<T> | null): [T | null, LocalError | null] {
  if (outcome === null) return [null, { code: "daemon_unavailable", component: "daemon", message: "", retryable: true }];
  return outcome.ok ? [outcome.value, null] : [null, outcome.error];
}

const quiet = <T>(asked: Promise<HarnessOutcome<T>>): Promise<HarnessOutcome<T> | null> => asked.catch(() => null);

/** Hors ligne, la bibliothèque ne répond pas : l'écran montre le dernier état lu. */
let lastOverview: SyncOverview | null = null;
export const resetSyncFactsForTests = (): void => void (lastOverview = null);

export const listHooks = (platform: Platform): Promise<HarnessOutcome<LibraryHooksListResult>> =>
  call(platform, "library_hooks.list", {});

export async function loadSyncFacts(platform: Platform): Promise<SyncFacts> {
  const [overviewAnswer, statusAnswer, hooksAnswer, pendingAnswer] = await Promise.all([
    quiet(syncOverview(platform)),
    quiet(getSkillsSyncStatus(platform)),
    quiet(listHooks(platform)),
    quiet(syncPending(platform)),
  ]);
  const [overview, overviewError] = read(overviewAnswer);
  const [status, statusError] = read(statusAnswer);
  const [hooks, hooksError] = read(hooksAnswer);
  const [pending] = read(pendingAnswer);
  const shell = getDesktopShell();
  const connection = shell?.monitor.snapshot().state;
  const errors = [overviewError, statusError, hooksError].flatMap((error) => (error ? [error.code] : []));
  const incompatible = shell?.compatibility === "incompatible" || errors.includes("protocol_incompatible");
  const offline = connection === "unreachable";
  if (overview) lastOverview = overview;
  return {
    overview: overview ?? (offline ? lastOverview : null),
    overviewError,
    status,
    hooks,
    hooksError,
    pending,
    outdatedApp: incompatible,
    assistantStopped:
      !incompatible && (errors.some((code) => STOPPED.has(code)) || (shell != null && daemonNeedsAttention(shell.daemon))),
    sessionExpired: connection === "auth_expired" || errors.some((code) => EXPIRED.has(code)),
    offline,
  };
}

/* -- Protections --------------------------------------------------------------- */

export type HookState =
  | "new"
  | "update"
  | "changed"
  | "missing"
  | "refused"
  | "inactive"
  | "unsupported"
  | "retired"
  | "active";

/** L'état d'une protection en une réponse : ce que la personne a accepté passe avant tout. */
export function hookState(hook: LibraryHookSummary, facts: SyncFacts): HookState {
  const refused = (facts.overview?.hook_refusals ?? []).some(
    (row) =>
      row.stable_key === hook.stable_key &&
      (row.workspace_id ?? null) === (hook.workspace_id ?? null) &&
      row.fingerprint === hook.fingerprint,
  );
  if (hook.state === "retired") return "retired";
  if (hook.state === "unapproved" || hook.locally_modified) return "changed";
  if (hook.state === "missing") return "missing";
  if (hook.state === "unsupported") return "unsupported";
  if (hook.workspace_id && inactiveInProject(hook, facts)) return "inactive";
  if (hook.state === "needs_reconsent") return refused ? (hook.installed ? "active" : "refused") : "update";
  if (hook.state === "enabled") return "active";
  return refused ? "refused" : "new";
}

/** Une protection commune du même nom reste en service : celle du projet ne s'exécute pas. */
function inactiveInProject(hook: LibraryHookSummary, facts: SyncFacts): boolean {
  return (
    !hook.installed &&
    (facts.hooks?.hooks ?? []).some(
      (other) => !other.workspace_id && other.stable_key === hook.stable_key && other.installed,
    )
  );
}

export const HOOK_TO_DECIDE: ReadonlySet<HookState> = new Set(["new", "update", "changed", "missing"]);

/* -- Projets ------------------------------------------------------------------- */

const PART = /^\.[^/]+\/(?:skills|rules|agents)\/([^/]+)/;

/** Le nom lisible de l'élément derrière un fichier de projet. */
export const projectElement = (path: string): string => {
  const name = PART.exec(path)?.[1] ?? path.split("/").at(-1) ?? path;
  return name.replace(/\.(md|toml)$/, "");
};

/** Un élément modifié a plusieurs fichiers (deux dossiers, copies de travail) : une seule question. */
export function projectQuestions(project: SyncProject): SyncProjectFile[] {
  const seen = new Set<string>();
  return (project.files ?? []).filter((file) => {
    if (!needsChoice(file.state) || file.kind === "hook") return false;
    const key = `${file.kind}:${projectElement(file.path)}`;
    return !seen.has(key) && seen.add(key) !== undefined;
  });
}

export const trackedCount = (project: SyncProject): number =>
  (project.files ?? []).filter((file) => file.state === "tracked").length;

export const pausedCheckouts = (project: SyncProject): string[] =>
  (project.checkouts ?? []).filter((checkout) => checkout.paused).map((checkout) => checkout.name);

/* -- Décisions ----------------------------------------------------------------- */

export type Decision =
  | { type: "item"; item: SyncItem }
  | { type: "retired"; retired: SyncRetired }
  | { type: "file"; project: SyncProject; file: SyncProjectFile }
  | { type: "hook"; hook: LibraryHookSummary; state: HookState }
  | { type: "tidy"; project: SyncProject };

export function decisions(facts: SyncFacts): Decision[] {
  const hooks = (facts.hooks?.hooks ?? []).map((hook) => ({ type: "hook" as const, hook, state: hookState(hook, facts) }));
  const urgent = (row: { state: HookState }): boolean => row.state === "changed" || row.state === "missing";
  const waiting = hooks.filter((row) => HOOK_TO_DECIDE.has(row.state));
  const projects = facts.overview?.projects ?? [];
  return [
    ...waiting.filter(urgent),
    ...(facts.overview?.items ?? []).filter((item) => needsChoice(item.state)).map((item) => ({ type: "item" as const, item })),
    ...(facts.overview?.retired ?? []).map((retired) => ({ type: "retired" as const, retired })),
    ...projects.flatMap((project) => projectQuestions(project).map((file) => ({ type: "file" as const, project, file }))),
    ...waiting.filter((row) => !urgent(row)),
    ...projects.filter((project) => trackedCount(project) > 0).map((project) => ({ type: "tidy" as const, project })),
  ];
}

export const itemTarget = (item: { kind: SyncItem["kind"]; stable_key: string }): SyncTarget => ({
  kind: item.kind,
  stable_key: item.stable_key,
});
export const fileTarget = (project: SyncProject, file: SyncProjectFile): SyncTarget => ({
  workspace_id: project.workspace_id,
  path: file.path,
});

export const awaitingInstall = (facts: SyncFacts): number =>
  (facts.overview?.items ?? []).filter((item) => isPendingInstall(item.state)).length;
export const toRetry = (facts: SyncFacts): number =>
  (facts.overview?.items ?? []).filter((item) => item.state === "retry").length;
export const redirected = (facts: SyncFacts): boolean =>
  (facts.overview?.items ?? []).some((item) => item.state === "redirected");

export function verdictOf(facts: SyncFacts): Verdict {
  if (facts.outdatedApp) return "update";
  if (facts.assistantStopped || facts.sessionExpired) return "paused";
  if (facts.offline) return "offline";
  if (facts.overview === null) return "failed";
  if (redirected(facts)) return "settle";
  if (decisions(facts).length > 0) return "decide";
  if (toRetry(facts) > 0) return "retry";
  if (!facts.overview.auto_sync) return "stopped";
  if (facts.status?.state === "in_progress") return "running";
  if (facts.status?.state === "not_synced") return "failed";
  // Un message sans nouvelle version refusée : la passe suivante s'en charge.
  return awaitingInstall(facts) > 0 ? "running" : "ok";
}
