import type {
  Roadmap,
  RoadmapDocument,
  RoadmapDocumentPhase,
  RoadmapDocumentStep,
  RoadmapDocumentTask,
  RoadmapMetadata,
  RoadmapPhase,
  RoadmapStep,
} from "./roadmapTypes";
import { BRIEF_FIELDS, filledBrief, type TaskBrief } from "./taskBrief";

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_KEY_PATTERN = /(password|secret|token|credential|api[-_]?key|private[-_]?key|authorization|path|local[-_]?path)/i;
const PRIVATE_PATH_PATTERN = /(?:file:\/\/|(?:^|[\s"'])(?:[A-Za-z]:[\\/]|\/(?:home|Users|etc|var|tmp)\/))/i;
const ROOT_FIELDS = ["format", "title", "objective", "context", "metadata", "phases", "exported_at", "revision_no"] as const;
const PHASE_FIELDS = ["key", "title", "objective", "steps"] as const;
const STEP_FIELDS = ["key", "title", "objective", "context", "instructions", "acceptance_criteria", "notes", "metadata", "depends_on", "tasks"] as const;
const TASK_FIELDS = ["hydration_key", "title", "description", ...BRIEF_FIELDS.map((field) => field.key)] as const;

/** Libellés lisibles des champs obligatoires, pour les messages du mode Simple. */
const FIELD_LABELS: Record<string, string> = {
  format: "format",
  title: "titre",
  objective: "objectif",
  context: "contexte",
  metadata: "informations complémentaires",
  phases: "phases",
  exported_at: "date d'export",
  revision_no: "numéro de révision",
  key: "clé",
  steps: "étapes",
  acceptance_criteria: "critères d'acceptation",
  depends_on: "dépendances",
  tasks: "tâches",
  hydration_key: "identifiant de tâche",
  description: "description",
};

/**
 * Erreur de validation d'un plan. `message` garde le chemin technique pour le
 * mode Expert ; `userMessage` est la phrase lisible affichée en mode Simple.
 */
export class RoadmapDocumentError extends Error {
  readonly path: string;
  readonly userMessage: string;

  constructor(path: string, message: string, userMessage: string) {
    super(`Document de plan invalide à ${path} : ${message}`);
    this.name = "RoadmapDocumentError";
    this.path = path;
    this.userMessage = userMessage;
  }
}

function fail(path: string, message: string, userMessage: string = message): never {
  throw new RoadmapDocumentError(path, message, userMessage);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(path, "un objet était attendu", "La structure du plan est incorrecte.");
  }
  return value as Record<string, unknown>;
}

function exact(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, "champ inconnu", `Le champ « ${key} » n'est pas reconnu.`);
  }
  for (const key of required) {
    if (!(key in value)) {
      fail(`${path}.${key}`, "champ obligatoire absent", `Le champ « ${FIELD_LABELS[key] ?? key} » est obligatoire.`);
    }
  }
}

function text(value: unknown, path: string, max: number, nullable = false): string | null {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    fail(path, `texte de 1 à ${max} caractères attendu`, `Ce texte doit contenir entre 1 et ${max} caractères.`);
  }
  if (PRIVATE_PATH_PATTERN.test(value)) {
    fail(path, "les chemins de fichiers privés sont interdits", "Les chemins de fichiers locaux ne sont pas autorisés dans un plan.");
  }
  return value;
}

function key(value: unknown, path: string): string {
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) {
    fail(
      path,
      "clé invalide",
      `La clé « ${String(value)} » n'est pas valide. Utilisez lettres, chiffres, point, tiret ou souligné.`,
    );
  }
  return value;
}

function metadata(value: unknown, path: string): RoadmapMetadata {
  const source = record(value, path);
  if (Object.keys(source).length > 20) {
    fail(path, "20 clés de métadonnées maximum", "Un plan ne peut porter que 20 informations complémentaires.");
  }
  const result: RoadmapMetadata = {};
  for (const [name, item] of Object.entries(source)) {
    if (name.length < 1 || name.length > 64) {
      fail(`${path}.${name}`, "clé de métadonnée de 1 à 64 caractères attendue", "Une information complémentaire a un nom trop long.");
    }
    if (SECRET_KEY_PATTERN.test(name)) {
      fail(`${path}.${name}`, "clé de métadonnée évoquant un secret", `L'information « ${name} » évoque un secret : retirez-la du plan.`);
    }
    if (item !== null && !["string", "number", "boolean"].includes(typeof item)) {
      fail(`${path}.${name}`, "valeur de métadonnée scalaire attendue", `L'information « ${name} » doit être un texte, un nombre ou un booléen.`);
    }
    if (typeof item === "number" && !Number.isFinite(item)) {
      fail(`${path}.${name}`, "nombre de métadonnée fini attendu", `Le nombre de l'information « ${name} » n'est pas valide.`);
    }
    if (typeof item === "string" && (item.length > 500 || PRIVATE_PATH_PATTERN.test(item))) {
      fail(`${path}.${name}`, "valeur de métadonnée non sûre", `L'information « ${name} » contient un chemin ou un texte trop long.`);
    }
    Object.defineProperty(result, name, {
      configurable: true,
      enumerable: true,
      value: item as string | number | boolean | null,
      writable: true,
    });
  }
  return result;
}

