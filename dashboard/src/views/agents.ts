/**
 * UI-6 + P05-agents — Agents IA : liste compacte, fiche lisible.
 *
 * Page calme (ni table de processus, ni monitoring) : qui sont les agents,
 * que font-ils, sur quoi travaillent-ils, avec quel environnement.
 * Distinctions imposées (jamais fusionnées) : Agent (identité/provenance)
 * ≠ Machine (exécution) ≠ Model (modèle IA) ≠ Runtime (provider/harness)
 * ≠ Binding (association stockée). Seules les relations backend réelles
 * sont affichées (voir agentsApi) : aucune définition associée simulée,
 * aucun mapping runtime/model inventé, aucune présence canonique.
 *
 * P05-agents (docs/ux/desktop-dashboard-v2/wireframes/agents.html) :
 * la liste montre rôle, disponibilité et projet — nom + rôle + projet par
 * ligne, groupées par disponibilité, statut porté par un point de couleur.
 * Modèle, permissions et identifiants dorment dans « Détails techniques »
 * (repliés) ; les actions d'administration vivent dans une section séparée,
 * hors du flux quotidien. Aucune fonction experte perdue : tout ce que les
 * cartes affichaient reste accessible en fiche.
 *
 * Activité toujours DERIVED : « Actif récemment » / « Dernière activité »
 * signifient « activité observée via sessions, AI work, tâches, events » —
 * jamais « en ligne ». Une source secondaire en échec dégrade en
 * « Activité inconnue », sans faire tomber la liste canonique.
 */
import { setCrumbName } from "../breadcrumb";
import type { StudioClient } from "../api";
import {
  deriveAgentActivity,
  fetchAgentEvents,
  fetchAgentProjects,
  fetchAgentSessions,
  fetchAgents,
  fetchAgentTasks,
  fetchAgentWork,
  filterAgents,
  type Agent,
  type AgentActivity,
  type AgentEvent,
  type AgentProject,
  type AgentSignal,
  type AgentTask,
  type AIWorkLog,
  type WorkSession,
} from "../agentsApi";
import {
  dsBadge,
  dsEmptyState,
  dsModalHtml,
  dsPageHeader,
  dsSkeleton,
  dsStatus,
  dsStatusDot,
  dsTechDetails,
  openDsDialog,
  type DsTone,
} from "../ds/ds";
import { machineLabel } from "../actorNames";
import { HARNESS_DISPLAY_NAMES } from "../harnessApi";
import { isDashboardIdentity } from "../machinesApi";
import { describeError, esc, fmtTime } from "../ui";
import { ACTION_LABEL, FALLBACK_LABEL, UI_LABEL } from "../language";
// Styles colocalisés : la page reste autonome sans toucher au CSS global.
import "./agents.css";
import { plural, sfx } from "../format";

export interface AgentsContext {
  client: StudioClient;
  authed: boolean;
}

export interface AgentNames {
  tasksById: Map<string, AgentTask>;
  projectsById: Map<string, AgentProject>;
}

export function buildAgentNames(tasks: AgentTask[], projects: AgentProject[]): AgentNames {
  return {
    tasksById: new Map(tasks.map((task) => [task.id, task])),
    projectsById: new Map(projects.map((project) => [project.id, project])),
  };
}

export function projectName(names: AgentNames, projectId: string | null | undefined): string | null {
  if (projectId === null || projectId === undefined) return null;
  return names.projectsById.get(projectId)?.name ?? null;
}

/* ------------------------------------------------------------------ */
/* Activité DERIVED : pastille + libellé explicite, jamais « En ligne ». */
/* ------------------------------------------------------------------ */

export function agentSignalHtml(activity: AgentActivity): string {
  switch (activity.signal) {
    case "open-session":
      return `${dsStatus("info", "Session de travail ouverte")}<p class="ds-list-sub">Signal d'activité — pas une preuve de connexion.</p>`;
    case "recent":
      return `${dsStatus("info", "Actif récemment")}<p class="ds-list-sub">Activité observée · dernière activité le ${fmtTime(activity.lastActivityAt)} — pas une présence garantie.</p>`;
    case "past":
      return `${dsStatus("idle", `Dernière activité le ${fmtTime(activity.lastActivityAt)}`)}<p class="ds-list-sub">Activité observée, potentiellement ancienne.</p>`;
    case "unknown":
      return `${dsStatus("idle", "Activité inconnue")}<p class="ds-list-sub">Sources secondaires indisponibles — aucune activité affirmée.</p>`;
    case "none":
    default:
      return `${dsStatus("idle", "Aucune activité observée")}<p class="ds-list-sub">Ni session, ni travail, ni événement attribué à cet agent.</p>`;
  }
}

/* ------------------------------------------------------------------ */
/* Résumé du travail : uniquement les relations réelles.                */
/* ------------------------------------------------------------------ */

function taskLinkHtml(task: AgentTask | undefined, fallbackId: string): string {
  if (task === undefined) return `<span class="actor-name actor-name--unknown">${esc(FALLBACK_LABEL.task)}</span>`;
  return `<a href="#/taches/${esc(task.id)}">« ${esc(task.title)} »</a>`;
}

/* ------------------------------------------------------------------ */
/* Cartes agent : nom + rôle + projet, point de couleur pour la         */
/* disponibilité (le groupe porte le libellé, la pastille est le seul  */
/* rappel visuel par carte). Technique et IDs : en fiche uniquement.   */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Identité humaine : nom et rôle, jamais d'identifiant (C2).          */
/* ------------------------------------------------------------------ */

/** Modèle déclaré sans préfixe provider, normalisé ; null si inconnu. */
export function agentModelName(agent: Agent): string | null {
  const raw = (agent.model ?? "").trim().toLowerCase();
  const model = raw.includes("/") ? raw.slice(raw.indexOf("/") + 1).trim() : raw;
  return model === "" ? null : model;
}

/** Nom humain, repli générique — jamais un UUID ni un préfixe d'UUID.
 * Depuis DEC-0225 le nom enregistré d'une fiche modèle est le modèle. */
