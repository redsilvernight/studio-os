/**
 * UI-5 / P04-task-detail — Fiche tâche action-first en français.
 *
 * - Vérité : GET /api/v1/tasks/{id}. Compléments en lecture seule :
 *   GET /sessions?task_id, GET /ai-work?task_id, GET /claims?project_id
 *   (filtré côté client sur task_id). Machines et agents affichés par leur
 *   nom (actorNames), jamais par leur identifiant.
 * - Tête sans défilement : carte héros (ds-hero) à UNE action primaire,
 *   point de statut DS, responsable, Objectif et Prochaine action dérivée de
 *   l'état réel — aucune checklist inventée (Task n'a ni priorité, ni
 *   échéance). Le cadre rempli de la tâche suit le héros.
 * - Juste après, dans cet ordre : Blocages, Validation puis Coordination
 *   (signaux `coordination.*` écrits par d'autres sessions, DEC-0157),
 *   toujours ouverts. Ensuite seulement la mécanique : Modifier la tâche,
 *   Prise en charge.
 * - Divulgation progressive : sessions, journaux et automatisations d'un
 *   côté ; UUID et métadonnées de l'autre (dsTechDetails) — deux blocs
 *   <details> fermés par défaut, donc aucun UUID visible d'emblée.
 * - Propriétés en colonne latérale dès 1600 px, en ligne de métadonnées
 *   en dessous (wireframes P04-task-detail).
 * - Modification (PATCH + If-Match-Version affiché), prise en charge
 *   (claim/release machine — à ne pas confondre avec les fichiers occupés de
 *   ressources) : aucune fonction perdue.
 * - 409 version_conflict → explication humaine + relecture immédiate, AUCUN
 *   retry automatique : l'utilisateur réapplique consciemment.
 * - Abandon (created/in_progress/blocked → abandoned, motif obligatoire en
 *   dialogue DS) : PATCH + If-Match-Version, motif rappelé dans la notice,
 *   409 invalid_transition (terminée entre-temps) expliqué + relecture.
 * - Les compléments sont best-effort : leur échec n'efface jamais la tâche
 *   et affiche une mention « indisponible », jamais une erreur bloquante.
 * - Le compteur de réservations liées n'apparaît que lorsque la donnée a
 *   pu être chargée ; sinon il est omis discrètement.
 */
import { setCrumbName } from "../breadcrumb";
import { confirmDs } from "../ds/confirm";
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { claimTask, getTask, patchTask, releaseTask, type Task } from "../tasksApi";
import {
  closeDsDialog,
  dsBadge,
  dsEmptyState,
  dsField,
  dsModalHtml,
  clearDsFieldErrors,
  focusDsErrorBox,
  showDsFieldError,
  dsNotify,
  dsPageHeader,
  dsSectionHeader,
  dsSkeleton,
  dsStatus,
  dsTechDetails,
  openDsDialog,
  type DsStatusState,
  type DsTone,
} from "../ds/ds";
import { dsMarkdown } from "../ds/markdown";
import {
  buildThreads,
  fetchTaskCoordination,
  intentLabel,
  latestHandoff,
  openItems,
  type CoordinationItem,
  type CoordinationIntent,
  type CoordinationThread,
} from "../coordination";
import { taskClaimHint, taskStatusLabel, taskStatusTone } from "../taskStatus";
import { agentLabel, agentRef, machineLabel, machineRef } from "../actorNames";
import { describeError, esc, fmtTime, fmtTimeShort } from "../ui";
import { canWriteStudio, fetchIdentity, isStudioManager, type AuthIdentity } from "../identityApi";
import { newIdempotencyKey } from "../claimsApi";
import { resolveReview } from "../reviewApi";
import { listLibraryResources } from "../libraryApi";
import { postResolution } from "../resolutionApi";
import { fetchUsageSummary, type UsageSummary } from "../usageApi";
import { BRIEF_FIELDS, filledBrief, readTaskBrief, taskBriefError, taskBriefFieldsHtml, taskBriefHtml } from "../taskBrief";
import { taskUsageSectionHtml } from "./usage";
import { mountTaskLinks } from "./taskLinks";
import { mountTaskProfile } from "./taskProfile";
// Styles colocalisés : même fichier que la page Travail (P04-work),
// la fiche reste autonome sans toucher au bloc d'imports CSS de main.ts.
import "./tasks.css";
import {
  cancelTaskLaunch,
  createTaskLaunch,
  DEFAULT_LAUNCH_TTL_SECONDS,
  getEligibleMachines,
  getTaskLaunch,
  getTaskLaunchSnapshot,
  getTaskLaunchReplayPreview,
  listTaskLaunches,
  type ExecutionSnapshot,
  type TaskLaunchReplayPreview,
  type TaskLaunch,
} from "../taskLaunchesApi";
import {
  canCancelLaunch,
  cancelLaunchConfirmText,
  isTerminalLaunch,
  launchConfirmText,
  launchPanelHtml,
  selectedMachine,
  validLaunchProfile,
  type AgentOption,
  type LaunchPanelData,
  type LaunchPanelState,
} from "./taskLaunchPanel";
import { plural, sfx } from "../format";
import { UI_LABEL } from "../language";

export interface TaskDetailContext {
  client: StudioClient;
  authed: boolean;
  /** Identité de l'appelant (`/auth/me`) ; `null` = inconnue, le serveur tranche. */
  identity?: AuthIdentity | null;
}

export interface SessionRow {
  id: string;
  machine_id: string;
  agent_id?: string | null;
  started_at: string;
  ended_at?: string | null;
}

export interface WorkRow {
  id: string;
  summary: string;
  status: string;
  started_at: string;
  agent_id?: string | null;
  machine_id?: string | null;
  agent_profile?: string | null;
  model?: string | null;
  changed_files?: string[];
  tests_run?: string[];
}

