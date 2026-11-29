/**
 * Projet › Résumé et espace de travail (fiche 22).
 *
 * Cadre stable : en-tête de projet + 5 onglets quotidiens (Résumé, Plan,
 * Tâches, Activité, Équipe) + menu « ⋯ Expert » qui garde les 10 deep links
 * historiques atteignables. Le rendu est piloté par le hash : back/forward,
 * liens directs et flèches clavier restent fonctionnels.
 *
 * Le Résumé répond à « Où en est ce projet ? » : héros (objectif, santé,
 * étape, blocages actionnables), coordination, agents au travail,
 * consommation, 5 tâches et 5 fichiers occupés au plus, renvois vers
 * Activité et Décisions. Les blocs asynchrones ont une hauteur réservée :
 * le contenu ne se décale pas pendant le chargement. Aucun endpoint ajouté.
 */
import type { StudioClient } from "../api";
import type { Roadmap, RoadmapDataSource } from "../roadmapTypes";
import { ApiError, parseErrorBody } from "../api";
import type { components } from "../openapi-schema";
import { dsBadge, dsEmptyState, dsSectionHeader, dsSkeleton, dsStatus, dsTechDetails, type DsTone } from "../ds/ds";
import { fetchProjectCoordination, intentLabel, openItems, type CoordinationIntent, type CoordinationItem } from "../coordination";
import { taskStatusLabel, taskStatusTone } from "../taskStatus";
import { describeError, esc, fmtTime } from "../ui";
import { fetchIdentity } from "../identityApi";
import { agentLabel, loadActorNames } from "../actorNames";
import { ACTION_LABEL, UI_LABEL } from "../language";
import { renderActivityInto } from "./activity";
import { renderConfigurationHistoryInto } from "./configurationHistory";
import { renderAiIntegrationInto } from "./aiIntegration";
import { renderClaimsInto } from "./claims";
import { renderDecisionsV2 as renderDecisions } from "./decisionsV2";
import { renderMembersInto } from "./members";
import { renderMissionInto, type LiveState } from "./mission";
import { renderProjectUsageInto } from "./usage";
import { renderTasksInto } from "./tasks";
import { isRoadmapManagerRole, renderRoadmapInto } from "./roadmap";
import "./projectDetail.css";
import { sfx } from "../format";

type Project = components["schemas"]["Project"];
type ProjectState = components["schemas"]["ProjectState"];
type Task = components["schemas"]["Task"];
type ResourceClaim = components["schemas"]["ResourceClaim"];

export type ProjectTab =
  | "overview"
  | "roadmap"
  | "mission"
  | "tasks"
  | "claims"
  | "activity"
  | "history"
  | "decisions"
  | "members"
  | "ai-integration";

export interface ProjectDetailContext {
  client: StudioClient;
  authed: boolean;
  roadmapDataSource?: RoadmapDataSource;
  live?: () => LiveState;
}

/** Les 10 sections restent adossées aux mêmes deep links (aucune adresse changée). */
export const PROJECT_TABS: ReadonlyArray<{ id: ProjectTab; label: string; suffix: string }> = [
  { id: "overview", label: "Résumé", suffix: "" },
  { id: "mission", label: UI_LABEL.runs, suffix: "/executions" },
  { id: "roadmap", label: UI_LABEL.roadmap, suffix: "/plan" },
  { id: "tasks", label: "Tâches", suffix: "/taches" },
  { id: "claims", label: "Fichiers occupés", suffix: "/reservations" },
  { id: "activity", label: "Activité", suffix: "/activite" },
  { id: "history", label: "Historique", suffix: "/historique" },
  { id: "decisions", label: "Décisions", suffix: "/decisions" },
  { id: "members", label: "Équipe", suffix: "/equipe" },
  { id: "ai-integration", label: "Intégration IA", suffix: "/integration-ia" },
];

/** Cinq onglets visibles ; le reste reste accessible dans le menu Expert. */
export const PROJECT_TABS_VISIBLE: ReadonlyArray<ProjectTab> = ["overview", "roadmap", "tasks", "activity", "members"];
export const PROJECT_TABS_EXPERT: ReadonlyArray<ProjectTab> = [
  "mission",
  "claims",
  "history",
  "decisions",
  "ai-integration",
];
/** Ancien nom conservé pour les appelants existants. */
export const PROJECT_TABS_MORE = PROJECT_TABS_EXPERT;

