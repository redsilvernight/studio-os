/**
 * Indicateur permanent de la synchronisation (Desktop) : une pastille en pied de
 * barre, un seul verdict (`syncFacts`), un lien vers Réglages › Synchronisation.
 * Il ne décide rien : les choix et les actions sont dans cet écran.
 */
import { dsNotify } from "./ds/ds";
import { sfx } from "./format";
import type { Platform } from "./platform";
import { getSkillsSyncStatus, type SkillsSyncStatus } from "./skillsApi";
import { decisions, forgetSyncFacts, loadSyncFacts, verdictOf, type SyncFacts, type Verdict } from "./syncFacts";
import { esc } from "./ui";

const SCREEN = "#/reglages/synchronisation";
const NOTIFIED_KEY = "studio.skills-sync.notified";
const RUNNING_POLL_MS = 3000;
const IDLE_POLL_MS = 60000;
const CALL_TIMEOUT_MS = 30000;
const TIMEOUT = Symbol("timeout");

let timer: ReturnType<typeof setTimeout> | null = null;
let facts: SyncFacts | null = null;
let silent = false;
let signedIn: () => boolean = () => true;

function withDeadline<T>(work: Promise<T>): Promise<T | typeof TIMEOUT> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<typeof TIMEOUT>((resolve) => {
    deadline = setTimeout(() => resolve(TIMEOUT), CALL_TIMEOUT_MS);
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(deadline));
}

type View = { state: Verdict | "loading" | "silent"; level: "ok" | "info" | "warn" | "error"; label: string };

const VIEWS: Record<Verdict, Omit<View, "state">> = {
  ok: { level: "ok", label: "Tout est synchronisé" },
  running: { level: "info", label: "Synchronisation…" },
  decide: { level: "warn", label: "À décider" },
  settle: { level: "warn", label: "À régler" },
  paused: { level: "warn", label: "Synchronisation en pause" },
  retry: { level: "warn", label: "À réessayer" },
  stale: { level: "warn", label: "À vérifier" },
  stopped: { level: "warn", label: "Synchronisation arrêtée" },
  offline: { level: "warn", label: "Hors ligne" },
  update: { level: "warn", label: "Application à mettre à jour" },
  failed: { level: "error", label: "Synchronisation en erreur" },
};

function indicatorView(known: SyncFacts | null, unanswered = false): View {
  // Un démon qui ne répond plus se voit : jamais l'ancien état présenté comme actuel.
  if (unanswered) return { state: "silent", level: "warn", label: "Synchronisation : pas de réponse" };
  if (known === null) return { state: "loading", level: "info", label: "Synchronisation…" };
  const state = verdictOf(known);
  const count = state === "decide" ? ` (${decisions(known).length})` : "";
  return { state, ...VIEWS[state], label: VIEWS[state].label + count };
}

function syncIndicatorHtml(view: View): string {
  return (
    `<a class="app-connection app-connection--${view.level} app-skills-sync" id="skills-sync" href="${SCREEN}" ` +
    `data-testid="skills-sync" data-state="${view.state}" title="${esc(view.label)}">` +
    `<span class="app-connection-dot" aria-hidden="true"></span>` +
    `<span class="app-connection-label">${esc(view.label)}</span></a>`
  );
}

function paint(): void {
  const node = document.getElementById("skills-sync");
  const html = syncIndicatorHtml(indicatorView(facts, silent));
  if (node === null || node.outerHTML === html) return;
  const focused = document.activeElement === node;
  node.outerHTML = html;
  if (focused) document.getElementById("skills-sync")?.focus();
}

/** L'écran vient de lire l'état : la pastille dit la même chose au même moment. */
export function showSyncFacts(read: SyncFacts): void {
  facts = read;
  silent = false;
  paint();
}

/** Identité d'une annonce : la même mise à jour n'est dite qu'une fois. */
export function notificationKey(status: SkillsSyncStatus): string {
  const names = (list?: string[]): string => [...(list ?? [])].sort().join(",");
  return `${status.state}|${names(status.added)}|${names(status.updated)}|${status.last_successful_sync ?? ""}`;
}

function notifyIfChanged(status: SkillsSyncStatus): void {
  if (status.state !== "updated" || location.hash.startsWith(SCREEN)) return;
  const key = notificationKey(status);
  try {
    if (localStorage.getItem(NOTIFIED_KEY) === key) return;
    localStorage.setItem(NOTIFIED_KEY, key);
  } catch {
    // Sans stockage, l'annonce peut seulement se répéter.
  }
  const count = (status.added ?? []).length + (status.updated ?? []).length;
  dsNotify(`Synchronisation : ${count} fichier${sfx(count)} ajouté${sfx(count)} ou mis à jour.`, "success");
}

async function refresh(platform: Platform): Promise<void> {
  if (!signedIn()) return;
  const answer = await withDeadline(getSkillsSyncStatus(platform)).catch(() => null);
  const status = answer !== null && answer !== TIMEOUT && answer.ok ? answer.value : null;
  const same = status !== null && facts?.status?.last_check === status.last_check && facts.status.state === status.state;
  if (answer === null || answer === TIMEOUT) silent = true;
  else if (!same) {
    const read = await withDeadline(loadSyncFacts(platform)).catch(() => TIMEOUT);
    silent = typeof read === "symbol";
    if (typeof read !== "symbol") facts = read;
  } else silent = false;
  paint();
  if (status) notifyIfChanged(status);
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => void refresh(platform), status?.state === "in_progress" ? RUNNING_POLL_MS : IDLE_POLL_MS);
}

/** Monte l'indicateur sous la pastille de connexion (Desktop, compte connecté). */
export function mountSkillsSync(platform: Platform, isSignedIn: () => boolean = () => true): void {
  signedIn = isSignedIn;
  // Une coquille neuve suit une connexion : rien de ce que le compte précédent avait lu ne reste.
  if (document.getElementById("skills-sync") === null) {
    facts = null;
    forgetSyncFacts();
  }
  if (platform.mode !== "desktop" || !signedIn()) return;
  const anchor = document.getElementById("connection-status");
  if (anchor === null || document.getElementById("skills-sync") !== null) return;
  anchor.insertAdjacentHTML("afterend", syncIndicatorHtml(indicatorView(facts, silent)));
  void refresh(platform);
}

/** Test seam: forget the module state. */
export function resetSkillsSyncForTests(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  facts = null;
  silent = false;
}