export function agentDisplayName(agent: Agent): string {
  const name = agent.display_name.trim();
  return name === "" ? FALLBACK_LABEL.agent : name;
}

/** Clés antérieures à DEC-0225 (par harnais ou par lancement) : conservées
 * intactes pour l'historique, jamais réécrites. */
export function isLegacyAgentIdentity(agent: Agent): boolean {
  const key = agent.stable_key ?? "";
  return key.startsWith("launch-agent-") || key.startsWith("agent-model:") || (key.startsWith("agents-ensure-") && key.includes(":"));
}

/** Rapprochement contrôlé : nombre d'autres fiches du même modèle sur le
 * même poste. Affichage seul, aucune fusion ni suppression. */
export function agentDuplicateCount(agent: Agent, all: Agent[]): number {
  const model = agentModelName(agent);
  if (model === null) return 0;
  return all.filter(
    (other) => other.id !== agent.id && other.machine_id === agent.machine_id && agentModelName(other) === model,
  ).length;
}

/** Mention d'identité pour la liste et la fiche ; null quand rien à signaler. */
export function agentIdentityNote(agent: Agent, all: Agent[]): string | null {
  if (agent.owner_user_id) return `Identité durable · ${agent.harness ?? "harnais"}`;
  const duplicates = agentDuplicateCount(agent, all);
  if (isLegacyAgentIdentity(agent)) {
    return duplicates > 0
      ? `Ancienne identité · ${duplicates} autre${sfx(duplicates)} fiche${sfx(duplicates)} de ce modèle sur cet appareil`
      : "Ancienne identité";
  }
  if (agentModelName(agent) === null && (agent.harness ?? "").trim() !== "") return "Modèle inconnu";
  return duplicates > 0 ? `${duplicates} autre${sfx(duplicates)} fiche${sfx(duplicates)} de ce modèle sur cet appareil` : null;
}

/** Rôle déclaré (nature) : null quand non renseigné. */
export function agentRoleLabel(agent: Agent): string | null {
  const kind = agent.agent_kind.trim();
  if (kind === "") return null;
  // « ai », « model » : nature technique, pas un rôle à afficher brut.
  return GENERIC_KINDS.has(kind.toLowerCase()) ? "Assistant IA" : kind;
}

const GENERIC_KINDS: ReadonlySet<string> = new Set(["ai", "model"]);

/** « claude-sonnet-5-5 » → « Claude Sonnet 5.5 » ; un autre modèle reste tel que déclaré. */
export function modelHumanName(model: string): string {
  const match = /^(?:[^/]+\/)?claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(model.trim());
  if (match === null) return model;
  const [, family = "", major = "", minor] = match;
  return `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor === undefined ? "" : `.${minor}`}`;
}

/* ------------------------------------------------------------------ */
/* Projet prioritaire : session ouverte > dernier AI work > tâche prise.*/
/* Même ordre honnête que le résumé, réduit au seul projet pour la     */
/* ligne compacte (le détail complet vit dans le héros de la fiche).   */
/* ------------------------------------------------------------------ */

export interface AgentPrimaryProject {
  id: string;
  name: string;
}

