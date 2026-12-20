/**
 * Aujourd'hui (ex-Accueil) — fiche Atelier 14 (maquette comprise).
 *
 * En-tête « Bonjour {prénom} » et deux boutons de création toujours visibles ;
 * une phrase « date · N agents au travail, M éléments attendent votre avis »
 * remplace compteurs et ligne de santé. Deux colonnes : « À reprendre » (carte
 * violette, 1 tâche + « Ensuite ») à gauche ; « À valider » (3 max, action en
 * place, carte absente si la file est vide) et « Vos projets » (3 récents,
 * 4 états de santé, qui s'en occupe) à droite. Premier jour : 3 cartes guidées
 * remplacent « À reprendre » et la découverte Studi'OS prend cet état.
 *
 * Données = endpoints existants uniquement : GET /api/v1/projects,
 * /api/v1/tasks, /api/v1/review-queue, /api/v1/transfers, GET /auth/me pour le
 * prénom, et le cache de noms machines/agents (actorNames). Chaque source
 * échoue indépendamment : la section concernée le dit, le reste s'affiche.
 * Les références techniques (DEC-…, chemins, identifiants) ne sortent qu'en
 * mode Expert.
 */
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { mountProductDiscovery } from "../productDiscovery";
import { observedFetch } from "../apiEvents";
import { joinUrl } from "../config";
import {
  dsAgentBadge,
  dsAvatar,
  dsBadge,
  dsEmptyState,
  dsHeroCard,
  dsPageHeader,
  dsSectionHeader,
  dsSkeleton,
} from "../ds/ds";
import { canProvisionProjects, fetchIdentity } from "../identityApi";
import { getActiveStudio } from "../studioStore";
import { resolveReview, type ReviewResolution } from "../reviewApi";
import { describeError, esc } from "../ui";
import { UI_LABEL } from "../language";
import { agentLabel, loadActorNames, machineLabel } from "../actorNames";
import { TASK_STATUS_LABEL_FR } from "../taskStatus";
import { loadUiMode, type UiMode } from "../uiMode";
import { openTarget } from "../paletteCommands";
import { icon } from "../shell";
import type { components } from "../openapi-schema";
import { formatRelative, plural, sfx } from "../format";

type Project = components["schemas"]["Project"];
type Task = components["schemas"]["Task"];
type Transfer = components["schemas"]["Transfer"];
type ReviewQueue = components["schemas"]["ReviewQueue"];
type ReviewQueueItem = ReviewQueue["items"][number];

export const HOME_TASK_LIMIT = 100;
export const HOME_PROJECT_LIMIT = 3;
export const HOME_WORK_LIMIT = 3;
export const HOME_REVIEW_LIMIT = 3;

const TASK_STATUS_LABEL: Record<string, string> = TASK_STATUS_LABEL_FR;

/** Sous-titre humain d'une ligne « À valider » (mode Simple : aucune référence technique). */
export function reviewQueueItemDetail(item: ReviewQueueItem): string {
  switch (item.kind) {
    case "ai_work_review":
      return `Travail de ${agentLabel(item.agent_id)} à relire`;
    case "decision_proposal":
      return "Décision proposée";
    case "resource_conflict":
      return "Un fichier est occupé par deux travaux";
    case "build_failure":
      return "La compilation a échoué";
    case "pr_ready":
      return "Une demande de fusion attend";
    case "roadmap_proposal":
      return item.scope === "revision" ? "Une révision du plan attend" : "Un plan attend votre validation";
  }
}

/** Références techniques d'une ligne « À valider » : mode Expert seulement. */
export function reviewQueueItemExpertDetail(item: ReviewQueueItem): string {
  switch (item.kind) {
    case "ai_work_review":
      return item.id;
    case "decision_proposal":
      return item.readable_id;
    case "resource_conflict":
      return item.resource_path;
    case "build_failure":
      return `${item.workflow_name} sur ${item.branch}`;
    case "pr_ready":
      return `demande de fusion #${item.pr_number}`;
    case "roadmap_proposal":
      return item.scope === "revision" ? `révision ${item.revision_no ?? "?"} de « ${item.title} »` : "proposition initiale";
  }
}

