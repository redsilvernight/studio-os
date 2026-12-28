import type { StudioClient } from "../api";
import { getPlatform, type PickResult, type Platform } from "../platform";
import type {
  DetectedRepositoryView,
  IdentityView,
  IgnoredWorkspaceView,
  LocalWorkspaceConfig,
  WorkspaceStatus,
} from "../platform/generated/local-contracts.generated";
import { DESKTOP_DOWNLOAD_URL } from "../config";
import { confirmDs } from "../ds/confirm";
import { canProvisionStudio, fetchIdentity, type AuthIdentity } from "../identityApi";
import { describeError, esc } from "../ui";
import { settingsPageHeader } from "./settings";
import { paintIgnoredAlert } from "../ignoredWorkspaces";
import {
  adoptWorkspace,
  confirmRoots,
  detachWorkspace,
  detectedFolderName,
  findLinkedWorkspace,
  linkDetectedRepository,
  listDetectedRepositories,
  listIgnoredWorkspaces,
  listWorkspaces,
  saveWorkspaceConfig,
  workspaceErrorMessage,
} from "../workspaces/api";
import {
  toWorkspaceViewModel,
  workspaceDetailHtml,
  workspaceListHtml,
  type WorkspaceHealthView,
} from "../workspaces/workspaces";

export type FolderPickOutcome =
  | { kind: "selected"; path: string; displayName: string }
  | { kind: "cancelled" }
  | { kind: "unavailable" }
  | { kind: "error"; code: string };

type Project = { id: string; name: string; slug: string };
export interface WorkspacesContext { client: StudioClient; authed: boolean }
export interface PageState {
  items: WorkspaceStatus[];
  detected: DetectedRepositoryView[];
  ignored: IgnoredWorkspaceView[];
  projects: Project[];
  identity: IdentityView | null;
  role: string | null;
  outcome: FolderPickOutcome | null;
  selectedProject: string;
  error: string;
  notice: string;
  busy: boolean;
  linking: string | null;
  editing: string | null;
}

/** La liaison suit `can_provision` côté serveur (`role` : rôle de compte). */
export function canLinkDetected(role: AuthIdentity["role"] | null): boolean {
  return role !== null && canProvisionStudio({ role });
}

/** Motif d'enregistrement en phrase FR fixe, jamais de jargon machine. */
export function detectedReasonLabel(reason: string): string {
  switch (reason) {
    case "not_found": return "Dépôt inconnu du serveur";
    case "ambiguous": return "Dépôt lié à plusieurs projets";
    case "server_unreachable": return "Serveur injoignable lors de la détection";
    case "server_error": return "Erreur serveur lors de la détection";
    default: return "Dépôt non suivi";
  }
}

export type RepairAction = "confirm_candidate" | "choose_folder" | "restore_access" | "detach" | "reload";

const REPAIR_LABELS: Readonly<Record<RepairAction, string>> = {
  confirm_candidate: "Confirmer ce nouvel emplacement",
  choose_folder: "Choisir un autre dossier",
  restore_access: "Rétablir l'accès",
  detach: "Dissocier",
  reload: "Actualiser",
};

/**
 * Fiche 17 (GATE) : tout état autre que « Prêt » propose au moins une
 * réparation réelle, sans quitter l'écran.
 */
export function repairActionsFor(health: WorkspaceHealthView, hasCandidate: boolean): RepairAction[] {
  switch (health) {
    case "valid": return [];
    case "moved": return [...(hasCandidate ? ["confirm_candidate" as const] : []), "choose_folder", "detach"];
    case "inaccessible": return ["restore_access", "choose_folder", "detach"];
    case "config_invalid": return ["choose_folder", "detach"];
    case "project_unavailable": return ["detach"];
    case "config_missing": return ["reload"];
  }
}

function repairButtonsHtml(workspaceId: string, actions: RepairAction[], busy: boolean): string {
  if (actions.length === 0) return "";
  return `<div class="ws-repair">${actions.map((action, index) =>
    `<button type="button" class="ds-btn${index === 0 ? " ds-btn--primary" : ""}" data-workspace-repair="${action}" data-workspace-id="${esc(workspaceId)}"${busy ? " disabled" : ""}>${esc(REPAIR_LABELS[action])}</button>`,
  ).join("")}</div>`;
}

