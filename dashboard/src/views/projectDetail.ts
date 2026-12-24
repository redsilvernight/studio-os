/**
 * Projet › Résumé et espace de travail (fiche 22, maquette Atelier).
 *
 * Cadre stable : fil « Projets › », nom + pastille de santé, bouton
 * « + Nouvelle tâche » et menu « ··· » (deep links experts et détails
 * techniques conservés) + 5 onglets quotidiens (Résumé, Plan, Tâches,
 * Activité, Équipe). Le rendu est piloté par le hash : back/forward,
 * liens directs et flèches clavier restent fonctionnels.
 *
 * Le Résumé répond à « Où en est ce projet ? » en deux colonnes : à gauche
 * le bloc « Où en sont les plans » (une ligne par plan actif),
 * « À débloquer » et « Tâches en cours » ; à droite « Agents au travail »,
 * « À traiter » et « Consommation · 30 jours » (coût seul, détail complet
 * en mode Expert). Les blocs asynchrones ont une hauteur réservée :
 * le contenu ne se décale pas pendant le chargement. Aucun endpoint ajouté.
 */
import { setCrumbName } from "../breadcrumb";
import { noAccessHtml } from "./systemStates";
import type { StudioClient } from "../api";
import type { Roadmap, RoadmapDataSource, RoadmapListItem, RoadmapMember } from "../roadmapTypes";
import { ApiError, parseErrorBody } from "../api";
import type { components } from "../openapi-schema";
import { dsBadge, dsEmptyState, dsField, dsPageHeader, dsProgress, dsSectionHeader, dsSkeleton, dsStatus, dsTechDetails, type DsTone } from "../ds/ds";
import { COORDINATION_REPLY_MAX, fetchProjectCoordination, intentLabel, replyToCoordination, openItems, type CoordinationIntent, type CoordinationItem } from "../coordination";
import { taskStatusLabel, taskStatusTone } from "../taskStatus";
import { describeError, esc, fmtTime, userError } from "../ui";
import { canProvisionStudio, canWriteStudio, fetchIdentity, isStudioManager } from "../identityApi";
import { getActiveStudio } from "../studioStore";
import { agentLabel, loadActorNames } from "../actorNames";
import { ACTION_LABEL, UI_LABEL } from "../language";
import { fetchUsageSummary } from "../usageApi";
import { loadUiMode } from "../uiMode";
import { renderActivityInto } from "./activity";
import { renderConfigurationHistoryInto } from "./configurationHistory";
import { renderAiIntegrationInto } from "./aiIntegration";
import { renderClaimsInto } from "./claims";
import { renderDecisionsV2 as renderDecisions } from "./decisionsV2";
import { renderMembersInto } from "./members";
import { renderMissionInto, type LiveState } from "./mission";
import { costValueHtml, renderProjectUsageInto, usageSince } from "./usage";
import { renderTasksInto } from "./tasks";
import { renderRoadmapInto } from "./roadmap";
import { listAssignableMembers } from "../roadmapApi";
import "./projectDetail.css";
import { sfx } from "../format";

type Project = components["schemas"]["Project"];
type ProjectState = components["schemas"]["ProjectState"];
type Task = components["schemas"]["Task"];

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

/** Libellés FR des statuts (source unique : taskStatus.ts, UI-5). */
const TASK_STATUS_LABEL: Record<string, string> = {
  created: taskStatusLabel("created"),
  in_progress: taskStatusLabel("in_progress"),
  blocked: taskStatusLabel("blocked"),
  completed: taskStatusLabel("completed"),
  abandoned: taskStatusLabel("abandoned"),
};

export const OVERVIEW_PREVIEW_LIMIT = 5;
const CLAIM_EXPIRY_SOON_MS = 24 * 60 * 60 * 1000;

function taskTone(status: string): "neutral" | "info" | "warning" | "success" {
  return taskStatusTone(status);
}

function projectTabLink(projectId: string, entry: (typeof PROJECT_TABS)[number], tab: ProjectTab): string {
  const active = entry.id === tab;
  return `<a class="ds-tab" role="tab" id="ws-tab-${entry.id}" aria-controls="workspace-panel" href="#/projets/${esc(projectId)}${entry.suffix}" aria-selected="${active ? "true" : "false"}" tabindex="${active ? "0" : "-1"}"${active ? ` aria-current="page"` : ""} data-ws-tab="${entry.id}">${esc(entry.label)}</a>`;
}