/** Libellés FR des statuts (source unique : taskStatus.ts, UI-5). */
const TASK_STATUS_LABEL: Record<string, string> = {
  created: taskStatusLabel("created"),
  in_progress: taskStatusLabel("in_progress"),
  blocked: taskStatusLabel("blocked"),
  completed: taskStatusLabel("completed"),
  abandoned: taskStatusLabel("abandoned"),
};

const RESOURCE_TYPE_LABEL: Record<string, string> = { file: "fichier", folder: "dossier" };

export const OVERVIEW_PREVIEW_LIMIT = 5;
const CLAIM_EXPIRY_SOON_MS = 24 * 60 * 60 * 1000;

function taskTone(status: string): "neutral" | "info" | "warning" | "success" {
  return taskStatusTone(status);
}

function projectTabLink(projectId: string, entry: (typeof PROJECT_TABS)[number], tab: ProjectTab, expert: boolean): string {
  const active = entry.id === tab;
  const selected = expert
    ? ` aria-selected="${active ? "true" : "false"}"`
    : ` aria-selected="${active ? "true" : "false"}" tabindex="${active ? "0" : "-1"}"`;
  const current = active ? ` aria-current="page"` : "";
  return `<a class="ds-tab"${expert ? "" : ' role="tab"'} id="ws-tab-${entry.id}" aria-controls="workspace-panel" href="#/projets/${esc(projectId)}${entry.suffix}"${selected}${current} data-ws-tab="${entry.id}">${esc(entry.label)}</a>`;
}

/** Navigation locale : 5 onglets + ⋯ Expert (tous les deep links conservés). */
export function workspaceTabsHtml(projectId: string, tab: ProjectTab, project?: Project): string {
  const visible = PROJECT_TABS.filter((entry) => PROJECT_TABS_VISIBLE.includes(entry.id))
    .map((entry) => projectTabLink(projectId, entry, tab, false))
    .join("");
  const expert = PROJECT_TABS.filter((entry) => PROJECT_TABS_EXPERT.includes(entry.id))
    .map((entry) => projectTabLink(projectId, entry, tab, true))
    .join("");
  const expertOpen = PROJECT_TABS_EXPERT.includes(tab) ? " open" : "";
  const tech =
    project === undefined
      ? ""
      : dsTechDetails(
          [
            { label: UI_LABEL.identifier, value: project.id, mono: true },
            { label: "Version", value: String(project.version), mono: true },
            { label: UI_LABEL.createdOn, value: fmtTime(project.created_at) },
            { label: "Mis à jour le", value: fmtTime(project.updated_at) },
          ],
          "Expert · détails techniques",
        );
  return `<div class="workspace-nav"><nav class="ds-tabs" role="tablist" aria-label="Sections du projet" data-ws-tabs>${visible}</nav>` +
    `<details class="workspace-more workspace-expert"${expertOpen}><summary class="ds-tab" aria-label="Ouvrir le menu Expert">⋯ Expert</summary>` +
    `<nav class="workspace-more-list" aria-label="Sections expertes du projet">${expert}${tech}</nav></details></div>`;
}

/** Flèches gauche/droite et Début/Fin entre les 5 onglets visibles. */
export function initWorkspaceTabs(root: ParentNode): void {
  const group = root.querySelector("[data-ws-tabs]");
  if (group === null) return;
  const tabs = [...group.querySelectorAll<HTMLAnchorElement>('[role="tab"]')];
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        const next =
          event.key === "ArrowRight"
            ? tabs[(index + 1) % tabs.length]
            : tabs[(index - 1 + tabs.length) % tabs.length];
        next?.focus();
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        tabs[0]?.focus();
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        tabs[tabs.length - 1]?.focus();
      }
    });
  }
}

export function workspaceHeaderHtml(project: Project): string {
  const rawDesc = (project.description ?? "").trim();
  const desc =
    rawDesc === "" ? `<p class="ds-list-sub">Sans description.</p>` : `<p class="workspace-desc">${esc(rawDesc)}</p>`;
  const badge = project.archived ? dsBadge(UI_LABEL.archived, "warning") : dsBadge(UI_LABEL.active, "success");
  return `<div class="workspace-head"><p class="ds-list-sub workspace-back"><a href="#/projets">← Tous les projets</a></p>` +
    `<div class="workspace-title-row"><h1>${esc(project.name)}</h1>${badge}` +
    `<a class="ds-btn ds-btn--primary workspace-new-task" href="#/projets/${esc(project.id)}/taches">+ Nouvelle tâche</a></div>` +
    `${desc}</div>`;
}

