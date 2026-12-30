import {
  clearDsFieldErrors,
  dsBadge,
  dsEmptyState,
  dsField,
  dsNotify,
  dsProgress,
  dsSectionHeader,
  dsSkeleton,
  showDsFieldError,
} from "../ds/ds";
import {
  findRoadmapCurrentStep,
  getRoadmapFocus,
  isRoadmapPhaseDone,
  parseRoadmapDocument,
  RoadmapDocumentError,
  roadmapToDocument,
  serializeRoadmapDocument,
} from "../roadmapFormat";
import type {
  Roadmap,
  RoadmapDataSource,
  RoadmapDiff,
  RoadmapDiffChange,
  RoadmapDocument,
  RoadmapDocumentTask,
  RoadmapLifecycleTransition,
  RoadmapLinkedTask,
  RoadmapListItem,
  RoadmapMember,
  RoadmapPendingProposal,
  RoadmapPhase,
  RoadmapReviewDecision,
  RoadmapStatus,
  RoadmapStep,
} from "../roadmapTypes";
import { agentRef } from "../actorNames";
import { ApiError, type StudioClient } from "../api";
import { esc, fmtTime, userError } from "../ui";
import { plural, sfx } from "../format";
import { FALLBACK_LABEL, UI_LABEL } from "../language";
import { renderAdmissionPanelInto } from "./admissionPanel";
import { pendingAdmissionBody } from "../admissionApi";
import { confirmDs } from "../ds/confirm";
import { BRIEF_FIELDS, filledBrief, readTaskBrief, taskBriefError, taskBriefFieldsHtml, taskBriefHtml } from "../taskBrief";
import { listTasks } from "../tasksApi";
import { taskStatusLabel, taskStatusTone } from "../taskStatus";
import { loadUiMode } from "../uiMode";

/** Donnée technique (clé, identifiant) : masquée en mode Simple par la CSS. */
function expertOnly(value: string): string {
  return `<span class="roadmap-expert-only mono">${esc(value)}</span>`;
}

/** Chemin technique d'une erreur : rendu uniquement en mode Expert. */
function technicalSuffix(path: string): string {
  return loadUiMode() === "expert" ? ` <span class="roadmap-tech-path mono">${esc(path)}</span>` : "";
}

/** Erreur de plan lisible : phrase française, chemin technique réservé à l'Expert. */
function roadmapErrorNotice(title: string, error: unknown): string {
  if (error instanceof RoadmapDocumentError) {
    return `<div class="ds-notice ds-notice--danger" role="alert"><strong>${esc(title)}</strong> ${esc(error.userMessage)}${technicalSuffix(error.path)}</div>`;
  }
  return `<div class="ds-notice ds-notice--danger" role="alert"><strong>${esc(title)}</strong> ${esc(userError(error))}</div>`;
}


export type RoadmapMode = "plan" | "execution";

/** One `beforeprint` hook per mounted root, so repaints never stack listeners. */
const printHooks = new WeakMap<HTMLElement, () => void>();

export interface RoadmapViewContext {
  dataSource: RoadmapDataSource;
  projectId: string;
  projectName: string;
  /** Roadmap to open (e.g. a proposed one reached from Décisions); omitted = the active one. */
  roadmapId?: string;
  /** Show lifecycle actions (admin/developer identity from `/auth/me`); omitted = demo sources only. */
  canManageLifecycle?: boolean;
  /** Droit d'écrire (créer, importer, modifier, cocher) ; par défaut celui du cycle de vie. */
  canWrite?: boolean;
  /** Studio members the plan can be attributed to; empty or omitted = no attribution field. */
  members?: RoadmapMember[];
  /** Signed-in user: their plans are listed first. */
  currentUserId?: string;
  /** Canonical API client; set it to offer the admission panel on an active roadmap in execution mode. */
  client?: StudioClient;
}

const STATUS_LABELS: Record<RoadmapStatus, string> = {
  draft: UI_LABEL.draft,
  proposed: "À examiner",
  active: "Active",
  completed: UI_LABEL.done,
  archived: "Archivée",
};

const STEP_LABELS: Record<string, string> = {
  not_started: "À venir",
  in_progress: UI_LABEL.inProgress,
  blocked: "Bloquée",
  done: UI_LABEL.done,
  skipped: "Ignorée",
};

function statusTone(status: RoadmapStatus): "neutral" | "info" | "warning" | "success" {
  if (status === "active") return "info";
  if (status === "completed") return "success";
  if (status === "proposed") return "warning";
  return "neutral";
}

function stepTone(state: string): "neutral" | "info" | "warning" | "success" {
  if (state === "done") return "success";
  if (state === "in_progress") return "info";
  if (state === "blocked") return "warning";
  return "neutral";
}

function percent(ratio: number | undefined): number {
  return Math.round(Math.max(0, Math.min(1, ratio ?? 0)) * 100);
}

function allSteps(roadmap: Roadmap): RoadmapStep[] {
  return (roadmap.phases ?? []).flatMap((phase) => phase.steps ?? []);
}

function phaseProgress(phase: RoadmapPhase): number {
  if (phase.progress?.ratio !== undefined) return percent(phase.progress.ratio);
  const steps = phase.steps ?? [];
  const counted = steps.filter((step) => step.state !== "skipped");
  if (counted.length === 0) return 0;
  return Math.round((counted.filter((step) => step.state === "done").length / counted.length) * 100);
}

/** `pending` : plan pas encore validé, donc ni état ni « Peut démarrer ». */
function stepButtonHtml(step: RoadmapStep, selected: boolean, pending = false): string {
  const state = step.state ?? "not_started";
  const current = selected ? ` aria-current="true"` : "";
  // « Peut démarrer » remplace « À venir » : une étape ne porte qu'un des deux.
  const available = step.available === true ? `<span class="roadmap-available">Peut démarrer</span>` : "";
  const badge = available !== "" && state === "not_started" ? "" : dsBadge(STEP_LABELS[state] ?? state, stepTone(state));
  return `<button class="roadmap-step${selected ? " is-selected" : ""}" type="button" data-step-key="${esc(step.key)}"${current}>` +
    `<span class="roadmap-step-main"><strong>${esc(step.title)}</strong><span class="roadmap-step-key roadmap-expert-only">${esc(step.key)}</span></span>` +
    (pending ? "" : `<span class="roadmap-step-state">${available}${badge}</span>`) + `</button>`;
}

function roadmapPhaseHtml(phase: RoadmapPhase, index: number, selectedKey: string | null, pending: boolean): string {
  const progress = phaseProgress(phase);
  const steps = phase.steps ?? [];
  return `<section class="roadmap-phase"><div class="roadmap-phase-marker" aria-hidden="true">${index + 1}</div>` +
    `<div class="roadmap-phase-body"><header><div><p class="roadmap-eyebrow">Phase ${index + 1}</p><h3>${esc(phase.title)}</h3>${phase.objective ? `<p>${esc(phase.objective)}</p>` : ""}</div>` +
    (pending ? "" : `<div class="roadmap-phase-progress">${dsProgress(progress, 100, `${progress} %`)}</div>`) + `</header>` +
    (steps.length === 0
      ? `<p class="ds-list-sub">Aucune étape dans cette phase.</p>`
      : `<div class="roadmap-step-list">${steps.map((step) => stepButtonHtml(step, step.key === selectedKey, pending)).join("")}</div>`) +
    `</div></section>`;
}

export function roadmapDonePhasesHtml(roadmap: Roadmap, selectedKey: string | null): string {
  const phases = roadmap.phases ?? [];
  const done = phases
    .map((phase, index) => ({ phase, index }))
    .filter(({ phase }) => isRoadmapPhaseDone(phase));
  if (done.length === 0) return "";
  const contents = done.map(({ phase, index }) => {
    const steps = phase.steps ?? [];
    return `<details class="roadmap-done-phase" data-done-phase="${esc(phase.key)}"><summary>` +
      `<span class="roadmap-done-ok" aria-hidden="true">✓</span><span><span class="roadmap-eyebrow">Phase ${index + 1} · Terminée</span>` +
      `<strong>${esc(phase.title)}</strong><span class="ds-list-sub">${steps.length} étape${sfx(steps.length)} · ${phaseProgress(phase)} %</span></span></summary>` +
      `<div class="roadmap-done-content">${phase.objective ? `<p>${esc(phase.objective)}</p>` : ""}` +
      `<div class="roadmap-step-list">${steps.map((step) => stepButtonHtml(step, step.key === selectedKey)).join("")}</div></div></details>`;
  }).join("");
  return `<section class="roadmap-done-phases" aria-label="Phases terminées"><h3>${done.length} phase${sfx(done.length)} terminée${sfx(done.length)}</h3>${contents}</section>`;
}

export function roadmapPlanHtml(roadmap: Roadmap, selectedKey: string | null): string {
  const phases = roadmap.phases ?? [];
  if (phases.length === 0) {
    return dsEmptyState("Le plan est vide", "Ajoutez une phase lorsque vous souhaitez structurer ce projet.");
  }
  const open = phases
    .map((phase, index) => ({ phase, index }))
    .filter(({ phase }) => !isRoadmapPhaseDone(phase));
  const visible = open.map(({ phase, index }) => roadmapPhaseHtml(phase, index, selectedKey, roadmap.status === "proposed")).join("");
  const collapsed = roadmapDonePhasesHtml(roadmap, selectedKey);
  return `<div class="roadmap-timeline" aria-label="Plan par phases" data-major>${visible}${collapsed}</div>`;
}

/** Compact phase strip: progress, position and one marker per phase (wireframe "bandeau des phases"). */
export function roadmapPhaseStripHtml(roadmap: Roadmap): string {
  const phases = roadmap.phases ?? [];
  if (phases.length === 0) return "";
  const focus = getRoadmapFocus(roadmap);
  const doneCount = focus.donePhaseKeys.length;
  const position = focus.currentPhaseIndex >= 0 ? focus.currentPhaseIndex + 1 : 0;
  const track = phases
    .map((phase, index) => {
      const tone = isRoadmapPhaseDone(phase) ? "done" : index === focus.currentPhaseIndex ? "cur" : "";
      const label = `${phase.title} : ${phaseProgress(phase)} %${tone === "cur" ? " (phase en cours)" : ""}`;
      return `<span class="roadmap-strip-phase${tone === "" ? "" : ` ${tone}`}"${tone === "cur" ? ` aria-current="step"` : ""}><progress value="${phaseProgress(phase)}" max="100" aria-label="${esc(label)}"></progress><span>${esc(phase.title)}</span></span>`;
    })
    .join("");
  return `<section class="roadmap-phase-strip" data-major aria-label="Progression des phases">` +
    `<div class="roadmap-strip-top"><span><strong>${percent(roadmap.progress?.ratio)} %</strong>` +
    `<span class="ds-list-sub"> ${plural(roadmap.progress?.done ?? 0, "étape", "étapes")} sur ${roadmap.progress?.total ?? allSteps(roadmap).length}</span></span>` +
    (position > 0 ? `<span class="ds-list-sub">Phase ${position} sur ${phases.length}</span>` : `<span class="ds-list-sub">${doneCount} terminée${sfx(doneCount)}</span>`) +
    `</div><div class="roadmap-strip-track">${track}</div></section>`;
}

function executionList(title: string, steps: RoadmapStep[], empty: string, selectedKey: string | null): string {
  const body = steps.length === 0
    ? `<p class="ds-list-sub">${esc(empty)}</p>`
    : `<div class="roadmap-execution-list">${steps.map((step) => stepButtonHtml(step, step.key === selectedKey)).join("")}</div>`;
  return `<section class="roadmap-execution-section" data-major>${dsSectionHeader(`${title} (${steps.length})`)}${body}</section>`;
}