export function agentPrimaryProject(
  agent: Agent,
  activity: AgentActivity,
  aiWork: AIWorkLog[],
  tasks: AgentTask[],
  names: AgentNames,
): AgentPrimaryProject | null {
  if (activity.openSession !== null) {
    const task = names.tasksById.get(activity.openSession.task_id);
    const projectId = task?.project_id;
    if (projectId !== null && projectId !== undefined) {
      const name = projectName(names, projectId);
      if (name !== null) return { id: projectId, name };
    }
  }
  const ownWork = aiWork
    .filter((work) => work.agent_id === agent.id)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());
  const latest = ownWork[0];
  if (latest !== undefined) {
    const task = latest.task_id !== null && latest.task_id !== undefined
      ? names.tasksById.get(latest.task_id)
      : undefined;
    const projectId = task?.project_id ?? latest.project_id;
    if (projectId !== null && projectId !== undefined) {
      const name = projectName(names, projectId);
      if (name !== null) return { id: projectId, name };
    }
  }
  const claimed = tasks
    .filter((task) => task.claimed_by_agent_id === agent.id)
    .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())[0];
  if (claimed !== undefined && claimed.project_id !== null && claimed.project_id !== undefined) {
    const name = projectName(names, claimed.project_id);
    if (name !== null) return { id: claimed.project_id, name };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Ligne compacte : nom + rôle + projet, point de couleur pour la      */
/* disponibilité (le groupe porte le libellé, la pastille est le seul  */
/* rappel visuel par ligne). Technique et IDs : en fiche uniquement.   */
/* ------------------------------------------------------------------ */

export type AgentAvailabilityGroup = "working" | "available" | "asleep";

/** Libellés maquette Atelier : trois états lisibles en 5 s. */
export const AGENT_GROUP_LABEL: Record<AgentAvailabilityGroup, string> = {
  working: "Au travail",
  available: "Disponible",
  asleep: "Endormi",
};

/** Projection lisible des 5 signaux en 3 groupes (les signaux exacts restent en fiche). */
export function agentAvailabilityGroup(signal: AgentSignal): AgentAvailabilityGroup {
  switch (signal) {
    case "open-session":
      return "working";
    case "recent":
      return "available";
    default:
      return "asleep";
  }
}

function agentDotLabel(activity: AgentActivity): string {
  switch (activity.signal) {
    case "open-session":
      return AGENT_GROUP_LABEL.working;
    case "recent":
      return AGENT_GROUP_LABEL.available;
    case "past":
    case "unknown":
    case "none":
    default:
      return AGENT_GROUP_LABEL.asleep;
  }
}

function agentDotState(activity: AgentActivity): "info" | "success" | "idle" {
  switch (activity.signal) {
    case "open-session":
      return "info";
    case "recent":
      return "success";
    default:
      return "idle";
  }
}

/* ------------------------------------------------------------------ */
/* Cartes agent (maquette Atelier) : avatar carré, nom, rôle, pastille */
/* d'état et une phrase d'activité. Technique et identifiants : fiche */
/* uniquement.                                                         */
/* ------------------------------------------------------------------ */

/** « depuis 12 min », « depuis 3 h » — pastille d'une session ouverte. */
export function activitySinceText(iso: string | null | undefined, now: number): string | null {
  if (iso === null || iso === undefined || iso === "") return null;
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return null;
  const seconds = Math.max(Math.floor((now - time) / 1000), 0);
  if (seconds < 60) return "vient de commencer";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `depuis ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `depuis ${hours} h`;
  return `depuis ${plural(Math.floor(hours / 24), "jour")}`;
}

/** « il y a 3 h », « il y a 9 jours » — dernier signe d'activité. */
export function activityAgoText(iso: string | null | undefined, now: number): string | null {
  const since = activitySinceText(iso, now);
  if (since === null) return null;
  if (since === "vient de commencer") return "à l'instant";
  return since.replace(/^depuis /, "il y a ");
}

/** Initiales d'un nom pour l'avatar carré (jamais d'identifiant). */
export function agentInitials(name: string): string {
  const initials = name
    .trim()
    .split(/\s+/)
    .map((part) => part.slice(0, 1))
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return initials === "" ? "?" : initials;
}

export interface AgentCardFacts {
  sentence: string;
  project: AgentPrimaryProject | null;
  latestAt: string | null;
}

/** Une phrase d'activité honnête : session ouverte > dernier travail > tâche prise. */
export function agentCardFacts(
  agent: Agent,
  activity: AgentActivity,
  sessions: WorkSession[],
  aiWork: AIWorkLog[],
  tasks: AgentTask[],
  names: AgentNames,
  now: number,
): AgentCardFacts {
  if (activity.openSession !== null) {
    const task = names.tasksById.get(activity.openSession.task_id);
    const title = task?.title ?? FALLBACK_LABEL.task;
    const projectId = task?.project_id;
    const project = projectId === null || projectId === undefined
      ? null
      : projectName(names, projectId) === null
        ? null
        : { id: projectId, name: projectName(names, projectId) as string };
    const since = activitySinceText(activity.openSession.started_at, now);
    return {
      sentence: since === null ? `Travaille sur « ${title} »` : `Travaille sur « ${title} » ${since}`,
      project,
      latestAt: activity.openSession.started_at,
    };
  }
  const ownWork = aiWork
    .filter((work) => work.agent_id === agent.id)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());
  const latest = ownWork[0];
  if (latest !== undefined) {
    const at = latest.ended_at ?? latest.started_at;
    const ago = activityAgoText(at, now);
    const task = latest.task_id !== null && latest.task_id !== undefined
      ? names.tasksById.get(latest.task_id)
      : undefined;
    const projectId = task?.project_id ?? latest.project_id ?? null;
    const name = projectId === null || projectId === undefined ? null : projectName(names, projectId);
    const project = projectId === null || projectId === undefined || name === null ? null : { id: projectId, name };
    const when = ago === null ? "" : `${ago} · `;
    return {
      sentence: task !== undefined ? `Dernier travail ${when}« ${task.title} »` : `Dernier travail ${ago ?? "date inconnue"}`,
      project,
      latestAt: at,
    };
  }
  const claimed = tasks
    .filter((task) => task.claimed_by_agent_id === agent.id)
    .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())[0];
  if (claimed !== undefined) {
    const ago = activityAgoText(claimed.updated_at, now);
    const name = claimed.project_id === null || claimed.project_id === undefined
      ? null
      : projectName(names, claimed.project_id);
    const project = claimed.project_id === null || claimed.project_id === undefined || name === null
      ? null
      : { id: claimed.project_id, name };
    const when = ago === null ? "" : `${ago} · `;
    return { sentence: `Tâche prise ${when}« ${claimed.title} »`, project, latestAt: claimed.updated_at };
  }
  if (activity.signal === "unknown") {
    return { sentence: "Activité inconnue — sources indisponibles.", project: null, latestAt: null };
  }
  const ago = activityAgoText(activity.lastActivityAt, now);
  return {
    sentence: ago === null ? "Aucune activité observée." : `Dernière activité ${ago}.`,
    project: null,
    latestAt: activity.lastActivityAt,
  };
}

export function agentCardHtml(
  agent: Agent,
  activity: AgentActivity,
  facts: AgentCardFacts,
  showProject: boolean,
): string {
  const name = agentDisplayName(agent);
  const role = agentRoleLabel(agent) ?? "Rôle à préciser";
  const sub = showProject && facts.project !== null ? `${role} · ${facts.project.name}` : role;
  return (
    `<li class="agent-card"><a class="agent-card-link" href="#/equipe-ia/${esc(agent.id)}">` +
    `<span class="agent-card-top"><span class="agent-card-avatar" aria-hidden="true">${esc(agentInitials(name))}</span>` +
    `<span class="grow"><span class="agent-card-name">${esc(name)}</span>` +
    `<span class="ds-list-sub">${esc(sub)}</span></span>` +
    `${dsStatusDot(agentDotState(activity), agentDotLabel(activity), false)}</span>` +
    `<span class="ds-list-sub agent-card-sentence">${esc(facts.sentence)}</span></a></li>`
  );
}

/* ------------------------------------------------------------------ */
/* Héros de fiche : « Travaille sur… » + unique action primaire (C1).  */
/* Même ordre honnête que la liste : session ouverte > dernier AI work */
/* > tâche prise > rien affirmé.                                       */
/* ------------------------------------------------------------------ */

export interface AgentHeroTarget {
  /** Titre du héros : nom de la tâche en cours, ou repli honnête. */
  title: string;
  /** « Jeu Phare · session ouverte depuis 12 min » — jamais de clé=valeur. */
  body: string;
  taskId: string | null;
  taskTitle: string | null;
  projectId: string | null;
  projectName: string | null;
}

export function agentHeroTarget(
  agent: Agent,
  activity: AgentActivity,
  sessions: WorkSession[],
  aiWork: AIWorkLog[],
  tasks: AgentTask[],
  names: AgentNames,
  now: number = Date.now(),
): AgentHeroTarget {
  const secondaryDown = activity.signal === "unknown";
  if (activity.openSession !== null) {
    const task = names.tasksById.get(activity.openSession.task_id);
    const taskId = activity.openSession.task_id;
    const taskTitle = task?.title ?? FALLBACK_LABEL.task;
    const projectId = task?.project_id ?? null;
    const name = projectId !== null && projectId !== undefined ? projectName(names, projectId) : null;
    const since = activitySinceText(activity.openSession.started_at, now);
    const where = name !== null ? `${name} · ` : "";
    return {
      title: taskTitle,
      body: since === null ? `${where}session ouverte` : `${where}session ouverte ${since}`,
      taskId,
      taskTitle,
      projectId: projectId ?? null,
      projectName: name,
    };
  }
  void sessions;
  const ownWork = aiWork
    .filter((work) => work.agent_id === agent.id)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());
  const latest = ownWork[0];
  if (latest !== undefined) {
    const task = latest.task_id !== null && latest.task_id !== undefined ? names.tasksById.get(latest.task_id) : undefined;
    const taskTitle = task?.title ?? (latest.task_id === null || latest.task_id === undefined ? null : FALLBACK_LABEL.task);
    const projectId = task?.project_id ?? latest.project_id ?? null;
    const name = projectId !== null && projectId !== undefined ? projectName(names, projectId) : null;
    const ago = activityAgoText(latest.ended_at ?? latest.started_at, now);
    const where = name !== null ? ` · ${name}` : "";
    return {
      title: taskTitle ?? "Dernier travail sans tâche liée",
      body: `Dernier travail${ago === null ? "" : ` ${ago}`}${where}.`,
      taskId: latest.task_id ?? null,
      taskTitle,
      projectId,
      projectName: name,
    };
  }
  const claimed = tasks
    .filter((task) => task.claimed_by_agent_id === agent.id)
    .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())[0];
  if (claimed !== undefined) {
    const name = claimed.project_id !== null && claimed.project_id !== undefined
      ? projectName(names, claimed.project_id)
      : null;
    return {
      title: claimed.title,
      body: name !== null ? `Tâche prise · ${name}.` : "Tâche prise par cet agent.",
      taskId: claimed.id,
      taskTitle: claimed.title,
      projectId: claimed.project_id ?? null,
      projectName: name,
    };
  }
  if (secondaryDown) {
    return {
      title: "Travail inconnu",
      body: "Sources indisponibles — aucun travail affirmé.",
      taskId: null,
      taskTitle: null,
      projectId: null,
      projectName: null,
    };
  }
  return {
    title: "Aucun travail observé",
    body: "Ni session, ni travail, ni tâche attribués à cet agent.",
    taskId: null,
    taskTitle: null,
    projectId: null,
    projectName: null,
  };
}

/** Héros violet « Travail actuel » : une seule action primaire « Ouvrir la tâche ». */
export function agentHeroHtml(target: AgentHeroTarget): string {
  const action = target.taskId !== null
    ? `<div class="ds-hero-actions"><a class="ds-btn agent-hero-btn" href="#/taches/${esc(target.taskId)}">${esc(ACTION_LABEL.openTask)}</a></div>`
    : "";
  return (
    `<section class="ds-hero agent-hero agent-hero--current" aria-label="Travail actuel">` +
    `<p class="ds-hero-eyebrow">Travail actuel</p><h2>${esc(target.title)}</h2>` +
    `<p class="ds-hero-body">${esc(target.body)}</p>${action}</section>`
  );
}

/* ------------------------------------------------------------------ */
/* Page liste (maquette Atelier) : phrase de synthèse, recherche,      */
/* bascule Par projet / Par état, sections par projet avec cartes.     */
/* ------------------------------------------------------------------ */

const NO_PROJECT_LABEL = "Sans projet";

export type AgentsGrouping = "project" | "state";

export interface AgentsListOptions {
  query?: string;
  grouping?: AgentsGrouping;
  now?: number;
}

/** « 1 agent au travail, 1 disponible, 1 endormi. » — synthèse en 5 s. */
export function agentsSummaryText(counts: Record<AgentAvailabilityGroup, number>): string {
  const working = counts.working ?? 0;
  const available = counts.available ?? 0;
  const asleep = counts.asleep ?? 0;
  return `${plural(working, "agent")} au travail, ${available} disponible${sfx(available)}, ${asleep} endormi${sfx(asleep)}.`;
}

function agentsToolbarHtml(query: string, grouping: AgentsGrouping): string {
  const pressed = (value: AgentsGrouping): string => (value === grouping ? "true" : "false");
  return (
    `<div class="agents-toolbar" role="search" aria-label="Rechercher parmi les agents chargés">` +
    `<div class="ds-search"><span class="ds-search-icon" aria-hidden="true">⌕</span>` +
    `<label class="ds-sr-only" for="agents-search">Rechercher un agent déjà chargé</label>` +
    `<input class="ds-input" type="search" id="agents-search" value="${esc(query)}" placeholder="Rechercher…" autocomplete="off" /></div>` +
    `<div class="seg" role="group" aria-label="Regrouper les agents">` +
    `<button type="button" class="seg-btn" data-agents-grouping="project" aria-pressed="${pressed("project")}">Par projet</button>` +
    `<button type="button" class="seg-btn" data-agents-grouping="state" aria-pressed="${pressed("state")}">Par état</button>` +
    `</div></div>`
  );
}

function agentOtherCardHtml(): string {
  return (
    `<li class="agent-card agent-card--other"><button type="button" class="agent-card-link" data-agents-add>` +
    `<span class="agent-card-name agent-card-name--center">Un autre agent ?</span>` +
    `<span class="ds-list-sub">Il s'ajoute depuis l'appareil où il travaille.</span></button></li>`
  );
}

function agentsProjectSectionsHtml(
  visible: Agent[],
  activities: Map<string, AgentActivity>,
  evidence: { sessions: WorkSession[]; aiWork: AIWorkLog[]; tasks: AgentTask[] },
  names: AgentNames,
  query: string,
  now: number,
): string {
  const byProject = new Map<string, { name: string; cards: string[] }>();
  for (const agent of visible) {
    const activity = activities.get(agent.id);
    if (activity === undefined) continue;
    const facts = agentCardFacts(agent, activity, evidence.sessions, evidence.aiWork, evidence.tasks, names, now);
    const key = facts.project?.name ?? facts.project?.id ?? NO_PROJECT_LABEL;
    const label = facts.project?.name ?? NO_PROJECT_LABEL;
    const group = byProject.get(key) ?? { name: label, cards: [] };
    group.cards.push(agentCardHtml(agent, activity, facts, false));
    byProject.set(key, group);
  }
  const ordered = [...byProject.values()].sort((a, b) =>
    a.name === NO_PROJECT_LABEL ? 1 : b.name === NO_PROJECT_LABEL ? -1 : b.cards.length - a.cards.length || a.name.localeCompare(b.name, "fr"),
  );
  return ordered
    .map((group, index) => {
      const extra = index === ordered.length - 1 ? agentOtherCardHtml() : "";
      return (
        `<section class="agents-group" aria-label="${esc(group.name)}">` +
        `<div class="agents-group-head"><h2>${esc(group.name)}</h2>` +
        `<span class="ds-list-sub">${plural(group.cards.length, "agent")}</span></div>` +
        `<ul class="agents-cards">${group.cards.join("")}${extra}</ul></section>`
      );
    })
    .join("");
}

function agentsStateSectionsHtml(
  visible: Agent[],
  activities: Map<string, AgentActivity>,
  evidence: { sessions: WorkSession[]; aiWork: AIWorkLog[]; tasks: AgentTask[] },
  names: AgentNames,
  now: number,
): string {
  const groups: AgentAvailabilityGroup[] = ["working", "available", "asleep"];
  return groups
    .map((group) => {
      const members = visible.filter((agent) => {
        const activity = activities.get(agent.id);
        return activity !== undefined && agentAvailabilityGroup(activity.signal) === group;
      });
      if (members.length === 0) return "";
      const cards = members
        .map((agent) => {
          const activity = activities.get(agent.id);
          if (activity === undefined) return "";
          const facts = agentCardFacts(agent, activity, evidence.sessions, evidence.aiWork, evidence.tasks, names, now);
          const card: AgentCardFacts = facts.project === null
            ? { sentence: facts.sentence, project: { id: "", name: NO_PROJECT_LABEL }, latestAt: facts.latestAt }
            : facts;
          return agentCardHtml(agent, activity, card, true);
        })
        .join("");
      const extra = group === "asleep" ? agentOtherCardHtml() : "";
      return (
        `<section class="agents-group" aria-label="${esc(AGENT_GROUP_LABEL[group])}">` +
        `<div class="agents-group-head"><h2>${esc(AGENT_GROUP_LABEL[group])}</h2>` +
        `<span class="ds-list-sub">${plural(members.length, "agent")}</span></div>` +
        `<ul class="agents-cards">${cards}${extra}</ul></section>`
      );
    })
    .join("");
}

function activitiesOf(
  agents: Agent[],
  evidence: { sessions: WorkSession[]; aiWork: AIWorkLog[]; tasks: AgentTask[]; events: AgentEvent[]; secondaryOk: boolean },
): Map<string, AgentActivity> {
  const activities = new Map<string, AgentActivity>();
  for (const agent of agents) {
    activities.set(agent.id, deriveAgentActivity(agent.id, { ...evidence }));
  }
  return activities;
}

function agentsCounts(agents: Agent[], activities: Map<string, AgentActivity>): Record<AgentAvailabilityGroup, number> {
  const counts: Record<AgentAvailabilityGroup, number> = { working: 0, available: 0, asleep: 0 };
  for (const agent of agents) {
    const activity = activities.get(agent.id);
    if (activity === undefined) continue;
    counts[agentAvailabilityGroup(activity.signal)] += 1;
  }
  return counts;
}

export function agentsListHtml(
  agents: Agent[],
  activities: Map<string, AgentActivity>,
  evidence: { sessions: WorkSession[]; aiWork: AIWorkLog[]; tasks: AgentTask[] },
  names: AgentNames,
  query: string,
  secondaryOk: boolean,
  options: AgentsListOptions = {},
): string {
  const grouping = options.grouping ?? "project";
  const now = options.now ?? Date.now();
  const visible = filterAgents(agents, query);
  const summary = agentsSummaryText(agentsCounts(agents, activities));
  const toolbar = agentsToolbarHtml(query, grouping);
  const countLine = query === ""
    ? ""
    : `<p class="ds-list-sub" role="status" aria-live="polite">${plural(visible.length, "agent")} affiché${sfx(visible.length)} sur ${agents.length} — recherche locale.</p>`;
  const notice = secondaryOk
    ? ""
    : `<div class="ds-notice ds-notice--warning" role="note"><strong>Activité inconnue.</strong> Les sources secondaires (sessions, travail, tâches, événements) sont indisponibles : la liste ci-dessous n'affirme aucune activité.</div>`;
  let body: string;
  if (agents.length === 0) {
    body = dsEmptyState(
      "Aucun agent enregistré",
      "Un agent est une identité de travail attachée à un appareil : c'est ce qui permet d'attribuer à qui de droit le travail produit. Aucun agent n'est encore enregistré pour ce compte — l'enregistrement se fait depuis chaque appareil.",
      { label: "Voir les appareils", href: "#/reglages/appareils" },
    );
  } else if (visible.length === 0) {
    body = dsEmptyState(
      "Aucun résultat pour cette recherche",
      "Modifiez la recherche pour retrouver vos agents déjà chargés.",
    );
  } else {
    body = grouping === "project"
      ? agentsProjectSectionsHtml(visible, activities, evidence, names, query, now)
      : agentsStateSectionsHtml(visible, activities, evidence, names, now);
  }
  return (
    `${dsPageHeader("Équipe IA", summary, [{ label: "+ Ajouter un agent", id: "agents-add", variant: "primary" }])}` +
    `${notice}${toolbar}${countLine}<div class="agents-groups">${body}</div>${agentsAddDialogHtml()}`
  );
}

function agentsAddDialogHtml(): string {
  return dsModalHtml({
    id: "agents-add-dialog",
    title: "Ajouter un agent",
    body:
      `<p>Un agent s'ajoute depuis l'appareil où il travaille : installez l'application Studi'OS sur cet appareil et connectez ses outils IA. Aucune création n'est possible depuis cette page.</p>` +
      `<p><a href="#/reglages/appareils">Voir les appareils</a></p>`,
    actions: [{ label: "Compris", id: "agents-add-dialog-ok", variant: "primary" }],
  });
}

function openAgentsAddDialog(root: HTMLElement, trigger: HTMLElement | null): void {
  openDsDialog(root, "agents-add-dialog", trigger);
}

export function agentsLoadingHtml(): string {
  return `${dsPageHeader("Équipe IA", "Vos collaborateurs logiciels.")}${dsSkeleton(4)}`;
}

export async function renderAgents(root: HTMLElement, ctx: AgentsContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="agents">${dsPageHeader("Équipe IA", "Vos collaborateurs logiciels.")}` +
      dsEmptyState("Connectez-vous pour voir les agents", "Connectez-vous pour charger les agents.") +
      `</div>`;
    return;
  }
  root.innerHTML = `<div class="agents">${agentsLoadingHtml()}</div>`;

  let agents: Agent[];
  try {
    agents = await fetchAgents(ctx.client);
  } catch (error) {
    root.innerHTML =
      `<div class="agents">${dsPageHeader("Équipe IA", "Vos collaborateurs logiciels.")}` +
      `<div class="ds-notice ds-notice--danger" role="alert"><strong>Agents indisponibles.</strong>${esc(describeError(error))}</div></div>`;
    return;
  }

  const settled = await Promise.allSettled([
    fetchAgentSessions(ctx.client),
    fetchAgentWork(ctx.client),
    fetchAgentTasks(ctx.client),
    fetchAgentProjects(ctx.client),
    fetchAgentEvents(ctx.client),
  ]);
  const sessions = settled[0].status === "fulfilled" ? settled[0].value : [];
  const aiWork = settled[1].status === "fulfilled" ? settled[1].value : [];
  const tasks = settled[2].status === "fulfilled" ? settled[2].value : [];
  const projects = settled[3].status === "fulfilled" ? settled[3].value : [];
  const events: AgentEvent[] = settled[4].status === "fulfilled" ? settled[4].value : [];
  const secondaryOk = settled.every((result) => result.status === "fulfilled");
  const names = buildAgentNames(tasks, projects);

  let query = "";
  let grouping: AgentsGrouping = "project";
  const paint = (): void => {
    const activities = activitiesOf(agents, { sessions, aiWork, tasks, events, secondaryOk });
    root.innerHTML = `<div class="agents">${agentsListHtml(agents, activities, { sessions, aiWork, tasks }, names, query, secondaryOk, { grouping })}</div>`;
    const search = root.querySelector<HTMLInputElement>("#agents-search");
    search?.addEventListener("input", () => {
      query = search.value;
      paint();
      const next = root.querySelector<HTMLInputElement>("#agents-search");
      if (next !== null) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
    });
    root.querySelectorAll<HTMLButtonElement>("[data-agents-grouping]").forEach((button) => {
      button.addEventListener("click", () => {
        grouping = button.dataset["agentsGrouping"] === "state" ? "state" : "project";
        paint();
      });
    });
    const wireAdd = (selector: string): void => {
      root.querySelectorAll<HTMLElement>(selector).forEach((trigger) => {
        trigger.addEventListener("click", () => openAgentsAddDialog(root, trigger));
      });
    };
    wireAdd("#agents-add");
    wireAdd("[data-agents-add]");
  };
  paint();
}

/* ------------------------------------------------------------------ */
/* Fiche agent : construite côté client depuis la liste + secondaires  */
/* (aucun GET /agents/{id} serveur — l'agrégation suffit à une fiche   */
/* utile : identité, travail, activité, environnement).                 */
/* ------------------------------------------------------------------ */

export function agentNotFoundHtml(id: string): string {
  return (
    `${dsPageHeader("Agent introuvable", "")}` +
    `<p><a href="#/equipe-ia">← Retour aux agents</a></p>` +
    dsEmptyState("Agent introuvable", `Cet agent n'apparaît pas parmi les agents chargés. Il a peut-être été révoqué, ou votre compte ne le voit pas.`)
  );
}