export function toFolderOutcome(result: PickResult): FolderPickOutcome {
  switch (result.status) {
    case "selected": {
      const path = typeof result.path === "string" ? result.path : "";
      if (path === "" || path.length > 4096 || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path)) return { kind: "error", code: "invalid_selection" };
      return { kind: "selected", path, displayName: result.display_name };
    }
    case "cancelled": return { kind: "cancelled" };
    case "unavailable": return { kind: "unavailable" };
    default: return { kind: "error", code: typeof result.code === "string" ? result.code : "error" };
  }
}

export async function pickWorkspaceFolder(platform: Platform = getPlatform()): Promise<FolderPickOutcome> {
  try { return toFolderOutcome(await platform.chooseFolder({ title: "Choisir le dossier du projet" })); }
  catch { return { kind: "error", code: "picker_failed" }; }
}

export function outcomeMessage(outcome: FolderPickOutcome | null): string {
  if (outcome === null) return "";
  switch (outcome.kind) {
    case "selected": return `Dossier choisi : ${outcome.displayName}. Confirmez son association au projet.`;
    case "cancelled": return "Sélection annulée. Aucun dossier n'a été modifié.";
    case "unavailable": return "Le sélecteur de dossier natif n'est pas disponible ici.";
    default: return "Le dossier n'a pas pu être sélectionné. Aucun dossier n'a été modifié.";
  }
}

/**
 * P3-detected — « Dépôts détectés non suivis » : la liste du pont local, pas
 * un formulaire manuel. Chaque dépôt propose « Lier à un projet »
 * (admin/developer : le remote rejoint les `repositories` du projet choisi
 * puis le dossier est suivi, sans autre action ; dépôt sans remote : lien
 * manuel direct) ou, pour un viewer, le seul texte « Demander l'accès »,
 * sans action réseau. Jamais de chemin brut : seul le nom du dossier et le
 * remote normalisé sont affichés.
 */
export function detectedSectionHtml(state: PageState, outcome: FolderPickOutcome | null): string {
  const message = outcomeMessage(outcome);
  const status = message === "" ? "" : `<p role="status" data-testid="workspaces-outcome" data-outcome="${esc(outcome?.kind ?? "")}">${esc(message)}</p>`;
  const options = state.projects.map((project) => `<option value="${esc(project.id)}"${state.selectedProject === project.id ? " selected" : ""}>${esc(project.name)}</option>`).join("");
  const canLink = canLinkDetected(state.role);
  const rows = state.detected.map((entry, index) => {
    const folder = detectedFolderName(entry.root);
    const remote = entry.remotes?.[0] ?? null;
    const busy = state.busy && state.linking === entry.root;
    const action = canLink
      ? `<button type="button" class="ds-btn ds-btn--primary" data-detected-link="${index}"${state.busy ? " disabled" : ""} aria-label="${esc(remote ? `Lier ${folder} au projet sélectionné` : `Lier manuellement ${folder} au projet sélectionné`)}">${busy ? "Affectation…" : remote ? "Lier à un projet" : "Lier manuellement"}</button>`
      : `<p class="ds-list-sub">Demander l'accès : la liaison est réservée aux admins et developers. Demandez à un administrateur de rattacher ce dépôt.</p>`;
    return `<li class="ds-card"><h3>${esc(folder)}</h3>` +
      `<p class="ds-list-sub">${remote ? `Dépôt : ${esc(remote)}` : "Dépôt sans remote : lien manuel au projet choisi."} · ${esc(detectedReasonLabel(entry.reason))} · Vu le ${esc(entry.last_seen_at.slice(0, 10))}</p>` +
      action + `</li>`;
  }).join("");
  return `<section aria-labelledby="detected-repos-title" data-testid="detected-repos"><h2 id="detected-repos-title">Dépôts détectés non suivis</h2>` +
    `<p class="ds-list-sub">Ces dépôts existent sur cet appareil mais ne sont suivis par aucun dossier. L'association et le chemin sont enregistrés uniquement sur cet appareil.</p>` +
    (state.projects.length > 0
      ? `<label for="workspace-project">Projet</label><select class="ds-select" id="workspace-project" name="project_id">${options}</select>`
      : `<p class="ds-list-sub">Connectez-vous et créez un projet pour pouvoir lier un dépôt.</p>`) +
    (state.detected.length === 0
      ? `<p class="ds-list-sub">Aucun dépôt détecté non suivi sur cet appareil.</p>`
      : `<ul class="ds-list">${rows}</ul>`) +
    status + `</section>`;
}