/** Carte « Étape actuelle » (maquette P1) : titre, position, critères, tâches et actions. */
export function roadmapCurrentStepHtml(roadmap: Roadmap, selectedKey: string | null, criteriaInteractive = false, canLaunch = false): string {
  const current = findRoadmapCurrentStep(roadmap);
  if (current === null) {
    return executionList("Étape actuelle", [], "Aucune étape en cours.", selectedKey);
  }
  const phases = roadmap.phases ?? [];
  const phaseIndex = phases.findIndex((phase) => (phase.steps ?? []).some((step) => step.key === current.key));
  const criteria = current.acceptance_criteria ?? [];
  const checkedCount = new Set((current.criteria_checked ?? []).filter((index) => index >= 0 && index < criteria.length)).size;
  const criteriaLabel = `${checkedCount} critère${sfx(checkedCount)} sur ${criteria.length}`;
  const criteriaRatio = criteria.length === 0 ? 0 : Math.round((checkedCount / criteria.length) * 100);
  const hasTasks = (current.tasks?.length ?? 0) + (current.linked_tasks?.length ?? 0) > 0;
  return `<section class="roadmap-execution-section roadmap-current" data-major data-current-step="${esc(current.key)}" tabindex="-1" aria-labelledby="roadmap-current-title">` +
    `<h3 class="roadmap-current-title" id="roadmap-current-title">Étape actuelle : ${esc(current.title)}</h3>` +
    (phaseIndex < 0 ? "" : `<p class="ds-list-sub">Phase ${phaseIndex + 1} sur ${phases.length} · ${esc(phases[phaseIndex]?.title ?? "")}</p>`) +
    `<div class="roadmap-current-criteria">${criteriaHtml(current, criteriaInteractive)}` +
    (criteria.length === 0 ? "" : dsProgress(checkedCount, criteria.length, `${criteriaLabel} · ${criteriaRatio} %`)) +
    `</div>${hasTasks ? taskListHtml(current, roadmap.status) : ""}` +
    `<div class="roadmap-actions roadmap-no-print">` +
    (canLaunch ? `<button class="ds-btn ds-btn--primary" type="button" data-launch-ready aria-expanded="false">Lancer les tâches prêtes</button>` : "") +
    `<button class="ds-btn" type="button" data-view-step="${esc(current.key)}">Voir l'étape</button></div></section>`;
}

export function roadmapExecutionHtml(roadmap: Roadmap, selectedKey: string | null, criteriaInteractive = false, canLaunch = false): string {
  const steps = allSteps(roadmap);
  if (steps.length === 0) {
    return dsEmptyState("Le plan est vide", "Ajoutez une phase lorsque vous souhaitez structurer ce projet.");
  }
  const current = findRoadmapCurrentStep(roadmap);
  const currentKeys = new Set(current === null ? [] : [current.key]);
  const fallbackCurrent = current === null
    ? steps.filter((step) => step.key === roadmap.current_step_key || step.state === "in_progress").slice(0, 1)
    : [];
  const upcoming = steps.filter((step) => !currentKeys.has(step.key) && !fallbackCurrent.includes(step)
    && (step.available === true || step.state === "blocked" || (step.waiting_on?.length ?? 0) > 0));
  return `<div class="roadmap-execution">` +
    roadmapPhaseStripHtml(roadmap) +
    (current === null
      ? executionList("Étape actuelle", fallbackCurrent, "Aucune étape en cours.", selectedKey)
      : roadmapCurrentStepHtml(roadmap, selectedKey, criteriaInteractive, canLaunch)) +
    executionList("À suivre", upcoming, "Rien d'autre n'est prévu pour le moment.", selectedKey) +
    roadmapDonePhasesHtml(roadmap, selectedKey) +
    `</div>`;
}

/** Titres d'étapes indexés par clé, pour parler humain dans les dépendances. */
function stepTitles(roadmap: Roadmap): Map<string, string> {
  return new Map(allSteps(roadmap).map((step) => [step.key, step.title]));
}

function linkedTaskHtml(step: RoadmapStep, link: RoadmapLinkedTask, plannedTitle: string | undefined): string {
  const status = link.status;
  const badge = status === undefined
    ? ""
    : status === "created" && step.available === true
      ? dsBadge("Peut démarrer", "success")
      : dsBadge(taskStatusLabel(status), taskStatusTone(status));
  return `<li><span class="roadmap-task-line"><a href="#/taches/${esc(link.task_id)}"><strong>${esc(link.title ?? plannedTitle ?? "Tâche liée")}</strong></a>${badge}` +
    `${link.hydration_key ? dsBadge("plan", "info") : ""}</span>` +
    `<span class="roadmap-expert-only mono">${esc(link.task_id)} · ${esc(link.hydration_key || "liée à la main")}</span></li>`;
}

/** Une ligne par tâche : la tâche créée remplace sa version « prévue ». */
function taskListHtml(step: RoadmapStep, roadmapStatus: RoadmapStatus): string {
  const planned = step.tasks ?? [];
  const linked = step.linked_tasks ?? [];
  if (planned.length === 0 && linked.length === 0) return `<p class="ds-list-sub">Aucune tâche liée.</p>`;
  const pendingNote = roadmapStatus === "draft" || roadmapStatus === "proposed" ? "Sera créée à l'activation" : "Pas encore créée";
  const byKey = new Map(linked.filter((link) => link.hydration_key).map((link) => [link.hydration_key, link]));
  const matched = new Set<RoadmapLinkedTask>();
  const rows = planned.map((task) => {
    const link = byKey.get(task.hydration_key);
    if (link !== undefined) {
      matched.add(link);
      return linkedTaskHtml(step, link, task.title);
    }
    return `<li><span class="roadmap-task-line"><strong>${esc(task.title)}</strong>${dsBadge("Prévue", "neutral")}</span>${task.description ? `<span>${esc(task.description)}</span>` : ""}${taskBriefHtml(task)}<span class="ds-list-sub">${pendingNote}</span></li>`;
  });
  rows.push(...linked.filter((link) => !matched.has(link)).map((link) => linkedTaskHtml(step, link, undefined)));
  return `<ul class="roadmap-detail-list">${rows.join("")}</ul>`;
}

/** Copie d'affichage du plan dont les liens portent titre et statut des tâches. */
function withLiveTasks(roadmap: Roadmap, tasks: ReadonlyMap<string, { title: string; status: string }>): Roadmap {
  if (tasks.size === 0) return roadmap;
  return {
    ...roadmap,
    phases: (roadmap.phases ?? []).map((phase) => ({
      ...phase,
      steps: (phase.steps ?? []).map((step) => ({
        ...step,
        linked_tasks: (step.linked_tasks ?? []).map((link) => {
          const task = tasks.get(link.task_id);
          return task === undefined ? link : { ...link, title: task.title, status: task.status };
        }),
      })),
    })),
  };
}

function stepPhaseTitle(roadmap: Roadmap, stepKey: string): string | null {
  for (const phase of roadmap.phases ?? []) {
    if ((phase.steps ?? []).some((step) => step.key === stepKey)) return phase.title;
  }
  return null;
}

function criteriaHtml(step: RoadmapStep, interactive = false): string {
  const criteria = step.acceptance_criteria ?? [];
  if (criteria.length === 0) return `<p class="ds-list-sub">Aucun critère défini.</p>`;
  const checked = new Set(step.criteria_checked ?? []);
  if (interactive) {
    return `<ul class="roadmap-criteria roadmap-criteria--checkable" data-criteria-step="${esc(step.key)}">${criteria
      .map((criterion, index) => `<li class="${checked.has(index) ? "is-checked" : ""}"><label class="roadmap-criterion"><input type="checkbox" data-criterion-index="${index}"${checked.has(index) ? " checked" : ""} /><span>${esc(criterion)}</span></label></li>`)
      .join("")}</ul>`;
  }
  return `<ul class="roadmap-criteria">${criteria.map((criterion, index) => `<li class="${checked.has(index) ? "is-checked" : ""}"><span aria-hidden="true">${checked.has(index) ? "✓" : "○"}</span><span>${esc(criterion)}</span></li>`).join("")}</ul>`;
}

export function roadmapStepDetailHtml(step: RoadmapStep | null, roadmap: Roadmap, criteriaInteractive = false): string {
  if (step === null) {
    return `<aside class="roadmap-detail">${dsEmptyState("Choisissez une étape", "Son objectif, ses tâches et ses dépendances apparaîtront ici.")}</aside>`;
  }
  const state = step.state ?? "not_started";
  const dependencies = step.depends_on ?? [];
  const waiting = step.waiting_on ?? [];
  const titles = stepTitles(roadmap);
  const phaseTitle = stepPhaseTitle(roadmap, step.key);
  const humanList = (keys: string[]): string => keys.map((key) => esc(titles.get(key) ?? key)).join(", ");
  const completedTasks = step.task_progress?.completed ?? 0;
  const totalTasks = step.task_progress?.total ?? (step.linked_tasks?.length ?? 0);
  return `<aside class="roadmap-detail" tabindex="-1" aria-label="Détail de l'étape ${esc(step.title)}">` +
    `<header><div><p class="roadmap-eyebrow">${phaseTitle === null ? "Étape du plan" : esc(phaseTitle)}</p><h2>${esc(step.title)}</h2>` +
    `<p class="roadmap-expert-only mono">${esc(step.key)} · état dérivé : ${esc(state)}</p></div>${roadmap.status === "proposed" ? "" : dsBadge(STEP_LABELS[state] ?? state, stepTone(state))}<button class="ds-btn ds-btn--sm roadmap-no-print" type="button" data-close-detail>Fermer</button></header>` +
    `<section><h3>Objectif</h3><p>${esc(step.objective?.trim() || "Objectif non renseigné.")}</p>${step.context ? `<p class="roadmap-context">${esc(step.context)}</p>` : ""}</section>` +
    `<section><h3>Tâches</h3>${taskListHtml(step, roadmap.status)}${totalTasks > 0 ? dsProgress(completedTasks, totalTasks, `${completedTasks} sur ${totalTasks} terminée${sfx(completedTasks)}`) : ""}</section>` +
    `<section><h3>Critères d'acceptation</h3>${criteriaHtml(step, criteriaInteractive)}</section>` +
    `<section><h3>Dépendances</h3>${dependencies.length === 0 ? `<p class="ds-list-sub">Aucune dépendance.</p>` : `<p>${humanList(dependencies)}</p>`}` +
    (waiting.length > 0 ? `<div class="ds-notice ds-notice--warning" role="status"><strong>En attente de :</strong> ${humanList(waiting)}</div>` : "") + `</section>` +
    `<details class="roadmap-technical ds-tech roadmap-expert-only"><summary>Informations techniques</summary><dl>` +
    `<div><dt>Clé</dt><dd><code class="mono">${esc(step.key)}</code></dd></div>` +
    `<div><dt>État dérivé</dt><dd>${esc(state)}</dd></div>` +
    `<div><dt>Disponible</dt><dd>${step.available === true ? "oui" : "non"}</dd></div>` +
    `<div><dt>Plan</dt><dd><code class="mono">${esc(roadmap.id)}</code></dd></div>` +
    `</dl></details></aside>`;
}

const LIFECYCLE_ACTIONS: Record<RoadmapStatus, RoadmapLifecycleTransition[]> = {
  draft: ["activate", "archive"],
  proposed: [],
  active: ["complete", "archive"],
  completed: ["reopen", "archive"],
  archived: [],
};

const LIFECYCLE_LABELS: Record<RoadmapLifecycleTransition, string> = {
  activate: "Activer ce plan",
  complete: "Clôturer ce plan",
  reopen: "Rouvrir ce plan",
  archive: "Archiver ce plan (définitif)",
};

