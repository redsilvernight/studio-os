/**
 * UI-5 / P04-work — Tâches (refonte « Atelier », fiches 25) : quatre filtres
 * plutôt que trois vues nommées.
 *
 * - Filtres : Toutes, Mes tâches, Prises par un agent, Abandonnées. Liste et
 *   Tableau disponibles partout (le Tableau n'est plus réservé à « Toutes »).
 * - Source : GET /api/v1/tasks?project_id&status&mine&limit&offset
 *   (filtres serveur DEC-0185, pas de total). « Prises par un agent » n'a pas
 *   de filtre serveur : les tâches ouvertes sont chargées puis filtrées côté
 *   client sur `claimed_by_agent_id` (mentionné dans l'aide du filtre). La
 *   recherche et le périmètre projet restent des filtres clients honnêtes sur
 *   les tâches chargées, dans l'ordre du serveur.
 * - Liste groupée par statut réel (En cours / Bloquées / À faire /
 *   Terminées / Abandonnées). Les cartes portent l'avatar humain ou agent et
 *   le projet ; aucun menu de statut par ligne : le statut se change depuis
 *   la fiche (ou le Tableau, « Déplacer vers… » au clavier aussi).
 * - Clés backend inchangées (created/in_progress/blocked/completed/abandoned),
 *   libellés français alignés (taskStatus.ts). Les tâches abandonnées vivent
 *   dans leur propre filtre — jamais fusionnées avec Terminées.
 * - Changement de statut : drag & drop + alternative clavier explicite
 *   « Déplacer vers… ». PATCH + If-Match-Version, 409 → relecture serveur,
 *   AUCUN retry automatique silencieux.
 * - Création : barre rapide en bas de page (titre + projet, < 10 s) et
 *   formulaire complet en modale DS (focus, Échap, retour focus, double
 *   soumission empêchée). POST /tasks + Idempotency-Key fraîche par tentative.
 * - Erreurs humaines sans détail technique : la cause technique reste repliée
 *   dans « Détails techniques (Expert) ».
 */
import type { StudioClient } from "../api";
import { ApiError } from "../api";
import { listTasks, patchTask, TASK_PAGE_LIMIT, type Task } from "../tasksApi";
import { createApiRoadmapDataSource } from "../roadmapApi";
import { createTask, isUuid, type Project } from "../creationsApi";
import { newIdempotencyKey } from "../claimsApi";
import {
  closeDsDialog,
  dsAgentBadge,
  dsAvatar,
  dsBadge,
  dsEmptyState,
  dsField,
  dsTechDetails,
  focusDsErrorBox,
  dsModalHtml,
  dsNotify,
  dsPageHeader,
  dsSkeleton,
  openDsDialog,
} from "../ds/ds";
import {
  columnToStatus,
  statusColumn,
  TASK_COLUMNS,
  taskClaimHint,
  taskStatusLabel,
  taskStatusTone,
  type TaskStatus,
} from "../taskStatus";
import { agentLabel, machineLabel } from "../actorNames";
import { getActiveStudio } from "../studioStore";
import { describeError, esc, userError } from "../ui";
import { FALLBACK_LABEL, UI_LABEL } from "../language";
// Styles colocalisés : la page reste autonome sans toucher au bloc
// d'imports CSS de main.ts.
import "./tasks.css";
import { sfx } from "../format";

export interface TasksContext {
  client: StudioClient;
  authed: boolean;
  projectId?: string;
  scopeLabel: string;
  /** 2 lorsque le bloc est embarqué (Workspace) : titre en h2, un seul h1 par page. */
  headingLevel?: 1 | 2;
}

export type TasksView = "list" | "board";

/** Filtres « Atelier » (fiche 25) : plus de vues nommées séparées. */
export type TasksScope = "all" | "mine" | "agent" | "plan" | "abandoned";

export interface TasksPageState {
  scope: TasksScope;
  view: TasksView;
  query: string;
  /** Périmètre projet visible (« tous » = "") ; fixé en onglet projet. */
  projectId: string;
  /** Filtre par plan : "" = tous les plans, "none" = hors plan, sinon l'id du plan. */
  planId: string;
}

/** Titres lisibles d'un plan, pour le badge « plan · étape » et le filtre. */
export interface TaskPlanInfo {
  title: string;
  steps: Record<string, string>;
}

export interface TasksPageMessage {
  human: string;
  technical?: string;
}

const STATUSES: TaskStatus[] = ["created", "in_progress", "blocked", "completed", "abandoned"];
/** Filtres dont les terminées se chargent sur demande. */
const SCOPES_WITH_COMPLETED: TasksScope[] = ["all", "agent", "plan"];
const OPEN_STATUSES: TaskStatus[] = ["in_progress", "blocked", "created"];

export const TASK_SCOPES: { id: TasksScope; label: string; hint: string }[] = [
  { id: "all", label: "Toutes", hint: "Toutes les tâches actives, terminées sur demande." },
  { id: "mine", label: "Mes tâches", hint: "Les tâches prises par vos appareils, non terminées." },
  {
    id: "agent",
    label: "Prises par un agent",
    hint: "Les tâches ouvertes prises par un agent (filtre local, sans filtre serveur dédié).",
  },
  { id: "plan", label: "Liées à un plan", hint: "Les tâches rattachées à une étape d'un plan (filtre local, sans filtre serveur dédié)." },
  { id: "abandoned", label: "Abandonnées", hint: "Les tâches closes sans livraison." },
];

/** Groupes de la liste, par filtre et dans l'ordre d'attention. */
function scopeGroups(scope: TasksScope, completedVisible: boolean): { status: TaskStatus; label: string }[] {
  if (scope === "abandoned") return [{ status: "abandoned", label: "Abandonnées" }];
  const groups: { status: TaskStatus; label: string }[] = [
    { status: "in_progress", label: UI_LABEL.inProgress },
    { status: "blocked", label: "Bloquées" },
    { status: "created", label: "À faire" },
  ];
  if (completedVisible) groups.push({ status: "completed", label: "Terminées" });
  if (scope === "all") groups.push({ status: "abandoned", label: "Abandonnées" });
  return groups;
}

export interface TasksScopeRequest {
  status?: TaskStatus[];
  mine?: boolean;
  limit: number;
}

