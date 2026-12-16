/**
 * Projet › Activité (fiche 24) — un seul fil chronologique.
 *
 * Le fil réunit, du plus récent au plus ancien, les sessions de travail et
 * les événements (tâches, décisions, fichiers occupés, etc.) ; le filtre par
 * type et le calendrier restent dans la même vue. Les fichiers occupés
 * actifs vivent dans la colonne latérale avec « Occuper un fichier ».
 *
 * Sources : index des dates, timeline paginée par jour, sessions du jour,
 * claims du projet, tâches (titres) et exécutions (compte rendu/verdict),
 * tous déjà exposés par l'API. Aucun endpoint ajouté.
 *
 * Air de jeu : heures locales et relatives, jamais d'UTC ni de dump JSON ;
 * seules des clés d'affichage connues sont extraites du payload. Les types
 * inconnus restent tolérés avec un libellé générique.
 *
 * Temps réel : le shell re-rend la page entière à chaque mise à jour SSE. La
 * vue conserve donc filtre, jour choisi, formulaire ouvert et brouillon dans
 * un état de module restauré tant que l'ancienne vue est encore montée.
 */
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { confirmDs } from "../ds/confirm";
import { dsBadge, dsEmptyState, dsField, dsSkeleton, type DsTone } from "../ds/ds";
import type { components } from "../openapi-schema";
import { agentLabel, machineLabel } from "../actorNames";
import { COORDINATION_PREFIX, intentLabel, type CoordinationIntent } from "../coordination";
import { describeError, esc } from "../ui";
import { ACTION_LABEL, FALLBACK_LABEL } from "../language";
import { formatDateTime, formatDay, formatDuration, formatMonth, formatRelative, sfx } from "../format";
import { createClaim, listClaims, releaseClaim, type ResourceClaim } from "../claimsApi";
import { getActiveStudioId } from "../studioContext";
import { getActiveStudio } from "../studioStore";
import { fetchIdentity } from "../identityApi";
import { listAssignableMembers } from "../roadmapApi";
import type { RoadmapMember } from "../roadmapTypes";
import { listTasks, type Task } from "../tasksApi";
import { fetchProjectMission, type MissionRun } from "../missionApi";
import { releaseClaimConfirmText } from "./claims";
import "./activity.css";

type Timeline = components["schemas"]["Timeline"];
type TimelineDay = components["schemas"]["TimelineDay"];
type TimelineEvent = components["schemas"]["EventEnvelope"];
type WorkSession = components["schemas"]["WorkSession"];

export const TIMELINE_LIMIT_DEFAULT = 200;
export const TIMELINE_LIMIT_MAX = 500;

/** Filtres du fil unique (vocabulaire de la fiche 24). */
type ActivityFilter = "all" | "sessions" | "tasks" | "decisions" | "files";

const ACTIVITY_FILTERS: ReadonlyArray<{ id: ActivityFilter; label: string }> = [
  { id: "all", label: "Tout" },
  { id: "sessions", label: "Sessions de travail" },
  { id: "tasks", label: "Tâches" },
  { id: "decisions", label: "Décisions" },
  { id: "files", label: "Fichiers occupés" },
];

const EVENT_LABEL: Record<string, string> = {
  "project.created": "Projet créé",
  "task.created": "Tâche créée",
  "task.started": "Tâche démarrée",
  "task.updated": "Tâche mise à jour",
  "task.blocked": "Tâche bloquée",
  "task.completed": "Tâche terminée",
  "task.linked": "Tâches liées",
  "task.unlinked": "Lien entre tâches retiré",
  "task_launch.requested": "Lancement demandé",
  "task_launch.accepted": "Lancement accepté",
  "task_launch.rejected": "Lancement refusé par l'appareil",
  "task_launch.cancelled": "Lancement annulé",
  "task_launch.expired": "Lancement expiré",
  "task_launch.finished": "Lancement terminé",
  "session.started": "Session de travail démarrée",
  "session.ended": "Session de travail terminée",
  "resource.claimed": "Fichier occupé",
  "resource.renewed": "Occupation de fichier prolongée",
  "resource.released": "Fichier libéré",
  "resource.conflict": "Chevauchement de fichier occupé",
  "decision.proposed": "Décision proposée",
  "decision.created": "Décision créée",
  "decision.accepted": "Décision acceptée",
  "decision.superseded": "Décision remplacée",
  "decision.refused": "Décision refusée",
  "library.version.created": "Version de savoir-faire créée",
  "library.version.activated": "Version de savoir-faire activée",
  "library.resource.deprecated": "Ressource de savoir-faire dépréciée",
  "library.lock.set": "Version figée posée",
  "library.lock.released": "Version figée libérée",
  "roadmap.created": "Plan créé",
  "roadmap.updated": "Plan mis à jour",
  "roadmap.proposed": "Plan proposé",
  "roadmap.approved": "Plan approuvé",
  "roadmap.changes_requested": "Modifications demandées au plan",
  "roadmap.rejected": "Plan refusé",
  "roadmap.activated": "Plan activé",
  "roadmap.completed": "Plan terminé",
  "roadmap.archived": "Plan archivé",
  "roadmap.assigned": "Plan attribué",
  "roadmap.hydrated": "Tâches du plan créées",
  "agent.started": "Agent démarré",
  "agent.stopped": "Agent arrêté",
  "ai_work.started": "Travail IA démarré",
  "ai_work.completed": "Travail IA terminé",
  "ai_work.failed": "Travail IA échoué",
  "ai_work.review_requested": "Relecture IA demandée",
  "ai_work.approved": "Travail IA approuvé",
  "ai_work.changes_requested": "Modifications demandées",
  "git.commit": "Commit enregistré",
  "git.branch.changed": "Branche modifiée",
  "git.pr.opened": "Pull request ouverte",
  "git.pr.merged": "Pull request fusionnée",
  "graph.updated": "Graphe mis à jour",
  "memory.proposed": "Mémoire proposée",
  "memory.updated": "Mémoire mise à jour",
  "godot.started": "Godot démarré",
  "godot.stopped": "Godot arrêté",
  "recording.started": "Enregistrement démarré",
  "recording.finished": "Enregistrement terminé",
  "recording.marker.created": "Marqueur d'enregistrement créé",
  "build.started": "Build démarré",
  "build.succeeded": "Build réussi",
  "build.failed": "Build échoué",
  "producer.job.requested": "Analyse Producer demandée",
  "producer.job.completed": "Analyse Producer terminée",
  "producer.job.failed": "Analyse Producer échouée",
  "transfer.created": "Transfert créé",
  "transfer.uploading": "Envoi en cours",
  "transfer.ready": "Transfert prêt",
  "transfer.downloaded": "Transfert téléchargé",
  "transfer.expired": "Transfert expiré",
  "transfer.deleted": "Transfert supprimé",
  "marketing.candidate.created": "Candidat marketing créé",
  "marketing.post.published": "Publication marketing publiée",
};