export type HomeResult<T> = { ok: true; value: T } | { ok: false; message: string };

async function unwrap<T>(promise: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const result = await promise;
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

async function settle<T>(promise: Promise<T>): Promise<HomeResult<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, message: describeError(error) };
  }
}

export const HEALTH_TIMEOUT_MS = 5000;

export interface HealthInfo {
  reachable: boolean;
}

export async function checkHealth(baseUrl: string, timeoutMs: number = HEALTH_TIMEOUT_MS): Promise<HealthInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await observedFetch(joinUrl(baseUrl, "/healthz"), { cache: "no-store", signal: controller.signal });
    return { reachable: response.ok };
  } catch {
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

export interface OverviewContext {
  client: StudioClient;
  baseUrl: string;
  authed: boolean;
}

export async function renderOverview(root: HTMLElement, ctx: OverviewContext): Promise<void> {
  root.innerHTML = homeLoadingHtml();
  const mode = loadUiMode();
  if (!ctx.authed) {
    root.innerHTML = homePageHtml({
      projects: { ok: true, value: [] },
      tasks: { ok: true, value: [] },
      reviewQueue: { ok: true, value: null },
      transfers: { ok: true, value: [] },
      authed: false,
      mode,
    });
    return;
  }
  const [projects, tasks, reviewQueue, transfers, identity, canCreateProject] = await Promise.all([
    settle(unwrap(ctx.client.GET("/api/v1/projects"))),
    settle(
      unwrap(
        ctx.client.GET("/api/v1/tasks", { params: { query: { limit: HOME_TASK_LIMIT, offset: 0 } } }),
      ),
    ),
    settle(unwrap(ctx.client.GET("/api/v1/review-queue"))),
    settle(unwrap(ctx.client.GET("/api/v1/transfers"))),
    fetchIdentity(ctx.client),
    canProvisionProjects(ctx.client),
    // Noms lisibles des agents/machines : jamais bloquant (cache partagé).
    loadActorNames(ctx.client),
  ]);
  root.innerHTML = homePageHtml({
    projects,
    tasks,
    reviewQueue,
    transfers,
    authed: ctx.authed,
    mode,
    greetingName: identity?.display_name?.trim().split(/\s+/)[0] ?? null,
    canCreateProject,
    canWrite: getActiveStudio()?.role !== "viewer",
  });
  bindReviewActions(root, ctx);
  bindCreationActions(root);
  const discovery = root.querySelector<HTMLElement>("[data-first-day-discovery]");
  if (discovery !== null) mountProductDiscovery(discovery, ctx.client);
}

export interface HomeData {
  projects: HomeResult<Project[]>;
  tasks: HomeResult<Task[]>;
  reviewQueue: HomeResult<ReviewQueue | null>;
  transfers: HomeResult<Transfer[]>;
  authed: boolean;
  mode?: UiMode;
  /** Prénom issu de GET /auth/me ; absent = en-tête « Bonjour » sans nom. */
  greetingName?: string | null;
  /** Indices UI (le serveur tranche) : absent = autorisé. */
  canCreateProject?: boolean;
  canWrite?: boolean;
}

export function homeLoadingHtml(): string {
  return `${dsPageHeader("Aujourd'hui", "L'essentiel en un coup d'œil.")}${dsSkeleton(4)}`;
}

function isOpenTask(task: Task): boolean {
  return task.status !== "completed" && task.status !== "abandoned";
}

/** Lignes « À valider » regroupées : une proposition de plan et sa révision = une seule ligne. */
export function groupReviewItems(items: ReviewQueueItem[]): ReviewQueueItem[] {
  const byRoadmap = new Map<string, ReviewQueueItem>();
  const grouped: ReviewQueueItem[] = [];
  for (const item of items) {
    if (item.kind !== "roadmap_proposal") {
      grouped.push(item);
      continue;
    }
    const existing = byRoadmap.get(item.roadmap_id);
    if (existing === undefined) {
      byRoadmap.set(item.roadmap_id, item);
      grouped.push(item);
      continue;
    }
    // Garde la version la plus récente, à la place de la première occurrence.
    const keep = Date.parse(item.requested_at) >= Date.parse(existing.requested_at) ? item : existing;
    if (keep !== existing) {
      grouped[grouped.indexOf(existing)] = keep;
      byRoadmap.set(item.roadmap_id, keep);
    }
  }
  return grouped;
}

/** État « premier jour » : les trois sources ont répondu et tout est vide. */
export function isFirstDay(data: HomeData): boolean {
  if (!data.authed) return false;
  if (!data.projects.ok || !data.tasks.ok || !data.reviewQueue.ok) return false;
  return (
    data.projects.value.length === 0 &&
    data.tasks.value.filter(isOpenTask).length === 0 &&
    (data.reviewQueue.value?.items.length ?? 0) === 0
  );
}

/** « Mardi 17 novembre » : la date du jour, capitalisée, sans heure. */
export function dayLabel(now: Date): string {
  const text = now.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Agents distincts en cours de travail (une tâche par agent compte une fois). */
export function workingAgentCount(tasks: Task[]): number {
  return new Set(
    tasks
      .filter((task) => task.status === "in_progress" && task.claimed_by_agent_id)
      .map((task) => task.claimed_by_agent_id),
  ).size;
}

function agentSentence(count: number | null): string {
  if (count === null) return "agents au travail indisponibles";
  if (count === 0) return "aucun agent au travail";
  return `${count} agent${sfx(count)} au travail`;
}

function reviewSentence(count: number | null): string {
  if (count === null) return "éléments à valider indisponibles";
  if (count === 0) return "aucun élément n'attend votre avis";
  return `${count} élément${sfx(count)} ${count === 1 ? "attend" : "attendent"} votre avis`;
}

/** Phrase du jour (maquette) : date, agents au travail, éléments à valider. */
export function daySentenceHtml(data: HomeData, now: Date = new Date()): string {
  const agents = data.tasks.ok ? workingAgentCount(data.tasks.value) : null;
  const waiting = data.reviewQueue.ok ? groupReviewItems(data.reviewQueue.value?.items ?? []).length : null;
  const parts = [agentSentence(agents), reviewSentence(waiting)];
  return `<p class="home-day">${esc(dayLabel(now))} · ${esc(parts.join(", "))}.</p>`;
}

/** « depuis 5 min » à partir du dernier mouvement de la tâche (jamais d'heure UTC). */
export function sinceLabel(value: string, now: number): string {
  const relative = formatRelative(value, now);
  if (relative === null) return "";
  if (relative === "à l'instant") return "depuis moins d'une minute";
  return `depuis ${relative.slice("il y a ".length)}`;
}

/** Sous-titre de la carte « À reprendre » : qui travaille, depuis quand. */
export function taskWorkingSinceHtml(task: Task, now: number = Date.now()): string {
  const since = sinceLabel(task.updated_at, now);
  const suffix = since === "" ? "" : ` ${since}`;
  const actor = task.claimed_by_agent_id
    ? agentLabel(task.claimed_by_agent_id)
    : task.claimed_by_machine_id
      ? machineLabel(task.claimed_by_machine_id)
      : null;
  // Sans preneur, « depuis … » ne qualifierait personne : la durée est omise.
  const text =
    actor === null
      ? `Personne pour l'instant${task.status === "blocked" ? " · bloquée" : ""}`
      : `${actor} y travaille${suffix}`;
  return `<span class="home-working-since">${esc(text)}</span>`;
}

function initials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .map((part) => part.slice(0, 1))
      .join("")
      .slice(0, 2)
      .toUpperCase() || "?"
  );
}

