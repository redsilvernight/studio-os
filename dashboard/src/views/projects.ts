/**
 * Projets — liste en cartes et création guidée (fiche 21, maquette Atelier).
 *
 * - Cartes : tuile dossier, nom, pastille de santé (Avance, À débloquer,
 *   Calme), description, barre des tâches terminées et ligne d'agents.
 *   Le slug, l'UUID, la version et les horodatages ne sont rendus qu'en
 *   Mode Expert (aucun bloc « Mode Expert » en Simple).
 * - Sous-titre « N projets actifs · M agent au travail. », recherche locale
 *   et filtre segmenté Actifs/Archivés/Tous. Aucune mention technique sous
 *   la recherche : seul le nombre de projets affichés est annoncé.
 * - Création guidée en 3 étapes (nom, usage, premier pas). L'adresse courte
 *   est déduite du nom, jamais saisie obligatoirement ; elle reste modifiable
 *   dans le « Mode Expert » de la dernière étape. Aucun endpoint supplémentaire :
 *   `POST /projects` (admin/developer, Idempotency-Key par tentative) et
 *   `GET /auth/me` pour masquer l'action avant l'envoi.
 * - Filtre CLIENT-SIDE sur les projets déjà chargés (nom, description, slug)
 *   + filtre d'état, avec message de résultat.
 */
import { addPlanOwnerContact, planLimitFromError, planLimitHtml } from "./systemStates";
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { createProject, type Project, type ProjectCreate } from "../creationsApi";
import type { components } from "../openapi-schema";
import { newIdempotencyKey } from "../claimsApi";
import {
  closeDsDialog,
  dsBadge,
  dsEmptyState,
  dsField,
  focusDsErrorBox,
  dsModalHtml,
  dsNotify,
  dsPageHeader,
  dsProgress,
  dsSkeleton,
  openDsDialog,
} from "../ds/ds";
import { dsSegmented } from "../ds/lot1";
import { homeProjectHealth } from "./overview";
import { loadUiMode, type UiMode } from "../uiMode";
import { icon } from "../shell";
import { canProvisionProjects } from "../identityApi";
import { getPlatform } from "../platform";
import { selectProject } from "../store";
import { describeError, esc, fmtTime } from "../ui";
import { sfx } from "../format";
import { UI_LABEL } from "../language";

type Task = components["schemas"]["Task"];

export type ProjectStateFilter = "all" | "active" | "archived";

export interface ProjectsPageState {
  query: string;
  stateFilter: ProjectStateFilter;
}

/** Filtre client honnête : sous-chaîne insensible à la casse sur les données déjà chargées. */
export function filterProjects(projects: Project[], state: ProjectsPageState): Project[] {
  const query = state.query.trim().toLowerCase();
  return projects.filter((project) => {
    if (state.stateFilter === "active" && project.archived) return false;
    if (state.stateFilter === "archived" && !project.archived) return false;
    if (query === "") return true;
    const haystack = `${project.name}\n${project.description ?? ""}\n${project.slug}`.toLowerCase();
    return haystack.includes(query);
  });
}

/** Santé en mots simples (maquette Atelier) : Avance, À débloquer, Calme. */
const HEALTH_TONE: Record<"warning" | "success" | "idle", "warning" | "success" | "neutral"> = {
  warning: "warning",
  success: "success",
  idle: "neutral",
};

export function projectsLoadingHtml(): string {
  return `${dsPageHeader("Projets", "Retrouvez vos projets et leur avancement en un coup d'œil.")}${dsSkeleton(4)}`;
}

export function projectsUnauthenticatedHtml(): string {
  return (
    `${dsPageHeader("Projets", "Retrouvez vos projets et leur avancement en un coup d'œil.")}` +
    dsEmptyState(
      "Connectez-vous pour voir les projets",
      "Connectez-vous avec votre compte ou avec un code d'appareil pour charger la liste des projets.",
    )
  );
}