/** Éléments demandant un regard : tâches bloquées + claims expirant sous 24 h. */
export function projectAttentionItems(state: ProjectState, now: number): string[] {
  const items: string[] = [];
  for (const task of state.active_tasks) {
    if (task.status === "blocked") items.push(`Tâche bloquée : ${task.title}`);
  }
  for (const claim of state.active_claims) {
    const remaining = new Date(claim.expires_at).getTime() - now;
    if (remaining <= CLAIM_EXPIRY_SOON_MS) items.push(`Avertissement : fichier occupé ${claim.resource_path}, libération proche`);
  }
  return items;
}

export interface CurrentStep {
  title: string;
  phaseTitle: string;
  progress: string | null;
}

/** Étape courante d'une roadmap active (null si aucune ou introuvable). */
export function currentRoadmapStep(roadmap: Roadmap | null): CurrentStep | null {
  if (roadmap === null || roadmap.status !== "active" || !roadmap.current_step_key) return null;
  for (const phase of roadmap.phases ?? []) {
    const step = (phase.steps ?? []).find((entry) => entry.key === roadmap.current_step_key);
    if (step !== undefined) {
      const total = step.acceptance_criteria?.length ?? 0;
      const checked = step.criteria_checked?.length ?? 0;
      return { title: step.title, phaseTitle: phase.title, progress: total > 0 ? `${checked}/${total} critères` : null };
    }
  }
  return null;
}

/** Santé du projet : bloquée > à surveiller > en bonne voie (dérivée de l'état réel). */
export function projectHealthSummary(state: ProjectState, now: number): { state: "warning" | "info" | "success"; label: string } {
  const attention = projectAttentionItems(state, now);
  if (state.active_tasks.some((t) => t.status === "blocked")) return { state: "warning", label: "À débloquer" };
  if (attention.length > 0) return { state: "info", label: "À surveiller" };
  return { state: "success", label: "En bonne voie" };
}

/** Un blocage (ou avertissement) porte toujours sa propre action par lien. */
export interface ProjectBlocker {
  label: string;
  actionLabel: string;
  href: string;
  tone: "warning" | "info";
}

export function projectBlockerItems(
  projectId: string,
  state: ProjectState,
  now: number,
  coordination: CoordinationItem[] | null = null,
): ProjectBlocker[] {
  const items: ProjectBlocker[] = [];
  for (const task of state.active_tasks) {
    if (task.status === "blocked") {
      items.push({
        label: `Tâche bloquée : ${task.title}`,
        actionLabel: "Lire et décider",
        href: `#/taches/${esc(task.id)}`,
        tone: "warning",
      });
    }
  }
  for (const signal of coordination === null ? [] : openItems(coordination)) {
    if (signal.intent !== "question" && signal.intent !== "blocked_by") continue;
    items.push({
      label: `${intentLabel(signal.intent)} : ${signal.text}`,
      actionLabel: signal.intent === "question" ? "Répondre" : "Décider",
      href: signal.taskId === null ? `#/projets/${esc(projectId)}/decisions` : `#/taches/${esc(signal.taskId)}`,
      tone: signal.intent === "question" ? "info" : "warning",
    });
  }
  for (const claim of state.active_claims) {
    if (new Date(claim.expires_at).getTime() - now > CLAIM_EXPIRY_SOON_MS) continue;
    items.push({
      label: `Avertissement : fichier occupé ${claim.resource_path}, libération proche`,
      actionLabel: "Voir le fichier",
      href: `#/projets/${esc(projectId)}/reservations`,
      tone: "info",
    });
  }
  return items;
}

export function projectBlockersHtml(items: ProjectBlocker[]): string {
  if (items.length === 0) return `<p class="ds-list-sub">Aucun blocage.</p>`;
  const rows = items.slice(0, 3).map(
    (item) =>
      `<li class="ds-list-item workspace-blocker workspace-blocker--${item.tone}"><div class="grow">${esc(item.label)}</div>` +
      `<a href="${item.href}">${esc(item.actionLabel)}</a></li>`,
  );
  const rest = items.length - 3;
  return `<ul class="ds-list">${rows.join("")}</ul>` +
    (rest > 0 ? `<p class="ds-list-sub">+ ${rest} autre${sfx(rest)}.</p>` : "");
}