const LIFECYCLE_CONFIRM: Record<RoadmapLifecycleTransition, string> = {
  activate: "Activer ce plan ? Il devient un plan suivi du projet.",
  complete: "Clôturer ce plan ? Il passe en lecture seule.",
  reopen: "Rouvrir ce plan ? Il redevient actif. Expliquez pourquoi.",
  archive: "Archiver ce plan ? L'archivage est définitif. Les tâches créées restent dans Tâches.",
};

/** Lifecycle controls state; `allowed` is false for roles that cannot transition a roadmap. */
export interface RoadmapLifecycleView {
  allowed: boolean;
  /** Rôle sans droit d'écriture : ni édition, ni création, ni import. */
  readOnly?: boolean;
  pending?: RoadmapLifecycleTransition | null;
  errorHtml?: string | null;
}

/** An `active` roadmap whose steps are all done or skipped but that was never completed. */
export function roadmapFullyDone(roadmap: Roadmap): boolean {
  const progress = roadmap.progress;
  return roadmap.status === "active" && progress !== undefined && progress.total > 0 && progress.done + progress.skipped >= progress.total;
}

function lifecycleButtonsHtml(roadmap: Roadmap, lifecycle: RoadmapLifecycleView): string {
  return lifecycleActions(roadmap, lifecycle)
    .map((transition) => `<button class="ds-btn${transition === "archive" ? " ds-btn--danger" : ""}" type="button" data-lifecycle="${transition}">${LIFECYCLE_LABELS[transition]}</button>`)
    .join("");
}

/** Un rédacteur sans droit de validation peut seulement archiver un brouillon (`_WRITER_TRANSITIONS`). */
function lifecycleActions(roadmap: Roadmap, lifecycle: RoadmapLifecycleView): RoadmapLifecycleTransition[] {
  if (lifecycle.allowed) return LIFECYCLE_ACTIONS[roadmap.status];
  return lifecycle.readOnly === false && roadmap.status === "draft" ? ["archive"] : [];
}

export function roadmapLifecycleHtml(roadmap: Roadmap, lifecycle: RoadmapLifecycleView): string {
  const wanted = lifecycle.pending ?? null;
  const pending = wanted !== null && lifecycleActions(roadmap, lifecycle).includes(wanted) ? wanted : null;
  const hint = roadmapFullyDone(roadmap) && pending === null
    ? `<div class="ds-notice ds-notice--success roadmap-complete-hint" role="status"><div><strong>Toutes les étapes sont terminées.</strong> Clôturez ce plan pour le marquer terminé.</div>` +
      (lifecycle.allowed ? `<button class="ds-btn ds-btn--primary" type="button" data-lifecycle="complete">Clôturer le plan</button>` : "") + `</div>`
    : "";
  if (pending === null) return hint;
  const comment = pending === "reopen"
    ? dsField("lifecycle-comment", "Motif de réouverture", `<textarea id="FIELD" data-lifecycle-comment maxlength="2000" placeholder="Obligatoire pour rouvrir."></textarea>`)
    : "";
  return `<section class="roadmap-lifecycle-confirm roadmap-no-print" aria-labelledby="roadmap-lifecycle-title">` +
    `<p id="roadmap-lifecycle-title"><strong>${esc(LIFECYCLE_CONFIRM[pending])}</strong></p>${comment}` +
    `<div data-lifecycle-error>${lifecycle.errorHtml ?? ""}</div>` +
    `<div class="roadmap-actions"><button class="ds-btn" type="button" data-lifecycle-cancel>Annuler</button>` +
    `<button class="ds-btn ${pending === "archive" ? "ds-btn--danger" : "ds-btn--primary"}" type="button" data-lifecycle-confirm="${pending}">Confirmer : ${LIFECYCLE_LABELS[pending]}</button></div></section>`;
}

/** Tâches prévues, lisibles avant validation : rien n'existe encore côté Tâches. */
function plannedTasksHtml(roadmap: Roadmap): string {
  const entries: Array<{ task: RoadmapDocumentTask; group: string }> = [];
  (roadmap.phases ?? []).forEach((phase, phaseIndex) => {
    (phase.steps ?? []).forEach((step) => {
      for (const task of step.tasks ?? []) {
        entries.push({ task, group: `Phase ${phaseIndex + 1} · ${phase.title} · ${step.title}` });
      }
    });
  });
  if (entries.length === 0) return "";
  return `<details class="roadmap-planned" open><summary><strong>${plural(entries.length, "tâche prévue", "tâches prévues")}</strong> · pas encore créée${sfx(entries.length)}</summary>` +
    `<ul class="roadmap-detail-list">${entries.map((entry) => `<li><strong>${esc(entry.task.title)}</strong>` +
      (entry.task.description === null ? "" : `<span>${esc(entry.task.description)}</span>`) +
      taskBriefHtml(entry.task) +
      `<span class="ds-list-sub">${esc(entry.group)}</span></li>`).join("")}</ul></details>`;
}

const REVIEW_MOTIF_LABEL = "Motif (obligatoire pour demander des retouches ou rejeter)";

function reviewMotifHtml(dataAttribute: string): string {
  return dsField(
    "roadmap-review-motif",
    REVIEW_MOTIF_LABEL,
    `<textarea class="ds-textarea" id="FIELD" ${dataAttribute} maxlength="2000" placeholder="Écrivez votre motif…"></textarea>`,
  );
}

const READ_ONLY_REVIEW_NOTE = `<p class="ds-list-sub" role="note">Votre rôle ne permet pas de décider : un propriétaire ou un administrateur du studio valide cette proposition.</p>`;

function proposalHtml(roadmap: Roadmap, reviewErrorHtml: string | null = null, readOnly = false): string {
  if (roadmap.status !== "proposed") return "";
  const steps = allSteps(roadmap);
  const taskCount = steps.reduce((total, step) => total + (step.tasks?.length ?? 0), 0);
  const dependencyCount = steps.reduce((total, step) => total + (step.depends_on?.length ?? 0), 0);
  return `<section class="roadmap-proposal" aria-labelledby="roadmap-proposal-title">` +
    `<div><p class="roadmap-eyebrow">Proposition à examiner</p><h2 id="roadmap-proposal-title">${esc(roadmap.title)}</h2><p>${esc(roadmap.objective?.trim() || "Aucun objectif résumé.")}</p></div>` +
    `<dl class="roadmap-proposal-summary"><div><dt>Phases</dt><dd>${roadmap.phases?.length ?? 0}</dd></div><div><dt>Étapes</dt><dd>${steps.length}</dd></div><div><dt>Tâches prévues</dt><dd>${taskCount}</dd></div><div><dt>Dépendances</dt><dd>${dependencyCount}</dd></div></dl>` +
    plannedTasksHtml(roadmap) +
    `<div class="roadmap-proposal-change"><strong>Modifications proposées</strong><p>${taskCount > 0 ? `Créer ce plan, ses liens de dépendance et ${plural(taskCount, "tâche prévue", "tâches prévues")}, en une seule validation. Rejeter ne crée aucune tâche.` : "Créer ce plan et ses liens de dépendance. Aucune tâche n'est prévue."}</p></div>` +
    (readOnly ? READ_ONLY_REVIEW_NOTE : reviewMotifHtml("data-review-comment") +
    `<div data-review-error>${reviewErrorHtml ?? ""}</div>` +
    `<div class="roadmap-actions"><button class="ds-btn ds-btn--primary" type="button" data-review="approve">${taskCount > 0 ? "Valider et créer les tâches" : "Valider"}</button>` +
    `<button class="ds-btn" type="button" data-review="request_changes">Demander des retouches</button>` +
    `<button class="ds-btn ds-btn--danger" type="button" data-review="reject">Rejeter</button></div>`) + `</section>`;
}

/** Single grouped proposals block: one card per proposal, its revisions kept together. */
export function roadmapProposalsHtml(
  roadmap: Roadmap,
  proposal: RoadmapPendingProposal | null,
  reviewErrorHtml: string | null = null,
  readOnly = false,
): string {
  const cards: string[] = [];
  const creation = proposalHtml(roadmap, reviewErrorHtml, readOnly);
  if (creation !== "") cards.push(creation);
  if (proposal !== null) cards.push(revisionProposalHtml(proposal, roadmap, readOnly));
  if (cards.length === 0) return "";
  if (cards.length === 1) return `<div class="roadmap-proposals" data-major>${cards.join("")}</div>`;
  return `<div class="roadmap-proposals" data-major aria-label="Propositions regroupées"><p class="roadmap-eyebrow">Propositions (${cards.length}) — une carte par proposition</p>${cards.join("")}</div>`;
}
const DIFF_CHANGE_LABELS: Record<RoadmapDiffChange, string> = {
  added: "Ajouté",
  removed: "Retiré",
  changed: "Modifié",
};

const DIFF_SCOPE_LABELS: Record<string, string> = {
  roadmap: UI_LABEL.roadmap,
  phase: "Phase",
  step: "Étape",
  dependency: "Dépendance",
  task_plan: "Tâches prévues",
};

function diffTone(change: RoadmapDiffChange): "neutral" | "warning" | "success" {
  if (change === "added") return "success";
  if (change === "removed") return "warning";
  return "neutral";
}

function diffHtml(diff: RoadmapDiff): string {
  if (diff.entries.length === 0) {
    return `<p class="ds-list-sub">Aucune modification détectée par rapport à la version de base.</p>`;
  }
  return `<ul class="roadmap-diff">${diff.entries
    .map((entry) => {
      const key = entry.key !== null ? ` <code class="mono">${esc(entry.key)}</code>` : "";
      const fields = entry.fields.length > 0
        ? ` <span class="roadmap-diff-fields">${entry.fields.map(esc).join(", ")}</span>`
        : "";
      return `<li class="roadmap-diff-entry roadmap-diff-entry--${entry.change}">${dsBadge(DIFF_CHANGE_LABELS[entry.change], diffTone(entry.change))}` +
        `<span><strong>${esc(DIFF_SCOPE_LABELS[entry.scope] ?? entry.scope)}</strong>${key}${fields}</span></li>`;
    })
    .join("")}</ul>`;
}

function revisionProposalHtml(proposal: RoadmapPendingProposal, roadmap: Roadmap, readOnly = false): string {
  const { revision, diff } = proposal;
  const author = revision.provenance.actor_type === "agent"
    ? `Agent ${agentRef(revision.provenance.agent_id ?? revision.provenance.actor_id)}`
    : esc(FALLBACK_LABEL.user);
  const base = revision.base_revision_no ?? "—";
  return `<section class="roadmap-proposal-review" aria-labelledby="roadmap-proposal-review-title">` +
    `<div class="roadmap-proposal-review-head"><div><p class="roadmap-eyebrow">Proposition à examiner</p>` +
    `<h2 id="roadmap-proposal-review-title">${esc(revision.summary?.trim() || `Révision ${revision.revision_no}`)}</h2>` +
    `<p class="roadmap-proposal-meta">${author} · ${esc(fmtTime(revision.provenance.at))} · fondée sur la révision ${esc(base)}, révision en cours ${roadmap.revision_no}</p></div>` +
    dsBadge("En attente de validation", "warning") + `</div>` +
    `<div class="roadmap-proposal-change"><strong>Modifications proposées</strong>${diffHtml(diff)}</div>` +
    `<details class="roadmap-technical"><summary>Provenance</summary><dl>` +
    `<div><dt>Origine</dt><dd>${esc(revision.provenance.origin)}</dd></div>` +
    `<div><dt>Acteur</dt><dd>${esc(revision.provenance.actor_type)}</dd></div>` +
    `<div><dt>Agent</dt><dd><code class="mono">${esc(revision.provenance.agent_id ?? "—")}</code></dd></div>` +
    `<div><dt>Révision</dt><dd>${revision.revision_no}</dd></div>` +
    `</dl></details>` +
    (readOnly ? READ_ONLY_REVIEW_NOTE : dsField("proposal-comment", REVIEW_MOTIF_LABEL, `<textarea class="ds-textarea" id="FIELD" data-proposal-comment maxlength="2000" placeholder="Écrivez votre motif…"></textarea>`) +
    `<div data-proposal-error></div>` +
    `<div class="roadmap-actions"><button class="ds-btn ds-btn--primary" type="button" data-proposal-review="approve">Approuver</button>` +
    `<button class="ds-btn" type="button" data-proposal-review="request_changes">Demander des retouches</button>` +
    `<button class="ds-btn ds-btn--danger" type="button" data-proposal-review="reject">Rejeter</button></div>`) + `</section>`;
}