/** Navigation locale : les 5 onglets du quotidien. Les sections expertes
 *  (deep links conservés) vivent dans le menu « ··· » de l'en-tête. */
export function workspaceTabsHtml(projectId: string, tab: ProjectTab): string {
  const visible = PROJECT_TABS.filter((entry) => PROJECT_TABS_VISIBLE.includes(entry.id))
    .map((entry) => projectTabLink(projectId, entry, tab))
    .join("");
  return `<div class="workspace-nav"><nav class="ds-tabs" role="tablist" aria-label="Sections du projet" data-ws-tabs>${visible}</nav></div>`;
}

/**
 * Changement d'onglet en attente : si `view` montre déjà ce projet, active
 * l'onglet et met un squelette dans un panneau neuf, que l'ancienne vue ne peut
 * plus écrire. Rend `false`, sans rien changer, pour un autre contenu.
 */
export function holdProjectTabs(view: HTMLElement, projectId: string, tab: ProjectTab): boolean {
  const panel = view.querySelector<HTMLElement>("#workspace-panel");
  const overview = view.querySelector("#ws-tab-overview")?.getAttribute("href");
  if (panel === null || overview !== `#/projets/${projectId}`) return false;
  view.querySelector(".workspace-more")?.removeAttribute("open");
  for (const link of view.querySelectorAll<HTMLElement>("[data-ws-tab]")) {
    const active = link.dataset["wsTab"] === tab;
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
    if (link.getAttribute("role") !== "tab") continue;
    link.setAttribute("aria-selected", String(active));
    link.tabIndex = active ? 0 : -1;
  }
  const waiting = view.hasAttribute("aria-busy") ? panel : (panel.cloneNode() as HTMLElement);
  waiting.removeAttribute("aria-label");
  waiting.removeAttribute("aria-labelledby");
  if (PROJECT_TABS_VISIBLE.includes(tab)) waiting.setAttribute("aria-labelledby", `ws-tab-${tab}`);
  else waiting.setAttribute("aria-label", PROJECT_TABS.find((entry) => entry.id === tab)?.label ?? tab);
  if (waiting !== panel) {
    waiting.innerHTML = dsSkeleton(4);
    panel.replaceWith(waiting);
  }
  return true;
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

/**
 * En-tête de projet (maquette Atelier) : fil « Projets › », nom + pastille
 * de santé, description, bouton « + Nouvelle tâche » et menu « ··· » qui
 * garde les deep links experts et les détails techniques atteignables.
 */
export function workspaceHeaderHtml(
  project: Project,
  health: { state: "warning" | "info" | "success"; label: string } | null = null,
  tab: ProjectTab = "overview",
): string {
  const rawDesc = (project.description ?? "").trim();
  const desc =
    rawDesc === "" ? `<p class="ds-list-sub">Sans description.</p>` : `<p class="workspace-desc">${esc(rawDesc)}</p>`;
  const pill = project.archived
    ? dsBadge(UI_LABEL.archived, "warning")
    : health === null
      ? dsBadge(UI_LABEL.active, "success")
      : dsBadge(health.label, health.state === "success" ? "success" : health.state === "info" ? "info" : "warning");
  const expertLinks = PROJECT_TABS.filter((entry) => PROJECT_TABS_EXPERT.includes(entry.id))
    .map(
      (entry) =>
        `<a href="#/projets/${esc(project.id)}${entry.suffix}" data-ws-tab="${entry.id}"${entry.id === tab ? ' aria-current="page"' : ""}>${esc(entry.label)}</a>`,
    )
    .join("");
  const tech = dsTechDetails(
    [
      { label: UI_LABEL.identifier, value: project.id, mono: true },
      { label: "Version", value: String(project.version), mono: true },
      { label: UI_LABEL.createdOn, value: fmtTime(project.created_at) },
      { label: "Mis à jour le", value: fmtTime(project.updated_at) },
    ],
    "Expert · détails techniques",
  );
  return `<div class="workspace-head"><p class="ds-list-sub workspace-crumb"><a href="#/projets">Projets</a> <span aria-hidden="true">›</span></p>` +
    `<div class="workspace-title-row"><h1>${esc(project.name)}</h1>${pill}` +
    `<span class="workspace-actions">` +
    (getActiveStudio()?.role === "viewer" ? "" : `<a class="ds-btn" href="#/projets/${esc(project.id)}/taches">+ Nouvelle tâche</a>`) +
    `<details class="workspace-more"><summary class="ds-btn" aria-label="Plus d'actions">···</summary>` +
    `<nav class="workspace-more-list" aria-label="Sections expertes du projet">${expertLinks}</nav>${tech}</details></span></div>` +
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
  done: number;
  total: number;
  /** Renseigné seulement quand plusieurs plans sont actifs. */
  plan?: { id: string; title: string };
  /** Avancement du plan en % (null : non renseigné). */
  percent?: number | null;
  /** « vous », nom du membre ou « un autre membre » ; absent si le plan n'est attribué à personne. */
  assignee?: string;
  /** Plans actifs non détaillés dans le résumé (porté par la dernière ligne). */
  morePlans?: number;
}

export interface OverviewPeople {
  members: RoadmapMember[];
  currentUserId?: string;
}

/** Étape courante d'une roadmap active (null si aucune ou introuvable). */
export function currentRoadmapStep(roadmap: Roadmap | null): CurrentStep | null {
  if (roadmap === null || roadmap.status !== "active" || !roadmap.current_step_key) return null;
  for (const phase of roadmap.phases ?? []) {
    const step = (phase.steps ?? []).find((entry) => entry.key === roadmap.current_step_key);
    if (step !== undefined) {
      const total = step.acceptance_criteria?.length ?? 0;
      const done = step.criteria_checked?.length ?? 0;
      return {
        title: step.title,
        phaseTitle: phase.title,
        progress: total > 0 ? `${done}/${total} critères` : null,
        done,
        total,
      };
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
  /** Nom accessible quand le libellé court ne suffit pas hors contexte. */
  ariaLabel?: string;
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
      actionLabel: "Voir",
      ariaLabel: `Voir le fichier ${claim.resource_path}`,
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
      `<a href="${item.href}"${item.ariaLabel === undefined ? "" : ` aria-label="${esc(item.ariaLabel)}"`}>${esc(item.actionLabel)}</a></li>`,
  );
  const rest = items.length - 3;
  return `<ul class="ds-list">${rows.join("")}</ul>` +
    (rest > 0 ? `<p class="ds-list-sub">+ ${rest} autre${sfx(rest)}.</p>` : "");
}

/**
 * Lignes « Où en sont les plans » : un plan actif par ligne, 3 au plus (ceux
 * attribués à l'utilisateur d'abord) ; les suivants restent dans l'onglet Plan.
 */
export async function overviewSteps(source: RoadmapDataSource, projectId: string, people: OverviewPeople = { members: [] }): Promise<CurrentStep[]> {
  const listed = ((await source.listRoadmaps?.(projectId)) ?? []).filter((item) => item.status === "active");
  const items: Array<Partial<RoadmapListItem>> = listed.length > 0 ? listed : [{}];
  const mine = (item: Partial<RoadmapListItem>): number =>
    people.currentUserId !== undefined && item.assignee_user_id === people.currentUserId ? 0 : 1;
  const shown = [...items].sort((a, b) => mine(a) - mine(b)).slice(0, 3);
  const lines = await Promise.all(
    shown.map(async (item): Promise<CurrentStep | null> => {
      const roadmap = await source.load(projectId, item.id);
      if (roadmap === null || roadmap.status !== "active") return null;
      const step = currentRoadmapStep(roadmap);
      const ratio = roadmap.progress?.ratio ?? item.progress?.ratio;
      const owner = roadmap.assignee_user_id ?? (item.assignee_user_id ?? null);
      const assignee =
        !owner ? undefined : owner === people.currentUserId ? "vous" : (people.members.find((member) => member.id === owner)?.name ?? "un autre membre");
      return {
        title: step?.title ?? "Aucune étape courante",
        phaseTitle: step?.phaseTitle ?? "Plan",
        progress: step?.progress ?? null,
        done: step?.done ?? 0,
        total: step?.total ?? 0,
        plan: { id: roadmap.id, title: roadmap.title },
        percent: ratio === undefined ? null : Math.round(Math.max(0, Math.min(1, ratio)) * 100),
        ...(assignee === undefined ? {} : { assignee }),
      };
    }),
  );
  const rows = lines.filter((line): line is CurrentStep => line !== null);
  const more = listed.length - shown.length;
  return more > 0 && rows.length > 0 ? rows.map((row, index) => (index === rows.length - 1 ? { ...row, morePlans: more } : row)) : rows;
}

/**
 * Bloc « Où en sont les plans » (maquette P5) : une ligne par plan actif avec
 * son étape actuelle, l'attribution et le pourcentage ; chaque ligne ouvre le
 * plan. Aucun chiffre inventé : sans pourcentage connu, le badge est omis.
 */
export function projectPlansHtml(project: Project, lines: CurrentStep[] | "error"): string {
  const plansHref = `#/projets/${esc(project.id)}/plan`;
  const head = dsSectionHeader("Où en sont les plans");
  let body: string;
  if (lines === "error") {
    body = `<p class="ds-list-sub" data-plans-error>Les plans n'ont pas pu être chargés. Le reste du résumé est à jour.</p><a class="ds-btn ds-btn--sm" href="${plansHref}">Voir les plans</a>`;
  } else if (lines.length === 0) {
    body = `<p class="ds-list-sub">Aucun plan actif. Activez un plan pour suivre l'avancement.</p><a class="ds-btn ds-btn--sm" href="${plansHref}">Voir les plans</a>`;
  } else {
    const rows = lines.map((line) => {
      const href = line.plan === undefined ? plansHref : `${plansHref}/${esc(line.plan.id)}`;
      const owner = line.assignee === undefined ? "" : ` · attribué à ${esc(line.assignee)}`;
      const badge = typeof line.percent === "number" ? dsBadge(`${line.percent} %`, "info") : "";
      return `<li class="ds-list-item"><div class="grow"><div class="ds-list-title"><a href="${href}">${esc(line.plan?.title ?? project.name)}</a></div>` +
        `<div class="ds-list-sub">Étape actuelle : ${esc(line.title)}${owner}</div></div>${badge}</li>`;
    });
    const more = lines.find((line) => line.morePlans !== undefined)?.morePlans;
    body = `<ul class="ds-list">${rows.join("")}</ul>` +
      (more === undefined ? "" : `<p class="ds-list-sub"><a href="${plansHref}">Voir les ${more} autre${sfx(more)} plan${sfx(more)}</a></p>`);
  }
  return `<div class="workspace-summary-card"><section class="workspace-section" aria-label="Où en sont les plans">${head}${body}</section></div>`;
}

function summarySlot(name: string, lines = 2): string {
  return `<div class="workspace-summary-card workspace-summary-slot" data-slot="${name}" aria-live="polite" aria-busy="true">${dsSkeleton(lines)}</div>`;
}

/**
 * Résumé en deux colonnes (maquette Atelier) : à gauche « Où en sont les plans »,
 * « À débloquer » et « Tâches en cours » ; à droite « Agents au travail »,
 * « À traiter » et « Consommation · 30 jours ». Cinq éléments max par liste.
 * Les trois emplacements asynchrones sont déjà dans le HTML (hauteur
 * réservée) : aucun décalage pendant le chargement. Les fichiers occupés,
 * l'historique et les décisions restent atteignables via le menu « ··· ».
 */
export function projectOverviewHtml(
  project: Project,
  state: ProjectState,
  now: number = Date.now(),
  step: CurrentStep[] | "error" = [],
  coordination: CoordinationItem[] | null = null,
): string {
  const taskPreview = state.active_tasks.slice(0, OVERVIEW_PREVIEW_LIMIT);
  const tasksBody =
    state.active_tasks.length === 0
      ? `<p class="ds-list-sub">Aucune tâche en cours.</p>`
      : `<ul class="ds-list">${taskPreview
          .map(
            (task: Task) =>
              `<li class="ds-list-item"><div class="grow"><div class="ds-list-title"><a href="#/taches/${esc(task.id)}">${esc(task.title)}</a></div></div>${dsBadge(TASK_STATUS_LABEL[task.status] ?? task.status, taskTone(task.status))}</li>`,
          )
          .join("")}</ul>${state.active_tasks.length > taskPreview.length ? `<p class="ds-list-sub">+ ${state.active_tasks.length - taskPreview.length} autre${sfx(state.active_tasks.length - taskPreview.length)}.</p>` : ""}`;

  const blockers = projectBlockerItems(project.id, state, now, coordination);
  return `<div class="workspace-overview">` +
    `<div class="workspace-col-main">` +
    projectPlansHtml(project, step) +
    `<div class="workspace-summary-card"><section class="workspace-section" aria-label="À débloquer">${dsSectionHeader("À débloquer")}<div data-hero-blockers>${projectBlockersHtml(blockers)}</div></section></div>` +
    `<div class="workspace-summary-card"><section class="workspace-section" aria-label="Tâches en cours">${dsSectionHeader("Tâches en cours", { label: "Voir les tâches", ariaLabel: "Voir les tâches en cours", href: `#/projets/${esc(project.id)}/taches` })}${tasksBody}</section></div>` +
    `</div><div class="workspace-col-side">` +
    summarySlot("agents") +
    summarySlot("coordination") +
    summarySlot("usage", 3) +
    `</div></div>`;
}

/** Teinte DS par intention : un blocage se voit, une question s'informe. */
const COORDINATION_TONE: Record<CoordinationIntent, DsTone> = {
  question: "info",
  blocked_by: "warning",
  handoff: "neutral",
  heads_up: "neutral",
};

/** Réponse sur place : un blocage se traite sans quitter la page. */
function coordinationReplyFormHtml(item: CoordinationItem): string {
  if (getActiveStudio()?.role === "viewer") return "";
  const id = `coordination-reply-${esc(item.eventId)}`;
  return (
    `<form class="workspace-coordination-reply" data-coordination-reply="${esc(item.eventId)}">` +
    dsField(id, "Votre réponse", `<textarea id="FIELD" name="text" rows="2" maxlength="${COORDINATION_REPLY_MAX}" required></textarea>`, `${COORDINATION_REPLY_MAX} caractères au plus.`) +
    `<button type="submit" class="ds-btn">Répondre</button>` +
    `<p class="ds-field-error" role="alert" data-coordination-reply-error hidden></p>` +
    `</form>`
  );
}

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
    coordinationReplyFormHtml(item) +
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
      ? `<p class="ds-list-sub" data-coordination-unavailable>À traiter indisponible : les signaux entre appareils ne sont pas affichés.</p>`
      : (() => {
          const pending = openItems(items);
          if (pending.length === 0) return `<p class="ds-list-sub">Rien à traiter.</p>`;
          return `<ul class="ds-list">${pending.map((item) => coordinationItemHtml(item, projectId)).join("")}</ul>`;
        })();
  return `<section class="workspace-section" aria-label="À traiter">${dsSectionHeader("À traiter")}${body}</section>`;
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
  root.innerHTML = `<section class="workspace-section" aria-label="À traiter">${dsSectionHeader("À traiter")}${dsSkeleton(2)}</section>`;
  let items: CoordinationItem[] | null = null;
  try {
    items = await fetchProjectCoordination(ctx.client, ctx.projectId);
  } catch {
    items = null;
  }
  root.innerHTML = projectCoordinationHtml(items, ctx.projectId);
  root.removeAttribute("aria-busy");
  root.querySelectorAll<HTMLFormElement>("form[data-coordination-reply]").forEach((form) => {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitCoordinationReply(root, ctx, form);
    });
  });
  return items;
}