/** Héros du Résumé : objectif, santé, étape courante, blocages actionnables. */
export function projectHeroHtml(
  project: Project,
  state: ProjectState,
  step: CurrentStep | null,
  now: number = Date.now(),
  coordination: CoordinationItem[] | null = null,
): string {
  const health = projectHealthSummary(state, now);
  const blockers = projectBlockerItems(project.id, state, now, coordination);
  const objective = (project.description ?? "").trim();
  const stepBody =
    step === null
      ? `<p class="ds-list-sub">Aucune étape courante : <a href="#/projets/${esc(project.id)}/plan">ouvrir le plan</a>.</p>`
      : `<p class="workspace-step-title">${esc(step.title)}</p><p class="ds-list-sub">${esc(step.phaseTitle)}${step.progress === null ? "" : ` · ${esc(step.progress)}`} — <a href="#/projets/${esc(project.id)}/plan">voir le plan</a></p>`;
  return `<section class="workspace-hero" aria-label="Situation du projet">` +
    `<div class="workspace-hero-main"><p class="ds-hero-eyebrow">Objectif</p>` +
    `<p class="workspace-objective">${objective === "" ? "Aucun objectif renseigné." : esc(objective)}</p>` +
    `<p class="workspace-health">${dsStatus(health.state, health.label)}</p></div>` +
    `<div class="workspace-hero-step"><p class="ds-hero-eyebrow">Étape courante</p>${stepBody}</div>` +
    `<div class="workspace-hero-blockers"><p class="ds-hero-eyebrow">Blocages</p>` +
    `<div data-hero-blockers>${projectBlockersHtml(blockers)}</div></div>` +
    `</section>`;
}

function summarySlot(name: string, lines = 2): string {
  return `<div class="workspace-summary-card workspace-summary-slot" data-slot="${name}" aria-live="polite" aria-busy="true">${dsSkeleton(lines)}</div>`;
}

/**
 * Résumé : cinq éléments max par liste + navigation vers les onglets.
 * Les trois emplacements asynchrones sont déjà dans le HTML (hauteur
 * réservée) : aucun décalage pendant le chargement.
 */
export function projectOverviewHtml(
  project: Project,
  state: ProjectState,
  now: number = Date.now(),
  step: CurrentStep | null = null,
  coordination: CoordinationItem[] | null = null,
): string {
  const taskPreview = state.active_tasks.slice(0, OVERVIEW_PREVIEW_LIMIT);
  const claimPreview = state.active_claims.slice(0, OVERVIEW_PREVIEW_LIMIT);
  const tasksBody =
    state.active_tasks.length === 0
      ? `<p class="ds-list-sub">Aucune tâche active.</p>`
      : `<ul class="ds-list">${taskPreview
          .map(
            (task: Task) =>
              `<li class="ds-list-item"><div class="grow"><div class="ds-list-title"><a href="#/taches/${esc(task.id)}">${esc(task.title)}</a></div>` +
              `<div class="ds-list-sub">${esc(TASK_STATUS_LABEL[task.status] ?? task.status)}</div></div>${dsBadge(TASK_STATUS_LABEL[task.status] ?? task.status, taskTone(task.status))}</li>`,
          )
          .join("")}</ul>${state.active_tasks.length > taskPreview.length ? `<p class="ds-list-sub">+ ${state.active_tasks.length - taskPreview.length} autre${sfx(state.active_tasks.length - taskPreview.length)}.</p>` : ""}`;

  const claimsBody =
    state.active_claims.length === 0
      ? `<p class="ds-list-sub">Aucun fichier occupé en ce moment.</p>`
      : `<ul class="ds-list">${claimPreview
          .map(
            (claim: ResourceClaim) =>
              `<li class="ds-list-item"><div class="grow"><div class="ds-list-title"><code class="mono">${esc(claim.resource_path)}</code></div>` +
              `<div class="ds-list-sub">${esc(RESOURCE_TYPE_LABEL[claim.resource_type] ?? claim.resource_type)} · expire ${esc(fmtTime(claim.expires_at))}</div></div></li>`,
          )
          .join("")}</ul>${state.active_claims.length > claimPreview.length ? `<p class="ds-list-sub">+ ${state.active_claims.length - claimPreview.length} autre${sfx(state.active_claims.length - claimPreview.length)}.</p>` : ""}`;

  return `<div class="workspace-overview">` +
    projectHeroHtml(project, state, step, now, coordination) +
    summarySlot("coordination") +
    summarySlot("agents") +
    summarySlot("usage", 3) +
    `<section class="workspace-section" aria-label="Tâches actives">${dsSectionHeader(`Tâches actives (${state.active_tasks.length})`, { label: "Voir les tâches", href: `#/projets/${esc(project.id)}/taches` })}${tasksBody}</section>` +
    `<section class="workspace-section" aria-label="Fichiers occupés en ce moment">${dsSectionHeader(`Fichiers occupés en ce moment (${state.active_claims.length})`, { label: "Voir les fichiers occupés", href: `#/projets/${esc(project.id)}/reservations` })}${claimsBody}</section>` +
    `<section class="workspace-section" aria-label="Historique et décisions"><p class="ds-list-sub">L'historique complet vit dans <a href="#/projets/${esc(project.id)}/activite">Activité</a>, les décisions liées au projet dans <a href="#/projets/${esc(project.id)}/decisions">Décisions</a>.</p></section>` +
    `</div>`;
}