/**
 * Dossiers liés via une autre adresse de serveur. La reprise n'est proposée que
 * si le projet existe sur le serveur actuel : sinon ce serait un autre serveur,
 * pas la même installation à une nouvelle adresse.
 */
export function ignoredSectionHtml(state: PageState): string {
  if (state.ignored.length === 0) return "";
  const rows = state.ignored.map((entry) => {
    const folder = detectedFolderName(entry.root);
    const project = state.projects.find((item) => item.id === entry.project_id);
    const action = project
      ? `<button type="button" class="ds-btn ds-btn--primary" data-workspace-adopt="${esc(entry.workspace_id)}"${state.busy ? " disabled" : ""} aria-label="${esc(`Reprendre le suivi de ${folder}`)}">Reprendre le suivi</button>`
      : `<p class="ds-list-sub">Ce projet est introuvable sur le serveur actuel. Vérifiez que vous êtes connecté au bon serveur.</p>`;
    return `<li class="ds-card"><h3>${esc(folder)}</h3>` +
      `<p class="ds-list-sub">Projet : ${esc(project?.name ?? entry.project_slug ?? "inconnu")} · Ancienne adresse : ${esc(entry.server_origin)}</p>${action}</li>`;
  }).join("");
  return `<section class="ds-notice ds-notice--warning" aria-labelledby="ignored-workspaces-title" data-testid="ignored-workspaces"><h2 id="ignored-workspaces-title">Dossiers non suivis</h2>` +
    `<p>L'adresse du serveur a changé depuis leur liaison : leurs commits ne remontent plus. Aucun fichier n'est modifié par la reprise.</p><ul class="ds-list">${rows}</ul></section>`;
}

function cardsHtml(state: PageState): string {
  if (state.items.length === 0) return workspaceListHtml([]);
  return `<ul class="ds-list">${state.items.map((item) => {
    const view = toWorkspaceViewModel(item);
    if (!view) return "";
    const config = item.config;
    const project = state.projects.find((candidate) => candidate.id === config?.project_id);
    if (project) view.projectName = project.name;
    const machine = state.identity?.machine?.machine_name ?? state.identity?.workstation_name ?? "Appareil non enregistré";
    const edit = state.editing === item.workspace_id && config;
    const ready = view.health === "valid";
    const busy = state.busy ? " disabled" : "";
    return `<li class="ds-card" data-workspace="${esc(item.workspace_id)}">${workspaceDetailHtml(view)}` +
      repairButtonsHtml(item.workspace_id, repairActionsFor(view.health, view.candidatePath !== null), state.busy) +
      `<p>Appareil : ${esc(machine)}${ready ? " · Dossier vérifié sur cet appareil" : ""}</p>` +
      `<div class="settings-actions">${config ? `${ready ? `<a class="ds-btn" href="#/projets/${esc(config.project_id)}">Ouvrir le projet</a> <button type="button" class="ds-btn" data-workspace-move="${esc(item.workspace_id)}"${busy}>Changer d'emplacement</button> ` : ""}<a class="ds-btn" href="#/reglages/connexions-ia/${esc(item.workspace_id)}">Connexions IA</a> <button type="button" class="ds-btn" data-workspace-edit="${esc(item.workspace_id)}">Réglages du dossier</button>` : ""}</div>` +
      (edit ? `<form data-workspace-config="${esc(item.workspace_id)}"><h3>Réglages de ce dossier</h3><label><input name="watchers" type="checkbox" role="switch"${config.features?.watchers !== false ? " checked" : ""}> Suivre les changements Git</label>` +
        `<p class="ds-list-sub">Studi'OS repère les nouveaux commits et branches de ce dossier quand l'application est ouverte. Un dossier sans Git reste utilisable.</p><p><button type="submit" class="ds-btn ds-btn--primary"${busy}>Enregistrer</button></p></form>` +
        // P3 : la mémoire, l'environnement et l'assistant IA du dossier sont
        // montés ici (module dédié, chargement différé) ; le travailleur B y
        // ajoute sa propre section « Dépôts détectés » sans conflit.
        `<div data-folder-setup="${esc(item.workspace_id)}"><p role="status">Chargement de la configuration du dossier…</p></div>` : "") + `</li>`;
  }).join("")}</ul>`;
}

export function workspacesPageHtml(mode: "web" | "desktop", outcome: FolderPickOutcome | null, state?: PageState): string {
  const header = settingsPageHeader("Dossiers du projet", "Les dossiers de vos projets sur cet appareil.", "workspaces");
  if (mode === "web") return `${header}<section class="ds-card" data-testid="workspaces-web"><p>Les dossiers du projet se relient depuis l'application Studi'OS installée sur votre ordinateur.</p><p class="ds-list-sub">Chaque appareil garde ses propres dossiers ; le navigateur affiche les projets.</p><p class="settings-actions"><a class="ds-btn ds-btn--primary" href="${esc(DESKTOP_DOWNLOAD_URL)}" target="_blank" rel="noopener noreferrer">Télécharger l'application</a> <a class="ds-btn" href="#/projets">Ouvrir les projets</a></p></section>`;
  return `${header}<section class="ds-card" data-testid="workspaces-desktop">` +
    `${state?.error ? `<div class="ds-notice ds-notice--danger" role="alert"><p>${esc(state.error)}</p><button type="button" class="ds-btn" data-workspaces-retry>Réessayer</button></div>` : ""}` +
    `${state?.notice ? `<p role="status">${esc(state.notice)}</p>` : ""}` +
    `${state ? ignoredSectionHtml(state) : ""}` +
    `${state ? cardsHtml(state) : workspaceListHtml([])}` +
    `${state ? detectedSectionHtml(state, outcome) : ""}</section>`;
}