async function submitCoordinationReply(root: HTMLElement, ctx: CoordinationBoxContext, form: HTMLFormElement): Promise<void> {
  const field = form.querySelector<HTMLTextAreaElement>("textarea");
  const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
  const error = form.querySelector<HTMLElement>("[data-coordination-reply-error]");
  const text = field?.value.trim() ?? "";
  if (field === null || button === null || error === null) return;
  if (text === "") {
    error.textContent = "Saisissez une réponse.";
    error.hidden = false;
    return;
  }
  button.disabled = true;
  error.hidden = true;
  try {
    // Même clé tant que le formulaire vit : un renvoi rapproché reste idempotent côté serveur.
    form.dataset.replyKey ??= crypto.randomUUID();
    await replyToCoordination(ctx.client, form.dataset.coordinationReply ?? "", text, form.dataset.replyKey);
  } catch (err) {
    error.textContent = describeError(err);
    error.hidden = false;
    button.disabled = false;
    return;
  }
  await renderProjectCoordinationInto(root, ctx);
  root.insertAdjacentHTML("beforeend", `<p class="ds-list-sub" role="status">Réponse envoyée.</p>`);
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
      dsSectionHeader("Agents au travail", { label: "Voir les tâches", ariaLabel: "Voir les tâches des agents au travail", href: `#/projets/${esc(ctx.projectId)}/taches` }) +
      `<ul class="ds-list">${rows.join("")}</ul>` +
      (working.length > rows.length ? `<p class="ds-list-sub">+ ${working.length - rows.length} autre${sfx(working.length - rows.length)}.</p>` : "") +
      `</section>`;
  }
  root.removeAttribute("aria-busy");
}