async function fetchJson<T>(
  client: StudioClient,
  path: "/api/v1/sessions" | "/api/v1/ai-work" | "/api/v1/claims",
  query: Record<string, string>,
): Promise<T> {
  const result = await client.GET(path, { params: { query } });
  if (result.response.ok && result.data !== undefined) return result.data as T;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export function taskDetailLoadingHtml(taskId: string): string {
  return `${dsPageHeader(UI_LABEL.task, "Chargement de la tâche…")}${dsSkeleton(4)}`;
}

export function taskDetailErrorHtml(taskId: string, message: string): string {
  return (
    `${dsPageHeader(UI_LABEL.task, "Tâche introuvable")}` +
    `<div class="ds-notice ds-notice--danger" role="alert"><strong>Tâche indisponible.</strong> ${esc(message)}</div>`
  );
}

/** Explication humaine d'un conflit de version, données déjà rechargées. */
export function taskConflictNotice(version: number): string {
  return `Cette tâche a changé ailleurs (version ${version}). Les dernières données ont été rechargées — vérifiez puis appliquez à nouveau votre modification.`;
}

const AI_WORK_LABEL_FR: Record<string, string> = {
  started: "Commencé",
  completed: "Terminé",
  failed: "Échoué",
  review_requested: "En relecture",
  approved: "Approuvé",
  changes_requested: "Modifications demandées",
};

export function aiWorkStatusLabel(status: string): string {
  return AI_WORK_LABEL_FR[status] ?? status;
}

export function aiWorkStatusTone(status: string): "neutral" | "success" | "warning" | "danger" | "ai" | "info" {
  switch (status) {
    case "completed":
    case "approved":
      return "success";
    case "failed":
      return "danger";
    case "changes_requested":
      return "warning";
    case "review_requested":
      return "ai";
    case "started":
      return "info";
    default:
      return "neutral";
  }
}

export function sessionStateLabel(session: SessionRow): { label: string; tone: "info" | "neutral" } {
  return session.ended_at === null || session.ended_at === undefined || session.ended_at === ""
    ? { label: UI_LABEL.inProgress, tone: "info" }
    : { label: UI_LABEL.done, tone: "neutral" };
}

/** Confirmation de libération : nomme l'appareil (et l'agent) détenteurs. */
export function releaseTaskConfirmText(task: Task): string {
  const agent = task.claimed_by_agent_id ? ` (agent ${agentLabel(task.claimed_by_agent_id)})` : "";
  return (
    `Libérer la tâche « ${task.title} », prise par l'appareil ${machineLabel(task.claimed_by_machine_id)}${agent} ? ` +
    `Réservé au détenteur ou à un administrateur ; le statut reste inchangé.`
  );
}

/**
 * Indice UI (le serveur revérifie, DEC-0036) : seul l'appareil détenteur ou
 * un administrateur peut libérer. Identité inconnue : bouton laissé actif.
 */
export function canReleaseTask(task: Task, authed: boolean, identity: AuthIdentity | null | undefined): boolean {
  const holder = task.claimed_by_machine_id;
  if (!authed || holder === null || holder === undefined || holder === "") return false;
  if (identity === null || identity === undefined || typeof identity.machine_id !== "string") return true;
  return canWriteStudio(identity) && (isStudioManager() || identity.machine_id === holder);
}

/** Statuts depuis lesquels l'abandon est proposé (le serveur refuse depuis `completed`, 409 invalid_transition). */
export const ABANDONABLE_STATUSES = ["created", "in_progress", "blocked"] as const;

function isAbandonableStatus(status: string): boolean {
  return (ABANDONABLE_STATUSES as readonly string[]).includes(status);
}

export function canAbandonTask(task: Task, authed: boolean): boolean {
  return authed && isAbandonableStatus(task.status);
}

/** Motif rappelé dans la notice de confirmation (le motif n'est pas stocké côté tâche). */
export function abandonSuccessNotice(motif: string): string {
  return `Tâche abandonnée. Motif : ${motif}`;
}

/** Explication humaine d'un refus 409 invalid_transition (tâche terminée entre-temps). */
export function taskAbandonRefusedNotice(): string {
  return "Cette tâche est terminée : une tâche terminée ne peut pas être abandonnée. Les données ont été rechargées.";
}

/** Dialogue d'abandon : motif obligatoire, contrat DS (role=dialog, aria-modal, focus piégé et rendu). */
export function taskAbandonDialogHtml(task: Task): string {
  return dsModalHtml({
    id: "task-abandon-dialog",
    title: "Abandonner la tâche",
    body:
      `<form id="task-abandon-form" novalidate>` +
      `<p>Tâche « ${esc(task.title)} » — l'abandon clôt la tâche sans livraison et libère la prise éventuelle. Le statut reste modifiable ensuite depuis « Modifier la tâche ».</p>` +
      dsField(
        "task-abandon-reason",
        "Motif",
        `<textarea class="ds-textarea" id="FIELD" name="reason" rows="3" required></textarea>`,
        "Obligatoire : rappelez pourquoi cette tâche est abandonnée.",
      ) +
      `<div class="ds-field-error" id="task-abandon-error" role="alert" hidden></div>` +
      `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>Annuler</button>` +
      `<button class="ds-btn ds-btn--primary" type="submit" id="task-abandon-submit">Abandonner</button></div>` +
      `</form>`,
  });
}

function abandonSectionHtml(task: Task, authed: boolean): string {
  return `<section class="task-detail-section" aria-label="Abandonner la tâche">` +
    `${dsSectionHeader("Abandonner")}` +
    `<p class="ds-list-sub">Clôt la tâche sans livraison. Une tâche terminée ne peut pas être abandonnée.</p>` +
    `<div class="tasks-footer">` +
    `<button class="ds-btn" type="button" id="task-abandon-open"${authed ? "" : " disabled"}>Abandonner…</button>` +
    `</div>` +
    (authed ? "" : `<p class="ds-list-sub">Lecture seule : connectez-vous pour abandonner cette tâche.</p>`) +
    taskAbandonDialogHtml(task) +
    `</section>`;
}

function claimSectionHtml(task: Task, authed: boolean, canRelease: boolean): string {
  const held = task.claimed_by_machine_id !== null && task.claimed_by_machine_id !== undefined && task.claimed_by_machine_id !== "";
  const stateLine = held
    ? `<p>Prise par l'appareil ${machineRef(task.claimed_by_machine_id)}${task.claimed_by_agent_id ? ` · agent ${agentRef(task.claimed_by_agent_id)}` : ""}.</p>`
    : `<p>Disponible — personne ne travaille dessus actuellement.</p>`;
  // L'action primaire est unique et vit dans le héros (C1) : ici les mêmes
  // fonctions restent accessibles, en boutons secondaires.
  return `<section class="task-detail-section" aria-label="Prise en charge">` +
    `${dsSectionHeader("Prise en charge")}${stateLine}` +
    `<p class="ds-list-sub">Prendre signale que votre appareil travaille dessus et passe le statut à « En cours ». ` +
    `Libérer garde le statut tel quel : modifiez-le explicitement si besoin.</p>` +
    `<p class="ds-list-sub">À ne pas confondre avec les fichiers occupés (onglet Fichiers occupés du projet) : ` +
    `ici, « prendre » désigne qui travaille sur la tâche, pas un fichier occupé.</p>` +
    `<div class="tasks-footer">` +
    `<button class="ds-btn" type="button" data-claim${authed && !held ? "" : " disabled"}>Prendre cette tâche</button>` +
    `<button class="ds-btn" type="button" data-release${canRelease ? "" : " disabled"}>Libérer la tâche</button>` +
    `</div>` +
    (authed && held && !canRelease
      ? `<p class="ds-list-sub">Seul l'appareil qui a pris la tâche, ou un administrateur, peut la libérer.</p>`
      : "") +
    `</section>`;
}

/** Point de statut DS correspondant au statut métier (jamais la couleur seule). */
export function taskDetailStatusState(status: string): DsStatusState {
  switch (taskStatusTone(status)) {
    case "info":
      return "info";
    case "warning":
      return "warning";
    case "success":
      return "success";
    default:
      return "idle";
  }
}

/**
 * Prochaine action dérivée de l'état réel uniquement (statut, prise,
 * relecture en attente) — aucune checklist inventée : le modèle ne porte ni
 * priorité, ni échéance. Le blocage passe avant
 * la relecture : une tâche bloquée ne peut pas progresser.
 */
export function nextActionText(task: Task, pendingReview: number): string {
  const held =
    task.claimed_by_machine_id !== null && task.claimed_by_machine_id !== undefined && task.claimed_by_machine_id !== "";
  switch (task.status) {
    case "blocked":
      return "Débloquer : dites ce qui coince dans « Modifier la tâche » (le texte existant est conservé, jamais écrasé), puis repassez la tâche en « En cours ».";
    case "created":
      return held
        ? "Démarrer : passez le statut à « En cours » (voir « Modifier la tâche »)."
        : "Prendre la tâche pour démarrer le travail.";
    case "completed":
      return "Vérifier le résultat, puis rouvrir la tâche (« En cours ») si le travail reste à faire.";
    case "abandoned":
      return "Aucun travail attendu : la tâche a été abandonnée sans livraison. Rouvrez-la (« En cours ») si le besoin revient.";
    default:
      break;
  }
  if (pendingReview > 0) {
    return `Faire la relecture : ${pendingReview} travail${sfx(pendingReview)} attendent votre avis (voir « Validation »).`;
  }
  return held
    ? "Poursuivre le travail, puis marquer « Terminée » ou « Bloquée » selon le constat."
    : "Prendre la tâche pour poursuivre le travail.";
}

/** Blocages : prioritaire et toujours ouvert — pas de vide rassurant si bloquée. */
function blockagesSectionHtml(task: Task): string {
  const body =
    task.status === "blocked"
      ? `<div class="ds-notice ds-notice--warning" role="alert"><strong>Tâche bloquée.</strong> Décrivez ce qui coince dans « Modifier la tâche » (la description existante est conservée, jamais écrasée), puis repassez-la en « En cours » quand c'est levé.</div>`
      : dsEmptyState("Aucun blocage", "Rien n'empêche cette tâche d'avancer : le travail peut se poursuivre.");
  return `<section class="task-detail-section" aria-label="Blocages">${dsSectionHeader("Blocages")}${body}</section>`;
}

/** Relecture : ce qui attend une décision humaine, listé avec les boutons
 *  Approuver / Demander une retouche sur la fiche même (fiche 26). Le motif
 *  est obligatoire pour refuser ; l'API ne porte aucun champ de motif (écart
 *  signalé) : il est rappelé dans l'avis local, jamais inventé côté serveur.
 */
function validationSectionHtml(worklogs: WorkRow[] | null, authed: boolean): string {
  let body: string;
  if (worklogs === null) {
    body = `<div class="ds-notice ds-notice--warning" role="status">Relectures indisponibles pour le moment — la tâche ci-dessus reste fiable.</div>`;
  } else {
    const pending = worklogs.filter((work) => work.status === "review_requested");
    if (pending.length === 0) {
      body = dsEmptyState(UI_LABEL.nothingToReview, "Aucun travail IA n'attend de relecture pour cette tâche.");
    } else {
      body =
        `<ul class="ds-list">` +
        pending
          .map(
            (work) =>
              `<li class="ds-list-item task-review-item" data-review="${esc(work.id)}"><div class="grow">` +
              `<div class="ds-list-title">${esc(work.summary.length > 140 ? `${work.summary.slice(0, 140)}…` : work.summary)}</div>` +
              `<div class="ds-list-sub">En relecture · ${esc(fmtTimeShort(work.started_at))}</div>` +
              (authed
                ? `<div class="task-review-actions">` +
                  `<button class="ds-btn ds-btn--sm ds-btn--primary" type="button" data-approve="${esc(work.id)}">Approuver</button>` +
                  `<button class="ds-btn ds-btn--sm" type="button" data-retouche="${esc(work.id)}">Demander une retouche…</button>` +
                  `</div>`
                : `<div class="ds-list-sub">Lecture seule : connectez-vous pour relire ce travail.</div>`) +
              `</div>${dsBadge(aiWorkStatusLabel(work.status), aiWorkStatusTone(work.status))}</li>`,
          )
          .join("") +
        `</ul>` +
        (authed ? taskRetoucheDialogHtml() : "");
    }
  }
  return `<section class="task-detail-section" aria-label="Validation">${dsSectionHeader("Validation")}${body}</section>`;
}

/**
 * Dialogue de refus : motif obligatoire (fiche 26). L'API PATCH /ai-work ne
 * porte aucun champ de motif : le motif reste un avis local, le serveur ne
 * reçoit que le statut `changes_requested`.
 */
function taskRetoucheDialogHtml(): string {
  return dsModalHtml({
    id: "task-retouche-dialog",
    title: "Demander une retouche",
    body:
      `<form id="task-retouche-form" novalidate>` +
      `<input type="hidden" name="work_id" id="task-retouche-work" value="" />` +
      `<p class="ds-list-sub">Le travail repasse en « Modifications demandées ». Le motif reste affiché ici comme avis, sans champ dédié côté serveur.</p>` +
      dsField(
        "task-retouche-reason",
        "Motif",
        `<textarea class="ds-textarea" id="FIELD" name="reason" rows="3" required></textarea>`,
        "Obligatoire : dites à l'agent ce qui doit changer.",
      ) +
      `<div class="ds-field-error" id="task-retouche-error" role="alert" hidden></div>` +
      `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>Annuler</button>` +
      `<button class="ds-btn ds-btn--primary" type="submit" id="task-retouche-submit">Envoyer la demande</button></div>` +
      `</form>`,
  });
}

/** Teinte d'un signal : le ton porte l'information, jamais la couleur seule. */
export function coordinationIntentTone(intent: CoordinationIntent): DsTone {
  switch (intent) {
    case "question":
      return "info";
    case "blocked_by":
      return "warning";
    case "handoff":
      return "success";
    default:
      return "neutral";
  }
}

/**
 * Un signal, texte échappé (donnée écrite par une autre session : jamais
 * interprétée, seulement citée), fil d'en-tête : intention + heure.
 */
function coordinationItemHtml(item: CoordinationItem): string {
  return `<div class="task-coordination-meta">${dsBadge(intentLabel(item.intent), coordinationIntentTone(item.intent))}` +
    `<span class="ds-list-sub">${esc(fmtTime(item.at))}</span></div>` +
    `<p class="task-coordination-text">${esc(item.text)}</p>`;
}

/** Fil : le signal racine, puis ses réponses indentées dessous. */
function coordinationThreadHtml(thread: CoordinationThread): string {
  const replies =
    thread.replies.length === 0
      ? ""
      : `<ul class="task-coordination-replies">` +
        thread.replies.map((reply) => `<li>${coordinationItemHtml(reply)}</li>`).join("") +
        `</ul>`;
  return `<li class="task-coordination-item">${coordinationItemHtml(thread.root)}${replies}</li>`;
}

/**
 * Coordination : ce que les autres sessions ont dit de cette tâche. Le dernier
 * passage de relais d'abord (c'est lui qui relance le travail), puis ce qui
 * reste à traiter, puis le fil complet. Texte toujours échappé, aucun
 * identifiant d'événement affiché, et un chargement indisponible n'efface
 * jamais la tâche.
 */
export function coordinationSectionHtml(items: CoordinationItem[] | null): string {
  const header = dsSectionHeader("Coordination");
  if (items === null) {
    return `<section class="task-detail-section" aria-label="Coordination">${header}` +
      `<div class="ds-notice ds-notice--warning" role="status">Coordination indisponible pour le moment — la tâche ci-dessus reste fiable.</div>` +
      `</section>`;
  }
  if (items.length === 0) {
    return `<section class="task-detail-section" aria-label="Coordination">${header}` +
      `${dsEmptyState("Aucun échange de coordination", "Aucune session n'a encore échangé de signal sur cette tâche.")}</section>`;
  }
  const handoff = latestHandoff(items);
  const pending = openItems(items);
  const handoffBlock =
    handoff === null
      ? ""
      : `<div class="task-coordination-handoff"><p class="ds-list-sub">Dernier passage de relais</p>` +
        `${coordinationItemHtml(handoff)}</div>`;
  const pendingBlock =
    pending.length === 0
      ? ""
      : `<div class="task-coordination-pending"><p class="ds-list-sub">À traiter</p><ul class="ds-list">` +
        pending
          .map(
            (item) =>
              `<li class="ds-list-item">${dsBadge(intentLabel(item.intent), "warning")}` +
              `<span class="grow">${esc(item.text)}</span></li>`,
          )
          .join("") +
        `</ul></div>`;
  const threads =
    `<p class="ds-list-sub">Échanges</p><ul class="ds-list">${buildThreads(items)
      .map((thread) => coordinationThreadHtml(thread))
      .join("")}</ul>`;
  return `<section class="task-detail-section" aria-label="Coordination">${header}${handoffBlock}${pendingBlock}${threads}</section>`;
}

/** Sessions : repliées, jamais lisible avant que l'on les demande. */
function sessionsSectionHtml(sessions: SessionRow[] | null): string {
  let body: string;
  if (sessions === null) {
    body = `<div class="ds-notice ds-notice--warning" role="status">Sessions indisponibles pour le moment — la tâche ci-dessus reste fiable.</div>`;
  } else if (sessions.length === 0) {
    body = dsEmptyState("Aucune session", "Aucune session de travail n'est liée à cette tâche.");
  } else {
    body =
      `<ul class="ds-list">` +
      sessions
        .map((session) => {
          const state = sessionStateLabel(session);
          const agent = session.agent_id === null || session.agent_id === undefined || session.agent_id === "" ? "Agent non renseigné" : `Agent ${agentRef(session.agent_id)}`;
          return `<li class="ds-list-item"><div class="grow">` +
            `<div class="ds-list-title">${agent}</div>` +
            `<div class="ds-list-sub">Début ${esc(fmtTime(session.started_at))} · ${session.ended_at ? `Fin ${esc(fmtTime(session.ended_at))}` : "toujours active"} · machine ${machineRef(session.machine_id)}</div>` +
            `</div>${dsBadge(state.label, state.tone)}</li>`;
        })
        .join("") +
      `</ul>`;
  }
  return `<section class="task-detail-fold-section" id="task-sessions" aria-label="Sessions">` +
    `<h3>Sessions (${sessions === null ? "?" : sessions.length})</h3>${body}</section>`;
}

/** Journaux du travail IA : repliés, résumé + contexte sans payload brut. */
function aiWorkSectionHtml(worklogs: WorkRow[] | null): string {
  let body: string;
  if (worklogs === null) {
    body = `<div class="ds-notice ds-notice--warning" role="status">Travail IA indisponible pour le moment — la tâche ci-dessus reste fiable.</div>`;
  } else if (worklogs.length === 0) {
    body = dsEmptyState("Aucun travail IA", "Aucun travail IA n'est enregistré pour cette tâche.");
  } else {
    body =
      `<ul class="ds-list">` +
      worklogs
        .map((work) => {
          const context: string[] = [];
          if (work.agent_profile !== null && work.agent_profile !== undefined && work.agent_profile !== "") {
            context.push(`Profil ${work.agent_profile}`);
          } else if (work.agent_id !== null && work.agent_id !== undefined && work.agent_id !== "") {
            context.push(`Agent ${agentLabel(work.agent_id)}`);
          }
          if (work.model !== null && work.model !== undefined && work.model !== "") context.push(work.model);
          const files = work.changed_files?.length ?? 0;
          const tests = work.tests_run?.length ?? 0;
          if (files > 0) context.push(`${files} fichier${sfx(files)}`);
          if (tests > 0) context.push(`${tests} test${sfx(tests)}`);
          const summary = work.summary.length > 140 ? `${work.summary.slice(0, 140)}…` : work.summary;
          return `<li class="ds-list-item"><div class="grow">` +
            `<div class="ds-list-title">${esc(summary)}</div>` +
            `<div class="ds-list-sub">${context.length === 0 ? `Démarré ${esc(fmtTimeShort(work.started_at))}` : `${context.map((part) => esc(part)).join(" · ")} · ${esc(fmtTimeShort(work.started_at))}`}</div>` +
            `</div>${dsBadge(aiWorkStatusLabel(work.status), aiWorkStatusTone(work.status))}</li>`;
        })
        .join("") +
      `</ul>`;
  }
  return `<section class="task-detail-fold-section" id="task-ai-work" aria-label="Travail IA">` +
    `<h3>Travail IA (${worklogs === null ? "?" : worklogs.length})</h3>${body}</section>`;
}

/**
 * Mécanique repliée : sessions et journaux, jamais lisibles avant que l'on
 * les demande. Le lancement (« Confier à un agent ») vit désormais dans sa
 * propre section visible. Les ancres #task-sessions / #task-ai-work du
 * panneau de lancement restent valides : revealFoldTarget les ouvre à la
 * demande.
 */
function foldedMechanicsHtml(data: TaskDetailData): string {
  return `<details class="ds-tech task-detail-fold" id="task-mecanique">` +
    `<summary>Sessions et journaux</summary>` +
    `<div class="task-detail-fold-body">` +
    sessionsSectionHtml(data.sessions) +
    aiWorkSectionHtml(data.worklogs) +
    `</div></details>`;
}

/**
 * Propriétés : colonne latérale dès 1600 px (wireframes P04-task-detail),
 * ligne de métadonnées en dessous. Aucun UUID — l'identifiant complet reste
 * dans le bloc « Détails techniques ».
 */
function propsAsideHtml(task: Task): string {
  const held =
    task.claimed_by_machine_id !== null && task.claimed_by_machine_id !== undefined && task.claimed_by_machine_id !== "";
  return `<aside class="task-detail-props" aria-label="Propriétés">` +
    `<h2>Propriétés</h2><dl>` +
    `<div><dt>Statut</dt><dd>${dsStatus(taskDetailStatusState(task.status), taskStatusLabel(task.status))}</dd></div>` +
    `<div><dt>Prise par</dt><dd>${held ? machineRef(task.claimed_by_machine_id as string) : "Personne — tâche disponible"}</dd></div>` +
    `<div><dt>Projet</dt><dd><a href="#/projets/${esc(task.project_id)}">Ouvrir le projet</a></dd></div>` +
    `<div><dt>Référence</dt><dd>${task.readable_id !== null && task.readable_id !== undefined && task.readable_id !== "" ? esc(task.readable_id) : "—"}</dd></div>` +
    `<div><dt>Mise à jour</dt><dd>${esc(fmtTimeShort(task.updated_at))}</dd></div>` +
    `</dl></aside>`;
}

function techDetailsHtml(task: Task): string {
  return dsTechDetails(
    [
      { label: UI_LABEL.identifier, value: task.id, mono: true },
      ...(task.readable_id ? [{ label: "Référence lisible", value: task.readable_id, mono: true }] : []),
      { label: UI_LABEL.project, value: task.project_id, mono: true },
      { label: "Version", value: String(task.version), mono: true },
      { label: "Statut interne", value: task.status, mono: true },
      {
        label: "Machine en charge",
        value: task.claimed_by_machine_id ? machineLabel(task.claimed_by_machine_id) : "—",
      },
      { label: "Créée le", value: fmtTime(task.created_at) },
      { label: "Mise à jour le", value: fmtTime(task.updated_at) },
    ],
    "Détails techniques · identifiants et métadonnées",
  );
}

export interface TaskDetailData {
  task: Task;
  sessions: SessionRow[] | null;
  worklogs: WorkRow[] | null;
  /** null = chargement best-effort échoué : la mention est omise, sans erreur. */
  taskClaims: number | null;
  /** Signaux coordination.* de la tâche ; null = indisponible (best-effort). */
  coordination: CoordinationItem[] | null;
  notice: string;
  noticeTone?: "danger" | "info";
  authed: boolean;
  /** Absent = détenue et connecté (comportement historique). */
  canRelease?: boolean;
  /** null/absent = données de lancement non chargées (best-effort). */
  launch?: LaunchPanelData | null;
  /** Consommation de la tâche (GET /usage/summary) ; null = indisponible, absent = non chargée. */
  usage?: UsageSummary | null;
}

function loadTaskUsage(client: StudioClient, task: Task): Promise<UsageSummary | null> {
  return fetchUsageSummary(client, { projectId: task.project_id, taskId: task.id }).catch(() => null);
}

export function taskEditFormHtml(task: Task, authed: boolean): string {
  const statusOptions = (["created", "in_progress", "blocked", "completed", "abandoned"] as const)
    .map(
      (status) =>
        `<option value="${status}"${task.status === status ? " selected" : ""}>${esc(taskStatusLabel(status))}</option>`,
    )
    .join("");
  return `<form id="task-edit-form" novalidate>` +
    dsField("task-edit-title", UI_LABEL.title, `<input class="ds-input" id="FIELD" name="title" required autocomplete="off" value="${esc(task.title)}"${authed ? "" : " disabled"} />`) +
    dsField(
      "task-edit-desc",
      UI_LABEL.descriptionOptional,
      `<textarea class="ds-textarea" id="FIELD" name="description" rows="4"${authed ? "" : " disabled"}>${esc(task.description ?? "")}</textarea>`,
    ) +
    taskBriefFieldsHtml("task-edit", task, !authed, task.missing_launch_fields ?? []) +
    dsField("task-edit-status", UI_LABEL.status, `<select class="ds-select" id="FIELD" name="status"${authed ? "" : " disabled"}>${statusOptions}</select>`) +
    `<p class="ds-list-sub">Modification protégée par la version ${task.version} : si la tâche change ailleurs, vos changements ne sont pas écrasés — rechargez puis réappliquez.</p>` +
    `<div class="ds-field-error" id="task-edit-error" role="alert" hidden></div>` +
    `<div class="ds-dialog-actions"><button class="ds-btn ds-btn--primary" type="submit" id="task-edit-submit"${authed ? "" : " disabled"}>Enregistrer</button></div>` +
    (authed ? "" : `<p class="ds-list-sub">Lecture seule : connectez-vous pour modifier cette tâche.</p>`) +
    `</form>`;
}

export function launchSectionHtml(data: TaskDetailData): string {
  const state: LaunchPanelState = {
    data: data.launch ?? null,
    missingFields: data.task.missing_launch_fields ?? [],
    authed: data.authed,
    canCancel: false,
    selectedMachineId: "",
    selectedHarnessId: "",
    agentStableKey: "",
    profileKey: "",
    expiresInSeconds: DEFAULT_LAUNCH_TTL_SECONDS,
    allowProduction: false,
    preview: null,
    previewLoading: false,
    previewError: "",
    latestLoading: false,
    notice: "",
    error: "",
  };
  return `<div id="task-launch-panel">${launchPanelHtml(state)}</div>`;
}

/**
 * Carte héros (P03-progressive-components) : titre, point de statut,
 * responsable, Objectif et Prochaine action tiennent au-dessus de la ligne
 * de flottaison. « Modifier » en haut à droite (fiche 26) ; la prise en
 * charge vit dans « Prochaine action ». Une seule action primaire (C1) : la
 * prise en charge, sinon « Modifier ».
 */
function heroHtml(task: Task, data: TaskDetailData, held: boolean): string {
  const pendingReview = (data.worklogs ?? []).filter((work) => work.status === "review_requested").length;
  const nextAction =
    data.authed && !held
      ? `<button class="ds-btn ds-btn--primary" type="button" id="task-head-take">Prendre cette tâche</button>`
      : "";
  const description = (task.description ?? "").trim();
  const descriptionHtml = description === "" ? `<p class="ds-list-sub">Sans description.</p>` : dsMarkdown(description);
  const eyebrow = `${task.readable_id !== null && task.readable_id !== undefined && task.readable_id !== "" ? `${esc(task.readable_id)} · ` : ""}Tâche`;
  return `<section class="ds-hero task-detail-hero" aria-label="${UI_LABEL.task}">` +
    `<div class="task-detail-block-head"><p class="ds-hero-eyebrow">${eyebrow} · <a class="ds-hero-link" href="#/projets/${esc(task.project_id)}">Ouvrir le projet</a></p>` +
    `<div class="ds-hero-actions"><button class="ds-btn ds-btn--sm${data.authed && held ? " ds-btn--primary" : ""}" type="button" id="task-head-edit">Modifier</button>` +
    `<button class="ds-btn ds-btn--sm" type="button" id="task-head-more" aria-label="Libérer ou abandonner" aria-expanded="false" aria-controls="task-manage">⋯</button></div></div>` +
    `<h1>${esc(task.title)}</h1>` +
    `<p class="ds-hero-status">${dsStatus(taskDetailStatusState(task.status), taskStatusLabel(task.status))}` +
    `<span class="ds-list-sub">· ${esc(taskClaimHint(task))} · Mise à jour ${esc(fmtTimeShort(task.updated_at))}</span></p>` +
    `<div class="task-detail-block"><div class="task-detail-block-head"><h2>Objectif</h2></div>` +
    (task.objective ? `<p class="task-detail-objective">${esc(task.objective)}</p>` : descriptionHtml) +
    `</div>` +
    (task.objective && description !== ""
      ? `<div class="task-detail-block"><div class="task-detail-block-head"><h2>Description</h2></div>${descriptionHtml}</div>`
      : "") +
    `<div class="task-detail-block task-detail-next"><div class="task-detail-block-head"><h2>Prochaine action</h2><div class="ds-hero-actions">${nextAction}</div></div>` +
    `<p>${esc(nextActionText(task, pendingReview))}</p></div>` +
    `</section>`;
}

function briefSectionHtml(task: Task): string {
  const body = taskBriefHtml(task, ["objective"]);
  return body === ""
    ? ""
    : `<section class="task-detail-section" aria-label="Cadre de la tâche">${dsSectionHeader("Cadre de la tâche")}${body}</section>`;
}

export function taskDetailHtml(data: TaskDetailData): string {
  const { task } = data;
  const held = task.claimed_by_machine_id !== null && task.claimed_by_machine_id !== undefined && task.claimed_by_machine_id !== "";
  const canRelease = data.canRelease ?? (data.authed && held);
  const notice =
    data.notice === ""
      ? ""
      : `<div class="ds-notice ds-notice--${data.noticeTone ?? "danger"}" role="alert">${esc(data.notice)}</div>`;
  const edit =
    `<section class="task-detail-section" aria-label="Modifier la tâche" id="task-edit-section">` +
    `${dsSectionHeader("Modifier la tâche")}${taskEditFormHtml(task, data.authed)}</section>`;
  const claimsLine =
    data.taskClaims === null
      ? ""
      : `<p class="ds-list-sub">Fichiers occupés liés : ${data.taskClaims} — <a href="#/projets/${esc(task.project_id)}/reservations">voir l'onglet Fichiers occupés du projet</a>.</p>`;
  const planRefs = task.roadmap_refs ?? [];
  const planLine =
    planRefs.length === 0
      ? ""
      : `<p class="ds-list-sub">Liée à ${plural(planRefs.length, "étape de plan", "étapes de plan")} — <a href="#/projets/${esc(task.project_id)}/plan">voir le plan du projet</a>.</p>`;
  // Deux colonnes (maquette « Atelier ») : ce qu'on fait à gauche, ce qu'on
  // consulte à droite.
  return `<div class="tasks task-detail">` +
    `<div class="task-detail-body"><div class="task-detail-main">${heroHtml(task, data, held)}${notice}` +
    `${briefSectionHtml(task)}${blockagesSectionHtml(task)}${validationSectionHtml(data.worklogs, data.authed)}` +
    (task.status === "completed" ? `<div id="task-profile"></div>` : "") +
    `<div id="task-links"></div>` +
    launchSectionHtml(data) +
    // Fiche 26 : modification, prise en charge et abandon restent fermés
    // jusqu'à « Modifier » ou « ⋯ » ; la fiche se lit d'abord.
    `<div class="task-manage" id="task-manage" hidden>` +
    `${edit}${claimSectionHtml(task, data.authed, canRelease)}${isAbandonableStatus(task.status) ? abandonSectionHtml(task, data.authed) : ""}` +
    `</div>` +
    `<div data-msg class="ds-list-sub" role="status" aria-live="polite"></div>` +
    `</div><div class="task-detail-side">${propsAsideHtml(task)}` +
    `${coordinationSectionHtml(data.coordination)}${taskUsageSectionHtml(data.usage)}` +
    `${foldedMechanicsHtml(data)}${techDetailsHtml(task)}${claimsLine}${planLine}` +
    `</div></div></div>`;
}

export async function renderTaskDetail(root: HTMLElement, baseCtx: TaskDetailContext, taskId: string): Promise<void> {
  root.innerHTML = taskDetailLoadingHtml(taskId);
  const ctx: TaskDetailContext = {
    ...baseCtx,
    identity: baseCtx.identity ?? (baseCtx.authed ? await fetchIdentity(baseCtx.client) : null),
  };
  let task: Task;
  try {
    task = await getTask(ctx.client, taskId);
  } catch (error) {
    root.innerHTML = taskDetailErrorHtml(taskId, describeError(error));
    return;
  }

  // Compléments best-effort : la tâche est la vérité, leur échec n'efface rien.
  let sessions: SessionRow[] | null = null;
  let worklogs: WorkRow[] | null = null;
  let taskClaims: number | null = null;
  // Coordination part en parallèle et indépendamment : son échec ne doit pas
  // masquer les autres compléments, ni l'inverse.
  const coordinationRequest = fetchTaskCoordination(ctx.client, task.id).catch(() => null);
  const usageRequest = ctx.authed ? loadTaskUsage(ctx.client, task) : Promise.resolve(undefined);
  try {
    const [fetchedSessions, fetchedWork, fetchedClaims] = await Promise.all([
      fetchJson<SessionRow[]>(ctx.client, "/api/v1/sessions", { task_id: task.id }),
      fetchJson<WorkRow[]>(ctx.client, "/api/v1/ai-work", { task_id: task.id }),
      fetchJson<{ id: string; task_id?: string | null }[]>(ctx.client, "/api/v1/claims", { project_id: task.project_id }),
    ]);
    sessions = fetchedSessions;
    worklogs = fetchedWork;
    taskClaims = fetchedClaims.filter((claim) => claim.task_id === task.id).length;
  } catch {
    // Best-effort : sections « indisponible », compteur omis, page intacte.
  }
  const coordination = await coordinationRequest;

  void ctx.client
    .GET("/api/v1/projects/{project_id}", { params: { path: { project_id: task.project_id } } })
    .then(({ data: project }) => {
      if (project !== undefined) setCrumbName(task.id, project.name, `#/projets/${task.project_id}`);
    })
    .catch(() => {
      /* fil d'Ariane sans nom de projet */
    });

  const usage = await usageRequest;
  const launch = ctx.authed ? await loadLaunchData(ctx.client, task, sessions) : null;
  paint(root, ctx, { task, sessions, worklogs, taskClaims, coordination, notice: "", authed: ctx.authed, launch, usage });
}

function paint(root: HTMLElement, ctx: TaskDetailContext, data: TaskDetailData): void {
  root.innerHTML = taskDetailHtml({ ...data, canRelease: canReleaseTask(data.task, data.authed, ctx.identity) });
  bind(root, ctx, data);
  const links = root.querySelector<HTMLElement>("#task-links");
  if (links !== null && data.authed) void mountTaskLinks(links, ctx.client, data.task, canWriteStudio(ctx.identity));
  const profile = root.querySelector<HTMLElement>("#task-profile");
  if (profile !== null && data.authed) void mountTaskProfile(profile, ctx.client, data.task, canWriteStudio(ctx.identity));
}

function setMsg(root: HTMLElement, human: string, technical = ""): void {
  const node = root.querySelector("[data-msg]");
  if (node === null) return;
  const tech = technical === "" ? "" : dsTechDetails([{ label: "Détail technique", value: technical }], "Détails techniques (Expert)");
  node.innerHTML = human === "" ? "" : `${esc(human)}${tech}`;
}

function setEditError(root: HTMLElement, message: string): void {
  const node = root.querySelector("#task-edit-error");
  if (node === null) return;
  if (message === "") {
    node.setAttribute("hidden", "");
    node.textContent = "";
  } else {
    node.removeAttribute("hidden");
    node.textContent = message;
    if (node instanceof HTMLElement) focusDsErrorBox(node);
  }
}

function setAbandonError(root: HTMLElement, message: string): void {
  const node = root.querySelector("#task-abandon-error");
  if (node === null) return;
  if (message === "") {
    node.setAttribute("hidden", "");
    node.textContent = "";
  } else {
    node.removeAttribute("hidden");
    node.textContent = message;
    if (node instanceof HTMLElement) focusDsErrorBox(node);
  }
}

/**
 * Divulgation progressive à la demande : une ancre interne qui pointe dans
 * un bloc replié l'ouvre avant de défiler. Sans cible connue, on laisse le
 * navigateur faire (comportement natif d'un <a href="#id">).
 */
function revealFoldTarget(root: HTMLElement, id: string, event: Event): void {
  const target = root.querySelector(`#${CSS.escape(id)}`);
  if (target === null) return;
  for (let node: Element | null = target; node !== null && node !== root; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement) {
      node.open = true;
      break;
    }
  }
  event.preventDefault();
  target.scrollIntoView({ block: "start" });
}