function toolbarHtml(state: ProjectsPageState, shown: number, total: number): string {
  return `<div class="projects-toolbar" role="search" aria-label="Filtrer les projets">` +
    `<div class="ds-search">${'<span class="ds-search-icon" aria-hidden="true">⌕</span>'}<label class="ds-sr-only" for="projects-filter">Rechercher un projet</label>` +
    `<input class="ds-input" type="search" id="projects-filter" name="q" value="${esc(state.query)}" placeholder="Rechercher un projet…" autocomplete="off" /></div>` +
    dsSegmented("projects-state", "État des projets", [
      { value: "active", label: "Actifs" },
      { value: "archived", label: "Archivés" },
      { value: "all", label: "Tous" },
    ], state.stateFilter) +
    `<p class="ds-sr-only" role="status" aria-live="polite">${shown} sur ${total} projet${sfx(total)}</p>` +
    `</div>`;
}

function expertDetailsHtml(project: Project): string {
  return `<details class="project-card-tech"><summary>Mode Expert</summary><dl>` +
    `<div><dt>Adresse courte</dt><dd><code class="mono">${esc(project.slug)}</code></dd></div>` +
    `<div><dt>Identifiant</dt><dd><code class="mono">${esc(project.id)}</code></dd></div>` +
    `<div><dt>Version</dt><dd>${project.version}</dd></div>` +
    `<div><dt>Créé le</dt><dd>${fmtTime(project.created_at)}</dd></div>` +
    `<div><dt>Mis à jour le</dt><dd>${fmtTime(project.updated_at)}</dd></div>` +
    `</dl></details>`;
}

function cardHeadHtml(project: Project, pill: string): string {
  return `<div class="project-card-head"><span class="project-card-tile" aria-hidden="true">${icon("folder")}</span>` +
    `<h2 class="project-card-title"><a href="#/projets/${esc(project.id)}" data-open="${esc(project.id)}">${esc(project.name)}</a></h2>${pill}</div>`;
}

function cardHtml(project: Project, tasks: Task[] | null, mode: UiMode): string {
  const rawDesc = (project.description ?? "").trim();
  const desc =
    rawDesc === "" ? `<p class="ds-list-sub">Sans description.</p>` : `<p class="project-card-desc">${esc(rawDesc)}</p>`;
  if (project.archived) {
    return `<li class="ds-card project-card">${cardHeadHtml(project, dsBadge(UI_LABEL.archived, "warning"))}` +
      `${desc}` +
      (mode === "expert" ? expertDetailsHtml(project) : "") +
      `</li>`;
  }
  const health = tasks === null ? null : homeProjectHealth(project.id, tasks);
  const pill = health === null ? "" : dsBadge(health.label, HEALTH_TONE[health.state]);
  const projectTasks = tasks === null ? null : tasks.filter((task) => task.project_id === project.id);
  if (projectTasks === null || projectTasks.length === 0) {
    const foot = projectTasks === null ? "" : `<p class="ds-list-sub">Rien en cours</p>`;
    return `<li class="ds-card project-card">${cardHeadHtml(project, pill)}${desc}${foot}` +
      (mode === "expert" ? expertDetailsHtml(project) : "") +
      `</li>`;
  }
  const done = projectTasks.filter((task) => task.status === "completed").length;
  const tasksLabel = `${done} tâche${sfx(done)} terminée${sfx(done)} sur ${projectTasks.length}`;
  const agents = new Set(
    projectTasks
      .filter((task) => task.status !== "completed" && task.claimed_by_agent_id !== null && task.claimed_by_agent_id !== undefined)
      .map((task) => task.claimed_by_agent_id as string),
  ).size;
  const agentLine = agents === 0 ? "Personne au travail" : `${agents} agent${sfx(agents)} au travail`;
  return `<li class="ds-card project-card">${cardHeadHtml(project, pill)}` +
    `${desc}` +
    dsProgress(done, projectTasks.length, tasksLabel) +
    `<p class="ds-list-sub">${esc(agentLine)}</p>` +
    (mode === "expert" ? expertDetailsHtml(project) : "") +
    `</li>`;
}

/** Adresse courte déduite du nom : lisible, stable, sans accent ni espace. */
export function projectSlugFromName(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug === "" ? "projet" : slug;
}

/** Conflit d'adresse : on retrie avec -2, -3… sans jamais dépasser 80 caractères. */
export const SLUG_CONFLICT_MAX_RETRIES = 4;

export function slugWithSuffix(base: string, attempt: number): string {
  const suffix = `-${attempt}`;
  return `${base.slice(0, 80 - suffix.length).replace(/-+$/, "")}${suffix}`;
}

export const PROJECT_WIZARD_STEPS = ["Nom", "Usage", "Premier pas"] as const;