/** Pastille carrée arrondie d'une ligne : initiale agent, initiales humain, « ! » bloquée. */
export function taskRowTile(task: Task): string {
  if (task.status === "blocked") {
    return `<span class="home-row-tile home-row-tile--blocked" role="img" aria-label="Tâche bloquée">!</span>`;
  }
  if (task.claimed_by_agent_id) {
    const name = agentLabel(task.claimed_by_agent_id);
    return `<span class="home-row-tile home-row-tile--agent" role="img" aria-label="Agent ${esc(name)}">${esc(name.slice(0, 1).toUpperCase())}</span>`;
  }
  if (task.claimed_by_machine_id) {
    const name = machineLabel(task.claimed_by_machine_id);
    return `<span class="home-row-tile" role="img" aria-label="${esc(name)}">${esc(initials(name))}</span>`;
  }
  return `<span class="home-row-tile home-row-tile--idle" role="img" aria-label="Personne pour l'instant">–</span>`;
}

/** « Projet · qui · où » d'une ligne : les parties inconnues sont omises. */
export function taskRowContext(task: Task, project: string): string {
  const who = task.claimed_by_agent_id
    ? agentLabel(task.claimed_by_agent_id)
    : task.claimed_by_machine_id
      ? machineLabel(task.claimed_by_machine_id)
      : null;
  const where = task.claimed_by_machine_id ? machineLabel(task.claimed_by_machine_id) : null;
  return [project, who, where].filter((part) => part !== null).join(" · ");
}