export function roadmapPrintHtml(roadmap: Roadmap): string {
  const roadmapProgress = percent(roadmap.progress?.ratio);
  const phases = roadmap.phases ?? [];
  const phaseSections = phases.map((phase, phaseIndex) => {
    const steps = phase.steps ?? [];
    const stepSections = steps.map((step, stepIndex) => {
      const state = step.state ?? "not_started";
      const plannedTasks = step.tasks ?? [];
      const linkedCount = step.linked_tasks?.length ?? 0;
      const tasks = plannedTasks.length === 0 && linkedCount === 0
        ? `<p>Aucune tâche liée.</p>`
        : `<ul>${plannedTasks.map((task) => `<li>${esc(task.title)}</li>`).join("")}${linkedCount > 0 ? `<li>${plural(linkedCount, "tâche")} liée${sfx(linkedCount)}</li>` : ""}</ul>`;
      const dependencies = (step.depends_on ?? []).length === 0 ? "Aucune" : (step.depends_on ?? []).map(esc).join(", ");
      const criteria = (step.acceptance_criteria ?? []).length === 0
        ? `<p>Aucun critère défini.</p>`
        : `<ul>${(step.acceptance_criteria ?? []).map((criterion) => `<li>${esc(criterion)}</li>`).join("")}</ul>`;
      return `<article class="roadmap-print-step"><header><h3>${phaseIndex + 1}.${stepIndex + 1} ${esc(step.title)}</h3><span>${esc(STEP_LABELS[state] ?? state)}</span></header>` +
        `<p><strong>Objectif :</strong> ${esc(step.objective?.trim() || UI_LABEL.notProvided)}</p>` +
        `<div><strong>Tâches</strong>${tasks}</div><p><strong>Dépendances :</strong> ${dependencies}</p>` +
        `<div><strong>Critères d'acceptation</strong>${criteria}</div></article>`;
    }).join("");
    return `<section class="roadmap-print-phase"><header><p>Phase ${phaseIndex + 1}</p><h2>${esc(phase.title)}</h2><p>${esc(phase.objective?.trim() || "Objectif non renseigné")}</p><p><strong>Progression :</strong> ${phaseProgress(phase)} %</p></header>${stepSections || `<p>Aucune étape.</p>`}</section>`;
  }).join("");
  return `<section class="roadmap-print-document" aria-label="Plan exportable"><header><p>Studi'OS · Plan</p><h1>${esc(roadmap.title)}</h1><p>${esc(roadmap.objective?.trim() || "Plan du projet")}</p>${roadmap.context ? `<p>${esc(roadmap.context)}</p>` : ""}` +
    `<dl><div><dt>Statut</dt><dd>${esc(STATUS_LABELS[roadmap.status])}</dd></div><div><dt>Progression</dt><dd>${roadmapProgress} %</dd></div><div><dt>Phases</dt><dd>${phases.length}</dd></div></dl></header>${phaseSections || `<p>Aucune phase.</p>`}</section>`;
}

export interface RoadmapPeople {
  members: RoadmapMember[];
  currentUserId?: string;
}

const NOBODY: RoadmapPeople = { members: [] };

/** The signed-in user's plans first, the others in their original order. */
function mineFirst(roadmaps: RoadmapListItem[], currentUserId: string | undefined): RoadmapListItem[] {
  if (currentUserId === undefined) return roadmaps;
  const rank = (item: RoadmapListItem): number => (item.assignee_user_id === currentUserId ? 0 : 1);
  return [...roadmaps].sort((a, b) => rank(a) - rank(b));
}

const ASSIGN_ERROR_TOAST_MS = 10_000;

function assignFailureMessage(error: unknown): string {
  if (error instanceof ApiError && error.errorCode === "reference_not_found") return "Cette personne n'a pas accès à ce projet.";
  return userError(error);
}

function planAssigneeLabel(item: RoadmapListItem, people: RoadmapPeople): string {
  if (item.assignee_user_id === null || item.assignee_user_id === undefined) return "Non attribué";
  if (item.assignee_user_id === people.currentUserId) return "Attribué à vous";
  return `Attribué à ${people.members.find((member) => member.id === item.assignee_user_id)?.name ?? "un autre membre"}`;
}

const planHref = (projectId: string, planId: string): string => `#/projets/${esc(projectId)}/plan/${esc(planId)}`;

/** Au-dessus d'un plan ouvert : retour à la liste et bande des plans actifs. */
export function roadmapSwitcherHtml(roadmap: Roadmap, roadmaps: RoadmapListItem[], people: RoadmapPeople = NOBODY): string {
  if (roadmaps.length === 0) return "";
  const links = mineFirst(roadmaps.filter((item) => item.status === "active"), people.currentUserId)
    .map((item) => {
      const selected = item.id === roadmap.id;
      const progress = item.progress ?? (selected ? roadmap.progress : undefined);
      const suffix = progress === undefined ? "" : ` · ${percent(progress.ratio)} %`;
      return `<a class="ds-btn roadmap-plan-link" href="${planHref(roadmap.project_id, item.id)}" data-plan-card="${esc(item.id)}"${selected ? ` aria-current="page"` : ""}>${esc(item.title)}${suffix}</a>`;
    })
    .join("");
  return `<div class="roadmap-switcher roadmap-no-print"><a class="roadmap-back" href="#/projets/${esc(roadmap.project_id)}/plan">‹ Tous les plans</a>` +
    (links === "" ? "" : `<nav class="roadmap-plan-strip" aria-label="Plans actifs">${links}</nav>`) +
    `</div>`;
}

export interface PlanListState {
  projectId: string;
  roadmaps: RoadmapListItem[];
  /** Détail des plans actifs : `"error"` si le chargement a échoué. */
  details: Map<string, Roadmap | "error">;
  /** Plans actifs portant une révision proposée. */
  revisions: Set<string>;
  people?: RoadmapPeople;
  canWrite: boolean;
  canLaunch: boolean;
}

function planCardHtml(item: RoadmapListItem, state: PlanListState): string {
  const detail = state.details.get(item.id);
  const ratio = item.progress?.ratio ?? (typeof detail === "object" ? detail.progress?.ratio : undefined);
  const progress = ratio === undefined ? "" : dsProgress(percent(ratio), 100, `${percent(ratio)} % du plan terminé`);
  let current: string;
  if (detail === undefined || detail === "error") {
    current = `<p class="roadmap-list-error">Étape actuelle non chargée.</p>`;
  } else {
    const step = allSteps(detail).find((entry) => entry.key === detail.current_step_key) ?? findRoadmapCurrentStep(detail);
    const total = step?.acceptance_criteria?.length ?? 0;
    const criteria = total > 0 ? `<br>${plural(new Set((step?.criteria_checked ?? []).filter((index) => index >= 0 && index < total)).size, "critère", "critères")} sur ${total}` : "";
    current = `<p class="ds-list-sub"${step ? ` data-current-step="${esc(step.key)}"` : ""}>${step ? `Étape actuelle : <b class="roadmap-current-title">${esc(step.title)}</b>${criteria}` : "Aucune étape courante"}</p>`;
  }
  const extra = detail === undefined || detail === "error"
    ? `<button class="ds-btn" type="button" data-retry-plan="${esc(item.id)}">Réessayer</button>`
    : state.canLaunch ? `<button class="ds-btn" type="button" data-launch-plan="${esc(item.id)}">Lancer les tâches prêtes</button>` : "";
  return `<article class="roadmap-list-card" data-plan="${esc(item.id)}"><div class="roadmap-list-meta">${dsBadge("Actif", "success")}<span class="ds-list-sub">${esc(planAssigneeLabel(item, state.people ?? NOBODY))}</span></div>` +
    `<h3>${esc(item.title)}</h3>${progress}${current}` +
    `<div class="roadmap-list-actions"><a class="ds-btn ds-btn--primary" href="${planHref(state.projectId, item.id)}" aria-label="Ouvrir ${esc(item.title)}">Ouvrir</a>${extra}</div></article>`;
}

function planFoldHtml(state: PlanListState, status: RoadmapStatus, title: string, label: string, open = false): string {
  const items = state.roadmaps.filter((item) => item.status === status);
  if (items.length === 0) return "";
  const rows = items.map((item) => {
    const sub = status === "draft" ? "Pas encore proposé" : item.progress ? `${item.progress.done} étapes sur ${item.progress.total}` : "";
    return `<li class="ds-list-item"><div class="grow"><div class="ds-list-title">${esc(item.title)}</div><div class="ds-list-sub">${sub}</div></div>` +
      `${dsBadge(label, statusTone(status))}<a class="ds-btn ds-btn--sm" href="${planHref(state.projectId, item.id)}" aria-label="Ouvrir ${esc(item.title)}">Ouvrir</a></li>`;
  }).join("");
  return `<details class="roadmap-list-fold" data-fold="${status}"${open ? " open" : ""}><summary>${title} (${items.length})</summary><ul class="ds-list">${rows}</ul></details>`;
}

// shortcut: l’API ne renvoie que les 50 plans les plus récents et tous les actifs ; paginer si un projet dépasse ce volume.
/** Onglet Plan sans plan choisi : tous les plans du projet (maquette plans-multiples). */
export function planListHtml(state: PlanListState): string {
  const count = (status: RoadmapStatus): number => state.roadmaps.filter((item) => item.status === status).length;
  const active = mineFirst(state.roadmaps.filter((item) => item.status === "active"), state.people?.currentUserId);
  const proposals = state.roadmaps.filter((item) => item.status === "proposed");
  const pending = proposals.length + state.revisions.size;
  const closed = count("completed") + count("archived");
  const summary = [plural(active.length, "plan actif", "plans actifs")];
  if (pending > 0) summary.push(plural(pending, "proposition à examiner", "propositions à examiner"));
  else if (active.length === 1 && closed > 0) summary.push(plural(closed, "terminé ou archivé", "terminés ou archivés"));
  if (!state.canWrite) summary.push("lecture seule");
  const banner = (id: string, title: string): string =>
    `<div class="ds-notice ds-notice--warning roadmap-proposal-banner" role="status"><div><strong>Proposition à examiner : ${esc(title)}</strong></div>` +
    `<a class="ds-btn" href="${planHref(state.projectId, id)}">Examiner</a></div>`;
  const banners = proposals.map((item) => banner(item.id, item.title)).join("") +
    active.filter((item) => state.revisions.has(item.id)).map((item) => banner(item.id, `révision de ${item.title}`)).join("");
  const actions = state.canWrite
    ? `<div class="roadmap-actions"><button class="ds-btn ds-btn--primary" type="button" data-create-roadmap>Nouveau plan</button><button class="ds-btn" type="button" data-import-json>Importer (JSON)</button>` +
      `<input class="ds-sr-only" type="file" accept="application/json,.json" aria-label="Choisir un fichier de plan JSON" data-import-file></div>`
    : "";
  const body = active.length > 0
    ? `<h2 class="roadmap-list-title">Plans actifs</h2><div class="roadmap-list-grid">${active.map((item) => planCardHtml(item, state)).join("")}</div>`
    : dsEmptyState("Aucun plan actif", "Créez un plan ou rouvrez un plan terminé.");
  return `<div class="roadmap-list"><div class="roadmap-list-head"><p class="ds-list-sub">${summary.join(" · ")}</p>${actions}</div>` +
    banners + body +
    planFoldHtml(state, "draft", "Brouillons", "Brouillon") +
    planFoldHtml(state, "completed", "Terminés", "Terminé", active.length === 0) +
    planFoldHtml(state, "archived", "Archivés", "Archivé") +
    `</div>`;
}