const PROJECT_FOLDER_HINT = "Ses commits et ses branches seront suivis dès la création.";

/** Corps de la modale : trois étapes, deux champs utiles, Expert replié. */
export function projectCreateFormHtml(withFolder = false): string {
  const indicators = PROJECT_WIZARD_STEPS.map(
    (label, index) =>
      `<li data-wizard-indicator="${index + 1}"${index === 0 ? ' aria-current="step"' : ""}>${index + 1}. ${esc(label)}</li>`,
  ).join("");
  return `<form id="project-create-form" novalidate>` +
    `<ol class="project-wizard-steps" aria-label="Étapes de la création">${indicators}</ol>` +
    `<p class="ds-list-sub" data-wizard-caption>Étape 1 sur 3 · ${PROJECT_WIZARD_STEPS[0]}</p>` +
    `<section data-wizard-pane="1">` +
    dsField(
      "project-name",
      "Nom du projet",
      `<input class="ds-input" id="FIELD" name="name" required autocomplete="off" placeholder="Jeu Phare" />`,
      "Le nom suffit : l'adresse courte est créée pour vous.",
    ) +
    `<p class="project-slug-preview">Adresse courte : <code class="mono" data-project-slug-preview>${projectSlugFromName("")}</code> — modifiable en mode Expert.</p>` +
    (withFolder
      ? `<div class="ds-field"><span id="project-folder-label">Dossier du projet sur cet appareil (facultatif)</span>` +
        `<p><button class="ds-btn" type="button" data-project-folder aria-describedby="project-folder-label project-folder-status">Choisir un dossier…</button></p>` +
        `<p class="ds-list-sub" id="project-folder-status" role="status">${PROJECT_FOLDER_HINT}</p></div>`
      : "") +
    `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>${UI_LABEL.cancel}</button>` +
    `<button class="ds-btn ds-btn--primary" type="button" data-wizard-next>Continuer</button></div>` +
    `</section>` +
    `<section data-wizard-pane="2" hidden>` +
    dsField(
      "project-desc",
      UI_LABEL.descriptionOptional,
      `<textarea class="ds-textarea" id="FIELD" name="description" rows="3"></textarea>`,
      "Dites en une phrase à quoi sert ce projet. Vous pourrez revenir dessus plus tard.",
    ) +
    `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-wizard-back>Retour</button>` +
    `<button class="ds-btn ds-btn--primary" type="button" data-wizard-next>Continuer</button></div>` +
    `</section>` +
    `<section data-wizard-pane="3" hidden>` +
    `<fieldset class="project-wizard-first"><legend>Premier pas (facultatif)</legend>` +
    `<label><input type="radio" name="first-step" value="tasks" checked /> Créer une tâche</label>` +
    `<label><input type="radio" name="first-step" value="plan" /> Préparer un plan</label>` +
    `<label><input type="radio" name="first-step" value="later" /> Plus tard</label>` +
    `</fieldset>` +
    `<p class="ds-list-sub">Le projet est créé seul : le premier pas est un renvoi, jamais une écriture supplémentaire.</p>` +
    `<details class="project-wizard-expert"><summary>Mode Expert</summary>` +
    dsField(
      "project-slug",
      "Adresse courte",
      `<input class="ds-input" id="FIELD" name="slug" autocomplete="off" />`,
      "Déduite du nom. Modifiez-la seulement en cas de conflit.",
    ) +
    dsField(
      "project-repository",
      "Adresse du dépôt (facultative)",
      `<input class="ds-input" id="FIELD" name="repository" inputmode="url" placeholder="https://github.com/organisation/depot" autocomplete="off" />`,
      "Un dépôt déjà lié à un autre projet est refusé.",
    ) +
    `</details>` +
    `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-wizard-back>Retour</button>` +
    `<button class="ds-btn ds-btn--primary" type="submit" id="project-create-submit">Créer le projet</button></div>` +
    `</section>` +
    `<p class="ds-list-sub">Réservé aux propriétaires et administrateurs du studio. Un envoi répété ne crée pas de doublon.</p>` +
    `<div class="ds-field-error" id="project-create-error" role="alert" hidden></div>` +
    `</form>`;
}