const WORK_PAGE_SIZE = 10;
const EVIDENCE_MARKER = "COMPLETION_EVIDENCE";
const REPORT_TITLE_MAX = 140;

/**
 * Pastille d'un compte rendu : les statuts bruts de l'API deviennent des
 * phrases (« Terminé », « À corriger », « Abandonné », « En cours »).
 * Correspondance produit : `failed` vaut « Abandonné » (travail non livré),
 * `started` vaut « En cours » — aucun autre statut n'existe côté API.
 */
export interface ReportStatus {
  label: string;
  tone: DsTone;
}

export function reportStatus(status: string): ReportStatus {
  switch (status) {
    case "completed":
    case "approved":
      return { label: "Terminé", tone: "success" };
    case "changes_requested":
    case "review_requested":
      return { label: "À corriger", tone: "warning" };
    case "failed":
      return { label: "Abandonné", tone: "danger" };
    case "started":
      return { label: "En cours", tone: "info" };
    default:
      return { label: status, tone: "neutral" };
  }
}

/**
 * Titre lisible d'un compte rendu : le texte brut est converti en phrase.
 * Les lignes techniques (`COMPLETION …`, `clé=valeur`) et le marqueur de
 * preuves sont retirés du titre ; le texte d'origine reste en Expert.
 */