function stringList(value: unknown, path: string, maxItems: number, itemMax: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    fail(path, `liste de ${maxItems} éléments maximum attendue`, `Cette liste ne peut pas dépasser ${maxItems} éléments.`);
  }
  return value.map((item, index) => text(item, `${path}[${index}]`, itemMax) as string);
}

function parseBrief(source: Record<string, unknown>, path: string): TaskBrief {
  return filledBrief(Object.fromEntries(
    BRIEF_FIELDS.map(({ key: name, max, items }) => [
      name,
      items === undefined
        ? text(source[name] ?? null, `${path}.${name}`, max, true)
        : stringList(source[name] ?? [], `${path}.${name}`, items, max),
    ]),
  ));
}

function parseTask(value: unknown, path: string): RoadmapDocumentTask {
  const source = record(value, path);
  exact(source, TASK_FIELDS, ["hydration_key", "title"], path);
  return {
    hydration_key: key(source.hydration_key, `${path}.hydration_key`),
    title: text(source.title, `${path}.title`, 200) as string,
    description: text(source.description ?? null, `${path}.description`, 4_000, true),
    ...parseBrief(source, path),
  };
}

function parseStep(value: unknown, path: string): RoadmapDocumentStep {
  const source = record(value, path);
  exact(source, STEP_FIELDS, ["key", "title"], path);
  const taskValues = source.tasks ?? [];
  if (!Array.isArray(taskValues) || taskValues.length > 20) {
    fail(`${path}.tasks`, "20 tâches maximum par étape", "Une étape ne peut pas prévoir plus de 20 tâches.");
  }
  const tasks = taskValues.map((item, index) => parseTask(item, `${path}.tasks[${index}]`));
  const hydrationKeys = new Set<string>();
  for (const task of tasks) {
    if (hydrationKeys.has(task.hydration_key)) {
      fail(
        `${path}.tasks`,
        `duplicate hydration_key ${task.hydration_key}`,
        `La tâche prévue « ${task.title} » apparaît deux fois dans la même étape.`,
      );
    }
    hydrationKeys.add(task.hydration_key);
  }
  return {
    key: key(source.key, `${path}.key`),
    title: text(source.title, `${path}.title`, 200) as string,
    objective: text(source.objective ?? null, `${path}.objective`, 2_000, true),
    context: text(source.context ?? null, `${path}.context`, 4_000, true),
    instructions: text(source.instructions ?? null, `${path}.instructions`, 8_000, true),
    acceptance_criteria: stringList(source.acceptance_criteria ?? [], `${path}.acceptance_criteria`, 20, 500),
    notes: text(source.notes ?? null, `${path}.notes`, 4_000, true),
    metadata: metadata(source.metadata ?? {}, `${path}.metadata`),
    depends_on: stringList(source.depends_on ?? [], `${path}.depends_on`, 20, 64).map((item, index) => key(item, `${path}.depends_on[${index}]`)),
    tasks,
  };
}

function parsePhase(value: unknown, path: string): RoadmapDocumentPhase {
  const source = record(value, path);
  exact(source, PHASE_FIELDS, ["key", "title"], path);
  const stepValues = source.steps ?? [];
  if (!Array.isArray(stepValues) || stepValues.length > 50) {
    fail(`${path}.steps`, "50 étapes maximum par phase", "Une phase ne peut pas contenir plus de 50 étapes.");
  }
  return {
    key: key(source.key, `${path}.key`),
    title: text(source.title, `${path}.title`, 200) as string,
    objective: text(source.objective ?? null, `${path}.objective`, 2_000, true),
    steps: stepValues.map((item, index) => parseStep(item, `${path}.steps[${index}]`)),
  };
}