export interface ProjectsPageData {
  projects: Project[];
  state: ProjectsPageState;
  authed: boolean;
  /** Tâches chargées pour dériver la santé ; null = indisponibles (pas de pastille). */
  tasks?: Task[] | null;
  /** Rôle lu via GET /auth/me : l'action de création est masquée sinon. */
  canCreate?: boolean;
  /** Mode d'affichage : le bloc « Mode Expert » des cartes n'est rendu qu'en expert. */
  mode?: UiMode;
}

/** Sous-titre de la maquette : projets actifs et agents au travail (données déjà chargées). */
export function projectsSubtitle(projects: Project[], tasks: Task[] | null | undefined): string {
  const active = projects.filter((project) => !project.archived);
  const base = `${active.length} projet${sfx(active.length)} actif${sfx(active.length)}`;
  if (tasks === null || tasks === undefined) return `${base}.`;
  const activeIds = new Set(active.map((project) => project.id));
  const agents = new Set(
    tasks
      .filter(
        (task) =>
          task.status !== "completed" &&
          activeIds.has(task.project_id) &&
          task.claimed_by_agent_id !== null &&
          task.claimed_by_agent_id !== undefined,
      )
      .map((task) => task.claimed_by_agent_id as string),
  ).size;
  return `${base} · ${agents} agent${sfx(agents)} au travail.`;
}

export function projectsPageHtml(data: ProjectsPageData): string {
  const canCreate = data.canCreate !== false;
  const mode = data.mode ?? "simple";
  const subtitle = projectsSubtitle(data.projects, data.tasks ?? null);
  const header = dsPageHeader(
    "Projets",
    subtitle,
    canCreate ? [{ label: "+ Nouveau projet", id: "project-new", variant: "primary" }] : [],
  );
  const hint = canCreate
    ? ""
    : `<p class="ds-list-sub">La création de projet est réservée aux propriétaires et administrateurs du studio.</p>`;
  const visible = filterProjects(data.projects, data.state);
  const toolbar = toolbarHtml(data.state, visible.length, data.projects.length);
  let body: string;
  if (data.projects.length === 0) {
    body = dsEmptyState(
      "Aucun projet accessible",
      canCreate
        ? "Créez votre premier projet, ou demandez l'accès à un projet existant."
        : "Demandez à un administrateur de vous donner accès à un projet ou d'en créer un.",
    );
  } else if (visible.length === 0) {
    body = dsEmptyState(
      "Aucun projet ne correspond à la recherche",
      "Modifiez ou effacez le filtre pour retrouver vos projets déjà chargés.",
    );
  } else {
    body = `<ul class="projects-grid">${visible.map((project) => cardHtml(project, data.tasks ?? null, mode)).join("")}</ul>`;
  }
  const dialog = canCreate
    ? dsModalHtml({ id: "project-create-dialog", title: "Nouveau projet", body: projectCreateFormHtml(getPlatform().mode === "desktop") })
    : "";
  return `<div class="projects">${header}${hint}${toolbar}${body}${dialog}</div>`;
}

async function fetchProjects(client: StudioClient): Promise<Project[]> {
  const result = await client.GET("/api/v1/projects");
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Santé indicative : un échec de chargement des tâches ne bloque jamais la liste. */
async function fetchTasks(client: StudioClient): Promise<Task[] | null> {
  try {
    const result = await client.GET("/api/v1/tasks", { params: { query: { limit: 100, offset: 0 } } });
    return result.response.ok && result.data !== undefined ? result.data : null;
  } catch {
    return null;
  }
}

/** Message humain du serveur, quand l'enveloppe d'erreur en fournit un. */
function createErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const details = error.details;
    if (details !== null && typeof details === "object") {
      const message = (details as { message?: unknown }).message;
      if (typeof message === "string" && message.trim() !== "") return message.trim();
    }
  }
  return describeError(error);
}

function setCreateError(root: HTMLElement, message: string): void {
  const node = root.querySelector("#project-create-error");
  if (node === null) return;
  node.classList.add("ds-field-error");
  if (message === "") {
    node.setAttribute("hidden", "");
    node.textContent = "";
  } else {
    node.removeAttribute("hidden");
    node.textContent = message;
    if (node instanceof HTMLElement) focusDsErrorBox(node);
  }
}