export async function renderWorkspaces(root: HTMLElement, platform: Platform = getPlatform(), ctx: WorkspacesContext | null = null): Promise<void> {
  if (platform.mode === "web") { root.innerHTML = workspacesPageHtml("web", null); return; }
  const state: PageState = { items: [], detected: [], ignored: [], projects: [], identity: null, role: null, outcome: null, selectedProject: "", error: "", notice: "", busy: false, linking: null, editing: null };
  const paint = (): void => {
    root.innerHTML = workspacesPageHtml("desktop", state.outcome, state);
    root.querySelector<HTMLSelectElement>("#workspace-project")?.addEventListener("change", (event) => { state.selectedProject = (event.target as HTMLSelectElement).value; });
    root.querySelectorAll<HTMLButtonElement>("[data-detected-link]").forEach((button) => button.addEventListener("click", () => {
      const index = Number(button.dataset["detectedLink"]);
      if (Number.isInteger(index)) void linkDetected(index);
    }));
    root.querySelectorAll<HTMLButtonElement>("[data-workspace-adopt]").forEach((button) => button.addEventListener("click", () => void adopt(button.dataset["workspaceAdopt"] ?? "")));
    root.querySelectorAll<HTMLButtonElement>("[data-workspace-edit]").forEach((button) => button.addEventListener("click", () => { state.editing = button.dataset["workspaceEdit"] ?? null; paint(); root.querySelector<HTMLElement>("[data-workspace-config] h3")?.scrollIntoView({ block: "nearest" }); }));
    root.querySelectorAll<HTMLFormElement>("[data-workspace-config]").forEach((form) => form.addEventListener("submit", (event) => {
      event.preventDefault();
      const config = state.items.find((item) => item.workspace_id === form.dataset["workspaceConfig"])?.config;
      if (config) void save(config, null, form.querySelector<HTMLInputElement>('[name="watchers"]')?.checked ?? false);
    }));
    root.querySelectorAll<HTMLButtonElement>("[data-workspace-move]").forEach((button) => button.addEventListener("click", () => {
      void chooseFolder(button.dataset["workspaceMove"] ?? "");
    }));
    root.querySelectorAll<HTMLButtonElement>("[data-workspace-repair]").forEach((button) => button.addEventListener("click", () => {
      const action = button.dataset["workspaceRepair"] ?? "";
      if (Object.hasOwn(REPAIR_LABELS, action)) void repair(action as RepairAction, button.dataset["workspaceId"] ?? "");
    }));
    root.querySelector<HTMLButtonElement>("[data-workspaces-retry]")?.addEventListener("click", () => {
      state.error = ""; state.notice = "";
      void refresh().then(paint);
    });
    // Branchement P3 minimal : la configuration par dossier (mémoire,
    // environnement, harnais) vit dans son propre module.
    const setupHost = state.editing ? root.querySelector<HTMLElement>(`[data-folder-setup="${state.editing}"]`) : null;
    if (setupHost && state.editing) {
      const workspaceId = state.editing;
      void import("./workspaceFolderSetup").then((module) => module.renderFolderSetup(setupHost, platform, workspaceId));
    }
  };
  const refresh = async (): Promise<void> => {
    const result = await listWorkspaces(platform);
    if (!result.ok) { state.error = workspaceErrorMessage(result.error); return; }
    state.items = result.value;
    const detected = await listDetectedRepositories(platform);
    // Démon plus ancien sans list_detected : la page reste utilisable, liste vide.
    state.detected = detected.ok ? detected.value : [];
    const ignored = await listIgnoredWorkspaces(platform);
    // Un échec passager garde l'alerte et la liste déjà affichées.
    if (ignored.ok) {
      state.ignored = ignored.value;
      paintIgnoredAlert(state.ignored.length);
    } else if (!["unknown_command", "invalid_request", "not_supported"].includes(ignored.error.code)) {
      // Ces trois codes : démon plus ancien, resté en marche après une mise à jour.
      state.error = "La liste des dossiers non suivis n'a pas pu être lue. Rouvrez cette page pour réessayer.";
    }
  };
  const adopt = async (workspaceId: string): Promise<void> => {
    if (state.busy) return;
    state.busy = true; state.error = ""; state.notice = ""; paint();
    try {
      const result = await adoptWorkspace(platform, workspaceId);
      if (!result.ok) {
        await refresh();
        throw new Error(result.error.code === "workspace_config_missing"
          ? "Ce dossier n'est plus à reprendre : la liste vient d'être actualisée."
          : workspaceErrorMessage(result.error));
      }
      state.notice = "Suivi repris : les prochains commits de ce dossier remonteront.";
      await refresh();
    } catch (error) { state.error = describeError(error); }
    state.busy = false; paint();
    // Le bouton utilisé a disparu : le focus reste dans la page.
    const heading = root.querySelector<HTMLElement>("h1");
    heading?.setAttribute("tabindex", "-1");
    heading?.focus();
  };
  const linkDetected = async (entryIndex: number): Promise<void> => {
    if (state.busy || !canLinkDetected(state.role)) return;
    const entry = state.detected[entryIndex];
    const project = state.projects.find((item) => item.id === state.selectedProject);
    if (!entry || !project || !state.identity || !ctx) return;
    if (findLinkedWorkspace(state.items, project.id, entry.root)) {
      state.error = ""; state.notice = "Ce dossier est déjà associé à ce projet sur cet appareil."; paint();
      return;
    }
    state.busy = true; state.linking = entry.root; state.error = ""; state.notice = ""; paint();
    try {
      const result = await linkDetectedRepository(ctx.client, platform, {
        root: entry.root,
        remote: entry.remotes?.[0] ?? null,
        projectId: project.id,
        projectSlug: project.slug,
        profile: state.identity.profile,
      });
      if (!result.ok) throw new Error(result.message);
      state.notice = "Dépôt lié au projet sur cet appareil.";
      await refresh();
    } catch (error) { state.error = describeError(error); }
    state.busy = false; state.linking = null; paint();
  };
  const save = async (existing: LocalWorkspaceConfig, replacement: Extract<FolderPickOutcome, { kind: "selected" }> | null = null, watchers?: boolean): Promise<void> => {
    if (state.busy) return;
    const picked = replacement ?? (state.outcome?.kind === "selected" ? state.outcome : null);
    if (!picked) return;
    state.busy = true; state.error = ""; state.notice = ""; paint();
    try {
      const now = new Date().toISOString();
      const roots = { workspace_root: picked.path, repo_roots: [] };
      const changedRoots = JSON.stringify(existing.roots) !== JSON.stringify(roots);
      let confirmation: string | undefined;
      if (changedRoots) {
        const confirmed = await confirmRoots(platform, roots);
        if (!confirmed.ok) throw new Error(workspaceErrorMessage(confirmed.error));
        confirmation = confirmed.value.root_confirmation_id;
      }
      const config = { ...existing, roots, updated_at: now, ...(watchers === undefined ? {} : { features: { ...existing.features, watchers }, watchers: watchers ? existing.watchers ?? {} : null }) };
      const result = await saveWorkspaceConfig(platform, { config, current_roots: existing.roots,
        ...(confirmation ? { root_confirmation_id: confirmation } : {}), expected_updated_at: existing.updated_at });
      if (!result.ok) throw new Error(workspaceErrorMessage(result.error));
      state.outcome = null; state.notice = "Configuration enregistrée sur cet appareil.";
      await refresh();
    } catch (error) { state.error = describeError(error); }
    state.busy = false; paint();
  };
  const chooseFolder = async (workspaceId: string): Promise<void> => {
    const item = state.items.find((candidate) => candidate.workspace_id === workspaceId);
    if (!item?.config || state.busy) return;
    state.busy = true; paint();
    let picked: FolderPickOutcome;
    let ok = false;
    try {
      picked = await pickWorkspaceFolder(platform);
      if (picked.kind === "selected") {
        const current = toWorkspaceViewModel(item)?.folderName ?? "ce dossier";
        ok = await confirmDs(`Relier « ${picked.displayName} » à ce projet à la place de « ${current} » ? Aucun fichier n'est déplacé ni supprimé.`, { title: "Changer d'emplacement", confirmLabel: "Utiliser ce dossier" });
      }
    } finally { state.busy = false; }
    if (picked.kind !== "selected") { state.outcome = picked; paint(); return; }
    if (ok) await save(item.config, picked); else paint();
  };
  const repair = async (action: RepairAction, workspaceId: string): Promise<void> => {
    const item = state.items.find((candidate) => candidate.workspace_id === workspaceId);
    if (!item || state.busy) return;
    const view = toWorkspaceViewModel(item);
    if (action === "choose_folder") { await chooseFolder(workspaceId); return; }
    if (action === "reload" || action === "restore_access") {
      state.error = ""; state.notice = "";
      await refresh();
      const after = state.items.find((candidate) => candidate.workspace_id === workspaceId);
      if (action === "restore_access" && after?.health === "inaccessible") {
        state.notice = "Le dossier est toujours inaccessible. Branchez le disque qui le contient ou autorisez son accès, puis réessayez ; sinon choisissez un autre dossier.";
      } else if (action === "restore_access") {
        state.notice = "Accès au dossier rétabli.";
      }
      paint();
      return;
    }
    if (action === "confirm_candidate") {
      const candidate = typeof item.candidate_root === "string" ? item.candidate_root : "";
      if (!item.config || candidate === "") return;
      const name = view?.candidateFolder ?? candidate;
      const ok = await confirmDs(`Utiliser « ${name} » comme nouvel emplacement de ce dossier ? Aucun fichier n'est déplacé ni supprimé.`, { title: "Confirmer ce nouvel emplacement", confirmLabel: "Confirmer ce nouvel emplacement" });
      if (ok) await save(item.config, { kind: "selected", path: candidate, displayName: name });
      return;
    }
    if (action !== "detach") return;
    const ok = await confirmDs(`Dissocier « ${view?.folderName ?? "ce dossier"} » de ce projet sur cet appareil ? Dissocier ne supprime rien sur votre ordinateur.`, { title: "Dissocier le dossier", confirmLabel: "Dissocier", danger: true });
    if (!ok) return;
    state.busy = true; state.error = ""; state.notice = ""; paint();
    const result = await detachWorkspace(platform, workspaceId);
    if (result.ok) {
      state.notice = "Dossier dissocié. Rien n'a été supprimé sur votre ordinateur.";
      if (state.editing === workspaceId) state.editing = null;
      await refresh();
    } else state.error = workspaceErrorMessage(result.error);
    state.busy = false; paint();
  };
  root.innerHTML = `<p role="status">Chargement des dossiers de cet appareil…</p>`;
  try {
    const [identity] = await Promise.all([
      platform.request("identity.get_view"),
      refresh(),
      ctx?.authed ? ctx.client.GET("/api/v1/projects").then((result) => {
        if (!result.response.ok || !result.data) throw new Error("Les projets ne sont pas disponibles. Réessayez après reconnexion.");
        state.projects = result.data.filter((project) => !project.archived);
        state.selectedProject = state.projects[0]?.id ?? "";
      }) : Promise.resolve(),
      ctx?.authed ? fetchIdentity(ctx.client).then((me) => {
        state.role = me?.role ?? null;
      }).catch(() => undefined) : Promise.resolve(),
    ]);
    if (identity.ok) state.identity = identity.response.payload as unknown as IdentityView;
    else if (!state.error) state.error = workspaceErrorMessage(identity.error);
  } catch (error) { state.error = describeError(error); }
  paint();
}