/** Bandeau « Examiner » : une proposition en attente ne prend plus la tête de page (maquette P2). */
function pendingProposalBannerHtml(roadmap: Roadmap, roadmaps: RoadmapListItem[], revision: RoadmapPendingProposal | null): string {
  if (roadmap.status === "proposed") return "";
  const banners = roadmaps
    .filter((item) => item.status === "proposed" && item.id !== roadmap.id)
    .map((item) => `<div class="ds-notice ds-notice--warning roadmap-proposal-banner" role="status"><div><strong>Proposition à examiner : ${esc(item.title)}</strong></div>` +
      `<button class="ds-btn" type="button" data-examine-plan="${esc(item.id)}">Examiner</button></div>`);
  if (revision !== null) {
    banners.push(`<div class="ds-notice ds-notice--warning roadmap-proposal-banner" role="status"><div><strong>Proposition à examiner : révision de ce plan</strong></div>` +
      `<button class="ds-btn" type="button" data-examine-revision>Examiner</button></div>`);
  }
  return banners.join("");
}

export function roadmapShellHtml(
  roadmap: Roadmap,
  mode: RoadmapMode,
  selectedKey: string | null,
  demo = false,
  proposal: RoadmapPendingProposal | null = null,
  roadmaps: RoadmapListItem[] = [],
  lifecycle: RoadmapLifecycleView = { allowed: false },
  reviewErrorHtml: string | null = null,
  people: RoadmapPeople = NOBODY,
  criteriaInteractive = false,
  detailOpen = false,
  revisionOpen = false,
  canLaunch = false,
): string {
  const progress = percent(roadmap.progress?.ratio);
  const pending = roadmap.status === "proposed";
  const plan = mode === "plan" || pending ? roadmapPlanHtml(roadmap, selectedKey) : roadmapExecutionHtml(roadmap, selectedKey, criteriaInteractive, canLaunch);
  const selected = allSteps(roadmap).find((step) => step.key === selectedKey) ?? null;
  const demoNote = demo
    ? `<div class="ds-notice ds-notice--info roadmap-fixture-note" role="note"><strong>Données de démonstration.</strong> Source locale de la session : les modifications restent ici, sans toucher l'API.</div>`
    : "";
  const moreItems = `${lifecycleButtonsHtml(roadmap, lifecycle)}` +
    (lifecycle.readOnly === true ? "" : `<button class="ds-btn" type="button" data-create-roadmap>Nouveau plan</button>` +
    `<button class="ds-btn" type="button" data-import-json>Importer un plan (JSON)</button>`) +
    `<button class="ds-btn" type="button" data-export-json>Exporter le plan (JSON)</button>` +
    `<button class="ds-btn" type="button" data-export-pdf>Exporter en PDF</button>`;
  return `<div class="roadmap-view">${roadmapPrintHtml(roadmap)}` +
    demoNote +
    roadmapSwitcherHtml(roadmap, roadmaps, people) +
    (roadmap.status === "proposed" || revisionOpen
      ? roadmapProposalsHtml(roadmap, proposal, reviewErrorHtml, !lifecycle.allowed)
      : pendingProposalBannerHtml(roadmap, roadmaps, proposal)) +
    roadmapLifecycleHtml(roadmap, lifecycle) +
    `<header class="roadmap-header"><div><div class="roadmap-title-line"><h2>${esc(roadmap.title)}</h2>${dsBadge(STATUS_LABELS[roadmap.status], statusTone(roadmap.status))}</div>` +
    `<p>${esc(roadmap.objective?.trim() || "Plan du projet")}</p>${pending ? "" : dsProgress(progress, 100, `${progress} % du plan terminé`)}</div>` +
    `<div class="roadmap-actions roadmap-no-print">${lifecycle.readOnly === true ? "" : `<button class="ds-btn" type="button" data-edit-roadmap>Modifier le plan</button>`}` +
    `<details class="roadmap-more" data-roadmap-more><summary class="ds-btn">Plus</summary><div class="roadmap-more-menu">${moreItems}</div></details></div></header>` +
    `<input class="ds-sr-only" type="file" accept="application/json,.json" aria-label="Choisir un fichier de plan JSON" data-import-file>` +
    (pending
      ? `<h3>Contenu proposé, pas encore validé</h3>`
      : `<div class="roadmap-reading-tabs roadmap-no-print" role="tablist" aria-label="Lecture du plan"><button class="ds-tab" type="button" role="tab" aria-selected="${mode === "execution"}" data-mode="execution">En cours</button><button class="ds-tab" type="button" role="tab" aria-selected="${mode === "plan"}" data-mode="plan">Tout le plan</button></div>`) +
    `<div class="roadmap-layout${detailOpen ? "" : " roadmap-layout--single"}"><main class="roadmap-reading" data-roadmap-reading>${plan}</main>${detailOpen ? roadmapStepDetailHtml(selected, roadmap, criteriaInteractive) : ""}</div>` +
    `<div class="roadmap-export-error roadmap-no-print" data-roadmap-export-error></div>` +
    `</div>`;
}

function documentEditorHtml(document: RoadmapDocument, assigneeField = ""): string {
  const phases = document.phases.map((phase, phaseIndex) => `<fieldset class="roadmap-editor-phase" data-editor-phase="${phaseIndex}"><legend>Phase ${phaseIndex + 1}</legend>` +
    dsField(`phase-${phaseIndex}-key`, "Clé", `<input class="ds-input" id="FIELD" name="phase.${phaseIndex}.key" value="${esc(phase.key)}" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}">`) +
    dsField(`phase-${phaseIndex}-title`, UI_LABEL.title, `<input class="ds-input" id="FIELD" name="phase.${phaseIndex}.title" value="${esc(phase.title)}" required>`) +
    dsField(`phase-${phaseIndex}-objective`, "Objectif", `<textarea class="ds-textarea" id="FIELD" name="phase.${phaseIndex}.objective">${esc(phase.objective ?? "")}</textarea>`) +
    `<div class="roadmap-editor-steps">${phase.steps.map((step, stepIndex) => `<fieldset class="roadmap-editor-step" data-editor-step="${stepIndex}"><legend>Étape ${stepIndex + 1}</legend>` +
      dsField(`step-${phaseIndex}-${stepIndex}-key`, "Clé", `<input class="ds-input" id="FIELD" name="step.${phaseIndex}.${stepIndex}.key" value="${esc(step.key)}" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}">`) +
      dsField(`step-${phaseIndex}-${stepIndex}-title`, UI_LABEL.title, `<input class="ds-input" id="FIELD" name="step.${phaseIndex}.${stepIndex}.title" value="${esc(step.title)}" required>`) +
      dsField(`step-${phaseIndex}-${stepIndex}-objective`, "Objectif", `<textarea class="ds-textarea" id="FIELD" name="step.${phaseIndex}.${stepIndex}.objective">${esc(step.objective ?? "")}</textarea>`) +
      dsField(`step-${phaseIndex}-${stepIndex}-depends`, "Dépend de", `<input class="ds-input" id="FIELD" name="step.${phaseIndex}.${stepIndex}.depends" value="${esc(step.depends_on.join(", "))}">`, "Clés séparées par des virgules.") +
      dsField(`step-${phaseIndex}-${stepIndex}-criteria`, "Critères d'acceptation", `<textarea class="ds-textarea" id="FIELD" name="step.${phaseIndex}.${stepIndex}.criteria">${esc(step.acceptance_criteria.join("\n"))}</textarea>`, "Un critère par ligne.") +
      step.tasks.map((task, taskIndex) => `<details class="roadmap-editor-task"><summary>Tâche prévue : ${esc(task.title)}</summary><div role="group" aria-label="${esc(`Tâche prévue : ${task.title}`)}">${taskBriefFieldsHtml(`task-${phaseIndex}-${stepIndex}-${taskIndex}`, task)}</div></details>`).join("") +
      `<button class="ds-btn ds-btn--ghost" type="button" data-remove-step="${phaseIndex}:${stepIndex}">Retirer l'étape</button></fieldset>`).join("")}</div>` +
    `<div class="roadmap-editor-row"><button class="ds-btn" type="button" data-add-step="${phaseIndex}">Ajouter une étape</button><button class="ds-btn ds-btn--ghost" type="button" data-remove-phase="${phaseIndex}">Retirer la phase</button></div></fieldset>`).join("");
  return `<div class="roadmap-editor"><div class="ds-notice ds-notice--info" role="note"><strong>Vous écrivez un brouillon.</strong> Il est enregistré dans le studio. Rien ne démarre et aucune tâche n'est créée avant « Activer ce plan ».</div>` +
    `<form data-roadmap-editor novalidate>` +
    dsField("roadmap-title", UI_LABEL.title, `<input class="ds-input" id="FIELD" name="title" value="${esc(document.title)}" required maxlength="200">`) +
    dsField("roadmap-objective", "Objectif", `<textarea class="ds-textarea" id="FIELD" name="objective" maxlength="2000">${esc(document.objective ?? "")}</textarea>`) +
    dsField("roadmap-context", "Contexte", `<textarea class="ds-textarea" id="FIELD" name="context" maxlength="4000">${esc(document.context ?? "")}</textarea>`) +
    assigneeField +
    `<div data-editor-phases>${phases}</div><button class="ds-btn" type="button" data-add-phase>Ajouter une phase</button>` +
    `<div data-editor-error></div><div class="ds-dialog-actions"><button class="ds-btn" type="button" data-editor-cancel>Annuler</button><button class="ds-btn ds-btn--primary" type="submit">Enregistrer le brouillon</button></div></form></div>`;
}

function readEditor(form: HTMLFormElement, baseline: RoadmapDocument): RoadmapDocument {
  const data = new FormData(form);
  const phaseNodes = [...form.querySelectorAll<HTMLElement>("[data-editor-phase]")];
  const phases = phaseNodes.map((phaseNode, phaseIndex) => {
    const original = baseline.phases[phaseIndex];
    const steps = [...phaseNode.querySelectorAll<HTMLElement>("[data-editor-step]")].map((_, stepIndex) => {
      const source = original?.steps[stepIndex];
      const value = (name: string): string => String(data.get(name) ?? "").trim();
      return {
        key: value(`step.${phaseIndex}.${stepIndex}.key`),
        title: value(`step.${phaseIndex}.${stepIndex}.title`),
        objective: value(`step.${phaseIndex}.${stepIndex}.objective`) || null,
        context: source?.context ?? null,
        instructions: source?.instructions ?? null,
        acceptance_criteria: value(`step.${phaseIndex}.${stepIndex}.criteria`).split(/\r?\n/).map((item) => item.trim()).filter(Boolean),
        notes: source?.notes ?? null,
        metadata: source?.metadata ?? {},
        depends_on: value(`step.${phaseIndex}.${stepIndex}.depends`).split(",").map((item) => item.trim()).filter(Boolean),
        tasks: (source?.tasks ?? []).map((task, taskIndex) => ({
          hydration_key: task.hydration_key,
          title: task.title,
          description: task.description,
          ...filledBrief(readTaskBrief(data, `task-${phaseIndex}-${stepIndex}-${taskIndex}`, task)),
        })),
      };
    });
    return {
      key: String(data.get(`phase.${phaseIndex}.key`) ?? "").trim(),
      title: String(data.get(`phase.${phaseIndex}.title`) ?? "").trim(),
      objective: String(data.get(`phase.${phaseIndex}.objective`) ?? "").trim() || null,
      steps,
    };
  });
  return {
    format: "studio.roadmap/v1",
    title: String(data.get("title") ?? "").trim(),
    objective: String(data.get("objective") ?? "").trim() || null,
    context: String(data.get("context") ?? "").trim() || null,
    metadata: baseline.metadata,
    phases,
    exported_at: null,
    revision_no: baseline.revision_no,
  };
}