/** Intentions `coordination.*` reconnues ; une intention future reste tolérée. */
const COORDINATION_INTENTS: readonly CoordinationIntent[] = ["heads_up", "question", "blocked_by", "handoff"];

/** Libellé humain d'un type d'événement ; les types futurs restent tolérés. */
export function timelineEventLabel(eventType: string): string {
  if (eventType.startsWith(COORDINATION_PREFIX)) {
    const intent = eventType.slice(COORDINATION_PREFIX.length) as CoordinationIntent;
    if (COORDINATION_INTENTS.includes(intent)) return intentLabel(intent);
  }
  return EVENT_LABEL[eventType] ?? "Événement";
}

/** Clés de payload sûres à afficher comme contexte (chaînes courtes réelles). */
const CONTEXT_KEYS = [
  "resource_path",
  "title",
  "readable_id",
  "filename",
  "transfer_code",
  "branch",
  "workflow_name",
  "reason",
] as const;

/** Contexte utile : première clé connue renseignée, jamais le payload brut. */
export function timelineEventContext(event: TimelineEvent): string {
  if (event.event_type === "task.linked" || event.event_type === "task.unlinked") {
    return event.payload.kind === "related" ? "tâches associées" : "suite suggérée";
  }
  if (event.event_type === "resource.claimed" || event.event_type === "resource.renewed") {
    const path = typeof event.payload["resource_path"] === "string" ? event.payload["resource_path"].trim() : "";
    const expires = typeof event.payload["expires_at"] === "string" ? Date.parse(event.payload["expires_at"]) : Number.NaN;
    if (path !== "") return Number.isNaN(expires) ? path : `${path} · jusqu'à ${formatDateTime(expires)}`;
  }
  for (const key of CONTEXT_KEYS) {
    const value: unknown = event.payload[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

export interface ActivityPeople {
  selfId?: string;
  members?: RoadmapMember[];
}

/**
 * Qui a agi : un nom, jamais « utilisateur » ni identifiant. Une personne n'a pas
 * d'appareil à montrer (elle agit depuis l'application) ; un agent montre le sien.
 */
export function timelineEventActor(event: TimelineEvent, people: ActivityPeople = {}): string {
  if (event.actor_type === "system") return "Studi'OS";
  if (event.actor_type !== "agent") {
    if (people.selfId !== undefined && event.actor_id === people.selfId) return "Vous";
    return people.members?.find((member) => member.id === event.actor_id)?.name ?? FALLBACK_LABEL.user;
  }
  const actor = agentLabel(event.actor_id);
  return event.machine_id ? `${actor} · ${machineLabel(event.machine_id)}` : actor;
}

/** Moment lisible, heure locale : « il y a 2 h », « hier, 16 h 10 », sinon date courte. */
export function whenLabel(value: string, now: number): string {
  const relative = formatRelative(value, now);
  if (relative === null) return formatDateTime(value);
  const date = new Date(value);
  const hours = Math.floor((now - date.getTime()) / 3_600_000);
  if (hours < 24 && date.toDateString() === new Date(now).toDateString()) return relative;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) {
    return `hier, ${String(date.getHours())} h ${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return formatDateTime(value);
}

export function countTimelineEvents(timeline: Timeline): number {
  return timeline.days.reduce((total, day) => total + day.events.length, 0);
}

const AI_WORK_PREFIX = "ai_work.";
const AI_WORK_ID_KEY = "ai_work_id";

const STUDIO_LIBRARY_ACTIVATION = "library.version.activated";
const STUDIO_SCOPE = "studio";

/**
 * Une activation de portée Studio est un événement global unique (contrat
 * v2, `project_id` nul), pas une activité du projet : les copies par projet
 * (anciennes ventilations, `payload.scope === "studio"`) sont exclues de la
 * timeline projet pour ne pas répéter la même activation dans chaque
 * projet. Fonction pure : l'entrée n'est jamais modifiée. Les activations
 * de portée projet restent affichées.
 */
export function withoutStudioActivation(timeline: Timeline): Timeline {
  const days = timeline.days.flatMap((day) => {
    const events = day.events.filter(
      (event) => event.event_type !== STUDIO_LIBRARY_ACTIVATION || event.payload["scope"] !== STUDIO_SCOPE,
    );
    return events.length === 0 ? [] : [{ ...day, events }];
  });
  return { ...timeline, days };
}

/** Identifiant de regroupement d'un événement `ai_work.*`, "" sinon (jamais regroupé). */
function aiWorkGroupId(event: TimelineEvent): string {
  if (!event.event_type.startsWith(AI_WORK_PREFIX)) return "";
  const raw: unknown = event.payload[AI_WORK_ID_KEY];
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Une seule entrée affichée par travail IA : les événements `ai_work.*` d'un
 * même `payload.ai_work_id` sont réduits au plus récent (`server_timestamp` max),
 * qui reste dans son jour d'origine ; les jours sans événement disparaissent et
 * l'ordre relatif des autres événements est conservé. Fonction pure : l'entrée
 * n'est jamais modifiée et l'opération est idempotente.
 */
export function collapseAiWork(timeline: Timeline): Timeline {
  const latest = new Map<string, TimelineEvent>();
  for (const day of timeline.days) {
    for (const event of day.events) {
      const id = aiWorkGroupId(event);
      if (id === "") continue;
      const seen = latest.get(id);
      if (seen === undefined || event.server_timestamp > seen.server_timestamp) latest.set(id, event);
    }
  }
  const kept = new Set<TimelineEvent>();
  const days = timeline.days.flatMap((day) => {
    const events = day.events.filter((event) => {
      const id = aiWorkGroupId(event);
      if (id === "") return true;
      if (latest.get(id) !== event || kept.has(event)) return false;
      kept.add(event);
      return true;
    });
    return events.length === 0 ? [] : [{ ...day, events }];
  });
  return { ...timeline, days };
}

/** Catégorie d'un événement dans les filtres de la fiche ; `null` = « Tout » seulement. */
function eventFilter(eventType: string): ActivityFilter | null {
  if (eventType.startsWith("task.") || eventType.startsWith("task_launch.")) return "tasks";
  if (eventType.startsWith("session.")) return "sessions";
  if (eventType.startsWith("decision.")) return "decisions";
  if (eventType.startsWith("resource.")) return "files";
  return null;
}

/** Une entrée du fil : session de travail ou événement. */
interface FeedItem {
  at: number;
  id: string;
  kind: "event" | "session";
  event?: TimelineEvent;
  session?: WorkSession;
}

/** Fusionne sessions et événements du jour, du plus récent au plus ancien (fonction pure). */
function activityFeed(events: readonly TimelineEvent[], sessions: readonly WorkSession[]): FeedItem[] {
  const items: FeedItem[] = [];
  for (const event of events) {
    const at = Date.parse(event.server_timestamp);
    items.push({ at: Number.isNaN(at) ? 0 : at, id: event.event_id, kind: "event", event });
  }
  for (const session of sessions) {
    const at = Date.parse(session.ended_at ?? session.last_activity_at ?? session.started_at);
    items.push({ at: Number.isNaN(at) ? 0 : at, id: session.id, kind: "session", session });
  }
  return items.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

/** Un élément reste-t-il visible sous ce filtre ? */
function matchesActivityFilter(item: FeedItem, filter: ActivityFilter): boolean {
  if (filter === "all") return true;
  if (item.kind === "session") return filter === "sessions";
  return item.event !== undefined && eventFilter(item.event.event_type) === filter;
}

/** Libellé de statut d'une session : le verdict d'exécution quand il existe, sinon l'état de session. */
function sessionStatus(
  run: MissionRun | undefined,
  session: WorkSession,
  now: number,
): { label: string; tone: DsTone } {
  switch (run?.verdict) {
    case "pending":
      return { label: "En attente", tone: "neutral" };
    case "running":
      return { label: "En cours", tone: "info" };
    case "waiting_human":
      return { label: "Attend votre avis", tone: "warning" };
    case "needs_attention":
      return { label: "À vérifier", tone: "warning" };
    case "stale": {
      const fresh = run.updated_at === undefined ? Number.NaN : Date.parse(run.updated_at);
      const label = Number.isNaN(fresh)
        ? "Sans nouvelles"
        : `Sans nouvelles depuis ${formatDuration(Math.max(0, (now - fresh) / 1000))}`;
      return { label, tone: "warning" };
    }
    case "done":
      return { label: "Terminée", tone: "success" };
    case "failed":
      return { label: "Échouée", tone: "danger" };
    case "cancelled":
      return { label: "Annulée", tone: "neutral" };
    default:
      return session.ended_at ? { label: "Terminée", tone: "neutral" } : { label: "En cours", tone: "info" };
  }
}

function missionBySession(runs: readonly MissionRun[]): Map<string, MissionRun> {
  const map = new Map<string, MissionRun>();
  for (const run of runs) {
    const id = run.session?.id;
    if (typeof id === "string" && !map.has(id)) map.set(id, run);
  }
  return map;
}

function sessionHtml(
  session: WorkSession,
  taskTitle: string,
  run: MissionRun | undefined,
  now: number,
): string {
  const status = sessionStatus(run, session, now);
  const started = Date.parse(session.started_at);
  const ended = session.ended_at === null || session.ended_at === undefined ? null : Date.parse(session.ended_at);
  const timing =
    ended !== null && !Number.isNaN(ended)
      ? `<time datetime="${esc(session.started_at)}" title="${esc(formatDateTime(session.started_at))}">${esc(whenLabel(session.started_at, now))}</time> · durée ${esc(formatDuration(Math.max(0, (ended - started) / 1000)))}`
      : `<time datetime="${esc(session.started_at)}" title="${esc(formatDateTime(session.started_at))}">${esc(whenLabel(session.started_at, now))}</time> · depuis ${esc(formatDuration(Math.max(0, (now - started) / 1000)))}`;
  const report =
    run?.handoff?.summary !== undefined && run.handoff.summary.trim() !== ""
      ? `<p class="tl-report"><strong>Compte rendu</strong> ${esc(run.handoff.summary)}</p>`
      : "";
  return (
    `<li class="tl-item tl-item--session" data-activity-kind="sessions"><span class="tl-marker" aria-hidden="true"></span><div class="tl-card">` +
    `<div class="tl-title-row"><div class="tl-title">Session de travail${taskTitle === "" ? "" : ` · ${esc(taskTitle)}`}</div>${dsBadge(status.label, status.tone)}</div>` +
    `<div class="tl-meta">${esc(agentLabel(session.agent_id))} · ${esc(machineLabel(session.machine_id))} · ${timing}</div>` +
    report +
    `<a class="tl-task" href="#/taches/${esc(session.task_id)}">${esc(ACTION_LABEL.openTask)}</a>` +
    `</div></li>`
  );
}

function eventHtml(event: TimelineEvent, taskTitle: string, now: number, people: ActivityPeople): string {
  const context = timelineEventContext(event) || taskTitle;
  const contextHtml = context === "" ? "" : `<div class="tl-context">${esc(context)}</div>`;
  const taskHtml =
    event.task_id === null || event.task_id === undefined
      ? ""
      : `<a class="tl-task" href="#/taches/${esc(event.task_id)}">Ouvrir la tâche</a>`;
  const category = eventFilter(event.event_type);
  return `<li class="tl-item"${category === null ? "" : ` data-activity-kind="${category}"`}><span class="tl-marker" aria-hidden="true"></span><div class="tl-card">` +
    `<div class="tl-title">${esc(timelineEventLabel(event.event_type))}</div>` +
    `${contextHtml}` +
    `<div class="tl-meta"><span title="${esc([event.actor_id, event.machine_id].filter(Boolean).join(" · "))}">${esc(timelineEventActor(event, people))}</span> · <time datetime="${esc(event.server_timestamp)}" title="${localTime(event.server_timestamp)}">${esc(whenLabel(event.server_timestamp, now))}</time>${taskHtml === "" ? "" : ` · ${taskHtml}`}</div>` +
    `</div></li>`;
}

function localTime(value: string): string {
  return esc(formatDateTime(value));
}

export function newestTimelineFirst(timeline: Timeline): Timeline {
  return { ...timeline, days: timeline.days.map((day) => ({
    ...day,
    events: [...day.events].sort((a, b) => Date.parse(b.server_timestamp) - Date.parse(a.server_timestamp) || b.event_id.localeCompare(a.event_id)),
  })).sort((a, b) => b.date.localeCompare(a.date)) };
}

export function utcDayWindow(date: string): { since: string; until: string } {
  const start = new Date(`${date}T00:00:00Z`);
  return { since: start.toISOString(), until: new Date(start.getTime() + 86_400_000).toISOString() };
}

/** Vue calendrier : mois affiché (YYYY-MM) et jour sélectionné (YYYY-MM-DD). */
interface CalendarView {
  month: string;
  selected: string;
}

/** Jour local « AAAA-MM-JJ » (le calendrier et la sélection sont en heure locale). */
function localToday(now: number): string {
  const date = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Vue par défaut : le jour le plus récent qui porte des événements. */
function defaultCalendarView(timeline: Timeline, now: number): CalendarView {
  const dates = timeline.days.filter((day) => day.events.length > 0).map((day) => day.date).sort();
  const latest = dates[dates.length - 1] ?? localToday(now);
  return { month: latest.slice(0, 7), selected: latest };
}

function shiftMonth(month: string, delta: number): string {
  const [year = 1970, mon = 1] = month.split("-").map(Number);
  const d = new Date(Date.UTC(year, mon - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function calendarHtml(timeline: Timeline, view: CalendarView, dates: string[], sessionCount: number): string {
  const counts = new Map(timeline.days.map((day) => [day.date, day.events.length]));
  if (sessionCount > 0) counts.set(view.selected, (counts.get(view.selected) ?? 0) + sessionCount);
  const available = new Set(dates);
  const [year = 1970, mon = 1] = view.month.split("-").map(Number);
  const first = new Date(Date.UTC(year, mon - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const offset = (first.getUTCDay() + 6) % 7; // semaine commençant le lundi
  const title = formatMonth(view.month);
  const head = ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."].map((d) => `<span class="cal-dow" aria-hidden="true">${d}</span>`).join("");
  const blanks = Array.from({ length: offset }, () => `<span class="cal-blank" aria-hidden="true"></span>`).join("");
  const cells = Array.from({ length: daysInMonth }, (_, i) => {
    const date = `${view.month}-${String(i + 1).padStart(2, "0")}`;
    const n = counts.get(date) ?? 0;
    const selected = date === view.selected;
    if (!available.has(date)) return `<span class="cal-day cal-day--empty">${i + 1}</span>`;
    return `<button type="button" class="cal-day cal-day--busy${selected ? " is-selected" : ""}" data-cal-day="${date}" aria-pressed="${selected ? "true" : "false"}" aria-label="${formatDay(date, true)} : ${n} élément${sfx(n)}">${i + 1}<span class="cal-count" aria-hidden="true">${n || "•"}</span></button>`;
  }).join("");
  return `<div class="cal" aria-label="Calendrier de l'activité">` +
    `<div class="cal-nav"><button type="button" class="ds-btn ds-btn--sm" data-cal-month="-1" aria-label="Mois précédent">‹</button>` +
    `<strong class="cal-title">${esc(title)}</strong>` +
    `<button type="button" class="ds-btn ds-btn--sm" data-cal-month="1" aria-label="Mois suivant">›</button>` +
    `<button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-cal-latest>Dernière activité</button></div>` +
    `<div class="cal-grid">${head}${blanks}${cells}</div></div>`;
}

/** Formulaire « Occuper un fichier » : chemin, type, durée en heures, tâche liée. */
interface ClaimDraft {
  path: string;
  type: "file" | "folder";
  hours: string;
  taskId: string;
}

function defaultClaimDraft(): ClaimDraft {
  return { path: "", type: "file", hours: "1", taskId: "" };
}

function isClaimActive(claim: ResourceClaim, now: number): boolean {
  if (claim.status === "released" || claim.status === "expired") return false;
  const expires = Date.parse(claim.expires_at);
  return Number.isNaN(expires) || expires > now;
}

function claimPaths(claims: readonly ResourceClaim[], timeline: Timeline): string[] {
  const paths = new Set<string>();
  for (const claim of claims) if (claim.resource_path.trim() !== "") paths.add(claim.resource_path);
  for (const day of timeline.days) {
    for (const event of day.events) {
      const path: unknown = event.payload["resource_path"];
      if (typeof path === "string" && path.trim() !== "") paths.add(path);
    }
  }
  return [...paths].sort();
}

function taskOptions(tasks: readonly Task[], selected: string): string {
  const options = [`<option value="">Aucune</option>`];
  for (const task of tasks) {
    const selectedAttr = task.id === selected ? " selected" : "";
    options.push(`<option value="${esc(task.id)}"${selectedAttr}>${esc(task.readable_id)} · ${esc(task.title)}</option>`);
  }
  return options.join("");
}

function claimsPanelHtml(
  claims: readonly ResourceClaim[],
  tasks: readonly Task[],
  timeline: Timeline,
  state: ActivityViewState,
  data: TimelineViewData,
  now: number,
): string {
  const active = claims.filter((claim) => isClaimActive(claim, now));
  const canWrite = (data.authed ?? false) && getActiveStudio()?.role !== "viewer";
  const actionsOff = canWrite ? "" : " disabled";
  const rows =
    active.length === 0
      ? `<p class="ds-list-sub">Aucun fichier n'est réservé en ce moment. Un fichier occupé signale aux autres qu'il est en cours de modification.</p>`
      : `<ul class="activity-claim-list">${active
          .map(
            (claim) =>
              `<li class="activity-claim"><div class="activity-claim-main"><code class="mono activity-claim-path">${esc(claim.resource_path)}</code>` +
              `<div class="ds-list-sub">${esc(machineLabel(claim.claimed_by_machine_id))} · jusqu'à <time datetime="${esc(claim.expires_at)}">${esc(formatDateTime(claim.expires_at))}</time></div></div>` +
              `<button type="button" class="ds-btn ds-btn--sm" data-release-claim="${esc(claim.id)}" aria-label="Libérer le fichier ${esc(claim.resource_path)}"${actionsOff}>Libérer</button></li>`,
          )
          .join("")}</ul>`;
  const paths = claimPaths(claims, timeline);
  const list =
    paths.length === 0
      ? ""
      : `<datalist id="activity-claim-paths">${paths.map((path) => `<option value="${esc(path)}"></option>`).join("")}</datalist>`;
  const notice =
    state.notice === ""
      ? ""
      : `<p class="ds-list-sub" role="${state.noticeTone === "danger" ? "alert" : "status"}">${esc(state.notice)}</p>`;
  const form =
    `<details class="activity-claim-form" data-activity-claim-form${state.formOpen ? " open" : ""}>` +
    `<summary class="ds-btn ds-btn--sm">Occuper un fichier</summary>` +
    `<form data-activity-claim-create novalidate>` +
    dsField(
      "activity-claim-path",
      "Fichier ou dossier",
      `<input class="ds-input" id="FIELD" name="resource_path" list="activity-claim-paths" autocomplete="off" required placeholder="godot/scenes/level1.tscn" value="${esc(state.draft.path)}"${canWrite ? "" : " disabled"} />`,
      "Choisissez un chemin connu ou saisissez-le.",
    ) +
    dsField(
      "activity-claim-type",
      "Type",
      `<select class="ds-select" id="FIELD" name="resource_type"${canWrite ? "" : " disabled"}><option value="file"${state.draft.type === "file" ? " selected" : ""}>Fichier</option><option value="folder"${state.draft.type === "folder" ? " selected" : ""}>Dossier</option></select>`,
    ) +
    dsField(
      "activity-claim-hours",
      "Durée (heures)",
      `<input class="ds-input" id="FIELD" name="ttl_hours" type="number" min="1" step="1" value="${esc(state.draft.hours)}" required${canWrite ? "" : " disabled"} />`,
      "Le fichier occupé expire de lui-même à l'issue de cette durée.",
    ) +
    dsField(
      "activity-claim-task",
      "Tâche liée (facultatif)",
      `<select class="ds-select" id="FIELD" name="task_id"${canWrite ? "" : " disabled"}>${taskOptions(tasks, state.draft.taskId)}</select>`,
    ) +
    `<p class="ds-list-sub">Un fichier occupé prévient les autres sans rien bloquer : un chevauchement reste accepté et signalé dans le fil.</p>` +
    list +
    `<button type="submit" class="ds-btn ds-btn--primary"${canWrite ? "" : " disabled"}>Occuper le fichier</button>` +
    `<p class="ds-field-error" role="alert" data-activity-claim-error hidden></p>` +
    `</form></details>`;
  return `<section class="activity-claims" aria-labelledby="activity-claims-title"><div class="activity-claims-head"><h3 id="activity-claims-title">Fichiers occupés</h3>` +
    (data.projectId === undefined || data.projectId === ""
      ? ""
      : `<a class="ds-list-sub" href="#/projets/${esc(data.projectId)}/reservations">Voir tous les fichiers occupés</a>`) +
    `</div>${notice}${rows}${form}</section>`;
}

export interface TimelineViewData {
  timeline: Timeline;
  limit: number;
  view?: CalendarView;
  dates?: string[];
  hasMore?: boolean;
  sessions?: WorkSession[];
  loading?: boolean;
  failure?: string;
  filter?: ActivityFilter;
  claims?: ResourceClaim[];
  tasks?: Task[];
  mission?: MissionRun[];
  people?: ActivityPeople;
  authed?: boolean;
  projectId?: string;
  formOpen?: boolean;
  draft?: ClaimDraft;
  notice?: string;
  noticeTone?: "info" | "danger";
  now?: number;
}

function emptyDayMessage(filter: ActivityFilter): string {
  return filter === "all" ? "Aucune activité enregistrée ce jour-là." : "Aucun élément de ce type ce jour-là.";
}

export function timelineHtml(data: TimelineViewData): string {
  const now = data.now ?? Date.now();
  const timeline = newestTimelineFirst(withoutStudioActivation(collapseAiWork(data.timeline)));
  const dates = data.dates ?? timeline.days.filter((day) => day.events.length > 0).map((day) => day.date);
  const view = data.view ?? defaultCalendarView(timeline, now);
  const filter = data.filter ?? "all";
  const sessions = data.sessions ?? [];
  const day = timeline.days.find((entry) => entry.date === view.selected);
  const events = day?.events ?? [];
  const items = activityFeed(events, sessions).filter((item) => matchesActivityFilter(item, filter));
  const taskTitles = new Map((data.tasks ?? []).map((task) => [task.id, task.title]));
  const runs = missionBySession(data.mission ?? []);
  const chips = ACTIVITY_FILTERS.map(
    (entry) =>
      `<button class="${entry.id === filter ? "ds-btn ds-btn--primary" : "ds-btn"} ds-btn--sm" type="button" data-activity-filter="${entry.id}" aria-pressed="${entry.id === filter ? "true" : "false"}">${esc(entry.label)}</button>`,
  ).join("");

  let body: string;
  if (data.loading === true) body = activityLoadingHtml();
  else if (data.failure !== undefined && data.failure !== "") {
    body = `<div class="ds-notice ds-notice--danger" role="alert">${esc(data.failure)} <button type="button" class="ds-btn" data-timeline-retry>Réessayer</button></div>`;
  } else if (dates.length === 0 && items.length === 0) {
    body = dsEmptyState(
      "Aucune activité pour ce projet",
      "Tout ce qui s'est passé sur ce projet apparaîtra ici, du plus récent au plus ancien.",
    );
  } else if (items.length === 0) {
    body = `<p class="ds-list-sub">${esc(emptyDayMessage(filter))}</p>`;
  } else {
    const rows = items
      .map((item) =>
        item.kind === "session" && item.session !== undefined
          ? sessionHtml(item.session, taskTitles.get(item.session.task_id) ?? "", runs.get(item.session.id), now)
          : item.event === undefined
            ? ""
            : eventHtml(item.event, taskTitles.get(item.event.task_id ?? "") ?? "", now, data.people ?? {}),
      )
      .join("");
    body = `<section class="tl-day" aria-labelledby="tl-day-${esc(view.selected)}">` +
      `<h3 id="tl-day-${esc(view.selected)}"><time datetime="${esc(view.selected)}">${esc(formatDay(view.selected, true))}</time> · ${items.length} élément${sfx(items.length)}</h3>` +
      `<ol class="tl-list">${rows}</ol></section>`;
  }
  const fetched = countTimelineEvents(data.timeline);
  const more =
    data.loading === true || (data.failure !== undefined && data.failure !== "") || !(data.hasMore ?? (fetched >= data.limit && items.length > 0))
      ? ""
      : `<button class="ds-btn" type="button" data-timeline-more>Afficher la suite</button>`;
  const state: ActivityViewState = {
    filter,
    view,
    formOpen: data.formOpen ?? false,
    draft: data.draft ?? defaultClaimDraft(),
    notice: data.notice ?? "",
    noticeTone: data.noticeTone ?? "info",
  };
  const side = calendarHtml(timeline, view, dates, sessions.length) + claimsPanelHtml(data.claims ?? [], data.tasks ?? [], timeline, state, data, now);
  return `<div class="activity-view"><div class="activity-head"><h2>Activité</h2>` +
    `<p class="ds-list-sub">Tout ce qui s'est passé sur ce projet, du plus récent au plus ancien. Heures affichées dans votre fuseau horaire.</p></div>` +
    `<div class="activity-filters" role="group" aria-label="Filtrer l'activité">${chips}</div>` +
    `<div class="tl-layout"><div class="tl-selected" aria-busy="${String(data.loading ?? false)}">${body}${more}</div>` +
    `<div class="activity-side">${side}</div></div></div>`;
}

export function activityLoadingHtml(): string {
  return dsSkeleton(4);
}

async function fetchTimeline(
  client: StudioClient,
  projectId: string,
  limit: number,
  day?: string,
  offset = 0,
): Promise<Timeline> {
  const result = await client.GET("/api/v1/timeline", {
    params: { query: { project_id: projectId, limit, offset, ...(day ? utcDayWindow(day) : {}) } },
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

async function fetchActivityDates(client: StudioClient, projectId: string): Promise<string[]> {
  const result = await client.GET("/api/v1/timeline/dates", { params: { query: { project_id: projectId } } });
  if (result.response.ok && result.data !== undefined) return [...result.data].sort().reverse();
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

async function fetchDaySessions(client: StudioClient, projectId: string, day: string, offset = 0): Promise<WorkSession[]> {
  const result = await client.GET("/api/v1/sessions", {
    params: { query: { project_id: projectId, ...utcDayWindow(day), limit: TIMELINE_LIMIT_DEFAULT, offset } },
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Chargement au mieux des compléments : un échec laisse le fil utilisable. */
async function fetchClaimsSafe(client: StudioClient, projectId: string): Promise<ResourceClaim[] | null> {
  try {
    const claims = await listClaims(client, projectId);
    return Array.isArray(claims) ? claims : [];
  } catch {
    return null;
  }
}

async function fetchTasksSafe(client: StudioClient, projectId: string): Promise<Task[]> {
  try {
    const tasks = await listTasks(client, { projectId, limit: 100 });
    return Array.isArray(tasks) ? tasks : [];
  } catch {
    return [];
  }
}

async function fetchMissionSafe(client: StudioClient, projectId: string): Promise<MissionRun[]> {
  try {
    const mission = await fetchProjectMission(client, projectId, { limit: 50 });
    return Array.isArray(mission.runs) ? mission.runs : [];
  } catch {
    return [];
  }
}

export interface ActivityContext {
  client: StudioClient;
  projectId: string;
  authed: boolean;
  /** Horloge injectable (libellés relatifs). */
  now?: () => number;
}

interface ActivityViewState {
  filter: ActivityFilter;
  view: CalendarView;
  formOpen: boolean;
  draft: ClaimDraft;
  notice: string;
  noticeTone: "info" | "danger";
}

/**
 * État conservé par studio + projet. Il n'est restauré que si l'ancienne vue
 * est encore montée (`#view`) : c'est exactement le re-rendu temps réel du
 * shell ; une navigation ou un test sur une racine détachée repart à zéro.
 */
const viewStates = new Map<string, ActivityViewState>();

/** Remise à zéro pour les tests. */
export function resetActivityViewState(): void {
  viewStates.clear();
}

function defaultViewState(latest: string): ActivityViewState {
  return {
    filter: "all",
    view: { month: latest.slice(0, 7), selected: latest },
    formOpen: false,
    draft: defaultClaimDraft(),
    notice: "",
    noticeTone: "info",
  };
}

export async function renderActivityInto(root: HTMLElement, ctx: ActivityContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = dsEmptyState(
      "Connectez-vous pour voir l'activité",
      "Connectez-vous pour charger l'historique du projet.",
    );
    return;
  }
  root.dataset["activityProject"] = ctx.projectId;
  const now = (): number => (ctx.now ?? Date.now)();
  const key = `${getActiveStudioId() ?? ""}::${ctx.projectId}`;
  // L'ancienne vue est encore dans le document pendant un re-rendu SSE.
  const previous = document.getElementById("view")?.querySelector<HTMLElement>("[data-activity-project]");
  const keepState = previous != null && previous !== root && previous.dataset["activityProject"] === ctx.projectId;
  root.innerHTML = activityLoadingHtml();
  let dates: string[];
  try {
    dates = await fetchActivityDates(ctx.client, ctx.projectId);
  } catch (error) {
    root.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Activité indisponible.</strong>${esc(describeError(error))}</div>`;
    return;
  }
  const latest = dates[0] ?? localToday(now());
  const state = (keepState ? viewStates.get(key) : undefined) ?? defaultViewState(latest);
  viewStates.set(key, state);
  const [initialClaims, tasks, mission, identity, members] = await Promise.all([
    fetchClaimsSafe(ctx.client, ctx.projectId),
    fetchTasksSafe(ctx.client, ctx.projectId),
    fetchMissionSafe(ctx.client, ctx.projectId),
    fetchIdentity(ctx.client),
    listAssignableMembers(ctx.client),
  ]);
  const people: ActivityPeople = { selfId: identity?.user_id, members };
  let claims: ResourceClaim[] | null = initialClaims;
  let timeline: Timeline = { project_id: ctx.projectId, days: [] };
  let sessions: WorkSession[] = [];
  let moreEvents = false;
  let moreSessions = false;
  let loading = false;
  let failure = "";
  let request = 0;

  const paint = (): void => {
    root.innerHTML = timelineHtml({
      timeline,
      limit: TIMELINE_LIMIT_DEFAULT,
      view: state.view,
      dates,
      sessions,
      hasMore: moreEvents || moreSessions,
      loading,
      failure,
      filter: state.filter,
      claims: claims ?? [],
      tasks,
      mission,
      people,
      authed: ctx.authed,
      projectId: ctx.projectId,
      formOpen: state.formOpen,
      draft: state.draft,
      notice: state.notice,
      noticeTone: state.noticeTone,
      now: now(),
    });
    bind();
  };

  const loadDay = async (append = false): Promise<void> => {
    const currentRequest = ++request;
    const day = state.view.selected;
    const eventOffset = append ? countTimelineEvents(timeline) : 0;
    const sessionOffset = append ? sessions.length : 0;
    if (!append) {
      timeline = { project_id: ctx.projectId, days: [] };
      sessions = [];
    }
    loading = true;
    failure = "";
    paint();
    try {
      const [nextTimeline, nextSessions] = await Promise.all([
        !append || moreEvents ? fetchTimeline(ctx.client, ctx.projectId, TIMELINE_LIMIT_DEFAULT, day, eventOffset) : Promise.resolve({ project_id: ctx.projectId, days: [] }),
        !append || moreSessions ? fetchDaySessions(ctx.client, ctx.projectId, day, sessionOffset) : Promise.resolve([]),
      ]);
      if (currentRequest !== request) return;
      moreEvents = countTimelineEvents(nextTimeline) === TIMELINE_LIMIT_DEFAULT;
      moreSessions = nextSessions.length === TIMELINE_LIMIT_DEFAULT;
      const events = new Map([...timeline.days.flatMap((item) => item.events), ...nextTimeline.days.flatMap((item) => item.events)].map((event) => [event.event_id, event]));
      timeline = { project_id: ctx.projectId, days: events.size > 0 ? [{ date: day, events: [...events.values()] }] : [] };
      sessions = [...new Map([...sessions, ...nextSessions].map((session) => [session.id, session])).values()];
    } catch (error) {
      if (currentRequest !== request) return;
      failure = describeError(error);
    }
    loading = false;
    paint();
  };

  const reloadClaimsAndDay = async (): Promise<void> => {
    const next = await fetchClaimsSafe(ctx.client, ctx.projectId);
    if (next !== null) claims = next;
    await loadDay();
  };

  const syncDraft = (form: HTMLFormElement): void => {
    const data = new FormData(form);
    state.draft = {
      path: String(data.get("resource_path") ?? ""),
      type: String(data.get("resource_type") ?? "file") === "folder" ? "folder" : "file",
      hours: String(data.get("ttl_hours") ?? "1"),
      taskId: String(data.get("task_id") ?? ""),
    };
  };

  let claimConfirming = false;
  const submitClaim = async (form: HTMLFormElement): Promise<void> => {
    syncDraft(form);
    const error = form.querySelector<HTMLElement>("[data-activity-claim-error]");
    const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
    const path = state.draft.path.trim();
    if (path === "") {
      if (error !== null) {
        error.textContent = "Indiquez un fichier ou un dossier.";
        error.hidden = false;
      }
      return;
    }
    const hours = Number(state.draft.hours);
    const ttlSeconds = Math.round((Number.isFinite(hours) && hours > 0 ? hours : 1) * 3600);
    if (claimConfirming) return; // un double clic n'empile pas deux modales (le focus reste sur le bouton)
    claimConfirming = true;
    const confirmedClaim = await confirmDs(`Occuper « ${path} » pendant ${formatDuration(ttlSeconds)} ?`, { title: "Occuper un fichier", confirmLabel: "Occuper" });
    claimConfirming = false;
    if (!confirmedClaim) {
      if (submit?.isConnected === true && document.activeElement === document.body) submit.focus();
      return;
    }
    if (submit !== null) submit.disabled = true;
    try {
      await createClaim(ctx.client, {
        project_id: ctx.projectId,
        task_id: state.draft.taskId === "" ? null : state.draft.taskId,
        resource_path: path,
        resource_type: state.draft.type,
        ttl_seconds: ttlSeconds,
      });
    } catch (caught) {
      if (error !== null) {
        error.textContent = describeError(caught);
        error.hidden = false;
      }
      if (submit !== null) submit.disabled = false;
      return;
    }
    state.formOpen = false;
    state.draft = defaultClaimDraft();
    state.notice = "Fichier occupé.";
    state.noticeTone = "info";
    await reloadClaimsAndDay();
  };

  const releasing = new Set<string>();
  const releaseFromPanel = async (claimId: string): Promise<void> => {
    const claim = (claims ?? []).find((entry) => entry.id === claimId);
    if (claim === undefined || releasing.has(claimId)) return;
    releasing.add(claimId); // un double clic n'empile pas deux modales
    const confirmed = await confirmDs(releaseClaimConfirmText(claim));
    releasing.delete(claimId);
    if (!confirmed) {
      const trigger = root.querySelector<HTMLElement>(`[data-release-claim="${CSS.escape(claimId)}"]`);
      if (trigger !== null && document.activeElement === document.body) trigger.focus();
      return;
    }
    try {
      await releaseClaim(ctx.client, claimId);
    } catch (error) {
      state.notice = describeError(error);
      state.noticeTone = "danger";
      paint();
      return;
    }
    state.notice = "Fichier libéré.";
    state.noticeTone = "info";
    await reloadClaimsAndDay();
  };

  const bind = (): void => {
    root.querySelectorAll<HTMLButtonElement>("[data-activity-filter]").forEach((button) =>
      button.addEventListener("click", () => {
        state.filter = (button.dataset["activityFilter"] ?? "all") as ActivityFilter;
        state.notice = "";
        paint();
      }),
    );
    root.querySelectorAll<HTMLButtonElement>("[data-cal-day]").forEach((button) =>
      button.addEventListener("click", () => {
        state.view = { ...state.view, selected: button.dataset["calDay"] ?? state.view.selected };
        state.notice = "";
        void loadDay();
      }),
    );
    root.querySelectorAll<HTMLButtonElement>("[data-cal-month]").forEach((button) =>
      button.addEventListener("click", () => {
        state.view = { ...state.view, month: shiftMonth(state.view.month, Number(button.dataset["calMonth"])) };
        paint();
      }),
    );
    root.querySelector("[data-cal-latest]")?.addEventListener("click", () => {
      state.view = { month: latest.slice(0, 7), selected: latest };
      state.notice = "";
      void loadDay();
    });
    root.querySelector("[data-timeline-more]")?.addEventListener("click", () => {
      void loadDay(true);
    });
    root.querySelector("[data-timeline-retry]")?.addEventListener("click", () => {
      void loadDay();
    });
    root.querySelector<HTMLDetailsElement>("[data-activity-claim-form]")?.addEventListener("toggle", (event) => {
      const details = event.currentTarget as HTMLDetailsElement;
      state.formOpen = details.open;
    });
    const form = root.querySelector<HTMLFormElement>("[data-activity-claim-create]");
    if (form !== null) {
      form.addEventListener("input", () => syncDraft(form));
      form.addEventListener("change", () => syncDraft(form));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void submitClaim(form);
      });
    }
    root.querySelectorAll<HTMLButtonElement>("[data-release-claim]").forEach((button) =>
      button.addEventListener("click", () => {
        void releaseFromPanel(button.dataset["releaseClaim"] ?? "");
      }),
    );
  };

  await loadDay();
}