/** Teinte DS par intention : un blocage se voit, une question s'informe. */
const COORDINATION_TONE: Record<CoordinationIntent, DsTone> = {
  question: "info",
  blocked_by: "warning",
  handoff: "neutral",
  heads_up: "neutral",
};

/** Signal ouvert : intention, texte échappé, heure, tâche liée et action par lien. */
function coordinationItemHtml(item: CoordinationItem, projectId: string): string {
  const link = item.taskId === null ? "" : ` · <a href="#/taches/${esc(item.taskId)}">${esc(ACTION_LABEL.openTask)}</a>`;
  const actionLabel = item.intent === "question" ? "Répondre" : item.intent === "blocked_by" ? "Décider" : "Lire";
  const actionHref =
    item.taskId !== null
      ? `#/taches/${esc(item.taskId)}`
      : projectId === ""
        ? "#/taches"
        : `#/projets/${esc(projectId)}/decisions`;
  return (
    `<li class="ds-list-item workspace-coordination-item" data-coordination-intent="${esc(item.intent)}"><div class="grow">` +
    `<div class="ds-list-title">${dsBadge(intentLabel(item.intent), COORDINATION_TONE[item.intent])}</div>` +
    `<div class="workspace-coordination-text">${esc(item.text)}</div>` +
    `<div class="ds-list-sub"><time datetime="${esc(item.at)}">${esc(fmtTime(item.at))}</time>${link} · <a href="${actionHref}">${actionLabel}</a></div>` +
    `</div></li>`
  );
}

/**
 * Boîte « À traiter » : seules les questions et blocages sans réponse sont
 * listés. `items === null` = chargement impossible, la page reste utilisable.
 */
export function projectCoordinationHtml(items: CoordinationItem[] | null, projectId = ""): string {
  const body =
    items === null
      ? `<p class="ds-list-sub" data-coordination-unavailable>Coordination indisponible : les signaux entre postes ne sont pas affichés.</p>`
      : (() => {
          const pending = openItems(items);
          if (pending.length === 0) return `<p class="ds-list-sub">Rien à traiter.</p>`;
          return `<ul class="ds-list">${pending.map((item) => coordinationItemHtml(item, projectId)).join("")}</ul>`;
        })();
  return `<section class="workspace-section" aria-label="Coordination à traiter">${dsSectionHeader("Coordination à traiter")}${body}</section>`;
}

export interface CoordinationBoxContext {
  client: StudioClient;
  projectId: string;
  authed: boolean;
}

/** Chargement au mieux : un échec laisse la page intacte et nomme l'état. */
export async function renderProjectCoordinationInto(
  root: HTMLElement,
  ctx: CoordinationBoxContext,
): Promise<CoordinationItem[] | null> {
  if (!ctx.authed) {
    root.innerHTML = "";
    root.removeAttribute("aria-busy");
    return [];
  }
  root.innerHTML = `<section class="workspace-section" aria-label="Coordination à traiter">${dsSectionHeader("Coordination à traiter")}${dsSkeleton(2)}</section>`;
  let items: CoordinationItem[] | null = null;
  try {
    items = await fetchProjectCoordination(ctx.client, ctx.projectId);
  } catch {
    items = null;
  }
  root.innerHTML = projectCoordinationHtml(items, ctx.projectId);
  root.removeAttribute("aria-busy");
  return items;
}