export function reportTitle(summary: string): string {
  const cut = summary.indexOf(EVIDENCE_MARKER);
  const head = (cut >= 0 ? summary.slice(0, cut) : summary).trim();
  const phrase = head
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.includes("COMPLETION") && !/^[A-Za-z_][\w.-]*=/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const clean = phrase === "" ? "Compte rendu sans titre lisible" : phrase;
  return clean.length <= REPORT_TITLE_MAX ? clean : `${clean.slice(0, REPORT_TITLE_MAX).trimEnd()}…`;
}

/** Premières entrées visibles, le reste dans un volet « Afficher les … ». */
function pagedListHtml(items: string[], label: string, more: string = "plus anciennes"): string {
  const first = items.slice(0, WORK_PAGE_SIZE).join("");
  const rest = items.slice(WORK_PAGE_SIZE);
  return (
    `<ul class="ds-list">${first}</ul>` +
    (rest.length > 0
      ? `<details class="paged-more"><summary>Afficher les ${rest.length} ${esc(label)} ${more}</summary><ul class="ds-list">${rest.join("")}</ul></details>`
      : "")
  );
}

/** Ligne de compte rendu : phrase + pastille + date, projet et contrôle. */
export function reportRowHtml(work: AIWorkLog, names: AgentNames, now: number): string {
  const status = reportStatus(work.status);
  const title = reportTitle(work.summary);
  const task = work.task_id !== null && work.task_id !== undefined ? names.tasksById.get(work.task_id) : undefined;
  const projectId = task?.project_id ?? work.project_id ?? null;
  const project = projectId === null || projectId === undefined ? null : projectName(names, projectId);
  const ago = activityAgoText(work.ended_at ?? work.started_at, now);
  const raw = work.summary.trim();
  const origin = raw === title
    ? ""
    : `<details class="work-origin"><summary>Voir le texte d'origine</summary><pre class="work-evidence">${esc(raw)}</pre></details>`;
  const control = status.label === "À corriger"
    ? ` · <a href="#/a-valider">Voir le détail du contrôle</a>`
    : "";
  return (
    `<li class="ds-list-item report-row"><span class="grow"><span class="ds-list-title">${esc(title)}</span>` +
    `<span class="ds-list-sub work-meta">${ago === null ? fmtTime(work.started_at) : esc(ago)}${project === null ? "" : ` · ${esc(project)}`}${control}</span>${origin}</span>` +
    `${dsBadge(status.label, status.tone)}</li>`
  );
}