/** Qui s'occupe d'une tâche : agent (pastille violette), machine (avatar), ou personne. */
export function taskActorHtml(task: Task): string {
  if (task.claimed_by_agent_id) return dsAgentBadge(agentLabel(task.claimed_by_agent_id));
  if (task.claimed_by_machine_id) {
    const name = machineLabel(task.claimed_by_machine_id);
    return `<span class="home-actor">${dsAvatar(name)}<span class="ds-list-sub">${esc(name)}</span></span>`;
  }
  return `<span class="home-actor home-actor--none">Personne pour l'instant</span>`;
}

/** Qui travaille sur un projet : première tâche ouverte prise par un agent, sinon une machine. */
export function projectActorHtml(projectId: string, tasks: Task[]): string {
  const own = tasks.filter((task) => task.project_id === projectId && isOpenTask(task));
  const byAgent = own.find((task) => task.claimed_by_agent_id);
  if (byAgent) return dsAgentBadge(agentLabel(byAgent.claimed_by_agent_id));
  const byMachine = own.find((task) => task.claimed_by_machine_id);
  if (byMachine) {
    const name = machineLabel(byMachine.claimed_by_machine_id);
    return `<span class="home-actor">${dsAvatar(name)}<span class="ds-list-sub">${esc(name)}</span></span>`;
  }
  return `<span class="home-actor home-actor--none">Personne pour l'instant</span>`;
}

export function homePageHtml(data: HomeData, now: number = Date.now()): string {
  const mode: UiMode = data.mode ?? "simple";
  const projectList = data.projects.ok ? data.projects.value : [];
  const taskList = data.tasks.ok ? data.tasks.value : [];
  const reviewItems = data.reviewQueue.ok ? groupReviewItems(data.reviewQueue.value?.items ?? []) : null;
  const firstDay = isFirstDay(data);
  const greeting = data.greetingName?.trim() ?? "";
  const title = data.authed && greeting !== "" ? `Bonjour ${greeting}` : "Aujourd'hui";
  const header = dsPageHeader(
    title,
    "",
    [
      ...(data.authed && data.canWrite !== false
        ? [{ label: "+ Nouvelle tâche", id: "home-new-task", variant: "primary" as const }]
        : []),
      ...(data.authed && data.canCreateProject !== false
        ? [{ label: "+ Nouveau projet", id: "home-new-project", variant: "secondary" as const }]
        : []),
    ],
  );
  if (!data.authed) {
    return `<div class="home">${header}${dsEmptyState(
      "Connectez-vous pour voir votre journée",
      "Vos projets, vos tâches et ce qui attend votre avis apparaîtront ici.",
    )}</div>`;
  }
  const left = firstDay ? firstDayHtml(data.canCreateProject !== false) : homeTasksHtml(data.tasks, projectList, mode, now);
  const right = [
    homeReviewHtml(data.reviewQueue, data.authed, mode, now),
    firstDay ? "" : homeProjectsHtml(data.projects, taskList, mode),
    homeTransferSignalHtml(data.transfers),
  ].join("");
  const noReview = reviewItems !== null && reviewItems.length === 0;
  return `<div class="home${noReview ? " home--no-review" : ""}">` +
    `<div class="home-head">${header}${daySentenceHtml(data, new Date(now))}</div>` +
    `<div class="home-columns"><div class="home-column home-column--left">${left}</div>` +
    `<div class="home-column home-column--right">${right}</div></div></div>`;
}