function validateGraph(document: RoadmapDocument): void {
  const phaseKeys = new Set<string>();
  const steps = document.phases.flatMap((phase) => phase.steps);
  if (steps.length > 300) {
    fail("$.phases", "300 étapes maximum au total", "Un plan ne peut pas contenir plus de 300 étapes.");
  }
  let taskCount = 0;
  for (const phase of document.phases) {
    if (phaseKeys.has(phase.key)) {
      fail("$.phases", `duplicate phase key ${phase.key}`, `La phase « ${phase.title} » apparaît deux fois.`);
    }
    phaseKeys.add(phase.key);
    taskCount += phase.steps.reduce((sum, step) => sum + step.tasks.length, 0);
  }
  if (taskCount > 500) {
    fail("$.phases", "500 tâches maximum au total", "Un plan ne peut pas prévoir plus de 500 tâches.");
  }
  const byKey = new Map<string, RoadmapDocumentStep>();
  for (const step of steps) {
    if (byKey.has(step.key)) {
      fail("$.phases", `duplicate step key ${step.key}`, `L'étape « ${step.title} » apparaît deux fois.`);
    }
    byKey.set(step.key, step);
  }
  for (const step of steps) {
    const dependencies = new Set<string>();
    for (const dependency of step.depends_on) {
      if (!byKey.has(dependency)) {
        fail(
          `$.steps.${step.key}.depends_on`,
          `unknown dependency ${dependency}`,
          `L'étape « ${step.title} » dépend d'une étape introuvable.`,
        );
      }
      if (dependency === step.key) {
        fail(`$.steps.${step.key}.depends_on`, "self dependency", `L'étape « ${step.title} » ne peut pas dépendre d'elle-même.`);
      }
      if (dependencies.has(dependency)) {
        fail(
          `$.steps.${step.key}.depends_on`,
          `duplicate dependency ${dependency}`,
          `L'étape « ${step.title} » répète une dépendance.`,
        );
      }
      dependencies.add(dependency);
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (stepKey: string): void => {
    if (visiting.has(stepKey)) {
      fail("$.phases", "dependency cycle", `Les dépendances forment un cercle autour de l'étape « ${byKey.get(stepKey)?.title ?? stepKey} ».`);
    }
    if (visited.has(stepKey)) return;
    visiting.add(stepKey);
    for (const dependency of byKey.get(stepKey)?.depends_on ?? []) visit(dependency);
    visiting.delete(stepKey);
    visited.add(stepKey);
  };
  for (const stepKey of byKey.keys()) visit(stepKey);
}

export function validateRoadmapDocument(value: unknown): RoadmapDocument {
  const source = record(value, "$");
  exact(source, ROOT_FIELDS, ["title"], "$");
  if ((source.format ?? "studio.roadmap/v1") !== "studio.roadmap/v1") {
    fail("$.format", "unsupported format", "Ce fichier n'est pas un plan Studio'OS (format attendu : studio.roadmap/v1).");
  }
  const phaseValues = source.phases ?? [];
  if (!Array.isArray(phaseValues) || phaseValues.length > 30) {
    fail("$.phases", "30 phases maximum", "Un plan ne peut pas contenir plus de 30 phases.");
  }
  let exportedAt: string | null = null;
  if (source.exported_at !== null && source.exported_at !== undefined) {
    if (typeof source.exported_at !== "string" || !Number.isFinite(Date.parse(source.exported_at))) {
      fail("$.exported_at", "horodatage ISO ou null attendu", "La date d'export du plan n'est pas valide.");
    }
    exportedAt = source.exported_at;
  }
  if (source.revision_no !== null && source.revision_no !== undefined && !Number.isInteger(source.revision_no)) {
    fail("$.revision_no", "entier ou null attendu", "Le numéro de révision du plan n'est pas valide.");
  }
  const document: RoadmapDocument = {
    format: "studio.roadmap/v1",
    title: text(source.title, "$.title", 200) as string,
    objective: text(source.objective ?? null, "$.objective", 2_000, true),
    context: text(source.context ?? null, "$.context", 4_000, true),
    metadata: metadata(source.metadata ?? {}, "$.metadata"),
    phases: phaseValues.map((item, index) => parsePhase(item, `$.phases[${index}]`)),
    exported_at: exportedAt,
    revision_no: (source.revision_no ?? null) as number | null,
  };
  validateGraph(document);
  return document;
}

export function parseRoadmapDocument(textValue: string): RoadmapDocument {
  let value: unknown;
  try {
    value = JSON.parse(textValue);
  } catch {
    throw new RoadmapDocumentError("$", "JSON malformé", "Le fichier n'est pas un JSON valide.");
  }
  return validateRoadmapDocument(value);
}

export function serializeRoadmapDocument(document: RoadmapDocument): string {
  return `${JSON.stringify(validateRoadmapDocument(document), null, 2)}\n`;
}

export function roadmapToDocument(roadmap: Roadmap): RoadmapDocument {
  const document: RoadmapDocument = {
    format: "studio.roadmap/v1",
    title: roadmap.title,
    objective: roadmap.objective,
    context: roadmap.context,
    metadata: { ...roadmap.metadata },
    phases: (roadmap.phases ?? []).map((phase) => ({
      key: phase.key,
      title: phase.title,
      objective: phase.objective,
      steps: (phase.steps ?? []).map((step) => ({
        key: step.key,
        title: step.title,
        objective: step.objective,
        context: step.context,
        instructions: step.instructions,
        acceptance_criteria: [...step.acceptance_criteria],
        notes: step.notes,
        metadata: { ...step.metadata },
        depends_on: [...step.depends_on],
        tasks: step.tasks.map((task) => ({
          hydration_key: task.hydration_key,
          title: task.title,
          description: task.description,
          ...filledBrief(task),
        })),
      })),
    })),
    exported_at: null,
    revision_no: roadmap.revision_no,
  };
  return validateRoadmapDocument(document);
}

/** A phase counts as done when it holds steps and every step is done or skipped. */
export function isRoadmapPhaseDone(phase: RoadmapPhase): boolean {
  const steps = phase.steps ?? [];
  if (steps.length === 0) return false;
  return steps.every((step) => step.state === "done" || step.state === "skipped");
}

/** Current step: explicit `current_step_key`, else in-progress, else available, else first open step. */
export function findRoadmapCurrentStep(roadmap: Roadmap): RoadmapStep | null {
  const steps = (roadmap.phases ?? []).flatMap((phase) => phase.steps ?? []);
  if (steps.length === 0) return null;
  if (roadmap.current_step_key !== undefined && roadmap.current_step_key !== null) {
    const targeted = steps.find((step) => step.key === roadmap.current_step_key);
    if (targeted !== undefined) return targeted;
  }
  return (
    steps.find((step) => step.state === "in_progress") ??
    steps.find((step) => step.available === true && step.state !== "done" && step.state !== "skipped") ??
    steps.find((step) => step.state !== "done" && step.state !== "skipped") ??
    steps[0] ??
    null
  );
}

/** Focused reading of a roadmap: current step, its phase, done vs open phases, next and blocked steps. */
export interface RoadmapFocus {
  currentKey: string | null;
  currentPhaseKey: string | null;
  currentPhaseIndex: number;
  donePhaseKeys: string[];
  openPhaseKeys: string[];
  nextKeys: string[];
  blockedKeys: string[];
}

export function getRoadmapFocus(roadmap: Roadmap): RoadmapFocus {
  const phases = roadmap.phases ?? [];
  const steps = phases.flatMap((phase) => phase.steps ?? []);
  const current = findRoadmapCurrentStep(roadmap);
  const currentKey = current?.key ?? null;
  let currentPhaseKey: string | null = null;
  let currentPhaseIndex = -1;
  if (currentKey !== null) {
    const found = phases.findIndex((phase) => (phase.steps ?? []).some((step) => step.key === currentKey));
    if (found >= 0) {
      currentPhaseIndex = found;
      currentPhaseKey = phases[found]?.key ?? null;
    }
  }
  const donePhaseKeys = phases.filter(isRoadmapPhaseDone).map((phase) => phase.key);
  const doneSet = new Set(donePhaseKeys);
  const openPhaseKeys = phases.filter((phase) => !doneSet.has(phase.key)).map((phase) => phase.key);
  const nextKeys = steps
    .filter((step) => step.key !== currentKey && step.available === true && step.state !== "done" && step.state !== "skipped")
    .map((step) => step.key);
  const blockedKeys = steps
    .filter((step) => step.state === "blocked" || (step.waiting_on?.length ?? 0) > 0)
    .map((step) => step.key);
  return { currentKey, currentPhaseKey, currentPhaseIndex, donePhaseKeys, openPhaseKeys, nextKeys, blockedKeys };
}