function setTaskManageOpen(root: HTMLElement, open: boolean): void {
  const panel = root.querySelector<HTMLElement>("#task-manage");
  if (panel !== null) panel.hidden = !open;
  root.querySelector("#task-head-more")?.setAttribute("aria-expanded", String(open));
}

function openTaskEdit(root: HTMLElement, field = "title"): void {
  setTaskManageOpen(root, true);
  root.querySelector<HTMLElement>("#task-edit-section")?.scrollIntoView({ block: "start" });
  root.querySelector<HTMLElement>(`#task-edit-${CSS.escape(field)}`)?.focus();
}

function bind(root: HTMLElement, ctx: TaskDetailContext, data: TaskDetailData): void {
  const { task } = data;
  root.querySelector<HTMLElement>("#task-head-edit")?.addEventListener("click", () => openTaskEdit(root));
  root.querySelector<HTMLElement>("#task-head-more")?.addEventListener("click", () => {
    const panel = root.querySelector<HTMLElement>("#task-manage");
    if (panel === null) return;
    setTaskManageOpen(root, panel.hidden);
    if (!panel.hidden) panel.querySelector<HTMLElement>('[aria-label="Prise en charge"]')?.scrollIntoView({ block: "nearest" });
  });
  root.querySelector<HTMLElement>("#task-head-take")?.addEventListener("click", () => {
    void doClaim(root, ctx, task.id);
  });
  // Ancres internes (panneau de lancement → #task-sessions / #task-ai-work) :
  // elles vivent désormais dans un bloc replié. On ouvre le repli avant de
  // défiler, et on neutralise la navigation pour ne pas tomber sur le 404
  // du routeur (une ancre nue n'est pas une route).
  root.addEventListener("click", (event) => {
    const link = (event.target as HTMLElement | null)?.closest?.("a");
    if (!(link instanceof HTMLAnchorElement)) return;
    const hash = link.getAttribute("href") ?? "";
    if (!hash.startsWith("#") || hash.startsWith("#/")) return;
    revealFoldTarget(root, hash.slice(1), event);
  });

  const form = root.querySelector<HTMLFormElement>("#task-edit-form");
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    clearDsFieldErrors(form);
    const formData = new FormData(form);
    const title = String(formData.get("title") ?? "").trim();
    if (title === "") {
      setEditError(root, "");
      const field = root.querySelector<HTMLElement>("#task-edit-title");
      if (field !== null) showDsFieldError(field, UI_LABEL.titleRequired);
      return;
    }
    const brief = readTaskBrief(formData, "task-edit", task);
    const briefError = taskBriefError(brief, formData, "task-edit");
    if (briefError !== null) {
      setEditError(root, "");
      const field = root.querySelector<HTMLElement>(`#task-edit-${briefError.key}`);
      if (field !== null) showDsFieldError(field, briefError.message);
      return;
    }
    const next = filledBrief(brief);
    const current = filledBrief(task);
    const submit = root.querySelector<HTMLButtonElement>("#task-edit-submit");
    if (submit !== null) {
      submit.disabled = true;
      submit.textContent = "Enregistrement en cours…";
    }
    setEditError(root, "");
    const description = String(formData.get("description") ?? "").trim();
    patchTask(
      ctx.client,
      task.id,
      {
        title,
        description: description === "" ? null : description,
        ...Object.fromEntries(
          BRIEF_FIELDS.filter(({ key }) => JSON.stringify(next[key]) !== JSON.stringify(current[key])).map(({ key }) => [key, brief[key]]),
        ),
        status: String(formData.get("status") ?? task.status) as Task["status"],
      },
      task.version,
    )
      .then(() => {
        dsNotify("Tâche enregistrée.", "success");
        void importSessionsWork(root, ctx, task.id).then(() => root.querySelector<HTMLElement>("#task-head-edit")?.focus());
      })
      .catch((error: unknown) => {
        if (submit !== null) {
          submit.disabled = false;
          submit.textContent = "Enregistrer";
        }
        if (error instanceof ApiError && error.errorCode === "version_conflict") {
          // Pas de retry automatique : on relit la vérité serveur,
          // l'utilisateur réapplique consciemment sa modification.
          getTask(ctx.client, task.id).then(
            (fresh) => {
              const notice = taskConflictNotice(fresh.version);
              paint(root, ctx, { task: fresh, sessions: null, worklogs: null, taskClaims: null, coordination: null, notice, authed: ctx.authed });
              void importSessionsWork(root, ctx, fresh.id, notice);
            },
            (reloadError: unknown) =>
              setMsg(
                root,
                "Cette tâche a changé ailleurs, et le rechargement a échoué.",
                describeError(reloadError),
              ),
          );
        } else {
          setEditError(root, describeError(error));
        }
      });
  });

  root.querySelector("[data-claim]")?.addEventListener("click", () => {
    void doClaim(root, ctx, task.id);
  });
  root.querySelector("[data-release]")?.addEventListener("click", () => {
    void doRelease(root, ctx, task);
  });


  root.querySelectorAll<HTMLButtonElement>("[data-approve]").forEach((button) => {
    button.addEventListener("click", () => {
      void doApprove(root, ctx, task.id, button.dataset["approve"] ?? "");
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-retouche]").forEach((button) => {
    button.addEventListener("click", (event) => {
      const workId = button.dataset["retouche"] ?? "";
      const field = root.querySelector<HTMLInputElement>("#task-retouche-work");
      if (field !== null) field.value = workId;
      setRetoucheError(root, "");
      openDsDialog(root, "task-retouche-dialog", event.target instanceof HTMLElement ? event.target : null);
      root.querySelector<HTMLElement>("#task-retouche-reason")?.focus();
    });
  });
  root.querySelector<HTMLFormElement>("#task-retouche-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void doRetouche(root, ctx, task.id);
  });

  root.querySelector<HTMLElement>("#task-abandon-open")?.addEventListener("click", (event) => {
    setAbandonError(root, "");
    openDsDialog(root, "task-abandon-dialog", event.target instanceof HTMLElement ? event.target : null);
    root.querySelector<HTMLElement>("#task-abandon-reason")?.focus();
  });
  root.querySelector<HTMLFormElement>("#task-abandon-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void doAbandon(root, ctx, task);
  });

  bindLaunchPanel(root, ctx, task, data.launch ?? null);
}