/** Premier jour : 3 cartes guidées + la découverte Studi'OS dans cet état. */
export function firstDayHtml(canCreateProject = true): string {
  const card = (title: string, body: string, action: string): string =>
    `<li class="ds-card home-guided-card"><h3>${esc(title)}</h3><p class="ds-list-sub">${esc(body)}</p>${action}</li>`;
  return `<section class="home-section home-section--first-day" aria-labelledby="home-premier-jour">` +
    `<div id="home-premier-jour">${dsSectionHeader("Premier jour")}</div>` +
    `<ul class="home-guided">` +
    (canCreateProject
      ? card(
          "Créer un projet",
          "Un nom suffit pour commencer ; vous pourrez ajouter le dépôt ensuite.",
          `<button class="ds-btn ds-btn--primary" type="button" data-home-create="project">Créer un projet</button>`,
        )
      : "") +
    card(
      "Inviter un agent",
      "Un agent IA peut prendre les tâches et vous montrer son travail.",
      `<a class="ds-btn" href="#/equipe-ia">Inviter un agent</a>`,
    ) +
    card(
      "Découvrir en 2 min",
      "Ce que Studi'OS sait faire avec votre configuration actuelle.",
      `<button class="ds-btn" type="button" data-home-discover>Découvrir</button>`,
    ) +
    `</ul><div data-first-day-discovery class="home-first-day-discovery"></div></section>`;
}

export function homeMetricsHtml(activeProjects: number, activeTasks: number, reviewTotal: number | null): string {
  return `<p class="home-counts" aria-label="Résumé">` +
    `<span><strong>${activeProjects}</strong> projet${sfx(activeProjects)} actif${sfx(activeProjects)}</span>` +
    `<span><strong>${activeTasks}</strong> tâche${sfx(activeTasks)} ouverte${sfx(activeTasks)}</span>` +
    `<span><strong>${reviewTotal ?? "—"}</strong> à valider</span></p>`;
}

/** Projets récents non archivés d'abord (tri updated_at desc), 3 max. */
export function pickHomeProjects(projects: Project[]): Project[] {
  return [...projects]
    .sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      return b.updated_at.localeCompare(a.updated_at);
    })
    .slice(0, HOME_PROJECT_LIMIT);
}

/** Santé d'un projet d'après ses tâches ouvertes : bloquée > en cours > calme. */
export function projectHealth(projectId: string, tasks: Task[]): { state: "warning" | "info" | "idle"; label: string } {
  const own = tasks.filter((t) => t.project_id === projectId && t.status !== "completed");
  if (own.some((t) => t.status === "blocked")) return { state: "warning", label: "Blocage à lever" };
  if (own.some((t) => t.status === "in_progress")) return { state: "info", label: "Travail en cours" };
  return { state: "idle", label: "Aucun travail ouvert" };
}

export type HomeProjectHealthState = "warning" | "success" | "idle";

/** Santé locale à l'Accueil : pilule Avance / À débloquer / Calme + sous-ligne. */
export function homeProjectHealth(
  projectId: string,
  tasks: Task[],
): { state: HomeProjectHealthState; label: string; detail: string } {
  const own = tasks.filter((task) => task.project_id === projectId && isOpenTask(task));
  const blocked = own.filter((task) => task.status === "blocked").length;
  if (blocked > 0) {
    return { state: "warning", label: "À débloquer", detail: plural(blocked, "tâche bloquée") };
  }
  const working = new Set(
    own
      .filter((task) => task.status === "in_progress" && task.claimed_by_agent_id)
      .map((task) => task.claimed_by_agent_id),
  ).size;
  if (working > 0) {
    return { state: "success", label: "Avance", detail: plural(working, "agent au travail") };
  }
  if (own.some((task) => task.status === "in_progress")) {
    return { state: "success", label: "Avance", detail: "1 machine au travail" };
  }
  return { state: "idle", label: "Calme", detail: "Rien en cours" };
}