function sessionRowHtml(session: WorkSession, names: AgentNames): string {
  const task = names.tasksById.get(session.task_id);
  const state = session.ended_at === null || session.ended_at === undefined
    ? dsBadge("Ouverte", "info")
    : dsBadge(UI_LABEL.done, "neutral");
  return (
    `<li class="ds-list-item"><span class="grow"><span class="ds-list-title">Session sur ${taskLinkHtml(task, session.task_id)}</span>` +
    `<br /><span class="ds-list-sub">Depuis le ${fmtTime(session.started_at)}${session.ended_at ? ` → ${fmtTime(session.ended_at)}` : " (toujours ouverte)"}</span></span>${state}</li>`
  );
}

export interface AgentDetailOptions {
  now?: number;
  /** Tous les agents chargés : doublons de modèle sur le même poste (Expert). */
  all?: Agent[];
}

/** Carte « Moteur IA » : valeurs déclarées par l'agent, appareil d'exécution. */
export function agentEngineCardHtml(agent: Agent): string {
  const rows: Array<{ label: string; value: string }> = [];
  const push = (label: string, value: string | null | undefined): void => {
    if (value !== null && value !== undefined && value.trim() !== "") rows.push({ label, value: value.trim() });
  };
  const provider = (agent.provider ?? "").trim();
  const harness = (agent.harness ?? "").trim();
  push("Modèle", modelHumanName(agent.model ?? ""));
  push("Fournisseur", provider.charAt(0).toUpperCase() + provider.slice(1));
  push("Outil IA", (agent.harness ?? "").trim() === "" && agentModelName(agent) !== null
    ? "Tous les outils de cet appareil — l'outil est attribué à chaque exécution"
    : HARNESS_DISPLAY_NAMES[harness] ?? harness);
  const machine = machineLabel(agent.machine_id);
  // L'identité technique du tableau de bord n'est pas un appareil de l'utilisateur.
  push("Appareil", isDashboardIdentity(machine) ? "Interface web" : machine);
  const facts = rows.length === 0
    ? `<p class="ds-list-sub">Non déclaré par l'agent.</p>`
    : `<dl class="agent-facts">${rows.map((row) => `<div><dt>${esc(row.label)}</dt><dd>${esc(row.value)}</dd></div>`).join("")}</dl>`;
  return (
    `<section class="agent-side-card" aria-label="Moteur IA"><h2>Moteur IA</h2>${facts}` +
    `<p class="ds-list-sub agent-side-links"><a href="#/reglages/moteurs">Voir les moteurs IA</a>` +
    `<a href="#/reglages/appareils">Gérer sur l'appareil</a></p></section>`
  );
}