/** Fiche 16 / N4 : la limite du plan est une carte avec issue, pas une ligne d'erreur. */
function setCreateLimit(root: HTMLElement, error: unknown, onClose: () => void, client: StudioClient): boolean {
  const limit = planLimitFromError(error);
  const node = root.querySelector<HTMLElement>("#project-create-error");
  if (limit === null || node === null) return false;
  node.classList.remove("ds-field-error");
  node.removeAttribute("hidden");
  node.innerHTML = planLimitHtml(limit);
  node.querySelector("#plan-limit-close")?.addEventListener("click", onClose);
  node.querySelector("#plan-limit-subscribe")?.addEventListener("click", onClose);
  void addPlanOwnerContact(node, client);
  return true;
}

function bindCreateDialog(root: HTMLElement, client: StudioClient, refresh: () => Promise<void>): void {
  const dialogId = "project-create-dialog";
  const form = root.querySelector<HTMLFormElement>("#project-create-form");
  if (form === null) return;
  const panes = [...form.querySelectorAll<HTMLElement>("[data-wizard-pane]")];
  const indicators = [...form.querySelectorAll<HTMLElement>("[data-wizard-indicator]")];
  const caption = form.querySelector<HTMLElement>("[data-wizard-caption]");
  const preview = form.querySelector<HTMLElement>("[data-project-slug-preview]");
  const nameInput = form.querySelector<HTMLInputElement>("#project-name");
  const slugInput = form.querySelector<HTMLInputElement>("#project-slug");
  const submit = form.querySelector<HTMLButtonElement>("#project-create-submit");
  let step = 1;
  let slugManuallyEdited = false;
  const folderStatus = form.querySelector<HTMLElement>("#project-folder-status");
  let folder: string | null = null;
  let checkingFolder = false;
  // Change à chaque remise à zéro : un choix lancé avant ne vaut plus.
  let folderRound = 0;

  /** La création attend la vérification : sinon le dossier serait perdu sans un mot. */
  const setCheckingFolder = (checking: boolean): void => {
    checkingFolder = checking;
    form.querySelectorAll<HTMLButtonElement>("[data-project-folder], [data-wizard-next]").forEach((button) => {
      button.disabled = checking;
    });
  };

  const chooseFolder = async (): Promise<void> => {
    const round = folderRound;
    const [{ pickWorkspaceFolder }, { isFolderLinked, listIgnoredWorkspaces, listWorkspaces, sameFolder }] = await Promise.all([
      import("./workspacesPage"),
      import("../workspaces/api"),
    ]);
    const picked = await pickWorkspaceFolder();
    if (round !== folderRound || picked.kind === "cancelled" || folderStatus === null) return;
    folder = null;
    folderStatus.textContent = "Vérification du dossier…";
    if (picked.kind !== "selected") {
      folderStatus.textContent = "Le dossier n'a pas pu être sélectionné. Réessayez ou créez le projet sans dossier.";
      return;
    }
    const linked = await listWorkspaces(getPlatform());
    if (round !== folderRound) return;
    if (linked.ok && isFolderLinked(linked.value, picked.path)) {
      folderStatus.textContent = `« ${picked.displayName} » est déjà lié à un autre projet. Choisissez un autre dossier.`;
      return;
    }
    const ignored = await listIgnoredWorkspaces(getPlatform());
    if (round !== folderRound) return;
    if (ignored.ok && ignored.value.some((item) => sameFolder(item.root, picked.path))) {
      folderStatus.textContent = `« ${picked.displayName} » est déjà lié à un projet, par une ancienne adresse du serveur. Reprenez son suivi dans Réglages, Dossiers du projet.`;
      return;
    }
    folder = picked.path;
    folderStatus.textContent = `Dossier choisi : ${picked.displayName}. ${PROJECT_FOLDER_HINT}`;
  };

  /** Le projet existe déjà : un échec de liaison se dit, sans masquer la création. */
  const followFolder = async (root: string, project: Project): Promise<void> => {
    const failure = "Dossier non suivi : ouvrez une session IA dans ce dossier, puis liez-le depuis Réglages, Dossiers du projet.";
    try {
      const { linkProjectFolder } = await import("../workspaces/api");
      const result = await linkProjectFolder(client, getPlatform(), { root, projectId: project.id, projectSlug: project.slug });
      if (result.ok) dsNotify("Dossier lié : ses prochains commits remonteront dans le projet.", "success");
      else dsNotify(`${result.message} ${failure}`, "warning");
    } catch {
      dsNotify(failure, "warning");
    }
  };

  const showStep = (next: number): void => {
    step = next;
    panes.forEach((pane) => {
      const active = pane.dataset["wizardPane"] === String(step);
      if (active) pane.removeAttribute("hidden");
      else pane.setAttribute("hidden", "");
    });
    indicators.forEach((indicator) => {
      if (Number(indicator.dataset["wizardIndicator"]) === step) indicator.setAttribute("aria-current", "step");
      else indicator.removeAttribute("aria-current");
    });
    if (caption !== null) caption.textContent = `Étape ${step} sur 3 · ${PROJECT_WIZARD_STEPS[step - 1]}`;
    const focusTarget =
      step === 1 ? nameInput : step === 2 ? form.querySelector<HTMLTextAreaElement>("#project-desc") : submit;
    focusTarget?.focus();
  };

  const syncSlug = (): void => {
    const name = nameInput?.value ?? "";
    const slug = projectSlugFromName(name);
    if (slugInput !== null && !slugManuallyEdited) slugInput.value = slug;
    if (preview !== null) preview.textContent = slugManuallyEdited ? (slugInput?.value ?? slug) : slug;
  };

  const reset = (): void => {
    form.reset();
    folder = null;
    folderRound += 1;
    if (folderStatus !== null) folderStatus.textContent = PROJECT_FOLDER_HINT;
    slugManuallyEdited = false;
    syncSlug();
    setCreateError(root, "");
    if (submit !== null) {
      submit.disabled = false;
      submit.classList.remove("ds-btn--loading");
      submit.textContent = "Créer le projet";
    }
    showStep(1);
  };

  root.querySelector<HTMLElement>("#project-new")?.addEventListener("click", (event) => {
    reset();
    openDsDialog(root, dialogId, event.currentTarget instanceof HTMLElement ? event.currentTarget : null);
    nameInput?.focus();
  });
  form.querySelector("[data-project-folder]")?.addEventListener("click", () => {
    if (checkingFolder) return;
    setCheckingFolder(true);
    void chooseFolder()
      .catch(() => {
        folder = null;
        if (folderStatus !== null) folderStatus.textContent = "Le dossier n'a pas pu être vérifié. Réessayez ou créez le projet sans dossier.";
      })
      .finally(() => {
        setCheckingFolder(false);
        // Désactiver le bouton lui a pris le focus ; ne le rendre que s'il s'est perdu.
        if (document.activeElement === document.body) form.querySelector<HTMLButtonElement>("[data-project-folder]")?.focus();
      });
  });
  nameInput?.addEventListener("input", syncSlug);
  slugInput?.addEventListener("input", () => {
    slugManuallyEdited = slugInput.value.trim() !== projectSlugFromName(nameInput?.value ?? "");
    if (preview !== null) preview.textContent = slugInput.value;
  });
  form.querySelectorAll<HTMLButtonElement>("[data-wizard-next]").forEach((button) => {
    button.addEventListener("click", () => showStep(Math.min(step + 1, 3)));
  });
  form.querySelectorAll<HTMLButtonElement>("[data-wizard-back]").forEach((button) => {
    button.addEventListener("click", () => showStep(Math.max(step - 1, 1)));
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (checkingFolder) return;
    if (step < 3) {
      showStep(step + 1);
      return;
    }
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    const derived = projectSlugFromName(name);
    const input: ProjectCreate = {
      slug: String(data.get("slug") ?? "").trim() || derived,
      name,
      description: (() => {
        const raw = String(data.get("description") ?? "").trim();
        return raw === "" ? null : raw;
      })(),
      // Champ facultatif : absent (null) = projet créé sans dépôt.
      repository: (() => {
        const raw = String(data.get("repository") ?? "").trim();
        return raw === "" ? null : raw;
      })(),
    };
    if (input.name === "") {
      setCreateError(root, UI_LABEL.titleRequired.replace("titre", "nom du projet"));
      showStep(1);
      return;
    }
    if (submit !== null) {
      submit.disabled = true;
      submit.classList.add("ds-btn--loading");
      submit.textContent = "Création en cours…";
    }
    setCreateError(root, "");

    // Une clé fraîche par tentative : chaque corps (adresse) diffère, donc
    // aucun rejeu d'idempotence ne peut créer un doublon. En cas de conflit
    // d'adresse, on propose -2, -3… et on n'affiche l'erreur serveur que si
    // toutes les tentatives échouent.
    const send = async (slug: string, attempt: number): Promise<void> => {
      try {
        const created = await createProject(client, { ...input, slug }, newIdempotencyKey());
        closeDsDialog(root, dialogId);
        dsNotify(`Projet « ${created.name} » créé.`, "success");
        if (folder !== null) void followFolder(folder, created);
        if (slug !== input.slug) dsNotify(`Adresse courte ajustée : ${slug}.`, "info");
        void refresh().then(() => {
          root.querySelector<HTMLElement>("#project-new")?.focus();
        });
      } catch (error: unknown) {
        if (
          error instanceof ApiError &&
          error.status === 409 &&
          error.errorCode === "conflict" &&
          attempt <= SLUG_CONFLICT_MAX_RETRIES
        ) {
          const next = slugWithSuffix(input.slug, attempt + 1);
          if (slugInput !== null) slugInput.value = next;
          if (preview !== null) preview.textContent = next;
          setCreateError(root, `Adresse « ${slug} » déjà utilisée. Nouvelle tentative : ${next}.`);
          if (submit !== null) submit.textContent = `Nouvelle tentative (${next})…`;
          await send(next, attempt + 1);
          return;
        }
        const hint =
          error instanceof ApiError && error.status === 409 ? "Ouvrez le Mode Expert pour choisir une autre adresse. " : "";
        if (!setCreateLimit(root, error, () => closeDsDialog(root, dialogId), client)) {
          setCreateError(root, hint + createErrorMessage(error));
        }
        if (submit !== null) {
          submit.disabled = false;
          submit.classList.remove("ds-btn--loading");
          submit.textContent = "Créer le projet";
        }
      }
    };

    void send(input.slug, 1);
  });
}