export interface TasksPageCursor extends TasksScopeRequest {
  offset: number;
  exhausted: boolean;
}

export function tasksScopeCursors(scope: TasksScope, includeCompleted = false): TasksPageCursor[] {
  const requests = tasksScopeRequests(scope);
  if (SCOPES_WITH_COMPLETED.includes(scope) && includeCompleted) {
    requests.push({ status: ["completed"], limit: TASK_PAGE_LIMIT });
  }
  return requests.map((request) => ({ ...request, offset: 0, exhausted: false }));
}

/**
 * Requêtes serveur d'un filtre (DEC-0185). « Prises par un agent » n'a pas de
 * filtre serveur : on charge les ouvertes puis on filtre côté client sur
 * `claimed_by_agent_id`. Les abandonnées partent avec les actives dans
 * « Toutes » mais vivent seules dans leur filtre.
 */
export function tasksScopeRequests(scope: TasksScope, limit: number = TASK_PAGE_LIMIT): TasksScopeRequest[] {
  const pageLimit = Math.min(limit, TASK_PAGE_LIMIT);
  if (scope === "mine") return [{ mine: true, status: OPEN_STATUSES, limit: pageLimit }];
  if (scope === "abandoned") return [{ status: ["abandoned"], limit: pageLimit }];
  return [
    { status: ["in_progress", "blocked", "abandoned"], limit: pageLimit },
    { status: ["created"], limit: pageLimit },
  ];
}

/** Statuts qu'un filtre peut montrer (garde-fou si le serveur ignore le filtre). */
function scopeStatuses(scope: TasksScope): TaskStatus[] {
  if (scope === "abandoned") return ["abandoned"];
  return STATUSES;
}

/** État initial : Toutes, en Liste (meilleure accessibilité et lisibilité). */
export function initialTasksState(projectId = ""): TasksPageState {
  return { scope: "all", view: "list", query: "", projectId, planId: "" };
}

/** Rien de saisi : le bouton de réinitialisation dort. */
export function isTasksDefaultState(state: TasksPageState): boolean {
  return state.query.trim() === "" && state.projectId === "" && state.planId === "";
}

/**
 * Filtre client honnête sur les tâches déjà chargées : statuts du filtre,
 * prise (mes postes / un agent), périmètre projet, puis sous-chaîne
 * insensible à la casse sur titre, description et nom de projet. L'ordre du
 * serveur est toujours conservé (aucun tri inventé).
 */
export function filterTasks(
  tasks: Task[],
  state: TasksPageState,
  projectNames: Record<string, string> = {},
): Task[] {
  const query = state.query.trim().toLowerCase();
  const allowed = scopeStatuses(state.scope);
  return tasks.filter((task) => {
    if (!allowed.includes(task.status as TaskStatus)) return false;
    if (state.scope === "mine" && task.claimed_by_machine_id === null) return false;
    if (
      state.scope === "agent" &&
      (task.claimed_by_agent_id === null || task.claimed_by_agent_id === undefined || task.claimed_by_agent_id === "")
    ) {
      return false;
    }
    if (state.scope === "plan" && (task.roadmap_refs ?? []).length === 0) return false;
    if (state.projectId !== "" && task.project_id !== state.projectId) return false;
    if (state.planId === "none" && (task.roadmap_refs ?? []).length > 0) return false;
    if (state.planId !== "" && state.planId !== "none" && !(task.roadmap_refs ?? []).some((ref) => ref.roadmap_id === state.planId)) return false;
    if (query === "") return true;
    const haystack = `${task.title}\n${task.description ?? ""}\n${projectNames[task.project_id] ?? ""}`.toLowerCase();
    return haystack.includes(query);
  });
}

export function tasksLoadingHtml(scopeLabel: string, headingLevel: 1 | 2 = 1): string {
  return `${tasksHeaderHtml(scopeLabel, false, headingLevel)}${dsSkeleton(4)}`;
}

/**
 * En-tête : h1 en page pleine, h2 lorsque le bloc est embarqué dans le
 * Workspace projet (qui porte déjà son propre h1) — un seul h1 par page.
 */
export function tasksHeaderHtml(scopeLabel: string, authed: boolean, headingLevel: 1 | 2 = 1): string {
  if (headingLevel === 1) {
    return dsPageHeader("Tâches", scopeLabel);
  }
  return "";
}

function viewToggleHtml(view: TasksView): string {
  const pressed = (value: TasksView): string => (view === value ? ` aria-pressed="true"` : ` aria-pressed="false"`);
  const cls = (value: TasksView): string =>
    view === value ? "ds-btn ds-btn--primary" : "ds-btn";
  return `<div class="tasks-view-toggle" role="group" aria-label="Présentation des tâches, liste ou tableau">` +
    `<button class="${cls("list")}" type="button" data-view="list"${pressed("list")}>Liste</button>` +
    `<button class="${cls("board")}" type="button" data-view="board"${pressed("board")}>Tableau</button>` +
    `</div>`;
}

/** Vues nommées : un bouton par filtre, l'actif marqué sans dépendre de la couleur. */
export function tasksScopeTabsHtml(scope: TasksScope, activeCount?: number): string {
  const buttons = TASK_SCOPES.map((item) => {
    const active = item.id === scope;
    const count = active && activeCount !== undefined ? ` <span class="tasks-scope-count">${activeCount}</span>` : "";
    return `<button class="${active ? "ds-btn ds-btn--primary" : "ds-btn"}" type="button" data-scope="${item.id}" aria-pressed="${active ? "true" : "false"}" title="${esc(item.hint)}">${esc(item.label)}${count}</button>`;
  }).join("");
  return `<div class="tasks-scopes"><div class="tasks-scope-tabs" role="group" aria-label="Filtres des tâches">${buttons}</div></div>`;
}

/** Filtre projet visible : remplace le projet « sélectionné » caché (fiche 25). */
export function tasksProjectFilterHtml(
  projects: Project[],
  projectId: string,
  fixedProjectId: string | undefined,
): string {
  if (fixedProjectId !== undefined) return "";
  const options = [`<option value="">Tous les projets</option>`].concat(
    projects.map(
      (project) =>
        `<option value="${esc(project.id)}"${project.id === projectId ? " selected" : ""}>${esc(project.name)}</option>`,
    ),
  );
  return `<div class="tasks-project-filter"><label class="ds-sr-only" for="tasks-project">Projet</label>` +
    `<select class="ds-select" id="tasks-project" autocomplete="off">${options.join("")}</select></div>`;
}