/**
 * Carte « Compétences » : l'API n'expose aucune relation agent ↔ savoir-faire
 * (ni définition liée, ni compétence déclarée) — la carte reste, sans donnée
 * inventée, et le signale.
 */
export function agentSkillsCardHtml(): string {
  return (
    `<section class="agent-side-card" aria-label="Compétences"><h2>Compétences</h2>` +
    `<p class="ds-list-sub">Aucune compétence renseignée pour le moment.</p></section>`
  );
}

export function agentDetailHtml(
  agent: Agent,
  activity: AgentActivity,
  sessions: WorkSession[],
  aiWork: AIWorkLog[],
  names: AgentNames,
  options: AgentDetailOptions = {},
): string {
  const now = options.now ?? Date.now();
  const all = options.all ?? [];
  const name = agentDisplayName(agent);
  const role = agentRoleLabel(agent) ?? "Rôle à préciser";
  const hero = agentHeroTarget(agent, activity, sessions, aiWork, [...names.tasksById.values()], names, now);
  const group = agentAvailabilityGroup(activity.signal);
  const subtitle = `${role} · ${hero.projectName ?? "aucun projet"}`;
  const identityNote = agentIdentityNote(agent, all);
  const expertRows = [
    { label: "Modèle déclaré", value: agent.model?.trim() === "" || agent.model == null ? "—" : agent.model },
    { label: "Fournisseur déclaré", value: agent.provider?.trim() === "" || agent.provider == null ? "—" : agent.provider },
    { label: "Outil IA déclaré", value: agent.harness?.trim() === "" || agent.harness == null ? "—" : agent.harness },
    { label: "Permissions", value: "Aucune permission déclarée par l'agent" },
    { label: "Définition liée", value: "Aucune définition associée — l'API n'expose pas ce lien" },
    { label: "Compétences", value: "Non exposées par l'API (aucune relation agent ↔ savoir-faire)" },
    ...(identityNote === null ? [] : [{ label: "Note d'identité", value: identityNote }]),
    { label: "Identifiant agent", value: agent.id, mono: true as const },
    {
      label: "Identifiant machine",
      value: agent.machine_id ? agent.machine_id : "—",
      mono: agent.machine_id ? (true as const) : undefined,
    },
    { label: UI_LABEL.revision, value: `v${agent.version}`, mono: true as const },
    { label: UI_LABEL.createdOn, value: fmtTime(agent.created_at) },
    { label: "Mis à jour le", value: fmtTime(agent.updated_at) },
  ];
  const ownWork = aiWork
    .filter((work) => work.agent_id === agent.id)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());
  const ownSessions = sessions
    .filter((session) => session.agent_id === agent.id)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());

  return (
    `<div class="agent-head"><span class="agent-card-avatar agent-head-avatar" aria-hidden="true">${esc(agentInitials(name))}</span>` +
    `<span class="grow"><h1 class="agent-head-name">${esc(name)}</h1>` +
    `<span class="ds-list-sub">${esc(subtitle)}</span></span>` +
    `${dsStatus(agentDotState(activity), agentDotLabel(activity))}</div>` +
    `<div class="agent-grid"><div class="agent-main">` +
    `${agentHeroHtml(hero)}` +
    `<section class="ds-panel" aria-label="Comptes rendus"><header><h2>Comptes rendus</h2><span class="ds-list-sub">${plural(ownWork.length, "compte rendu")}</span></header><div class="body">` +
    (ownWork.length === 0
      ? `<p class="ds-list-sub">Aucun travail attribué à cet agent.</p>`
      : pagedListHtml(ownWork.map((work) => reportRowHtml(work, names, now)), "comptes rendus", "plus anciens")) +
    `</div></section>` +
    `<section class="ds-panel agent-expert-only" aria-label="Sessions"><header><h2>Sessions</h2><span class="ds-list-sub">${plural(ownSessions.length, "session")}</span></header><div class="body">` +
    `<p class="ds-list-sub agent-caveat">Activité observée via sessions et travaux — pas une preuve de connexion.</p>` +
    (ownSessions.length === 0
      ? `<p class="ds-list-sub">Aucune session attribuée à cet agent.</p>`
      : pagedListHtml(ownSessions.map((session) => sessionRowHtml(session, names)), "sessions")) +
    `</div></section>` +
    `</div><aside class="agent-side">` +
    `${agentEngineCardHtml(agent)}` +
    `${agentSkillsCardHtml()}` +
    `<div class="agent-expert-only">${dsTechDetails(
      expertRows,
      "Expert : identifiants, révision, dates et permissions déclarées",
    )}</div>` +
    `</aside></div>`
  );
}