const LAUNCH_POLL_INTERVAL_MS = 5000;

function bindLaunchPanel(
  root: HTMLElement,
  ctx: TaskDetailContext,
  task: Task,
  initial: LaunchPanelData | null,
): void {
  const found = root.querySelector<HTMLElement>("#task-launch-panel");
  if (found === null || !ctx.authed) return;
  const container: HTMLElement = found;
  const state: LaunchPanelState = {
    data: initial,
    missingFields: task.missing_launch_fields ?? [],
    authed: true,
    canCancel: initial !== null && initial.latest !== null ? canCancelLaunch(initial.latest, ctx.identity) : false,
    selectedMachineId: "",
    selectedHarnessId: "",
    agentStableKey: "",
    profileKey: "",
    expiresInSeconds: DEFAULT_LAUNCH_TTL_SECONDS,
    allowProduction: false,
    preview: null,
    previewLoading: false,
    previewError: "",
    latestLoading: false,
    notice: "",
    error: "",
  };
  let pollTimer: number | null = null;

  /** Adopte une lecture serveur comme seule vérité affichée. */
  function applyLatest(launch: TaskLaunch): void {
    if (state.data === null) return;
    const changed = state.data.latest === null || state.data.latest.id !== launch.id;
    state.data = { ...state.data, latest: launch };
    // Un nouveau lancement n'a pas de snapshot : celui du précédent ne lui
    // appartient pas (provenance = faits de CE run, rien d'autre).
    if (changed) state.data = { ...state.data, snapshot: undefined, usage: undefined, replay: undefined };
    state.canCancel = canCancelLaunch(launch, ctx.identity);
  }

  function bindPanel(): void {
    container.querySelector<HTMLSelectElement>("#launch-machine")?.addEventListener("change", (event) => {
      state.selectedMachineId = (event.target as HTMLSelectElement).value;
      state.allowProduction = false;
      state.selectedHarnessId = "";
      state.preview = null;
      state.previewError = "";
      state.error = "";
      render();
    });
    container.querySelector<HTMLSelectElement>("#launch-harness")?.addEventListener("change", (event) => {
      state.selectedHarnessId = (event.target as HTMLSelectElement).value;
      state.allowProduction = false;
      render();
    });
    container.querySelector<HTMLSelectElement>("#launch-agent")?.addEventListener("change", (event) => {
      state.agentStableKey = (event.target as HTMLSelectElement).value;
      state.allowProduction = false;
      state.preview = null;
      state.previewError = "";
      render();
    });
    container.querySelector<HTMLInputElement>("#launch-production")?.addEventListener("change", (event) => {
      state.allowProduction = (event.target as HTMLInputElement).checked;
    });
    container.querySelector<HTMLSelectElement>("#launch-profile")?.addEventListener("change", (event) => {
      state.profileKey = (event.target as HTMLSelectElement).value;
      state.allowProduction = false;
      state.preview = null;
      state.previewError = "";
      state.error = "";
      render();
    });
    container.querySelector<HTMLSelectElement>("#launch-ttl")?.addEventListener("change", (event) => {
      state.expiresInSeconds = Number((event.target as HTMLSelectElement).value);
    });
    container.querySelector("[data-action=launch-preview]")?.addEventListener("click", () => void doPreview());
    container.querySelector("[data-action=launch-complete]")?.addEventListener("click", () => openTaskEdit(root, state.missingFields?.[0]));
    container.querySelector("[data-action=launch-submit]")?.addEventListener("click", () => void doLaunch());
    container.querySelector("[data-action=launch-refresh]")?.addEventListener("click", () => void doRefresh(false));
    container.querySelector("[data-action=launch-cancel]")?.addEventListener("click", () => void doCancel());
  }

  function render(): void {
    // Les replis ouverts le restent : chaque choix réécrit le panneau.
    const open = Array.from(container.querySelectorAll("details[open]"), (node) => node.className);
    container.innerHTML = launchPanelHtml(state);
    for (const node of container.querySelectorAll("details")) {
      if (open.includes(node.className)) node.open = true;
    }
    bindPanel();
    schedulePoll();
  }

  /** Suivi borné : relit l'état tant que le lancement n'est pas terminal. */
  function schedulePoll(): void {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    const latest = state.data?.latest ?? null;
    if (latest === null || isTerminalLaunch(latest.status) || !container.isConnected) return;
    pollTimer = window.setTimeout(() => {
      pollTimer = null;
      void doRefresh(true);
    }, LAUNCH_POLL_INTERVAL_MS);
  }

  async function doPreview(): Promise<void> {
    if (state.agentStableKey === "") return;
    state.previewLoading = true;
    state.previewError = "";
    render();
    try {
      state.preview = await postResolution(ctx.client, {
        stable_key: state.agentStableKey,
        project_id: task.project_id,
        session_overrides: [],
      });
    } catch (error) {
      state.preview = null;
      state.previewError = describeError(error);
    } finally {
      state.previewLoading = false;
      render();
    }
  }

  async function doRefresh(silent: boolean): Promise<void> {
    const latest = state.data?.latest ?? null;
    if (latest === null) return;
    if (silent && !container.isConnected) return;
    if (!silent) {
      state.latestLoading = true;
      state.error = "";
      render();
    }
    try {
      if (!silent) {
        const refreshed = await readComplements(root, ctx, task.id);
        if (!container.isConnected) return;
        const openDetails = Array.from(root.querySelectorAll<HTMLDetailsElement>("details[open][id]"), (node) => node.id);
        if (pollTimer !== null) window.clearTimeout(pollTimer);
        paint(root, ctx, { ...refreshed, notice: "", authed: ctx.authed });
        for (const id of openDetails) {
          const details = root.querySelector<HTMLDetailsElement>(`#${CSS.escape(id)}`);
          if (details !== null) details.open = true;
        }
        root.querySelector<HTMLElement>("[data-action=launch-refresh]")?.focus();
        return;
      }
      const [fresh, sessions, provenance] = await Promise.all([
        getTaskLaunch(ctx.client, latest.id),
        fetchJson<SessionRow[]>(ctx.client, "/api/v1/sessions", { task_id: task.id }).catch(() => null),
        readProvenance(ctx.client, task.project_id, latest.id),
      ]);
      applyLatest(fresh);
      if (state.data !== null) {
        // Snapshot et usage lus appartiennent au launch relu : si l'id a changé,
        // on ne les attribue pas à un autre run.
        state.data = { ...state.data, sessions, ...(fresh.id === latest.id ? provenance : {}) };
      }
      if (!silent) state.notice = "";
    } catch (error) {
      if (!silent) state.error = describeError(error);
    } finally {
      if (!silent) state.latestLoading = false;
      if (container.isConnected) render();
    }
  }

  /** Relit un lancement précis après un conflit : aucune réapplication aveugle. */
  async function reloadLatest(note: string): Promise<void> {
    const latest = state.data?.latest ?? null;
    if (latest === null) return;
    try {
      const fresh = await getTaskLaunch(ctx.client, latest.id);
      applyLatest(fresh);
      if (state.data !== null) state.data = { ...state.data, ...(await readProvenance(ctx.client, task.project_id, fresh.id)) };
      state.notice = note;
    } catch (error) {
      state.error = describeError(error);
    }
  }

  async function doCancel(): Promise<void> {
    const latest = state.data?.latest ?? null;
    if (latest === null || !state.canCancel) return;
    if (!(await confirmDs(cancelLaunchConfirmText(latest)))) return;
    state.error = "";
    state.notice = "";
    const button = container.querySelector<HTMLButtonElement>("[data-action=launch-cancel]");
    if (button !== null) button.disabled = true;
    try {
      const cancelled = await cancelTaskLaunch(ctx.client, latest.id, latest.version);
      applyLatest(cancelled);
      state.notice = "Lancement annulé : l'appareil cible n'exécutera pas (ou plus) cette demande.";
      dsNotify("Lancement annulé.", "success");
    } catch (error) {
      if (error instanceof ApiError && error.errorCode === "version_conflict") {
        await reloadLatest("Ce lancement a changé ailleurs : état rechargé — vérifiez avant d'annuler à nouveau.");
      } else if (error instanceof ApiError && error.errorCode === "invalid_launch_transition") {
        await reloadLatest("Ce lancement est déjà terminé : état rechargé.");
      } else if (error instanceof ApiError && error.errorCode === "forbidden") {
        state.error = "Seul le demandeur de ce lancement (ou un administrateur) peut l'annuler.";
      } else {
        state.error = describeError(error);
      }
    } finally {
      render();
    }
  }

  async function doLaunch(): Promise<void> {
    const machine = selectedMachine(state);
    if (machine === null || !machine.eligible || state.selectedHarnessId === "" || !validLaunchProfile(state)) return;
    if (!(await confirmDs(launchConfirmText(machine, state.selectedHarnessId, state.agentStableKey, state.allowProduction, state.profileKey)))) return;
    state.error = "";
    state.notice = "";
    const submit = container.querySelector<HTMLButtonElement>("[data-action=launch-submit]");
    if (submit !== null) submit.disabled = true;
    try {
      const created = await createTaskLaunch(
        ctx.client,
        task.project_id,
        {
          task_id: task.id,
          machine_id: machine.machine_id,
          harness_id: state.selectedHarnessId,
          ...(state.agentStableKey === "" ? {} : { agent_stable_key: state.agentStableKey }),
          ...(state.profileKey ? { profile_key: state.profileKey } : {}),
          expires_in_seconds: state.expiresInSeconds ?? DEFAULT_LAUNCH_TTL_SECONDS,
          allow_production: state.allowProduction === true,
        },
        newIdempotencyKey(),
      );
      state.allowProduction = false;
      applyLatest(created);
      if (state.data !== null) {
        state.data = { ...state.data, ...(await readProvenance(ctx.client, task.project_id, created.id)) };
      }
      state.notice = "Lancement demandé : en attente de l'appareil cible, qui seul rapporte l'exécution.";
      dsNotify("Lancement demandé.", "success");
      render();
    } catch (error) {
      if (error instanceof ApiError && error.errorCode === "task_incomplete") {
        // Vidée ailleurs depuis l'affichage : la fiche relue montre ce qui manque.
        let message = "Rien n'est parti : il manque des informations à la tâche, et sa relecture a échoué. Réessayez.";
        try {
          const data = await readComplements(root, ctx, task.id);
          if ((data.task.missing_launch_fields ?? []).length > 0) {
            paint(root, ctx, { ...data, notice: "", authed: ctx.authed });
            root.querySelector<HTMLElement>("[data-action=launch-complete]")?.focus();
            return;
          }
          message = "Rien n'est parti : la tâche était incomplète, elle vient d'être complétée. Confiez-la à nouveau.";
        } catch {
          setMsg(root, ""); // Le message du panneau suffit : une seule annonce.
        }
        // Les choix sont gardés : le bouton reste actif pour réessayer.
        state.error = message;
        render();
        container.querySelector<HTMLElement>("[data-action=launch-submit]")?.focus();
        return;
      }
      state.error = describeError(error);
      render();
    }
  }

  render();
}