const LEVEL_TONE: Record<HomeProjectHealthState, "warning" | "success" | "neutral"> = {
  warning: "warning",
  success: "success",
  idle: "neutral",
};

/** Nom lisible de qui s'occupe du projet (jamais d'identifiant en mode Simple). */
export function projectActorName(projectId: string, tasks: Task[]): string {
  const own = tasks.filter((task) => task.project_id === projectId && isOpenTask(task));
  const byAgent = own.find((task) => task.claimed_by_agent_id);
  if (byAgent?.claimed_by_agent_id) return agentLabel(byAgent.claimed_by_agent_id);
  const byMachine = own.find((task) => task.claimed_by_machine_id);
  if (byMachine?.claimed_by_machine_id) return machineLabel(byMachine.claimed_by_machine_id);
  return "personne";
}

export function homeProjectsHtml(result: HomeResult<Project[]>, tasks: Task[] = [], mode: UiMode = "simple"): string {
  const header = dsSectionHeader("Vos projets", { label: "Tous les projets", href: "#/projets" });
  if (!result.ok) {
    return `<section class="home-section home-section--projects" aria-labelledby="home-projets"><div id="home-projets">${header}</div><div class="ds-notice ds-notice--danger"><strong>Projets indisponibles.</strong>${esc(result.message)}</div></section>`;
  }
  if (result.value.length === 0) {
    return `<section class="home-section home-section--projects" aria-labelledby="home-projets"><div id="home-projets">${header}</div>${dsEmptyState("Aucun projet accessible", "Créez un projet, ou demandez à un administrateur l'accès à un projet existant.", { label: "Voir les projets", href: "#/projets" })}</section>`;
  }
  const items = pickHomeProjects(result.value)
    .map((project) => {
      const health = homeProjectHealth(project.id, tasks);
      const pill = project.archived
        ? dsBadge(UI_LABEL.archived, "warning")
        : dsBadge(health.label, LEVEL_TONE[health.state]);
      const slug = mode === "expert" ? ` <code class="mono">${esc(project.slug)}</code>` : "";
      const detail = project.archived ? "Archivé" : `${health.detail} · ${projectActorName(project.id, tasks)}`;
      return `<li class="ds-list-item home-project-row"><span class="home-project-tile" aria-hidden="true">${icon("folder")}</span>` +
        `<div class="grow"><div class="ds-list-title"><a href="#/projets/${esc(project.id)}">${esc(project.name)}</a></div>` +
        `<div class="ds-list-sub">${esc(detail)}${slug}</div></div>${pill}</li>`;
    })
    .join("");
  return `<section class="home-section home-section--projects" aria-labelledby="home-projets"><div id="home-projets">${header}</div><ul class="ds-list ds-list--card">${items}</ul></section>`;
}

function taskTone(status: string): "neutral" | "info" | "warning" | "success" {
  switch (status) {
    case "in_progress":
      return "info";
    case "blocked":
      return "warning";
    case "completed":
      return "success";
    default:
      return "neutral";
  }
}

const TASK_PRIORITY: Record<string, number> = { in_progress: 0, blocked: 1, created: 2 };

/** À reprendre : en cours d'abord, puis bloquées, puis à démarrer ; plus récentes en tête. */
export function pickNowTasks(tasks: Task[]): Task[] {
  return tasks
    .filter((task) => isOpenTask(task))
    .sort((a, b) => (TASK_PRIORITY[a.status] ?? 3) - (TASK_PRIORITY[b.status] ?? 3) || b.updated_at.localeCompare(a.updated_at))
    .slice(0, HOME_WORK_LIMIT);
}