/** Filtre par plan (maquette P4) : n'apparaît que si des plans sont connus. */
export function tasksPlanFilterHtml(plans: Record<string, TaskPlanInfo>, planId: string): string {
  const ids = Object.keys(plans);
  if (ids.length === 0) return "";
  const options = [`<option value="">Tous les plans</option>`]
    .concat(ids.map((id) => `<option value="${esc(id)}"${id === planId ? " selected" : ""}>${esc(plans[id]?.title ?? "")}</option>`))
    .concat(`<option value="none"${planId === "none" ? " selected" : ""}>Hors plan</option>`);
  return `<div class="tasks-project-filter"><label class="ds-sr-only" for="tasks-plan">Plan</label>` +
    `<select class="ds-select" id="tasks-plan" autocomplete="off">${options.join("")}</select></div>`;
}

export function tasksToolbarHtml(
  state: TasksPageState,
  shown: number,
  total: number,
  projects: Project[] = [],
  fixedProjectId: string | undefined = undefined,
  tabs = "",
  planFilter = "",
): string {
  return `<div class="tasks-toolbar" role="search" aria-label="Filtrer les tâches chargées">` +
    `<div class="ds-search"><span class="ds-search-icon" aria-hidden="true">⌕</span>` +
    `<label class="ds-sr-only" for="tasks-search">Filtrer les tâches déjà chargées</label>` +
    `<input class="ds-input" type="search" id="tasks-search" value="${esc(state.query)}" placeholder="Rechercher une tâche…" autocomplete="off" /></div>` +
    tabs +
    `${tasksProjectFilterHtml(projects, state.projectId, fixedProjectId)}${planFilter}` +
    `<button class="ds-btn ds-btn--ghost" type="button" data-reset${isTasksDefaultState(state) ? " disabled" : ""}>Réinitialiser</button>` +
    (state.query.trim() === ""
      ? ""
      : `<p class="ds-list-sub" role="status" aria-live="polite">${shown} sur ${total}</p>`) +
    `</div>`;
}