function setRetoucheError(root: HTMLElement, message: string): void {
  const node = root.querySelector("#task-retouche-error");
  if (node === null) return;
  if (message === "") {
    node.setAttribute("hidden", "");
    node.textContent = "";
  } else {
    node.removeAttribute("hidden");
    node.textContent = message;
    if (node instanceof HTMLElement) focusDsErrorBox(node);
  }
}

/** Verrouille les boutons de relecture d'un travail pendant l'envoi. */
function setReviewBusy(root: HTMLElement, workId: string, busy: boolean): void {
  const item = root.querySelector(`[data-review="${CSS.escape(workId)}"]`);
  item?.querySelectorAll("button").forEach((button) => {
    (button as HTMLButtonElement).disabled = busy;
  });
}

async function doApprove(root: HTMLElement, ctx: TaskDetailContext, taskId: string, workId: string): Promise<void> {
  if (workId === "") return;
  setReviewBusy(root, workId, true);
  try {
    await resolveReview(ctx.client, workId, "approved");
    dsNotify("Travail approuvé.", "success");
    await importSessionsWork(root, ctx, taskId);
  } catch (error) {
    setReviewBusy(root, workId, false);
    setMsg(root, "Approbation impossible.", describeError(error));
  }
}

async function doRetouche(root: HTMLElement, ctx: TaskDetailContext, taskId: string): Promise<void> {
  const workId = root.querySelector<HTMLInputElement>("#task-retouche-work")?.value ?? "";
  const reason = (root.querySelector<HTMLTextAreaElement>("#task-retouche-reason")?.value ?? "").trim();
  if (workId === "") {
    setRetoucheError(root, "Travail introuvable : fermez puis rouvrez ce dialogue.");
    return;
  }
  if (reason === "") {
    setRetoucheError(root, "Le motif est obligatoire.");
    root.querySelector<HTMLElement>("#task-retouche-reason")?.focus();
    return;
  }
  const submit = root.querySelector<HTMLButtonElement>("#task-retouche-submit");
  if (submit !== null) {
    submit.disabled = true;
    submit.textContent = "Envoi en cours…";
  }
  setRetoucheError(root, "");
  try {
    await resolveReview(ctx.client, workId, "changes_requested");
    closeDsDialog(root, "task-retouche-dialog");
    dsNotify("Retouche demandée.", "success");
    // L'API ne porte aucun champ de motif (écart) : le motif est rappelé
    // dans l'avis affiché, le serveur ne reçoit que le statut.
    await importSessionsWork(root, ctx, taskId, `Modifications demandées. Motif : ${reason}`, "info");
  } catch (error) {
    if (submit !== null) {
      submit.disabled = false;
      submit.textContent = "Envoyer la demande";
    }
    setRetoucheError(root, describeError(error));
  }
}