interface PlannedTaskError {
  fieldId: string;
  message: string;
}

function plannedTaskError(form: HTMLFormElement, document: RoadmapDocument): PlannedTaskError | null {
  const data = new FormData(form);
  for (const [phaseIndex, phase] of document.phases.entries()) {
    for (const [stepIndex, step] of phase.steps.entries()) {
      for (const [taskIndex, task] of step.tasks.entries()) {
        const prefix = `task-${phaseIndex}-${stepIndex}-${taskIndex}`;
        const error = taskBriefError(task, data, prefix);
        if (error !== null) return { fieldId: `${prefix}-${error.key}`, message: `Tâche « ${task.title} », ${error.message}` };
      }
    }
  }
  return null;
}

/** Refus du plan situé dans le cadre d'une tâche prévue, par exemple un chemin privé. */
function refusedTaskField(document: RoadmapDocument, error: unknown): PlannedTaskError | null {
  if (!(error instanceof RoadmapDocumentError)) return null;
  const [, phase, step, task, key] = /\.phases\[(\d+)\]\.steps\[(\d+)\]\.tasks\[(\d+)\]\.(\w+)/.exec(error.path) ?? [];
  const field = BRIEF_FIELDS.find((candidate) => candidate.key === key);
  const planned = document.phases[Number(phase)]?.steps[Number(step)]?.tasks[Number(task)];
  if (field === undefined || planned === undefined) return null;
  return { fieldId: `task-${phase}-${step}-${task}-${field.key}`, message: `Tâche « ${planned.title} », « ${field.label} » : ${error.userMessage}` };
}

function showPlannedTaskError(form: HTMLFormElement, { fieldId, message }: PlannedTaskError): void {
  const field = form.querySelector<HTMLElement>(`#${fieldId}`);
  if (field === null) return;
  field.closest("details")?.setAttribute("open", "");
  showDsFieldError(field, message);
}

/** File slug of a roadmap title: ASCII, lowercase, dash-separated, never empty. */
function roadmapFileSlug(title: string): string {
  const slug = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug === "" ? "plan" : slug;
}

export function roadmapExportFilename(roadmap: Roadmap): string {
  return `roadmap-${roadmapFileSlug(roadmap.title)}.json`;
}

/** Chromium reads a blob URL asynchronously; releasing it sooner cancels the download. */
export const EXPORT_REVOKE_DELAY_MS = 1_000;

/**
 * Saves `contents` as `filename`. The anchor must be attached to the document
 * and its object URL must outlive the click: a detached anchor or an immediate
 * `revokeObjectURL` makes Chromium drop the download without any error.
 */