export interface UsageCompactContext {
  client: StudioClient;
  projectId: string;
  authed: boolean;
  /** Horloge injectable (tests). */
  now?: () => number;
}

function usageCompactShell(inner: string): string {
  return `<section class="workspace-section workspace-usage-compact" aria-label="Consommation · 30 jours">${dsSectionHeader("Consommation · 30 jours")}${inner}</section>`;
}

/**
 * Carte compacte du Résumé (fiche 22) : coût seul sur 30 jours. « Voir le
 * détail » ouvre la carte complète (fiche 48) sur toute la largeur ; le mode
 * Expert l'ouvre d'office.
 */
export async function renderUsageCompactInto(root: HTMLElement, ctx: UsageCompactContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = "";
    root.removeAttribute("aria-busy");
    return;
  }
  const openDetail = async (): Promise<void> => {
    // La carte complète ne tient pas dans la colonne latérale.
    root.classList.add("workspace-usage-wide");
    root.closest(".workspace-overview")?.append(root);
    await renderProjectUsageInto(root, { client: ctx.client, projectId: ctx.projectId, authed: ctx.authed, now: ctx.now });
  };
  if (loadUiMode() === "expert") {
    await openDetail();
    return;
  }
  root.innerHTML = usageCompactShell(dsSkeleton(1));
  try {
    const since = usageSince("30d", (ctx.now ?? Date.now)());
    const query = { projectId: ctx.projectId, groupBy: "none" as const };
    const weekSince = usageSince("7d", (ctx.now ?? Date.now)());
    const [summary, week] = await Promise.all([
      fetchUsageSummary(ctx.client, { ...query, ...(since === undefined ? {} : { since }) }),
      // Au mieux : sans la semaine, le coût sur 30 jours reste affiché.
      fetchUsageSummary(ctx.client, { ...query, ...(weekSince === undefined ? {} : { since: weekSince }) }).catch(() => null),
    ]);
    root.innerHTML = usageCompactShell(
      `<p class="workspace-usage-value" data-usage-compact>${costValueHtml(summary.total.cost)}</p>` +
        (week === null || !["exact", "estimated"].includes(week.total.cost.status) ? "" : `<div class="ds-list-sub" data-usage-week>dont ${costValueHtml(week.total.cost)} sur 7 jours</div>`) +
        `<button class="ds-btn ds-btn--sm" type="button" data-usage-open>Voir le détail</button>`,
    );
    root.querySelector<HTMLButtonElement>("[data-usage-open]")?.addEventListener("click", () => {
      void openDetail();
      // Les filtres sont rendus avant le premier await du chargement.
      root.querySelector<HTMLButtonElement>('[data-usage-period="30d"]')?.focus();
    });
  } catch (error) {
    root.innerHTML = usageCompactShell(
      `<p class="ds-list-sub" data-usage-unavailable>Consommation indisponible. ${esc(describeError(error))}</p>`,
    );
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
    // Fiche 16 « sans droit » : un refus d'accès n'est pas une panne, il a son issue.
    if (error instanceof ApiError && error.status === 403) {
      root.innerHTML = noAccessHtml(describeError(error));
      return;
    }
    root.innerHTML =
      `${dsPageHeader("Projet", "")}<div class="ds-notice ds-notice--danger" role="alert"><strong>Projet indisponible.</strong> ${esc(userError(error))} ` +
      `<button class="ds-btn ds-btn--sm" type="button" data-project-retry>Réessayer</button></div>`;
    root.querySelector("[data-project-retry]")?.addEventListener("click", () => {
      void renderProjectDetail(root, ctx, projectId, tab, roadmapId);
    });
    return;
  }
  // Les sections expertes n'ont pas d'onglet visible : leur panneau porte un
  // libellé explicite plutôt qu'un `aria-labelledby` vers un id absent.
  const panelLabelledBy = PROJECT_TABS_VISIBLE.includes(tab)
    ? ` aria-labelledby="ws-tab-${tab}"`
    : ` aria-label="${esc(PROJECT_TABS.find((entry) => entry.id === tab)?.label ?? tab)}"`;
  setCrumbName(project.id, project.name);
  root.innerHTML =
    `<div class="workspace">${workspaceHeaderHtml(project, project.archived ? null : projectHealthSummary(state, Date.now()), tab)}${workspaceTabsHtml(project.id, tab)}<div class="workspace-panel" role="tabpanel" id="workspace-panel"${panelLabelledBy}></div></div>`;
  initWorkspaceTabs(root);
  // Le mode Simple/Expert change l'en-tête et la carte de consommation : on
  // repeint la vue courante, sans recharger ni changer de route.
  root.dataset["wsView"] = JSON.stringify({ projectId, tab, roadmapId });
  if (root.dataset["wsModeWired"] !== "1") {
    root.dataset["wsModeWired"] = "1";
    document.addEventListener("ui-mode-change", () => {
      if (!root.isConnected || root.querySelector(".workspace") === null) return;
      try {
        const view = JSON.parse(root.dataset["wsView"] ?? "") as {
          projectId: string;
          tab: ProjectTab;
          roadmapId?: string;
        };
        if (typeof view.projectId !== "string") return;
        void renderProjectDetail(root, ctx, view.projectId, view.tab, view.roadmapId);
      } catch {
        // Vue illisible : on ne repeint pas plutôt que d'afficher une erreur.
      }
    });
  }
  const panel = root.querySelector<HTMLElement>("#workspace-panel");
  if (panel === null) return;
  if (tab === "overview") {
    let step: CurrentStep[] | "error" = [];
    if (ctx.roadmapDataSource !== undefined) {
      try {
        const [identity, members] = await Promise.all([fetchIdentity(ctx.client), listAssignableMembers(ctx.client)]);
        step = await overviewSteps(ctx.roadmapDataSource, project.id, { members, currentUserId: identity?.user_id });
      } catch {
        step = "error";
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
        : renderUsageCompactInto(usageSlot, { client: ctx.client, projectId: project.id, authed: ctx.authed })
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
    const [identity, members] = await Promise.all([fetchIdentity(ctx.client), listAssignableMembers(ctx.client)]);
    const demo = ctx.roadmapDataSource.demo === true;
    const canWrite = demo || canWriteStudio(identity);
    const canManageLifecycle = demo || (canWrite && canProvisionStudio(identity));
    await renderRoadmapInto(panel, {
      dataSource: ctx.roadmapDataSource,
      projectId: project.id,
      projectName: project.name,
      roadmapId,
      canManageLifecycle,
      canWrite,
      members,
      currentUserId: identity?.user_id,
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
    const people = document.createElement("div");
    const devices = document.createElement("div");
    panel.append(people, devices);
    await Promise.all([renderAiIntegrationInto(devices, { client: ctx.client, projectId: project.id }), renderMembersInto(people, {
      client: ctx.client,
      projectId: project.id,
      authed: ctx.authed,
      isAdmin: isStudioManager(),
      selfId: identity?.user_id ?? null,
    })]);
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