async function doClaim(root: HTMLElement, ctx: TaskDetailContext, taskId: string): Promise<void> {
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-claim], #task-head-take")) {
    button.disabled = true;
  }
  try {
    await claimTask(ctx.client, taskId);
    dsNotify("Tâche prise — statut passé à « En cours ».", "success");
    await importSessionsWork(root, ctx, taskId);
  } catch (error) {
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-claim], #task-head-take")) {
      button.disabled = false;
    }
    if (error instanceof ApiError && error.errorCode === "already_claimed") {
      setMsg(root, "Cette tâche est déjà prise par un autre appareil.", describeError(error));
    } else {
      setMsg(root, "Prise en charge impossible.", describeError(error));
    }
  }
}

async function doRelease(root: HTMLElement, ctx: TaskDetailContext, task: Task): Promise<void> {
  if (!(await confirmDs(releaseTaskConfirmText(task)))) return;
  const taskId = task.id;
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-release]")) {
    button.disabled = true;
  }
  try {
    await releaseTask(ctx.client, taskId, task.version);
    const data = await readComplements(root, ctx, taskId);
    paint(root, ctx, {
      ...data,
      notice: "Tâche libérée. Le statut reste inchangé (règle du serveur) — modifiez-le explicitement si besoin.",
      noticeTone: "info",
      authed: ctx.authed,
    });
  } catch (error) {
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-release]")) {
      button.disabled = false;
    }
    if (error instanceof ApiError && error.errorCode === "version_conflict") {
      // La tâche a changé depuis la lecture (reprise, autre libération…) :
      // on relit et on laisse l'utilisateur redécider, jamais de retry aveugle.
      try {
        const data = await readComplements(root, ctx, taskId);
        paint(root, ctx, {
          ...data,
          notice: `Cette tâche a changé ailleurs (version ${data.task.version}) : rien n'a été libéré. Vérifiez son état puis relancez la libération si besoin.`,
          authed: ctx.authed,
        });
      } catch {
        // readComplements a déjà signalé l'échec du rechargement.
      }
      return;
    }
    setMsg(root, "Libération impossible.", describeError(error));
  }
}