export interface AgentsSummaryContext {
  client: StudioClient;
  projectId: string;
  state: ProjectState;
  authed: boolean;
}

/** « Agents au travail » : dérivé des tâches actives, jamais une présence inventée. */
export async function renderAgentsSummaryInto(root: HTMLElement, ctx: AgentsSummaryContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = "";
    root.removeAttribute("aria-busy");
    return;
  }
  const working = ctx.state.active_tasks.filter((task) => task.claimed_by_agent_id !== null && task.claimed_by_agent_id !== undefined);
  await loadActorNames(ctx.client);
  if (working.length === 0) {
    root.innerHTML = `<section class="workspace-section" aria-label="Agents au travail">${dsSectionHeader("Agents au travail")}<p class="ds-list-sub">Personne au travail pour le moment.</p></section>`;
  } else {
    const rows = working.slice(0, OVERVIEW_PREVIEW_LIMIT).map(
      (task) =>
        `<li class="ds-list-item"><div class="grow"><div class="ds-list-title">${esc(agentLabel(task.claimed_by_agent_id))}</div>` +
        `<div class="ds-list-sub"><a href="#/taches/${esc(task.id)}">${esc(task.title)}</a> · ${esc(taskStatusLabel(task.status))}</div></div></li>`,
    );
    root.innerHTML = `<section class="workspace-section" aria-label="Agents au travail">` +
      dsSectionHeader("Agents au travail", { label: "Voir les tâches", href: `#/projets/${esc(ctx.projectId)}/taches` }) +
      `<ul class="ds-list">${rows.join("")}</ul>` +
      (working.length > rows.length ? `<p class="ds-list-sub">+ ${working.length - rows.length} autre${sfx(working.length - rows.length)}.</p>` : "") +
      `</section>`;
  }
  root.removeAttribute("aria-busy");
}