function taskDescriptionExcerpt(task: Task, max = 140): string {
  const raw = (task.description ?? "").trim().replace(/\s+/g, " ");
  if (raw === "") return "";
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

/**
 * Contrôle de changement de statut au clavier (alternative explicite au
 * drag & drop, présente dans les deux vues). Même PATCH versionné, même
 * sémantique 409 que le drop.
 */
export function taskMoveControlHtml(task: Task, authed: boolean): string {
  const options = STATUSES.map(
    (status) =>
      `<option value="${status}"${task.status === status ? " selected" : ""}>${esc(taskStatusLabel(status))}</option>`,
  ).join("");
  return `<div class="task-move"><label for="move-${esc(task.id)}">Déplacer vers…</label>` +
    `<div class="task-move-row"><select class="ds-select" id="move-${esc(task.id)}" data-status="${esc(task.id)}"${authed ? "" : " disabled"}>${options}</select>` +
    `<button class="ds-btn ds-btn--sm" type="button" data-move="${esc(task.id)}" data-version="${task.version}"${authed ? "" : " disabled"}>Déplacer</button></div></div>`;
}

export interface TasksRenderOptions {
  authed: boolean;
  showProject: boolean;
  projectNames?: Record<string, string>;
  partialStatuses?: TaskStatus[];
  completedVisible?: boolean;
  plans?: Record<string, TaskPlanInfo>;
}

function taskCountLabel(count: number, status: TaskStatus, options: TasksRenderOptions): string {
  return `${count}${options.partialStatuses?.includes(status) ? "+" : ""}`;
}

function taskContextLine(task: Task, options: TasksRenderOptions): string {
  const parts: string[] = [];
  if (options.showProject) {
    const name = options.projectNames?.[task.project_id] ?? null;
    parts.push(name === null || name === "" ? FALLBACK_LABEL.project : name);
  }
  const excerpt = taskDescriptionExcerpt(task);
  if (excerpt !== "") parts.push(excerpt);
  parts.push(taskClaimHint(task));
  return parts.map((part) => esc(part)).join(" · ");
}

/** Badge « plan » : la tâche est liée à une étape de roadmap. */
function taskPlanBadgeHtml(task: Task, plans: Record<string, TaskPlanInfo> = {}): string {
  const ref = (task.roadmap_refs ?? [])[0];
  if (ref === undefined) return "";
  const step = plans[ref.roadmap_id]?.steps[ref.step_key];
  return dsBadge(step === undefined ? "plan" : `plan · ${step}`, "info");
}

/** Avatar de la carte : agent IA ou humain, jamais un identifiant. */
function taskActorHtml(task: Task): string {
  if (task.claimed_by_agent_id !== null && task.claimed_by_agent_id !== undefined && task.claimed_by_agent_id !== "") {
    return `<span class="task-actor">${dsAgentBadge(agentLabel(task.claimed_by_agent_id))}</span>`;
  }
  if (task.claimed_by_machine_id !== null && task.claimed_by_machine_id !== undefined && task.claimed_by_machine_id !== "") {
    return `<span class="task-actor">${dsAvatar(machineLabel(task.claimed_by_machine_id))}</span>`;
  }
  return "";
}

/**
 * Liste : avatar, titre + statut, projet, puis extrait (secondaires). Aucun
 * contrôle de statut par ligne : il vit dans la fiche (ou le Tableau).
 */
function taskListRowHtml(task: Task, options: TasksRenderOptions): string {
  const meta: string[] = [];
  if (options.showProject) {
    const name = options.projectNames?.[task.project_id] ?? null;
    meta.push(`<span class="task-project">${esc(name === null || name === "" ? FALLBACK_LABEL.project : name)}</span>`);
  }
  meta.push(esc(taskClaimHint(task)));
  const excerpt = taskDescriptionExcerpt(task);
  return `<li class="ds-list-item task-row"><div class="grow task-main">` +
    `<div class="task-head">${taskActorHtml(task)}<div class="ds-list-title"><a href="#/taches/${esc(task.id)}">${esc(task.title)}</a></div>` +
    `${dsBadge(taskStatusLabel(task.status), taskStatusTone(task.status))}${taskPlanBadgeHtml(task, options.plans)}</div>` +
    `<div class="ds-list-sub task-meta">${meta.join(" · ")}</div>` +
    `${excerpt === "" ? "" : `<div class="ds-list-sub task-excerpt">${esc(excerpt)}</div>`}` +
    `</div></li>`;
}

/** Liste groupée par statut réel ; les groupes vides sont omis. */
export function tasksListHtml(
  tasks: Task[],
  options: TasksRenderOptions,
  scope: TasksScope = "all",
  completedVisible = true,
): string {
  if (tasks.length === 0) return "";
  return scopeGroups(scope, completedVisible).map((group) => {
    const rows = tasks.filter((task) => task.status === group.status);
    if (rows.length === 0) return "";
    const id = `tasks-group-${group.status}`;
    return `<section class="tasks-group" aria-labelledby="${id}">` +
      `<h3 class="tasks-group-title" id="${id}">${esc(group.label)} <span class="ds-list-sub">(${taskCountLabel(rows.length, group.status, options)})</span></h3>` +
      `<ul class="ds-list ds-list--card tasks-list">${rows.map((task) => taskListRowHtml(task, options)).join("")}</ul>` +
      `</section>`;
  }).join("");
}

export function tasksBoardHtml(tasks: Task[], options: TasksRenderOptions): string {
  const groups: Record<string, Task[]> = { TODO: [], "IN PROGRESS": [], BLOCKED: [], DONE: [], ABANDONED: [] };
  for (const task of tasks) {
    const column = statusColumn(task.status);
    if (column !== "UNKNOWN") groups[column]?.push(task);
  }
  return `<div class="kanban tasks-board">` +
    TASK_COLUMNS.map((column) => {
      const cards = groups[column] ?? [];
      const status = columnToStatus(column);
      const label = taskStatusLabel(status);
      if (status === "completed" && options.completedVisible === false) {
        return `<section class="task-col" data-column="${column}" aria-label="Terminées, non chargées"><h3 class="task-col-title">Terminées</h3><p class="ds-list-sub">Chargées à la demande.</p><button class="ds-btn ds-btn--sm" type="button" data-completed>Afficher les tâches terminées</button></section>`;
      }
      const count = taskCountLabel(cards.length, status, options);
      const items = cards
        .map(
          (task) =>
            `<li class="ds-card task-card" data-card="${esc(task.id)}" data-version="${task.version}" data-status-current="${esc(task.status)}"${options.authed ? ` draggable="true"` : ""}>` +
            `<div class="ds-list-title task-card-title">${taskActorHtml(task)}<a href="#/taches/${esc(task.id)}">${esc(task.title)}</a>${taskPlanBadgeHtml(task, options.plans)}</div>` +
            `<p class="ds-list-sub">${taskContextLine(task, options)}</p>` +
            `${taskMoveControlHtml(task, options.authed)}</li>`,
        )
        .join("");
      return `<section class="task-col" data-column="${column}" aria-label="${esc(label)}, ${count} tâche${sfx(cards.length)} chargée${sfx(cards.length)}">` +
        `<h3 class="task-col-title">${esc(label)} <span class="ds-list-sub">(${count})</span></h3>` +
        (items === "" ? `<p class="ds-list-sub">Aucune tâche ici.</p>` : `<ul class="task-col-list">${items}</ul>`) +
        `</section>`;
    }).join("") +
    `</div>`;
}

/** Corps de la modale de création : projet, titre, description. */
export function taskCreateFormHtml(
  projectId: string | undefined,
  projects: Project[],
  scopeLabel: string,
): string {
  const projectField =
    projectId !== undefined
      ? `<p class="ds-list-sub">Projet : ${esc(scopeLabel)}</p>`
      : `<div>${dsField("task-project", UI_LABEL.project, `<select class="ds-select" id="FIELD" name="project_id" required>${projects.map((project) => `<option value="${esc(project.id)}">${esc(project.name)}</option>`).join("")}</select>`, "La tâche sera créée dans ce projet.")}</div>`;
  return `<form id="task-create-form" novalidate>` +
    projectField +
    dsField("task-title", UI_LABEL.title, `<input class="ds-input" id="FIELD" name="title" required autocomplete="off" />`) +
    dsField(
      "task-desc",
      UI_LABEL.descriptionOptional,
      `<textarea class="ds-textarea" id="FIELD" name="description" rows="3"></textarea>`,
    ) +
    `<p class="ds-list-sub">Un envoi répété ne crée pas de doublon.</p>` +
    `<div class="ds-field-error" id="task-create-error" role="alert" hidden></div>` +
    `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>Annuler</button>` +
    `<button class="ds-btn ds-btn--primary" type="submit" id="task-create-submit">Créer la tâche</button></div>` +
    `</form>`;
}

/**
 * Barre de création rapide en bas de page (fiche 25, GATE < 10 s) : titre et
 * projet, Entrée pour créer. Le formulaire complet reste accessible en haut.
 */
export function taskQuickCreateHtml(
  projectId: string | undefined,
  projects: Project[],
  scopeLabel: string,
): string {
  const projectField =
    projectId !== undefined
      ? `<input type="hidden" name="project_id" value="${esc(projectId)}" /><p class="ds-list-sub">${esc(scopeLabel)}</p>`
      : `<label class="ds-sr-only" for="tasks-quick-project">Projet</label>` +
        `<select class="ds-select" id="tasks-quick-project" name="project_id" required>` +
        `<option value="">Projet…</option>${projects.map((project) => `<option value="${esc(project.id)}">${esc(project.name)}</option>`).join("")}</select>`;
  return `<form class="tasks-quick" data-quick novalidate>` +
    `<label class="tasks-quick-label" for="tasks-quick-title">Nouvelle tâche</label>` +
    `<input class="ds-input" type="text" id="tasks-quick-title" name="title" required autocomplete="off" placeholder="Saisissez un titre puis Entrée…" />` +
    `${projectField}` +
    `<button class="ds-btn ds-btn--primary" type="submit" data-quick-submit>Créer</button>` +
    `<span class="ds-field-error" id="tasks-quick-error" role="alert" hidden></span>` +
    `</form>`;
}

export interface TasksPageData {
  tasks: Task[];
  state: TasksPageState;
  limit: number;
  exhausted: boolean;
  authed: boolean;
  /** Faux pour un lecteur de studio : aucune création proposée. */
  canWrite?: boolean;
  scopeLabel: string;
  headingLevel?: 1 | 2;
  projectId?: string;
  projects: Project[];
  projectNames: Record<string, string>;
  msg: TasksPageMessage;
  /** Vue en cours de chargement (changement de vue) : squelette, pas de vide trompeur. */
  loading?: boolean;
  partialStatuses?: TaskStatus[];
  completedVisible?: boolean;
  moreLoading?: boolean;
  plans?: Record<string, TaskPlanInfo>;
}

function scopeEmptyState(data: TasksPageData): string {
  if (data.state.scope === "mine") {
    return dsEmptyState("Aucune tâche prise par vos appareils", "Prenez une tâche depuis sa fiche pour la retrouver ici.");
  }
  if (data.state.scope === "agent") {
    return dsEmptyState(
      "Aucune tâche prise par un agent",
      "Confiez une tâche à un agent depuis sa fiche pour la retrouver ici.",
    );
  }
  if (data.state.scope === "plan") {
    return dsEmptyState("Aucune tâche liée à un plan", "Les tâches créées par un plan validé apparaissent ici.");
  }
  if (data.state.scope === "abandoned") {
    return dsEmptyState("Aucune tâche abandonnée", "Les tâches abandonnées apparaissent ici, sans livraison.");
  }
  return dsEmptyState(
    data.completedVisible === false ? "Aucune tâche active" : "Aucune tâche",
    data.projectId === undefined && data.canWrite !== false
      ? "Créez une tâche ci-dessous pour commencer à travailler."
      : data.completedVisible === false
        ? "Les tâches terminées restent accessibles à la demande."
        : data.projectId === undefined ? "Les tâches de ce studio apparaîtront ici." : "Ce projet ne contient aucune tâche pour le moment.",
  );
}

/**
 * Message humain + détail technique replié (Expert) : l'erreur se lit sans
 * jargon, la cause reste inspectable sans changer de page.
 */
export function tasksMsgHtml(msg: TasksPageMessage): string {
  if (msg.human === "") {
    return `<div data-msg class="ds-list-sub" role="status" aria-live="polite"></div>`;
  }
  const tech =
    msg.technical === undefined || msg.technical === ""
      ? ""
      : dsTechDetails([{ label: "Détail technique", value: msg.technical }], "Détails techniques (Expert)");
  return `<div data-msg class="ds-list-sub" role="status" aria-live="polite">${esc(msg.human)}${tech}</div>`;
}

export function tasksPageHtml(data: TasksPageData): string {
  const visible = filterTasks(data.tasks, data.state, data.projectNames);
  const showProject = data.projectId === undefined && data.state.projectId === "";
  const options: TasksRenderOptions = { authed: data.authed, showProject, projectNames: data.projectNames, partialStatuses: data.partialStatuses, completedVisible: data.completedVisible, plans: data.plans };
  const inScope = filterTasks(data.tasks, { ...data.state, query: "" }, data.projectNames);
  const active = inScope.filter((task) => task.status === "in_progress" || task.status === "blocked").length;
  const subtitle =
    data.state.scope === "all" && !data.loading && data.exhausted && !data.partialStatuses?.length
      ? `${data.scopeLabel} · ${active} en cours ou bloquée${sfx(active)}.`
      : data.scopeLabel;
  const header = tasksHeaderHtml(subtitle, data.authed, data.headingLevel ?? 1);
  const tabs = tasksScopeTabsHtml(data.state.scope, data.loading || !data.exhausted || (data.partialStatuses?.length ?? 0) > 0 || (data.completedVisible === false && data.state.scope !== "abandoned") ? undefined : inScope.length);
  const toolbar = tasksToolbarHtml(data.state, visible.length, inScope.length, data.projects, data.projectId, tabs, tasksPlanFilterHtml(data.plans ?? {}, data.state.planId));
  const board = data.state.view === "board";
  let body: string;
  if (data.loading) {
    body = dsSkeleton(3);
  } else if (inScope.length === 0) {
    body = scopeEmptyState(data);
  } else if (visible.length === 0) {
    body =
      dsEmptyState(
        "Aucune tâche ne correspond aux filtres",
        "Modifiez ou réinitialisez les filtres pour retrouver vos tâches déjà chargées.",
      ) + `<p><button class="ds-btn" type="button" data-reset>Réinitialiser les filtres</button></p>`;
  } else {
    body = board ? tasksBoardHtml(visible, options) : tasksListHtml(visible, options, data.state.scope, data.completedVisible !== false);
  }
  const supportsCompleted = SCOPES_WITH_COMPLETED.includes(data.state.scope) && data.completedVisible === false;
  const footer =
    `<div class="tasks-footer">` +
    (data.exhausted ? "" : `<button class="ds-btn" type="button" data-more${data.moreLoading ? " disabled" : ""}>${data.moreLoading ? "Chargement…" : "Afficher plus de tâches"}</button>`) +
    (supportsCompleted && (!board || visible.length === 0) ? `<button class="ds-btn" type="button" data-completed>Afficher les tâches terminées</button>` : "") +
    (SCOPES_WITH_COMPLETED.includes(data.state.scope) ? `<p class="ds-list-sub" role="status">${inScope.length} tâche${sfx(inScope.length)} chargée${sfx(inScope.length)}${data.exhausted ? "" : " · D'autres tâches sont disponibles (+)."}${data.completedVisible === false ? " · Les terminées ne sont pas encore chargées." : ""}</p>` : "") +
    `</div>`;
  const readonlyNote = data.authed
    ? ""
    : `<p class="ds-list-sub">Lecture seule : connectez-vous pour déplacer les cartes, modifier ou créer des tâches.</p>`;
  const canCreate = data.authed && data.canWrite !== false;
  const modal = canCreate
    ? dsModalHtml({ id: "task-create-dialog", title: "Nouvelle tâche", body: taskCreateFormHtml(data.projectId, data.projects, data.scopeLabel) })
    : "";
  const boardHint =
    board && data.authed
      ? `<p class="ds-list-sub">Glissez une carte vers une colonne pour changer son statut, ou ouvrez la tâche pour le modifier.</p>`
      : "";
  const create = canCreate ? `<button class="ds-btn ds-btn--primary" type="button" id="task-new">+ Nouvelle tâche</button>` : "";
  const quick = canCreate ? taskQuickCreateHtml(data.projectId, data.projects, data.scopeLabel) : "";
  return `<div class="tasks" aria-busy="${data.loading || data.moreLoading ? "true" : "false"}"><div class="tasks-top">${header}<div class="tasks-actions">${viewToggleHtml(data.state.view)}${create}</div></div>${toolbar}${readonlyNote}${boardHint}${body}${footer}${tasksMsgHtml(data.msg)}${quick}${modal}</div>`;
}

export async function renderTasksInto(root: HTMLElement, ctx: TasksContext): Promise<void> {
  const headingLevel = ctx.headingLevel ?? 1;
  root.innerHTML = tasksLoadingHtml(ctx.scopeLabel, headingLevel);
  const state = initialTasksState(ctx.projectId ?? "");
  const limit = TASK_PAGE_LIMIT;
  let cursors = tasksScopeCursors(state.scope);
  let completedVisible = false;
  let moreLoading = false;
  let tasks: Task[] = [];
  let exhausted = false;
  let projects: Project[] = [];
  let projectNames: Record<string, string> = {};
  let msg: TasksPageMessage = { human: "" };
  let painted = false;
  let movePending = false;
  let createPending = false;
  let loading = false;
  let generation = 0;
  let plans: Record<string, TaskPlanInfo> = {};
  const planSource = createApiRoadmapDataSource(ctx.client);

  // Titres des plans liés (badge « plan · étape », filtre) : best-effort, un
  // échec laisse le badge générique « plan ».
  const loadPlans = async (): Promise<void> => {
    const wanted = new Map<string, string>();
    for (const task of tasks) {
      for (const ref of task.roadmap_refs ?? []) {
        if (plans[ref.roadmap_id] === undefined && !wanted.has(ref.roadmap_id)) wanted.set(ref.roadmap_id, task.project_id);
      }
    }
    if (wanted.size === 0) return;
    const loaded = await Promise.all(
      [...wanted].map(async ([id, projectId]): Promise<[string, TaskPlanInfo] | null> => {
        try {
          const roadmap = await planSource.load(projectId, id);
          if (roadmap === null) return null;
          const steps = Object.fromEntries((roadmap.phases ?? []).flatMap((phase) => (phase.steps ?? []).map((step) => [step.key, step.title])));
          return [id, { title: roadmap.title, steps }];
        } catch {
          return null;
        }
      }),
    );
    const found = loaded.filter((entry): entry is [string, TaskPlanInfo] => entry !== null);
    if (found.length === 0) return;
    plans = { ...plans, ...Object.fromEntries(found) };
    paint();
  };

  const reload = async (keepMsg?: TasksPageMessage, append = false): Promise<void> => {
    const current = ++generation;
    if (!append) {
      cursors = tasksScopeCursors(state.scope, completedVisible);
      loading = true;
    } else {
      moreLoading = true;
    }
    if (painted) paint(keepMsg ?? { human: "" });
    const requests = cursors.filter((cursor) => !cursor.exhausted);
    const scopeProjectId = state.projectId === "" ? undefined : state.projectId;
    try {
      if (ctx.projectId === undefined) {
        projects = await loadProjects(ctx);
        if (current !== generation) return;
        projectNames = Object.fromEntries(projects.map((project) => [project.id, project.name]));
      }
      const pages: Task[][] = [];
      for (const request of requests) {
        pages.push(await listTasks(ctx.client, { projectId: scopeProjectId, ...request }));
        if (current !== generation) return;
      }
      // Une vue plus récente a été demandée entre-temps : sa réponse prime.
      if (current !== generation) return;
      // Une tâche peut changer de statut entre deux requêtes parallèles : une seule ligne par id.
      tasks = [...new Map([...(append ? tasks : []), ...pages.flat()].map((task) => [task.id, task])).values()];
      requests.forEach((request, index) => {
        const count = pages[index]?.length ?? 0;
        request.offset += count;
        request.exhausted = count < request.limit;
      });
      exhausted = cursors.every((cursor) => cursor.exhausted);
      loading = false;
      moreLoading = false;
      msg = keepMsg ?? { human: "" };
      paint();
      void loadPlans();
    } catch (error) {
      if (current !== generation) return;
      loading = false;
      moreLoading = false;
      if (append) {
        paint({ human: "Chargement impossible. Les tâches déjà chargées sont conservées.", technical: describeError(error) });
        return;
      }
      root.innerHTML =
        `${tasksHeaderHtml(ctx.scopeLabel, false, headingLevel)}` +
        `<div class="ds-notice ds-notice--danger" role="alert"><strong>Tâches indisponibles.</strong> ${esc(userError(error))} <button class="ds-btn ds-btn--sm" type="button" data-reload>Réessayer</button></div>` +
        dsTechDetails([{ label: "Détail technique", value: describeError(error) }], "Détails techniques (Expert)");
      root.querySelector("[data-reload]")?.addEventListener("click", () => {
        void reload();
      });
    }
    movePending = false;
  };

  const paint = (nextMsg?: TasksPageMessage, focusSelector?: string): void => {
    if (nextMsg !== undefined) msg = nextMsg;
    const existingDialog = root.querySelector<HTMLElement>("#task-create-dialog");
    existingDialog?.remove();
    // La frappe en cours dans la création rapide survit aux réaffichages
    // (recherche, changement de filtre) : elle n'est jamais effacée par l'outil.
    const quickTitle = root.querySelector<HTMLInputElement>("#tasks-quick-title")?.value;
    const quickProject = root.querySelector<HTMLSelectElement>("#tasks-quick-project")?.value;
    root.innerHTML = tasksPageHtml({
      tasks,
      state,
      limit,
      exhausted,
      authed: ctx.authed,
      canWrite: getActiveStudio()?.role !== "viewer",
      scopeLabel: ctx.scopeLabel,
      headingLevel,
      projectId: ctx.projectId,
      projects,
      projectNames,
      msg,
      loading,
      moreLoading,
      completedVisible,
      plans,
      partialStatuses: cursors.filter((cursor) => !cursor.exhausted).flatMap((cursor) => cursor.status ?? []),
    });
    if (existingDialog !== null) {
      root.querySelector("#task-create-dialog")?.remove();
      root.querySelector(".tasks")?.append(existingDialog);
    }
    if (quickTitle !== undefined && quickTitle !== "") {
      const title = root.querySelector<HTMLInputElement>("#tasks-quick-title");
      if (title !== null) title.value = quickTitle;
    }
    if (quickProject !== undefined && quickProject !== "") {
      const project = root.querySelector<HTMLSelectElement>("#tasks-quick-project");
      if (project !== null) project.value = quickProject;
    }
    bind();
    painted = true;
    if (focusSelector !== undefined) {
      const target = root.querySelector<HTMLElement>(focusSelector);
      if (target !== null) {
        target.focus();
        if (target instanceof HTMLInputElement && target.type === "search") {
          target.setSelectionRange(target.value.length, target.value.length);
        }
      }
    }
  };

  const setMsg = (message: TasksPageMessage): void => {
    msg = message;
    const node = root.querySelector("[data-msg]");
    if (node === null) return;
    node.outerHTML = tasksMsgHtml(message);
  };

  const findTask = (id: string): Task | undefined => tasks.find((task) => task.id === id);

  const move = (id: string, version: number, next: TaskStatus, current: TaskStatus): void => {
    if (movePending) return;
    const title = findTask(id)?.title ?? id.slice(0, 8);
    if (next === current) {
      setMsg({ human: `« ${title} » est déjà « ${taskStatusLabel(next)} » — aucune modification.` });
      return;
    }
    movePending = true;
    setMsg({ human: `Déplacement de « ${title} » vers « ${taskStatusLabel(next)} »…` });
    patchTask(ctx.client, id, { status: next }, version)
      .then(() => reload({ human: `« ${title} » déplacée vers « ${taskStatusLabel(next)} ».` }))
      .catch((error: unknown) => {
        // Pas de retry automatique : on relit la vérité serveur, l'utilisateur réessaie consciemment.
        // Le message survit à la relecture (reload(keepMsg)).
        if (error instanceof ApiError && error.errorCode === "version_conflict") {
          void reload({
            human: "Cette tâche a changé ailleurs. Les données ont été actualisées — vérifiez puis réessayez.",
            technical: describeError(error),
          });
        } else {
          void reload({ human: "Déplacement impossible.", technical: describeError(error) });
        }
      });
  };

  const setCreateError = (message: string): void => {
    const node = root.querySelector("#task-create-error");
    if (node === null) return;
    if (message === "") {
      node.setAttribute("hidden", "");
      node.textContent = "";
    } else {
      node.removeAttribute("hidden");
      node.textContent = message;
      if (node instanceof HTMLElement) focusDsErrorBox(node);
    }
  };

  const bind = (): void => {
    root.querySelectorAll<HTMLButtonElement>("[data-scope]").forEach((button) => {
      button.addEventListener("click", () => {
        const scope = (button.dataset["scope"] ?? "all") as TasksScope;
        if (scope === state.scope) return;
        state.scope = scope;
        completedVisible = false;
        tasks = [];
        loading = true;
        paint({ human: "" }, `.tasks-scope-tabs [data-scope="${scope}"]`);
        void reload();
      });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
      button.addEventListener("click", () => {
        state.view = (button.dataset["view"] ?? "list") as TasksView;
        paint(undefined, `[data-view="${state.view}"]`);
      });
    });
    const search = root.querySelector<HTMLInputElement>("#tasks-search");
    search?.addEventListener("input", () => {
      state.query = search.value;
      paint(undefined, "#tasks-search");
    });
    root.querySelector<HTMLSelectElement>("#tasks-project")?.addEventListener("change", (event) => {
      state.projectId = (event.target as HTMLSelectElement).value;
      tasks = [];
      loading = true;
      paint(undefined, "#tasks-project");
      void reload();
    });
    root.querySelector<HTMLSelectElement>("#tasks-plan")?.addEventListener("change", (event) => {
      state.planId = (event.target as HTMLSelectElement).value;
      paint(undefined, "#tasks-plan");
    });
    root.querySelectorAll("[data-reset]").forEach((button) => {
      button.addEventListener("click", () => {
        state.query = "";
        state.planId = "";
        if (ctx.projectId === undefined) state.projectId = "";
        paint(undefined, "#tasks-search");
        if (ctx.projectId === undefined) void reload();
      });
    });
    root.querySelector("[data-more]")?.addEventListener("click", () => {
      if (!moreLoading) void reload(undefined, true);
    });
    root.querySelectorAll("[data-completed]").forEach((button) => button.addEventListener("click", () => {
      if (moreLoading) return;
      completedVisible = true;
      exhausted = false;
      cursors.push({ status: ["completed"], limit: TASK_PAGE_LIMIT, offset: 0, exhausted: false });
      void reload(undefined, true);
    }));
    root.querySelectorAll("[data-move]").forEach((button) => {
      button.addEventListener("click", () => {
        const element = button as HTMLElement;
        const id = element.dataset["move"] ?? "";
        const version = Number(element.dataset["version"] ?? "0");
        const card = element.closest<HTMLElement>("[data-card], .task-row");
        const select = card?.querySelector<HTMLSelectElement>("select[data-status]") ?? null;
        const next = (select?.value ?? "") as TaskStatus;
        const current = (findTask(id)?.status ?? "") as TaskStatus;
        if (next === current) {
          move(id, version, next, current);
          return;
        }
        (button as HTMLButtonElement).disabled = true;
        move(id, version, next, current);
      });
    });
    bindDragAndDrop(root, move);
    const resetCreateForm = (): void => {
      createPending = false;
      root.querySelector<HTMLFormElement>("#task-create-form")?.reset();
      setCreateError("");
      const submit = root.querySelector<HTMLButtonElement>("#task-create-submit");
      if (submit !== null) {
        submit.disabled = false;
        submit.classList.remove("ds-btn--loading");
        submit.textContent = "Créer la tâche";
      }
    };
    const openButton = root.querySelector<HTMLElement>("#task-new");
    openButton?.addEventListener("click", () => {
      resetCreateForm();
      openDsDialog(root, "task-create-dialog", openButton);
      root.querySelector<HTMLElement>("#task-title")?.focus();
    });
    const form = root.querySelector<HTMLFormElement>("#task-create-form");
    if (form !== null && form.dataset["bound"] !== "yes") {
      form.dataset["bound"] = "yes";
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (createPending) return;
        const data = new FormData(form);
        const projectId = ctx.projectId ?? String(data.get("project_id") ?? "");
        const title = String(data.get("title") ?? "").trim();
        if (!isUuid(projectId)) {
          setCreateError("Un projet est nécessaire pour créer une tâche.");
          root.querySelector<HTMLElement>("#task-project")?.focus();
          return;
        }
        if (title === "") {
          setCreateError(UI_LABEL.titleRequired);
          root.querySelector<HTMLElement>("#task-title")?.focus();
          return;
        }
        createPending = true;
        const submit = root.querySelector<HTMLButtonElement>("#task-create-submit");
        if (submit !== null) {
          submit.disabled = true;
          submit.classList.add("ds-btn--loading");
          submit.textContent = "Création en cours…";
        }
        setCreateError("");
        const description = String(data.get("description") ?? "").trim();
        // Clé fraîche par tentative logique : la double soumission est empêchée
        // par le bouton désactivé, une nouvelle tentative après erreur rejoue
        // un corps identique sous une clé neuve.
        createTask(
          ctx.client,
          { project_id: projectId, title, description: description === "" ? null : description },
          newIdempotencyKey(),
        )
          .then((created) => {
            closeDsDialog(root, "task-create-dialog");
            dsNotify(`Tâche « ${created.title} » créée.`, "success");
            // Le rechargement remplace le déclencheur : le refocaliser après,
            // jamais <body> sans raison. Le rechargement est asynchrone : si
            // l'utilisateur a déplacé le focus entre-temps (skip-link, nav),
            // on ne le lui reprend pas.
            void reload().then(() => {
              const active = document.activeElement;
              if (active !== null && active !== document.body && active.isConnected) return;
              root.querySelector<HTMLElement>("#task-new")?.focus();
            });
          })
          .catch((error: unknown) => {
            createPending = false;
            setCreateError(describeError(error));
            if (submit !== null) {
              submit.disabled = false;
              submit.classList.remove("ds-btn--loading");
              submit.textContent = "Créer la tâche";
            }
          });
      });
    }
    const quick = root.querySelector<HTMLFormElement>("[data-quick]");
    quick?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (createPending) return;
      const data = new FormData(quick);
      const projectId = ctx.projectId ?? String(data.get("project_id") ?? "");
      const title = String(data.get("title") ?? "").trim();
      const errorNode = root.querySelector("#tasks-quick-error");
      if (!isUuid(projectId)) {
        if (errorNode !== null) {
          errorNode.removeAttribute("hidden");
          errorNode.textContent = "Choisissez un projet pour créer la tâche.";
        }
        root.querySelector<HTMLElement>("#tasks-quick-project")?.focus();
        return;
      }
      if (title === "") {
        if (errorNode !== null) {
          errorNode.removeAttribute("hidden");
          errorNode.textContent = UI_LABEL.titleRequired;
        }
        root.querySelector<HTMLElement>("#tasks-quick-title")?.focus();
        return;
      }
      createPending = true;
      if (errorNode !== null) {
        errorNode.setAttribute("hidden", "");
        errorNode.textContent = "";
      }
      const submit = root.querySelector<HTMLButtonElement>("[data-quick-submit]");
      if (submit !== null) submit.disabled = true;
      createTask(ctx.client, { project_id: projectId, title, description: null }, newIdempotencyKey())
        .then((created) => {
          createPending = false;
          dsNotify(`Tâche « ${created.title} » créée.`, "success");
          void reload().then(() => root.querySelector<HTMLElement>("#tasks-quick-title")?.focus());
        })
        .catch((error: unknown) => {
          createPending = false;
          if (submit !== null) submit.disabled = false;
          if (errorNode !== null) {
            errorNode.removeAttribute("hidden");
            errorNode.textContent = describeError(error);
            if (errorNode instanceof HTMLElement) focusDsErrorBox(errorNode);
          }
        });
    });
  };

  await reload();
}