async function doAbandon(root: HTMLElement, ctx: TaskDetailContext, task: Task): Promise<void> {
  const reason = (root.querySelector<HTMLTextAreaElement>("#task-abandon-reason")?.value ?? "").trim();
  if (reason === "") {
    setAbandonError(root, "Le motif est obligatoire.");
    root.querySelector<HTMLElement>("#task-abandon-reason")?.focus();
    return;
  }
  const submit = root.querySelector<HTMLButtonElement>("#task-abandon-submit");
  if (submit !== null) {
    submit.disabled = true;
    submit.textContent = "Abandon en cours…";
  }
  setAbandonError(root, "");
  try {
    await patchTask(ctx.client, task.id, { status: "abandoned" }, task.version);
    closeDsDialog(root, "task-abandon-dialog");
    dsNotify("Tâche abandonnée.", "success");
    const data = await readComplements(root, ctx, task.id);
    paint(root, ctx, { ...data, notice: abandonSuccessNotice(reason), noticeTone: "info", authed: ctx.authed });
  } catch (error) {
    if (error instanceof ApiError && (error.errorCode === "invalid_transition" || error.errorCode === "version_conflict")) {
      // La tâche a changé ailleurs (terminée, ou version périmée) : on relit
      // la vérité serveur, jamais de retry aveugle.
      closeDsDialog(root, "task-abandon-dialog");
      try {
        const data = await readComplements(root, ctx, task.id);
        paint(root, ctx, {
          ...data,
          notice: error.errorCode === "invalid_transition" ? taskAbandonRefusedNotice() : taskConflictNotice(data.task.version),
          authed: ctx.authed,
        });
      } catch {
        // readComplements a déjà signalé l'échec du rechargement.
      }
      return;
    }
    if (submit !== null) {
      submit.disabled = false;
      submit.textContent = "Abandonner";
    }
    setAbandonError(root, describeError(error));
  }
}