async function fetchProject(client: StudioClient, id: string): Promise<Project> {
  const result = await client.GET("/api/v1/projects/{project_id}", { params: { path: { project_id: id } } });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

async function fetchState(client: StudioClient, id: string): Promise<ProjectState> {
  const result = await client.GET("/api/v1/projects/{project_id}/state", { params: { path: { project_id: id } } });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export async function renderProjectDetail(
  root: HTMLElement,
  ctx: ProjectDetailContext,
  projectId: string,
  tab: ProjectTab,
  roadmapId?: string,
): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = dsEmptyState(
      "Connectez-vous pour ouvrir ce projet",
      "Connectez-vous avec votre compte ou avec un code d'appareil pour charger l'espace de travail du projet.",
    );
    return;
  }
  root.innerHTML = dsSkeleton(4);
  let project: Project;
  let state: ProjectState;
  try {
    [project, state] = await Promise.all([fetchProject(ctx.client, projectId), fetchState(ctx.client, projectId)]);
  } catch (error) {
    root.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Projet indisponible.</strong>${esc(describeError(error))}</div>`;
    return;
  }
  root.innerHTML =
    `<div class="workspace">${workspaceHeaderHtml(project)}${workspaceTabsHtml(project.id, tab, project)}<div class="workspace-panel" role="tabpanel" id="workspace-panel" aria-labelledby="ws-tab-${tab}"></div></div>`;
  initWorkspaceTabs(root);
  const panel = root.querySelector<HTMLElement>("#workspace-panel");
  if (panel === null) return;
  if (tab === "overview") {
    let step: CurrentStep | null = null;
    if (ctx.roadmapDataSource !== undefined) {
      try {
        step = currentRoadmapStep(await ctx.roadmapDataSource.load(project.id));
      } catch {
        step = null;
      }
    }
    panel.innerHTML = projectOverviewHtml(project, state, Date.now(), step);
    const coordinationSlot = panel.querySelector<HTMLElement>('[data-slot="coordination"]');
    const agentsSlot = panel.querySelector<HTMLElement>('[data-slot="agents"]');
    const usageSlot = panel.querySelector<HTMLElement>('[data-slot="usage"]');
    const blockersSlot = panel.querySelector<HTMLElement>("[data-hero-blockers]");
    // Trois emplacements distincts, chargés en parallèle : chaque rendu gère
    // son propre échec sans déplacer le contenu déjà affiché.
    const coordination = await Promise.all([
      coordinationSlot === null
        ? Promise.resolve(null)
        : renderProjectCoordinationInto(coordinationSlot, { client: ctx.client, projectId: project.id, authed: ctx.authed }),
      agentsSlot === null
        ? Promise.resolve()
        : renderAgentsSummaryInto(agentsSlot, { client: ctx.client, projectId: project.id, state, authed: ctx.authed }).catch(() => {
            agentsSlot.innerHTML = `<section class="workspace-section" aria-label="Agents au travail">${dsSectionHeader("Agents au travail")}<p class="ds-list-sub">Agents indisponibles pour le moment.</p></section>`;
            agentsSlot.removeAttribute("aria-busy");
          }),
      usageSlot === null
        ? Promise.resolve()
        : renderProjectUsageInto(usageSlot, { client: ctx.client, projectId: project.id, authed: ctx.authed })
            .catch(() => {
              usageSlot.innerHTML = `<p class="ds-list-sub">Consommation indisponible pour le moment.</p>`;
            })
            .then(() => {
              usageSlot.removeAttribute("aria-busy");
            }),
    ]).then(([items]) => items);
    if (blockersSlot !== null) {
      blockersSlot.innerHTML = projectBlockersHtml(projectBlockerItems(project.id, state, Date.now(), coordination));
    }
    return;
  }
  if (tab === "mission") {
    await renderMissionInto(panel, { client: ctx.client, projectId: project.id, authed: ctx.authed, live: ctx.live });
    return;
  }
  if (tab === "tasks") {
    panel.innerHTML = `<div data-slot></div>`;
    const slot = panel.querySelector<HTMLElement>("[data-slot]");
    if (slot !== null) {
      await renderTasksInto(slot, {
        client: ctx.client,
        authed: ctx.authed,
        projectId: project.id,
        scopeLabel: `projet ${project.name}`,
        headingLevel: 2,
      });
    }
    return;
  }
  if (tab === "roadmap") {
    if (ctx.roadmapDataSource === undefined) {
      panel.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Plan indisponible.</strong> La source de données n'est pas configurée.</div>`;
      return;
    }
    const canManageLifecycle =
      ctx.roadmapDataSource.demo === true || isRoadmapManagerRole((await fetchIdentity(ctx.client))?.role ?? null);
    await renderRoadmapInto(panel, {
      dataSource: ctx.roadmapDataSource,
      projectId: project.id,
      projectName: project.name,
      roadmapId,
      canManageLifecycle,
      client: ctx.client,
    });
    return;
  }
  if (tab === "claims") {
    panel.innerHTML =
      `<p class="ds-list-sub">Un fichier occupé signale qu'une ressource est en cours d'utilisation, sans jamais bloquer Git ni les écritures. Un chevauchement reste accepté et est signalé dans l'onglet Activité.</p><div data-slot></div>`;
    const slot = panel.querySelector<HTMLElement>("[data-slot]");
    if (slot !== null) {
      await renderClaimsInto(slot, { client: ctx.client, projectId: project.id, authed: ctx.authed });
    }
    return;
  }
  if (tab === "activity") {
    await renderActivityInto(panel, { client: ctx.client, projectId: project.id, authed: ctx.authed });
    return;
  }
  if (tab === "history") {
    await renderConfigurationHistoryInto(panel, { client: ctx.client, projectId: project.id, authed: ctx.authed });
    return;
  }
  if (tab === "members") {
    const identity = await fetchIdentity(ctx.client);
    await renderMembersInto(panel, {
      client: ctx.client,
      projectId: project.id,
      authed: ctx.authed,
      isAdmin: identity?.role === "admin",
      selfId: identity?.user_id ?? null,
    });
    return;
  }
  if (tab === "ai-integration") {
    await renderAiIntegrationInto(panel, { client: ctx.client, projectId: project.id });
    return;
  }
  const slot = document.createElement("div");
  panel.append(slot);
  await renderDecisions(slot, { client: ctx.client, authed: ctx.authed, projectId: project.id });
}