export function homeTasksHtml(
  result: HomeResult<Task[]>,
  projects: Project[],
  mode: UiMode = "simple",
  now: number = Date.now(),
): string {
  const header = dsSectionHeader("À reprendre");
  if (!result.ok) {
    return `<section class="home-section home-section--work" aria-labelledby="home-travail"><div id="home-travail">${header}</div><div class="ds-notice ds-notice--danger"><strong>Tâches indisponibles.</strong>${esc(result.message)}</div></section>`;
  }
  const picked = pickNowTasks(result.value);
  if (picked.length === 0) {
    return `<section class="home-section home-section--work" aria-labelledby="home-travail"><div id="home-travail">${header}</div>${dsEmptyState("Rien à reprendre", "Aucune tâche active pour le moment.", { label: "Voir les tâches", href: "#/taches" })}</section>`;
  }
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const [first, ...rest] = picked as [Task, ...Task[]];
  const firstRef = mode === "expert" && first.readable_id ? ` · ${first.readable_id}` : "";
  const hero = dsHeroCard({
    eyebrow: `À reprendre · ${names.get(first.project_id) ?? UI_LABEL.project}${firstRef}`,
    title: first.title,
    body: first.description ?? "",
    status: taskWorkingSinceHtml(first, now),
    primary: { label: first.status === "in_progress" ? "Reprendre" : "Ouvrir", href: `#/taches/${first.id}` },
  });
  const items = rest
    .map((task) => {
      const project = names.get(task.project_id) ?? UI_LABEL.project;
      const label = TASK_STATUS_LABEL[task.status] ?? task.status;
      const ref = mode === "expert" ? (task.readable_id ?? task.id) : null;
      const expert = ref === null ? "" : ` <code class="mono">${esc(ref)}</code>`;
      return `<li class="ds-list-item home-task-row">${taskRowTile(task)}` +
        `<div class="grow"><div class="ds-list-title"><a href="#/taches/${esc(task.id)}">${esc(task.title)}</a></div>` +
        `<div class="ds-list-sub">${esc(taskRowContext(task, project))}${expert}</div></div>` +
        `${dsBadge(label, taskTone(task.status))}</li>`;
    })
    .join("");
  const list =
    items === ""
      ? ""
      : `<div class="ds-section-header home-next-header"><h3>Ensuite</h3><a href="#/taches">Toutes les tâches</a></div>` +
        `<ul class="ds-list ds-list--card">${items}</ul>`;
  // Maquette : le sur-titre du héros suffit à l'œil ; le titre reste pour les lecteurs d'écran.
  return `<section class="home-section home-section--work" aria-labelledby="home-travail"><h2 id="home-travail" class="ds-sr-only">À reprendre</h2>${hero}${list}</section>`;
}

export function reviewActionsHtml(item: ReviewQueueItem, authed: boolean): string {
  // Les autres kinds ne sont pas résolubles ici : on renvoie vers la file complète.
  if (item.kind !== "ai_work_review") {
    return `<a class="ds-btn" href="#/a-valider">Lire et décider</a>`;
  }
  return `<span class="home-review-actions"><button class="ds-btn ds-btn--primary ds-btn--sm" type="button" data-review-approve="${esc(item.id)}" ${authed ? "" : "disabled"}>Approuver</button>` +
    `<button class="ds-btn ds-btn--sm" type="button" data-review-changes="${esc(item.id)}" ${authed ? "" : "disabled"}>Demander une retouche</button></span>`;
}