async function loadLaunchData(
  client: StudioClient,
  task: Task,
  sessions: SessionRow[] | null,
): Promise<LaunchPanelData | null> {
  const [machines, agents, launches] = await Promise.allSettled([
    getEligibleMachines(client, task.id),
    listLibraryResources(client, { kind: "agent_definition", limit: 100 }),
    listTaskLaunches(client, task.project_id),
  ]);
  const machineList =
    machines.status === "fulfilled" && Array.isArray(machines.value.machines) ? machines.value.machines : null;
  if (machineList === null) return null;
  const agentOptions: AgentOption[] =
    agents.status === "fulfilled" && Array.isArray(agents.value)
      ? agents.value
          .filter((resource) => typeof resource.stable_key === "string")
          .map((resource) => ({ stable_key: resource.stable_key }))
      : [];
  const rawLaunches = launches.status === "fulfilled" && Array.isArray(launches.value) ? launches.value : [];
  const forTask = rawLaunches.filter((launch) => launch.task_id === task.id);
  const latest = forTask.length === 0 ? null : (forTask[forTask.length - 1] ?? null);
  return {
    machines: machineList,
    agents: agentOptions,
    latest,
    sessions,
    ...(await readProvenance(client, task.project_id, latest?.id ?? null)),
  };
}

/**
 * Snapshot figé du lancement (DEC-0199) et usage rattaché à ce run. Un `404`
 * — la machine n'a rien enregistré — vaut « aucun snapshot » : c'est un fait,
 * pas une erreur de lecture, et la provenance affiche alors l'absence.
 */
async function readProvenance(
  client: StudioClient,
  projectId: string,
  launchId: string | null,
): Promise<{
  snapshot: ExecutionSnapshot | null;
  usage: UsageSummary | null;
  replay: TaskLaunchReplayPreview | null;
}> {
  if (launchId === null) return { snapshot: null, usage: null, replay: null };
  const [snapshot, usage, replay] = await Promise.all([
    getTaskLaunchSnapshot(client, launchId).catch(() => null),
    fetchUsageSummary(client, { projectId, taskLaunchId: launchId }).catch(() => null),
    getTaskLaunchReplayPreview(client, launchId).catch(() => null),
  ]);
  return { snapshot, usage, replay };
}

async function readComplements(
  root: HTMLElement,
  ctx: TaskDetailContext,
  taskId: string,
): Promise<Omit<TaskDetailData, "notice" | "authed">> {
  let fresh: Task;
  try {
    fresh = await getTask(ctx.client, taskId);
  } catch (error) {
    setMsg(root, "Rechargement impossible.", describeError(error));
    throw error;
  }
  let sessions: SessionRow[] | null = null;
  let worklogs: WorkRow[] | null = null;
  let taskClaims: number | null = null;
  const coordinationRequest = fetchTaskCoordination(ctx.client, fresh.id).catch(() => null);
  const usageRequest = ctx.authed ? loadTaskUsage(ctx.client, fresh) : Promise.resolve(undefined);
  try {
    const [fetchedSessions, fetchedWork, fetchedClaims] = await Promise.all([
      fetchJson<SessionRow[]>(ctx.client, "/api/v1/sessions", { task_id: fresh.id }),
      fetchJson<WorkRow[]>(ctx.client, "/api/v1/ai-work", { task_id: fresh.id }),
      fetchJson<{ id: string; task_id?: string | null }[]>(ctx.client, "/api/v1/claims", { project_id: fresh.project_id }),
    ]);
    sessions = fetchedSessions;
    worklogs = fetchedWork;
    taskClaims = fetchedClaims.filter((claim) => claim.task_id === fresh.id).length;
  } catch {
    // Best-effort : sections « indisponible », compteur omis, page intacte.
  }
  const coordination = await coordinationRequest;
  const usage = await usageRequest;
  const launch = ctx.authed ? await loadLaunchData(ctx.client, fresh, sessions) : null;
  return { task: fresh, sessions, worklogs, taskClaims, coordination, launch, usage };
}

async function importSessionsWork(
  root: HTMLElement,
  ctx: TaskDetailContext,
  taskId: string,
  notice = "",
  noticeTone: "danger" | "info" = "danger",
): Promise<void> {
  try {
    const data = await readComplements(root, ctx, taskId);
    paint(root, ctx, { ...data, notice, noticeTone, authed: ctx.authed });
  } catch {
    // readComplements a déjà signalé l'échec ; la page reste telle quelle.
  }
}