export async function renderProjects(root: HTMLElement, ctx: { client: StudioClient; authed: boolean }): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = projectsUnauthenticatedHtml();
    return;
  }
  root.innerHTML = projectsLoadingHtml();
  let projects: Project[];
  try {
    projects = await fetchProjects(ctx.client);
  } catch (error) {
    root.innerHTML =
      `${dsPageHeader("Projets", "Retrouvez vos projets et leur avancement en un coup d'œil.")}` +
      `<div class="ds-notice ds-notice--danger" role="alert"><strong>Projets indisponibles.</strong>${esc(describeError(error))}</div>`;
    return;
  }
  const state: ProjectsPageState = { query: "", stateFilter: "active" };
  let tasks: Task[] | null = await fetchTasks(ctx.client);
  const canCreate = await canProvisionProjects(ctx.client);

  const paint = (): void => {
    root.innerHTML = projectsPageHtml({ projects, state, authed: ctx.authed, tasks, canCreate, mode: loadUiMode() });
    bind();
  };

  const refresh = async (): Promise<void> => {
    try {
      projects = await fetchProjects(ctx.client);
    } catch {
      return;
    }
    tasks = await fetchTasks(ctx.client);
    paint();
  };

  // Le mode Simple/Expert change l'en-tête et les cartes : on repeint sans recharger.
  if (root.dataset["projectsModeWired"] !== "1") {
    root.dataset["projectsModeWired"] = "1";
    document.addEventListener("ui-mode-change", () => {
      if (!root.isConnected) return;
      if (root.querySelector(".projects") === null) return;
      paint();
    });
  }

  const bind = (): void => {
    root.querySelectorAll<HTMLAnchorElement>("[data-open]").forEach((link) => {
      link.addEventListener("click", () => {
        selectProject(link.dataset["open"] ?? null);
      });
    });
    const filter = root.querySelector<HTMLInputElement>("#projects-filter");
    filter?.addEventListener("input", () => {
      state.query = filter.value;
      paint();
      const next = root.querySelector<HTMLInputElement>("#projects-filter");
      if (next !== null) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
    });
    root.querySelectorAll<HTMLInputElement>('input[name="projects-state"]').forEach((radio) => {
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        state.stateFilter = radio.value as ProjectStateFilter;
        paint();
        root.querySelector<HTMLInputElement>('input[name="projects-state"]:checked')?.focus();
      });
    });
    bindCreateDialog(root, ctx.client, refresh);
  };

  paint();
}