function downloadJsonFile(filename: string, contents: string): void {
  const blob = new Blob([contents], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  window.setTimeout(() => {
    anchor.remove();
    URL.revokeObjectURL(url);
  }, EXPORT_REVOKE_DELAY_MS);
}

function emptyDocument(projectName: string): RoadmapDocument {
  return { format: "studio.roadmap/v1", title: `Plan de ${projectName}`, objective: null, context: null, metadata: {}, phases: [], exported_at: null, revision_no: null };
}

/** Plan dont le lien reprend le focus après le repaint déclenché par sa sélection. */
let pendingPlanCardFocus: string | null = null;
/** « Lancer les tâches prêtes » depuis la liste : le plan s'ouvre avec le panneau de lot. */
let pendingLaunchPlan: string | null = null;

export async function renderRoadmapInto(root: HTMLElement, ctx: RoadmapViewContext): Promise<void> {
  root.innerHTML = dsSkeleton(5);
  let roadmap: Roadmap | null = null;
  let listed: RoadmapListItem[] | null = null;
  try {
    // Sans plan choisi, l'onglet liste les plans ; une source à plan unique l'ouvre directement.
    if (ctx.roadmapId === undefined && ctx.dataSource.listRoadmaps !== undefined) {
      listed = await ctx.dataSource.listRoadmaps(ctx.projectId);
    }
    if (listed === null) roadmap = await ctx.dataSource.load(ctx.projectId, ctx.roadmapId);
  } catch (error) {
    pendingLaunchPlan = null;
    root.innerHTML = roadmapErrorNotice("Plan indisponible.", error);
    return;
  }
  let mode: RoadmapMode = "execution";
  let selectedKey: string | null = roadmap?.current_step_key ?? (roadmap === null ? null : findRoadmapCurrentStep(roadmap)?.key) ?? (roadmap === null ? null : allSteps(roadmap)[0]?.key) ?? null;
  let pendingProposal: RoadmapPendingProposal | null = null;
  let roadmaps: RoadmapListItem[] = listed ?? [];
  const listView = listed !== null && listed.length > 0;
  const details = new Map<string, Roadmap | "error">();
  const revisions = new Set<string>();
  const loadPlan = async (id: string): Promise<void> => {
    try {
      const plan = await ctx.dataSource.load(ctx.projectId, id);
      details.set(id, plan ?? "error");
    } catch {
      details.set(id, "error");
      return;
    }
    try {
      if ((await ctx.dataSource.loadPendingProposal(ctx.projectId, id)) !== null) revisions.add(id);
    } catch {
      /* la révision reste visible en ouvrant le plan */
    }
  };
  const openPlan = (id: string): void => {
    window.location.hash = `#/projets/${ctx.projectId}/plan/${id}`;
  };
  /** Un autre plan que celui de l’URL : la navigation l’affiche ; sinon repaint sur place. */
  const showSaved = (id: string): void => {
    if (listView || (ctx.dataSource.listRoadmaps !== undefined && id !== ctx.roadmapId)) openPlan(id);
    else paint();
  };
  const canManage = ctx.canManageLifecycle ?? ctx.dataSource.demo === true;
  // Sans indication de rôle, création et édition restent proposées (le serveur revérifie).
  const canWrite = ctx.canWrite ?? ctx.canManageLifecycle !== false;
  let detailOpen = false;
  let revisionOpen = false;
  let launchOpen = false;
  let pendingLifecycle: RoadmapLifecycleTransition | null = null;
  let lifecycleErrorHtml: string | null = null;
  let reviewErrorHtml: string | null = null;
  let admissionSlot: { id: string; node: HTMLElement } | null = null;
  /** Choix d'attribution du dialogue d'édition, conservé entre deux rendus du formulaire. */
  let editorAssigneeValue: string | null = null;
  const expandedPhases = new Set<string>();
  const refreshRoadmaps = async (): Promise<void> => {
    try {
      roadmaps = (await ctx.dataSource.listRoadmaps?.(ctx.projectId)) ?? roadmaps;
    } catch {
      /* the switcher keeps its last known list */
    }
  };
  const errorNotice = (title: string, error: unknown): string => roadmapErrorNotice(title, error);
  const liveTasks = new Map<string, { title: string; status: string }>();
  // shortcut: une page de tâches du projet ; au-delà, le titre prévu sert de repli.
  const refreshTasks = async (): Promise<void> => {
    if (ctx.client === undefined || roadmap === null || !allSteps(roadmap).some((step) => (step.linked_tasks?.length ?? 0) > 0)) return;
    try {
      for (const task of await listTasks(ctx.client, { projectId: ctx.projectId })) liveTasks.set(task.id, task);
    } catch {
      /* sans les tâches, les liens gardent leur titre prévu */
    }
  };
  if (roadmap !== null) {
    // Un lancement interrompu (rechargement) rouvre le panneau pour proposer la reprise.
    try {
      launchOpen = pendingLaunchPlan === roadmap.id || pendingAdmissionBody(roadmap.id) !== null;
    } catch {
      launchOpen = false;
    }
    pendingLaunchPlan = null;
    try {
      pendingProposal = await ctx.dataSource.loadPendingProposal(ctx.projectId, roadmap.id);
    } catch {
      pendingProposal = null;
    }
    try {
      roadmaps = (await ctx.dataSource.listRoadmaps?.(ctx.projectId)) ?? [];
    } catch {
      roadmaps = [];
    }
    await refreshTasks();
  }
  if (listView) {
    await Promise.all(roadmaps.filter((item) => item.status === "active").map((item) => loadPlan(item.id)));
  }

  // Le panneau « Lancer un lot » garde son état entre deux rendus de la
  // roadmap : on réutilise le même élément (et ses écouteurs) au lieu de le
  // reconstruire à chaque paint. Un changement de roadmap, lui, exige un
  // panneau neuf : l'ancien interrogerait la mauvaise roadmap.
  const canLaunchBatch = (current: Roadmap): boolean =>
    ctx.client !== undefined && mode === "execution" && current.status === "active" && canManage;
  const mountAdmission = (current: Roadmap): void => {
    if (ctx.client === undefined || !launchOpen || !canLaunchBatch(current)) return;
    const reading = root.querySelector<HTMLElement>("[data-roadmap-reading]");
    if (reading === null) return;
    if (admissionSlot === null || admissionSlot.id !== current.id) {
      const node = document.createElement("div");
      node.setAttribute("data-admission-slot", "");
      node.id = "roadmap-launch-slot";
      void renderAdmissionPanelInto(node, { client: ctx.client, roadmapId: current.id });
      admissionSlot = { id: current.id, node };
    }
    const anchor = root.querySelector("[data-current-step]");
    if (anchor !== null) anchor.insertAdjacentElement("afterend", admissionSlot.node);
    else reading.append(admissionSlot.node);
    // `aria-controls` seulement quand le panneau existe : sinon la référence est invalide.
    const toggle = root.querySelector("[data-launch-ready]");
    toggle?.setAttribute("aria-controls", "roadmap-launch-slot");
    toggle?.setAttribute("aria-expanded", "true");
  };

  const paint = (): void => {
    root.querySelectorAll<HTMLDetailsElement>("[data-done-phase]").forEach((details) => {
      const key = details.dataset.donePhase!;
      if (details.open) expandedPhases.add(key);
      else expandedPhases.delete(key);
    });
    if (listView) {
      // Les sections repliées ouvertes ou fermées par l’utilisateur le restent après un repaint.
      const folds = [...root.querySelectorAll<HTMLDetailsElement>("[data-fold]")].map((fold) => [fold.dataset.fold!, fold.open] as const);
      root.innerHTML = planListHtml({
        projectId: ctx.projectId,
        roadmaps,
        details,
        revisions,
        people: { members: ctx.members ?? [], currentUserId: ctx.currentUserId },
        canWrite,
        canLaunch: canWrite && canManage && ctx.client !== undefined,
      });
      for (const [status, open] of folds) {
        const fold = root.querySelector<HTMLDetailsElement>(`[data-fold="${status}"]`);
        if (fold) fold.open = open;
      }
      bind();
      return;
    }
    if (roadmap === null) {
      root.innerHTML = `<div class="roadmap-optional">${dsEmptyState("Ce projet fonctionne sans plan", "Ajoutez-en un uniquement si un plan par étapes vous aide.")}` +
        `<button class="ds-btn ds-btn--primary" type="button" data-create-roadmap>Créer un plan</button>` +
        (!canWrite
          ? ""
          : `<button class="ds-btn" type="button" data-import-json>Importer un plan (JSON)</button>` +
            `<input class="ds-sr-only" type="file" accept="application/json,.json" aria-label="Choisir un fichier de plan JSON" data-import-file>`) +
        `</div>`;
      bind();
      return;
    }
    root.innerHTML = roadmapShellHtml(
      withLiveTasks(roadmap, liveTasks),
      mode,
      selectedKey,
      ctx.dataSource.demo === true,
      roadmap.status === "active" ? pendingProposal : null,
      roadmaps,
      { allowed: canManage, readOnly: !canWrite, pending: pendingLifecycle, errorHtml: lifecycleErrorHtml },
      reviewErrorHtml,
      { members: ctx.members ?? [], currentUserId: ctx.currentUserId },
      canWrite && roadmap.status === "active" && ctx.dataSource.setStepCriteria !== undefined,
      detailOpen,
      revisionOpen,
      canLaunchBatch(roadmap),
    );
    root.querySelectorAll<HTMLDetailsElement>("[data-done-phase]").forEach((details) => {
      details.open = expandedPhases.has(details.dataset.donePhase!);
    });
    bind();
    mountAdmission(roadmap);
    // Au premier rendu, le routeur peint dans un nœud hors document : défilement et focus attendent l'insertion.
    if (root.isConnected) revealCurrentPlan();
    else requestAnimationFrame(revealCurrentPlan);
  };

  const revealCurrentPlan = (): void => {
    // Bandeau défilant sur petit écran : le plan affiché reste visible.
    const strip = root.querySelector<HTMLElement>(".roadmap-plan-strip");
    const current = strip?.querySelector<HTMLElement>("[aria-current]");
    if (strip && current) strip.scrollLeft = current.offsetLeft - strip.offsetLeft;
    if (pendingPlanCardFocus !== null && root.isConnected) {
      root.querySelector<HTMLElement>(`[data-plan-card="${CSS.escape(pendingPlanCardFocus)}"]`)?.focus();
      pendingPlanCardFocus = null;
    }
  };

  const setExportError = (title: string | null, error?: unknown): void => {
    const box = root.querySelector<HTMLElement>("[data-roadmap-export-error]");
    const html = title === null ? "" : roadmapErrorNotice(title, error);
    if (box === null) {
      if (html !== "") root.insertAdjacentHTML("afterbegin", html);
      return;
    }
    box.innerHTML = html;
  };

  // The print sheet is rebuilt from the live plan right before printing so the
  // paper always carries every phase and step, including collapsed ones.
  const refreshPrintDocument = (): void => {
    if (roadmap === null) return;
    const sheet = root.querySelector<HTMLElement>(".roadmap-print-document");
    if (sheet !== null) sheet.outerHTML = roadmapPrintHtml(roadmap);
    else root.querySelector<HTMLElement>(".roadmap-view")?.insertAdjacentHTML("afterbegin", roadmapPrintHtml(roadmap));
  };
  const previousPrintHook = printHooks.get(root);
  if (previousPrintHook !== undefined) window.removeEventListener("beforeprint", previousPrintHook);
  const printHook = (): void => refreshPrintDocument();
  window.addEventListener("beforeprint", printHook);
  printHooks.set(root, printHook);

  const editorAssigneeField = (): string => {
    const members = ctx.members ?? [];
    if (!canManage || ctx.dataSource.assignRoadmap === undefined || members.length === 0) return "";
    const selected = editorAssigneeValue ?? roadmap?.assignee_user_id ?? "";
    const options = [`<option value="">Personne</option>`]
      .concat(members.map((member) => `<option value="${esc(member.id)}"${member.id === selected ? " selected" : ""}>${esc(member.id === ctx.currentUserId ? `Vous (${member.name})` : member.name)}</option>`))
      .join("");
    return dsField("roadmap-editor-assignee", "Attribué à (facultatif)", `<select class="ds-select" id="FIELD" data-editor-assignee>${options}</select>`, "Le plan est affiché en premier à cette personne.");
  };

  const openEditor = (document: RoadmapDocument, isNew = false): void => {
    if (editorAssigneeValue === null) editorAssigneeValue = isNew ? "" : roadmap?.assignee_user_id ?? "";
    root.insertAdjacentHTML("beforeend", `<div class="ds-overlay roadmap-editor-overlay" data-roadmap-editor-overlay><div class="ds-modal roadmap-editor-modal" role="dialog" aria-modal="true" aria-labelledby="roadmap-editor-title"><h2 id="roadmap-editor-title">${isNew ? "Nouveau plan" : "Modifier le plan"}</h2>${documentEditorHtml(document, editorAssigneeField())}</div></div>`);
    const overlay = root.querySelector<HTMLElement>("[data-roadmap-editor-overlay]");
    if (overlay === null) return;
    const form = overlay.querySelector<HTMLFormElement>("[data-roadmap-editor]");
    if (form === null) return;
    let draft = document;
    const close = (): void => overlay.remove();
    const rememberAssignee = (): void => {
      const field = overlay.querySelector<HTMLSelectElement>("[data-editor-assignee]");
      if (field !== null) editorAssigneeValue = field.value;
    };
    const cancel = (): void => { editorAssigneeValue = null; close(); };
    overlay.querySelector("[data-editor-cancel]")?.addEventListener("click", cancel);
    overlay.addEventListener("keydown", (event) => { if (event.key === "Escape") cancel(); });
    overlay.querySelector("[data-add-phase]")?.addEventListener("click", () => {
      try { draft = readEditor(form, draft); } catch { /* native validation handles incomplete fields */ }
      draft.phases.push({ key: `phase-${draft.phases.length + 1}`, title: "Nouvelle phase", objective: null, steps: [] });
      rememberAssignee(); close(); openEditor(draft, isNew);
    });
    overlay.querySelectorAll<HTMLElement>("[data-add-step]").forEach((button) => button.addEventListener("click", () => {
      try { draft = readEditor(form, draft); } catch { /* keep current draft */ }
      const phaseIndex = Number(button.dataset.addStep);
      draft.phases[phaseIndex]?.steps.push({ key: `step-${phaseIndex + 1}-${(draft.phases[phaseIndex]?.steps.length ?? 0) + 1}`, title: "Nouvelle étape", objective: null, context: null, instructions: null, acceptance_criteria: [], notes: null, metadata: {}, depends_on: [], tasks: [] });
      rememberAssignee(); close(); openEditor(draft, isNew);
    }));
    overlay.querySelectorAll<HTMLElement>("[data-remove-phase]").forEach((button) => button.addEventListener("click", () => {
      draft = readEditor(form, draft); draft.phases.splice(Number(button.dataset.removePhase), 1); rememberAssignee(); close(); openEditor(draft, isNew);
    }));
    overlay.querySelectorAll<HTMLElement>("[data-remove-step]").forEach((button) => button.addEventListener("click", () => {
      draft = readEditor(form, draft);
      const coordinates = (button.dataset.removeStep ?? "").split(":").map(Number);
      const phaseIndex = coordinates[0];
      const stepIndex = coordinates[1];
      if (phaseIndex !== undefined && stepIndex !== undefined) draft.phases[phaseIndex]?.steps.splice(stepIndex, 1);
      rememberAssignee(); close(); openEditor(draft, isNew);
    }));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearDsFieldErrors(form);
      const errorBox = form.querySelector<HTMLElement>("[data-editor-error]");
      const titleField = form.querySelector<HTMLInputElement>('[name="title"]');
      if (titleField !== null && titleField.value.trim() === "") {
        titleField.setAttribute("aria-invalid", "true");
        if (errorBox !== null) errorBox.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Donnez un titre au plan.</strong></div>`;
        titleField.focus();
        return;
      }
      titleField?.removeAttribute("aria-invalid");
      if (errorBox !== null) errorBox.innerHTML = "";
      const edited = readEditor(form, draft);
      const taskError = plannedTaskError(form, edited);
      if (taskError !== null) {
        showPlannedTaskError(form, taskError);
        return;
      }
      const assignee = form.querySelector<HTMLSelectElement>("[data-editor-assignee]")?.value ?? "";
      const previousAssignee = isNew ? "" : roadmap?.assignee_user_id ?? "";
      try {
        const validated = parseRoadmapDocument(JSON.stringify(edited));
        roadmap = await ctx.dataSource.replaceDocument(ctx.projectId, validated);
        let assignmentError: unknown = null;
        if (assignee !== previousAssignee && ctx.dataSource.assignRoadmap !== undefined) {
          try {
            roadmap = await ctx.dataSource.assignRoadmap(roadmap, assignee === "" ? null : assignee);
          } catch (error) {
            assignmentError = error;
          }
        }
        pendingProposal = null;
        editorAssigneeValue = null;
        close();
        selectedKey = roadmap.current_step_key ?? findRoadmapCurrentStep(roadmap)?.key ?? allSteps(roadmap)[0]?.key ?? null;
        showSaved(roadmap.id);
        if (assignmentError === null) dsNotify("Brouillon enregistré.", "success");
        else dsNotify(`Brouillon enregistré, attribution non appliquée. ${assignFailureMessage(assignmentError)}`, "danger", ASSIGN_ERROR_TOAST_MS);
      } catch (error) {
        const refused = refusedTaskField(edited, error);
        if (refused !== null) showPlannedTaskError(form, refused);
        else if (errorBox !== null) errorBox.innerHTML = roadmapErrorNotice("Plan invalide.", error);
      }
    });
    overlay.querySelector<HTMLInputElement>("input")?.focus();
  };

  const bind = (): void => {
    root.querySelector<HTMLButtonElement>("[data-create-roadmap]")?.addEventListener("click", () => openEditor(emptyDocument(ctx.projectName), true));
    const fileInput = root.querySelector<HTMLInputElement>("[data-import-file]");
    root.querySelector<HTMLButtonElement>("[data-import-json]")?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (file === undefined) return;
      // Permet de choisir à nouveau le même fichier après correction.
      fileInput.value = "";
      try {
        const document = parseRoadmapDocument(await file.text());
        roadmap = await ctx.dataSource.replaceDocument(ctx.projectId, document);
        pendingProposal = null;
        selectedKey = roadmap.current_step_key ?? findRoadmapCurrentStep(roadmap)?.key ?? allSteps(roadmap)[0]?.key ?? null;
        showSaved(roadmap.id);
        dsNotify("Plan importé.", "success");
      } catch (error) {
        root.insertAdjacentHTML("afterbegin", roadmapErrorNotice("Import impossible.", error));
      }
    });
    root.querySelectorAll<HTMLButtonElement>("[data-retry-plan]").forEach((button) => button.addEventListener("click", async () => {
      const id = button.dataset.retryPlan!;
      button.disabled = true;
      await loadPlan(id);
      paint();
      root.querySelector<HTMLElement>(`[data-plan="${CSS.escape(id)}"] a, [data-plan="${CSS.escape(id)}"] button`)?.focus();
    }));
    root.querySelectorAll<HTMLButtonElement>("[data-launch-plan]").forEach((button) => button.addEventListener("click", () => {
      pendingLaunchPlan = button.dataset.launchPlan!;
      openPlan(pendingLaunchPlan);
    }));
    if (roadmap === null) return;
    root.querySelectorAll<HTMLAnchorElement>("[data-plan-card]").forEach((link) => link.addEventListener("click", () => {
      // le changement de plan repeint la page : le focus revient sur le lien
      if (link.dataset.planCard !== roadmap?.id) pendingPlanCardFocus = link.dataset.planCard ?? null;
    }));
    root.querySelectorAll<HTMLButtonElement>("[data-examine-plan]").forEach((button) => button.addEventListener("click", () => {
      const id = button.dataset.examinePlan;
      if (id !== undefined) window.location.hash = `#/projets/${ctx.projectId}/plan/${id}`;
    }));
    root.querySelector<HTMLButtonElement>("[data-examine-revision]")?.addEventListener("click", () => {
      revisionOpen = true;
      paint();
      root.querySelector<HTMLElement>(".roadmap-proposals")?.scrollIntoView?.({ block: "start" });
    });
    root.querySelector<HTMLButtonElement>("[data-launch-ready]")?.addEventListener("click", () => {
      launchOpen = !launchOpen;
      paint();
      root.querySelector<HTMLElement>("[data-admission-slot]")?.scrollIntoView?.({ block: "nearest" });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-view-step]").forEach((button) => button.addEventListener("click", () => {
      selectedKey = button.dataset.viewStep ?? selectedKey;
      detailOpen = true;
      paint();
      root.querySelector<HTMLElement>(".roadmap-detail")?.focus();
    }));
    root.querySelector<HTMLButtonElement>("[data-close-detail]")?.addEventListener("click", () => {
      detailOpen = false;
      paint();
      root.querySelector<HTMLElement>("[data-view-step], [data-step-key]")?.focus();
    });
    root.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((button) => button.addEventListener("click", () => {
      mode = button.dataset.mode === "execution" ? "execution" : "plan";
      paint();
    }));
    root.querySelectorAll<HTMLButtonElement>("[data-step-key]").forEach((button) => button.addEventListener("click", () => {
      selectedKey = button.dataset.stepKey ?? null;
      detailOpen = true;
      paint();
      const selected = [...root.querySelectorAll<HTMLButtonElement>("[data-step-key]")].find((item) => item.dataset.stepKey === selectedKey);
      selected?.focus();
    }));
    root.querySelectorAll<HTMLElement>("[data-criteria-step]").forEach((group) => {
      const inputs = [...group.querySelectorAll<HTMLInputElement>("input[data-criterion-index]")];
      inputs.forEach((input) => input.addEventListener("change", async () => {
        if (roadmap === null || ctx.dataSource.setStepCriteria === undefined) return;
        const step = allSteps(roadmap).find((item) => item.key === group.dataset.criteriaStep);
        if (step === undefined) return;
        inputs.forEach((box) => { box.disabled = true; });
        const checked = inputs.filter((box) => box.checked).map((box) => Number(box.dataset.criterionIndex)).sort((a, b) => a - b);
        const refocus = (): void => {
          root.querySelector<HTMLElement>(`[data-criteria-step="${CSS.escape(step.key)}"] input[data-criterion-index="${input.dataset.criterionIndex}"]`)?.focus();
        };
        try {
          roadmap = await ctx.dataSource.setStepCriteria(roadmap, step, checked);
          paint();
          refocus();
        } catch (error) {
          if (error instanceof ApiError && error.errorCode === "version_conflict") {
            // Relire le plan : un nouvel essai part de la version courante.
            try {
              roadmap = (await ctx.dataSource.load(ctx.projectId, roadmap.id)) ?? roadmap;
            } catch {
              /* garder la copie périmée ; l'avis demande déjà de recharger */
            }
          }
          // Le repaint réaffiche l'état précédent : la case non enregistrée revient en place.
          paint();
          refocus();
          const reading = root.querySelector<HTMLElement>("[data-roadmap-reading]");
          reading?.insertAdjacentHTML("afterbegin", errorNotice("Le critère n'a pas été enregistré.", error));
        }
      }));
    });
    root.querySelector<HTMLButtonElement>("[data-edit-roadmap]")?.addEventListener("click", () => { if (roadmap !== null) openEditor(roadmapToDocument(roadmap)); });
    root.querySelector<HTMLButtonElement>("[data-export-json]")?.addEventListener("click", () => {
      if (roadmap === null) return;
      try {
        // Serialization validates the plan: a broken payload never reaches disk.
        const payload = serializeRoadmapDocument(roadmapToDocument(roadmap));
        downloadJsonFile(roadmapExportFilename(roadmap), payload);
        setExportError(null);
      } catch (error) {
        setExportError("Export JSON impossible.", error);
      }
    });
    // Chromium's print preview cannot save from an embedded frame: the export
    // prints this page with its @media print sheet, not an iframe/embed blob.
    root.querySelector<HTMLButtonElement>("[data-export-pdf]")?.addEventListener("click", () => {
      try {
        refreshPrintDocument();
        if (typeof window.print !== "function") throw new Error("L'impression n'est pas disponible dans cet environnement.");
        window.print();
        setExportError(null);
      } catch (error) {
        setExportError("Export PDF impossible.", error);
      }
    });
    const reviewButtons = [...root.querySelectorAll<HTMLButtonElement>("[data-review]")];
    reviewButtons.forEach((button) => button.addEventListener("click", async () => {
      if (roadmap === null) return;
      const decision = button.dataset.review;
      if (decision !== "approve" && decision !== "request_changes" && decision !== "reject") return;
      const commentField = root.querySelector<HTMLTextAreaElement>("[data-review-comment]");
      const comment = commentField?.value.trim() ?? "";
      const errorBox = root.querySelector<HTMLElement>("[data-review-error]");
      if (decision !== "approve" && comment === "") {
        const message = decision === "reject" ? "Écrivez un motif avant de rejeter." : "Écrivez un motif avant de demander des retouches.";
        if (errorBox !== null) errorBox.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>${esc(message)}</strong></div>`;
        commentField?.setAttribute("aria-invalid", "true");
        commentField?.focus();
        return;
      }
      commentField?.removeAttribute("aria-invalid");
      const taskCount = allSteps(roadmap).reduce((total, step) => total + (step.tasks?.length ?? 0), 0);
      reviewButtons.forEach((item) => { item.disabled = true; }); // avant la confirmation : un double clic n'empile pas deux modales
      if (decision === "reject") {
        const warning = taskCount > 1 ? `Aucune des ${taskCount} tâches prévues ne sera créée.` : "Aucune tâche prévue ne sera créée.";
        const confirmed = await confirmDs(`Motif : « ${comment} ». ${warning}`, {
          title: "Rejeter cette proposition ?",
          confirmLabel: "Rejeter la proposition",
          danger: true,
        });
        if (!confirmed) {
          reviewButtons.forEach((item) => { item.disabled = false; });
          return;
        }
      }
      try {
        const updated = await ctx.dataSource.reviewProposal(ctx.projectId, decision, comment === "" ? undefined : comment, roadmap.id);
        if (updated === null) throw new Error("Ce plan n'est plus à examiner. Rechargez la page.");
        roadmap = updated;
        reviewErrorHtml = null;
        await refreshRoadmaps();
        await refreshTasks();
        paint();
        if (decision === "approve") {
          dsNotify(taskCount > 0 ? `Plan activé : ${plural(taskCount, "tâche créée", "tâches créées")}.` : "Plan activé.", "success");
        } else if (decision === "reject") {
          dsNotify("Proposition rejetée. Aucune tâche n'a été créée.", "success");
        } else {
          dsNotify("Retouches demandées.", "success");
        }
      } catch (error) {
        reviewErrorHtml = errorNotice("Décision refusée.", error);
        paint();
      }
    }));
    root.querySelectorAll<HTMLButtonElement>("[data-lifecycle]").forEach((button) => button.addEventListener("click", () => {
      const transition = button.dataset.lifecycle as RoadmapLifecycleTransition | undefined;
      if (transition === undefined || !(transition in LIFECYCLE_LABELS)) return;
      pendingLifecycle = transition;
      lifecycleErrorHtml = null;
      paint();
      root.querySelector<HTMLElement>("[data-lifecycle-comment], [data-lifecycle-confirm]")?.focus();
    }));
    root.querySelector<HTMLButtonElement>("[data-lifecycle-cancel]")?.addEventListener("click", () => {
      pendingLifecycle = null;
      lifecycleErrorHtml = null;
      paint();
    });
    root.querySelector<HTMLButtonElement>("[data-lifecycle-confirm]")?.addEventListener("click", async (event) => {
      if (roadmap === null || pendingLifecycle === null) return;
      const transition = pendingLifecycle;
      const commentField = root.querySelector<HTMLTextAreaElement>("[data-lifecycle-comment]");
      const comment = commentField?.value.trim() ?? "";
      const errorBox = root.querySelector<HTMLElement>("[data-lifecycle-error]");
      if (transition === "reopen" && comment === "") {
        if (errorBox !== null) errorBox.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Motif requis.</strong> Expliquez pourquoi le plan est rouvert.</div>`;
        commentField?.focus();
        return;
      }
      const confirmButton = event.currentTarget as HTMLButtonElement;
      confirmButton.disabled = true;
      try {
        roadmap = await ctx.dataSource.transitionRoadmap(roadmap, transition, comment === "" ? undefined : comment);
        pendingLifecycle = null;
        lifecycleErrorHtml = null;
        await refreshRoadmaps();
        paint();
        dsNotify(`Plan ${STATUS_LABELS[roadmap.status].toLowerCase()}.`, "success");
      } catch (error) {
        lifecycleErrorHtml = errorNotice("Action refusée.", error);
        if (error instanceof ApiError && error.errorCode === "version_conflict") {
          // Re-read so a retry carries the live version instead of failing again.
          try {
            roadmap = (await ctx.dataSource.load(ctx.projectId, roadmap.id)) ?? roadmap;
          } catch {
            /* keep the stale copy; the notice already asks for a reload */
          }
        }
        paint();
        const field = root.querySelector<HTMLTextAreaElement>("[data-lifecycle-comment]");
        if (field !== null) field.value = comment;
      }
    });
    root.querySelectorAll<HTMLButtonElement>("[data-proposal-review]").forEach((button) => button.addEventListener("click", async () => {
      if (roadmap === null || pendingProposal === null) return;
      const raw = button.dataset.proposalReview;
      if (raw !== "approve" && raw !== "request_changes" && raw !== "reject") return;
      const decision: RoadmapReviewDecision = raw;
      const commentField = root.querySelector<HTMLTextAreaElement>("[data-proposal-comment]");
      const comment = commentField?.value.trim() ?? "";
      const errorBox = root.querySelector<HTMLElement>("[data-proposal-error]");
      if (decision !== "approve" && comment === "") {
        const message = decision === "reject" ? "Écrivez un motif avant de rejeter." : "Écrivez un motif avant de demander des retouches.";
        if (errorBox !== null) {
          errorBox.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>${esc(message)}</strong></div>`;
        }
        commentField?.setAttribute("aria-invalid", "true");
        commentField?.focus();
        return;
      }
      commentField?.removeAttribute("aria-invalid");
      const proposalButtons = root.querySelectorAll<HTMLButtonElement>("[data-proposal-review]");
      proposalButtons.forEach((item) => { item.disabled = true; }); // avant la confirmation : un double clic n'empile pas deux modales
      if (decision === "reject") {
        const confirmed = await confirmDs(`Motif : « ${comment} ». La proposition sera rejetée ; les tâches existantes restent dans Tâches.`, {
          title: "Rejeter cette proposition ?",
          confirmLabel: "Rejeter la proposition",
          danger: true,
        });
        if (!confirmed) {
          proposalButtons.forEach((item) => { item.disabled = false; });
          return;
        }
      }
      try {
        const revisionNo = pendingProposal.revision.revision_no;
        const updated = await ctx.dataSource.reviewProposalRevision(ctx.projectId, revisionNo, decision, comment === "" ? undefined : comment, roadmap.id);
        if (updated !== null) roadmap = updated;
        pendingProposal = null;
        selectedKey = roadmap.current_step_key ?? selectedKey;
        paint();
        if (decision === "approve") dsNotify("Révision approuvée.", "success");
        else if (decision === "reject") dsNotify("Proposition rejetée.", "success");
        else dsNotify("Retouches demandées.", "success");
      } catch (error) {
        proposalButtons.forEach((item) => { item.disabled = false; });
        if (errorBox !== null) errorBox.innerHTML = errorNotice("Décision refusée.", error);
      }
    }));
  };

  paint();
}