export function bindDragAndDrop(
  root: HTMLElement,
  move: (id: string, version: number, status: TaskStatus, current: TaskStatus) => void,
): void {
  root.querySelectorAll<HTMLElement>("[data-card]").forEach((card) => {
    card.addEventListener("dragstart", (event) => {
      const id = card.dataset["card"] ?? "";
      event.dataTransfer?.setData("text/plain", id);
      if (event.dataTransfer !== null) event.dataTransfer.effectAllowed = "move";
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => card.classList.remove("dragging"));
  });
  root.querySelectorAll<HTMLElement>("[data-column]").forEach((column) => {
    column.addEventListener("dragover", (event) => {
      event.preventDefault();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "move";
      column.classList.add("drop-target");
    });
    column.addEventListener("dragleave", () => column.classList.remove("drop-target"));
    column.addEventListener("drop", (event) => {
      event.preventDefault();
      column.classList.remove("drop-target");
      const dragged = event.dataTransfer?.getData("text/plain") ?? "";
      const card = root.querySelector<HTMLElement>(`[data-card="${CSS.escape(dragged)}"]`);
      if (dragged === "" || card === null) return;
      const columnName = column.dataset["column"];
      if (!TASK_COLUMNS.includes(columnName as (typeof TASK_COLUMNS)[number])) return;
      const version = Number(card.dataset["version"] ?? "0");
      const current = (card.dataset["statusCurrent"] ?? "") as TaskStatus;
      move(dragged, version, columnToStatus(columnName as (typeof TASK_COLUMNS)[number]), current);
    });
  });
}

async function loadProjects(ctx: TasksContext): Promise<Project[]> {
  const result = await ctx.client.GET("/api/v1/projects");
  return result.response.ok && result.data !== undefined ? result.data : [];
}