export function homeReviewHtml(
  result: HomeResult<ReviewQueue | null>,
  authed: boolean,
  mode: UiMode = "simple",
  now: number = Date.now(),
): string {
  const count = result.ok ? ` ${dsBadge(String(groupReviewItems(result.value?.items ?? []).length), "ai")}` : "";
  const header = `<div class="ds-section-header"><h2>${UI_LABEL.toReview}${count}</h2><a href="#/a-valider">Voir la file complète</a></div>`;
  if (!result.ok) {
    return `<section class="home-section home-section--review" aria-labelledby="home-examiner"><div id="home-examiner">${header}</div><div class="ds-notice ds-notice--danger"><strong>File À valider indisponible.</strong>${esc(result.message)}</div></section>`;
  }
  const items = groupReviewItems(result.value?.items ?? []);
  // File vide : la carte disparaît, « Vos projets » remonte (pas d'état vide permanent).
  if (items.length === 0) return "";
  const shown = items.slice(0, HOME_REVIEW_LIMIT);
  const rows = shown
    .map((item) => {
      const title = item.title.length > 80 ? `${item.title.slice(0, 80)}…` : item.title;
      const when = formatRelative(item.requested_at, now);
      const whenHtml = when === null ? "" : `<div class="ds-list-sub home-review-when">${esc(when)}</div>`;
      const expert =
        mode === "expert" ? `<div class="ds-list-sub"><code class="mono">${esc(reviewQueueItemExpertDetail(item))}</code></div>` : "";
      return `<li class="ds-list-item home-review-item">` +
        `<div class="grow"><div class="ds-list-sub home-review-kind">${esc(reviewQueueItemDetail(item))}</div>` +
        `<div class="ds-list-title">${esc(title)}</div>${whenHtml}${expert}</div>` +
        `${reviewActionsHtml(item, authed)}</li>`;
    })
    .join("");
  const more = items.length > shown.length ? `<p class="ds-list-sub">+ ${items.length - shown.length} autre${sfx(items.length - shown.length)} — voir les éléments À valider.</p>` : "";
  return `<section class="home-section home-section--review" aria-labelledby="home-examiner"><div id="home-examiner">${header}</div><ul class="ds-list ds-list--card">${rows}</ul>${more}<div data-review-msg class="ds-list-sub" role="status"></div></section>`;
}

/** Signal discret uniquement si un envoi est réellement en cours. */
export function homeTransferSignalHtml(result: HomeResult<Transfer[]>): string {
  if (!result.ok) return "";
  const pending = result.value.filter((t) => t.status === "created" || t.status === "uploading");
  if (pending.length === 0) return "";
  return `<div class="ds-notice ds-notice--info"><strong>Transfert en cours.</strong>${pending.length} envoi${sfx(pending.length)} en cours — <a href="#/fichiers">voir les transferts</a>.</div>`;
}

function bindReviewActions(root: HTMLElement, ctx: OverviewContext): void {
  const buttons = root.querySelectorAll<HTMLButtonElement>("[data-review-approve], [data-review-changes]");
  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.dataset["reviewApprove"] ?? button.dataset["reviewChanges"] ?? "";
      const resolution: ReviewResolution = button.dataset["reviewApprove"] !== undefined ? "approved" : "changes_requested";
      buttons.forEach((other) => {
        other.disabled = true;
      });
      resolveReview(ctx.client, id, resolution)
        .then(() => void renderOverview(root, ctx))
        .catch((error: unknown) => {
          setReviewMsg(root, describeError(error));
          buttons.forEach((other) => {
            other.disabled = false;
          });
        });
    });
  });
}

/** Boutons de création : mêmes cibles que la palette (modale déjà câblée sur la page). */
function bindCreationActions(root: HTMLElement): void {
  const targets: Record<string, { href: string; selector: string }> = {
    "home-new-task": { href: "#/taches", selector: "#task-new" },
    "home-new-project": { href: "#/projets", selector: "#project-new" },
    "data-home-create": { href: "#/projets", selector: "#project-new" },
  };
  root.querySelectorAll<HTMLElement>("#home-new-task, #home-new-project, [data-home-create]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.id !== "" ? button.id : "data-home-create";
      const target = targets[key];
      if (target === undefined) return;
      openTarget({ href: target.href, selector: target.selector, act: "click" });
    });
  });
  const discover = root.querySelector<HTMLElement>("[data-home-discover]");
  discover?.addEventListener("click", () => {
    root.querySelector<HTMLElement>("[data-first-day-discovery] button")?.focus();
  });
}

function setReviewMsg(root: HTMLElement, text: string): void {
  const node = root.querySelector("[data-review-msg]");
  if (node !== null) node.textContent = text;
}
