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
  | "stale"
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
/** Un autre compte ne doit pas voir ce que le précédent avait lu. */
export const forgetSyncFacts = (): void => {
  lastOverview = null;
  outdateReading();
};

/** Une action part : la lecture en cours décrit l'état d'avant, plus personne ne la rejoint. */
export const outdateReading = (): void => {
  reading = null;
};

let reading: Promise<SyncFacts> | null = null;

const listHooks = (platform: Platform): Promise<HarnessOutcome<LibraryHooksListResult>> =>
  call(platform, "library_hooks.list", {});

/** Relit tout : après une action, une lecture commencée avant elle ne vaut plus rien. */
export function loadSyncFacts(platform: Platform): Promise<SyncFacts> {
  const mine = readSyncFacts(platform).finally(() => {
    if (reading === mine) reading = null;
  });
  reading = mine;
  return mine;
}

/** Pour la pastille et l'ouverture des écrans : le démon répond à une demande à la fois, une lecture en cours lui suffit. */
export const joinSyncFacts = (platform: Platform): Promise<SyncFacts> => reading ?? loadSyncFacts(platform);

async function readSyncFacts(platform: Platform): Promise<SyncFacts> {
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
  // Le démon ne dit pas si c'est le serveur qui manque : l'écran se redessine si la sonde le confirme.
  if (connection === "connected" && (errors.includes("internal_error") || status?.state === "not_synced")) void shell?.monitor.check();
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

/** Les éléments d'un projet dans l'un de ces états ; un projet en pause n'installe rien, il est à régler. */
const projectCount = (facts: SyncFacts, test: (state: SyncProjectFile["state"]) => boolean): number =>
  (facts.overview?.projects ?? [])
    .filter((project) => pausedCheckouts(project).length === 0)
    .reduce((sum, project) => sum + new Set((project.files ?? []).filter((file) => test(file.state)).map((file) => `${file.kind}:${projectElement(file.path)}`)).size, 0);
const isRetry = (state: SyncProjectFile["state"]): boolean => state === "retry";

export const awaitingInstall = (facts: SyncFacts): number =>
  (facts.overview?.items ?? []).filter((item) => isPendingInstall(item.state)).length + projectCount(facts, isPendingInstall);
export const toRetry = (facts: SyncFacts): number =>
  (facts.overview?.items ?? []).filter((item) => isRetry(item.state)).length + projectCount(facts, isRetry);

/** Un point que la synchronisation ne réglera pas seule, et l'endroit où le régler. */
export interface Unsettled {
  title: string;
  text: string;
  /** Le projet concerné, ou la page voisine. */
  place?: SyncProject | "protections" | "pending";
}

function projectTrouble(project: SyncProject): Unsettled[] {
  if (project.missing) return [{ title: `Le dossier de « ${project.name} » est introuvable`, text: "Il a été déplacé, renommé, ou son disque est débranché.", place: project }];
  const found: Unsettled[] = [];
  if (project.error) found.push({ title: `« ${project.name} » n'a pas pu être vérifié`, text: "L'application ne sait pas si ses fichiers sont à jour.", place: project });
  if ((project.checkouts ?? []).some((checkout) => checkout.protected === false))
    found.push({ title: `« ${project.name} » n'a pas toutes ses protections`, text: "N'y lancez pas d'IA avant de les avoir installées.", place: project });
  if (pausedCheckouts(project).length)
    found.push({ title: `Les mises à jour de « ${project.name} » sont en pause`, text: "Rien ne s'y installe tant que vous ne les reprenez pas.", place: project });
  return found;
}

const redirected = (facts: SyncFacts): boolean => (facts.overview?.items ?? []).some((item) => item.state === "redirected");

export function toSettle(facts: SyncFacts): Unsettled[] {
  const { overview, hooks, pending } = facts;
  const refused = pending?.failed ?? 0;
  return [
    ...(redirected(facts)
      ? [{ title: "Un dossier mène ailleurs", text: "Un des dossiers de vos outils IA est un raccourci vers un autre endroit du disque. Pour ne rien abîmer, l'application n'y écrit pas. Remplacez-le par un vrai dossier, puis vérifiez." }]
      : []),
    ...(overview?.projects ?? []).flatMap(projectTrouble),
    ...(hooks === null || (hooks.errors ?? []).length
      ? [{ title: "Les protections n'ont pas pu être vérifiées", text: "L'application ne sait pas si elles sont toutes en place.", place: "protections" as const }]
      : []),
    ...(pending === null ? [{ title: "Les envois n'ont pas pu être lus", text: "Votre travail reste sur cet ordinateur.", place: "pending" as const }] : []),
    ...(refused ? [{ title: refused > 1 ? `${refused} envois ont été refusés` : "1 envoi a été refusé", text: "Votre travail reste sur cet ordinateur et attend votre réponse.", place: "pending" as const }] : []),
    ...((overview?.invalid ?? []).length
      ? [{ title: "Des éléments de la bibliothèque sont illisibles", text: `Ils n'ont pas été installés : ${overview!.invalid!.join(", ")}. Un administrateur du studio doit les corriger dans Connaissances.` }]
      : []),
  ];
}

const OLD_MS = 24 * 60 * 60 * 1000;
/** Un contrôle de plus d'un jour ne prouve plus que tout est à jour. */
export const isOldCheck = (checked: string | null | undefined, now: number): boolean =>
  checked != null && now - Date.parse(checked) > OLD_MS;
export const lastCheck = (facts: SyncFacts): string | undefined => facts.status?.last_check ?? facts.overview?.checked_at;

export function verdictOf(facts: SyncFacts, now = Date.now()): Verdict {
  if (facts.outdatedApp) return "update";
  if (facts.assistantStopped || facts.sessionExpired) return "paused";
  if (facts.offline) return "offline";
  if (facts.overview === null) return "failed";
  if (redirected(facts)) return "settle";
  if (decisions(facts).length > 0) return "decide";
  if (facts.overview.auto_sync && facts.status?.state === "not_synced") return "failed";
  if (toSettle(facts).length > 0) return "settle";
  if (toRetry(facts) > 0) return "retry";
  if (!facts.overview.auto_sync) return "stopped";
  // Un message sans nouvelle version refusée : la passe suivante s'en charge.
  if (facts.status?.state === "in_progress" || awaitingInstall(facts) > 0) return "running";
  return isOldCheck(lastCheck(facts), now) ? "stale" : "ok";
}