export async function renderAgentDetail(root: HTMLElement, ctx: AgentsContext, id: string): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="agents">${dsPageHeader(UI_LABEL.agent, "")}` +
      dsEmptyState("Connectez-vous pour voir cet agent", "Connectez-vous pour charger les agents.") +
      `</div>`;
    return;
  }
  root.innerHTML = `<div class="agents">${agentsLoadingHtml()}</div>`;

  let agents: Agent[];
  try {
    agents = await fetchAgents(ctx.client);
  } catch (error) {
    root.innerHTML =
      `<div class="agents">${dsPageHeader(UI_LABEL.agent, "")}` +
      `<div class="ds-notice ds-notice--danger" role="alert"><strong>Agent indisponible.</strong>${esc(describeError(error))}</div></div>`;
    return;
  }
  const agent = agents.find((candidate) => candidate.id === id);
  if (agent === undefined) {
    root.innerHTML = `<div class="agents">${agentNotFoundHtml(id)}</div>`;
    return;
  }

  const settled = await Promise.allSettled([
    fetchAgentSessions(ctx.client),
    fetchAgentWork(ctx.client),
    fetchAgentTasks(ctx.client),
    fetchAgentProjects(ctx.client),
    fetchAgentEvents(ctx.client),
  ]);
  const sessions = settled[0].status === "fulfilled" ? settled[0].value : [];
  const aiWork = settled[1].status === "fulfilled" ? settled[1].value : [];
  const tasks = settled[2].status === "fulfilled" ? settled[2].value : [];
  const projects = settled[3].status === "fulfilled" ? settled[3].value : [];
  const events: AgentEvent[] = settled[4].status === "fulfilled" ? settled[4].value : [];
  const secondaryOk = settled.every((result) => result.status === "fulfilled");
  const names = buildAgentNames(tasks, projects);
  const activity = deriveAgentActivity(agent.id, { sessions, aiWork, tasks, events, secondaryOk });
  const notice = secondaryOk
    ? ""
    : `<div class="ds-notice ds-notice--warning" role="note"><strong>Activité partielle.</strong> Certaines sources secondaires sont indisponibles : ce qui suit peut être incomplet.</div>`;
  setCrumbName(agent.id, agentDisplayName(agent));
  root.innerHTML = `<div class="agents">${notice}${agentDetailHtml(agent, activity, sessions, aiWork, names, { all: agents })}</div>`;
}
