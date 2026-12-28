/**
  * UI-12 — Configuration : surface de configuration séparée des pages métier.
 *
 * Principe : Configuration = configurer. La résolution et la compatibilité
 * s'expliquent dans l'Inspecteur (UI-11), les Agents (UI-6) et les Machines
 * (UI-9) restent sur leurs pages. Cette vue ne réimplémente aucun resolver :
 * elle liste l'état canonique renvoyé par le serveur et renvoie vers
 * l'Inspecteur pour le résultat de résolution (DEC-0068/0069).
 *
 * Trois domaines réellement existants (audit UI-12) :
 * - Runtimes : `GET/POST /runtimes`, `GET/PATCH /runtimes/{id}`,
 *   `POST /runtimes/{id}/revoke` — une cible/environnement d'exécution,
 *   ni un agent, ni une machine, ni un modèle (`model_ref` est une propriété).
  * - Liaisons : `GET/POST /runtime-bindings`, `GET/DELETE /runtime-bindings/{id}`
 *   — un choix stocké par clé logique, à quatre niveaux persistés (`user`,
 *   `project_override`, `project_default`, `studio_default`). `session` est
 *   éphémère et n'est jamais stocké ici.
 * - Projet : ressources, versions figées et versions personnalisées de projet.
 *
 * Aucune autre surface n'existe côté backend (pas de profil, notifications,
 * clés API, sécurité ou intégrations) : elles ne sont pas fabriquées.
 */
import type { StudioClient } from "../api";
import {
  capabilityEntries,
  libraryKindHref,
  runtimeTargetEntries,
  scopeLabel,
  type CapabilityRequirement,
  type RuntimeCapabilities,
  type RuntimeTarget,
} from "../libraryFormat";
import {
  getRuntime,
  listRuntimes,
  registerRuntime,
  revokeRuntime,
  updateRuntime,
  type RuntimeRegistration,
  type RuntimeStatus,
} from "../runtimesApi";
import {
  createRuntimeBinding,
  deleteRuntimeBinding,
  listRuntimeBindings,
  STORED_RUNTIME_LEVELS,
  type RuntimeBinding,
  type RuntimeLevel,
} from "../bindingsApi";
import {
  createLibraryLock,
  listAllLibraryResources,
  listLibraryLocks,
  listLibraryVersions,
  releaseLibraryLock,
  type LibraryProjectLock,
  type LibraryResource,
} from "../libraryApi";
import {
  bindingStableKey,
  buildBindingCreate,
  buildRuntimeCreate,
  buildRuntimeUpdate,
  capabilityFieldsHtml,
  declaredCapabilityGaps,
  harnessFieldHtml,
  machineFieldHtml,
  machineOptionsFrom,
  metadataLinesFrom,
  readCapabilities,
  type CapabilityGap,
  type ConfigBuildResult,
  type MachineListItem,
  type MachineOption,
} from "./configForms";
import { formReader } from "./libraryForms";
import { kindFr, statusLabelFr } from "./library";
import { uiState } from "../store";
import { machineLabel, machineRef } from "../actorNames";
import { describeError, esc, fmtTime, statusBlock } from "../ui";
import { FALLBACK_LABEL, UI_LABEL } from "../language";
import { projectChoices, projectLabel } from "../actorNames";
import { getPlatform } from "../platform";
import { confirmDs } from "../ds/confirm";
import { dsBadge, dsEmptyState, dsNotify, dsPageHeader, dsSkeleton, focusDsErrorBox, type DsTone } from "../ds/ds";
import { settingsTabsHtml } from "./settings";
// Styles colocalisés : la page reste autonome sans toucher au CSS global.
import "./configuration.css";
import { sfx } from "../format";

export interface ConfigurationContext {
  client: StudioClient;
  authed: boolean;
}

export type ConfigTab = "runtimes" | "bindings" | "project" | "application" | "integrations" | "hooks";

const CONFIG_TABS: readonly { name: ConfigTab; label: string; href: string }[] = [
  { name: "bindings", label: "Affectations", href: "#/reglages/moteurs/affectations" },
  { name: "project", label: UI_LABEL.project, href: "#/reglages/avance/projet/resources" },
  { name: "integrations", label: "Connexions IA", href: "#/reglages/connexions-ia" },
  { name: "hooks", label: "Automatismes", href: "#/reglages/automatismes" },
];

const ENGINES_TITLE = "Moteurs IA";

const SETTINGS_DESCRIPTION =
  "Ce qui fait tourner vos agents : moteurs IA, affectations et connexions. " +
  "Le diagnostic montre quel choix s'applique ; les agents et les appareils restent sur leurs pages.";

/** Navigation locale des domaines réellement configurables. */
export function configTabsHtml(active: ConfigTab): string {
  // Les automatismes passent par l'assistant local : onglet réservé au Desktop.
  const links = CONFIG_TABS.filter((tab) => tab.name !== "hooks" || getPlatform().mode === "desktop").map((tab) => {
    const current = active === tab.name;
    return `<a class="tab${current ? " active" : ""}" href="${tab.href}"${current ? ' aria-current="page"' : ""}>${esc(tab.label)}</a>`;
  }).join("");
  return `<nav class="tabs" aria-label="Sections de la configuration">${links}</nav>`;
}

function settingsHeader(title: string, description: string, actions: { label: string; id: string; variant?: "primary" }[] = []): string {
  return settingsTabsHtml("engines") + dsPageHeader(title, description, actions);
}

// ---------------------------------------------------------------------------
// Vocabulaire commun (français)
// ---------------------------------------------------------------------------

const RUNTIME_STATUS_LABELS: Record<RuntimeStatus, string> = { active: UI_LABEL.active, revoked: "Révoqué" };
const RUNTIME_STATUS_TONES: Record<RuntimeStatus, DsTone> = { active: "success", revoked: "neutral" };

export function runtimeStatusFr(status: RuntimeStatus): string {
  return RUNTIME_STATUS_LABELS[status] ?? String(status);
}

export function runtimeStatusTone(status: RuntimeStatus): DsTone {
  return RUNTIME_STATUS_TONES[status] ?? "neutral";
}

function nonEmpty(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.trim() !== "";
}

/** Titre humain d'un runtime : refs ouvertes d'abord, jamais un UUID seul. */
export function runtimeHumanTitle(runtime: Pick<RuntimeRegistration, "harness_ref" | "provider_ref" | "model_ref" | "machine_id">): string {
  const refs = [runtime.harness_ref, runtime.provider_ref, runtime.model_ref].filter(nonEmpty);
  if (refs.length === 0) {
    return nonEmpty(runtime.machine_id) ? "Moteur rattaché à un appareil" : "Moteur sans appareil déclaré";
  }
  return refs.join(" · ");
}

function refLine(label: string, value: string | null | undefined): string {
  return `<div class="settings-ref"><dt>${esc(label)}</dt><dd>${nonEmpty(value) ? `<code class="mono">${esc(value)}</code>` : '<span class="meta">non renseigné</span>'}</dd></div>`;
}

/** Sommaire lisible d'une cible de runtime (référence registre ou ancres inline). */
export function runtimeTargetSummary(target: RuntimeTarget): string {
  const entries = runtimeTargetEntries(target);
  if (entries.length === 0) return '<span class="meta">—</span>';
  return entries
    .map((entry) => {
      // Un appareil se nomme, jamais par son identifiant (règle actorNames, C2).
      if (entry.key === "machine_id") return `${esc(TARGET_LABELS[entry.key] ?? entry.label)} : ${esc(machineLabel(entry.value))}`;
      return `${esc(TARGET_LABELS[entry.key] ?? entry.label)} : <code class="mono">${esc(entry.value)}</code>`;
    })
    .join(" · ");
}

const TARGET_LABELS: Record<string, string> = {
  runtime_id: "Moteur IA enregistré",
  harness_ref: "Outil IA",
  provider_ref: "Fournisseur",
  model_ref: "Modèle",
  machine_id: "Appareil",
};

/** Bloc « Comment ça s'articule » : le vocabulaire sans identifiant interne. */
export function runtimeVocabularyHtml(open: boolean): string {
  return (
    `<details class="settings-howto"${open ? " open" : ""}><summary>Comment ça s'articule</summary><dl class="settings-howto-list">` +
    `<div><dt>Appareil</dt><dd>L'ordinateur sur lequel les outils s'exécutent (voir <a href="#/reglages/appareils">Appareils</a>).</dd></div>` +
    `<div><dt>Agent</dt><dd>L'identité d'un modèle sur cet appareil : une par appareil, fournisseur et modèle.</dd></div>` +
    `<div><dt>Moteur IA</dt><dd>Ce qui fait tourner un modèle : un outil, un fournisseur et un modèle, parfois sur un appareil précis.</dd></div>` +
    `<div><dt>Profil d'agent</dt><dd>Un rôle réutilisable de la <a href="${esc(libraryKindHref("agent_definition"))}">Savoir-faire</a>.</dd></div>` +
    `<div><dt>Affectation</dt><dd>« Pour ce profil d'agent, utiliser ce moteur. » Le serveur décide du choix effectif ; le diagnostic montre le résultat (<a href="#/reglages/avance/inspecteur">Inspecteur</a>).</dd></div>` +
    `</dl></details>`
  );
}

/** Postes de l'utilisateur ; `null` si la liste n'a pas pu être lue (le formulaire retombe sur un champ texte). */
async function loadMachineOptions(client: StudioClient): Promise<MachineOption[] | null> {
  try {
    const result = await client.GET("/api/v1/machines");
    if (result?.response?.ok !== true || !Array.isArray(result.data)) return null;
    return machineOptionsFrom(result.data as MachineListItem[]);
  } catch {
    return null;
  }
}

function machineNamesFrom(options: MachineOption[] | null): Map<string, string> {
  return new Map((options ?? []).map((option) => [option.id, option.label]));
}

function posteName(machineId: string, names: Map<string, string>): string {
  return names.get(machineId) ?? machineLabel(machineId);
}

/** Libellé d'un runtime dans une liste de choix : titre + poste. */
export function runtimeOptionLabel(runtime: RuntimeRegistration, names: Map<string, string> = new Map()): string {
  const appareil = nonEmpty(runtime.machine_id) ? `appareil ${posteName(runtime.machine_id, names)}` : "sans appareil précis";
  return `${runtimeHumanTitle(runtime)} — ${appareil}`;
}

/** Marque le champ fautif (aria-invalid + focus) ; sans champ, focalise le message. */
function reportFormError(form: HTMLFormElement, msg: Element | null, result: { error: string; field?: string }): void {
  if (msg !== null) msg.textContent = result.error;
  const field = result.field === undefined ? null : form.querySelector<HTMLElement>(`[name="${result.field}"]`);
  if (field !== null) {
    field.setAttribute("aria-invalid", "true");
    field.closest("details")?.setAttribute("open", "");
    field.focus();
    return;
  }
  if (msg instanceof HTMLElement && result.error !== "") focusDsErrorBox(msg);
}

function clearInvalid(form: HTMLFormElement): void {
  form.querySelectorAll("[aria-invalid]").forEach((element) => element.removeAttribute("aria-invalid"));
}

function buildOrReport<T>(form: HTMLFormElement, build: () => ConfigBuildResult<T>): T | null {
  clearInvalid(form);
  const msg = form.querySelector("[data-msg]");
  const built = build();
  if (!built.ok) {
    reportFormError(form, msg, built);
    return null;
  }
  if (msg !== null) msg.textContent = "";
  return built.value;
}

/** Capacités déclarées d'un runtime — déclarations techniques, jamais un score. */
export function capabilitySummary(capabilities: RuntimeCapabilities): string {
  const entries = capabilityEntries(capabilities);
  if (entries.length === 0) return '<span class="meta">Aucune capacité déclarée</span>';
  return entries.map((entry) => `<span class="tag">${esc(entry.label)} = ${esc(entry.value)}</span>`).join(" ");
}

/** Capacités en phrases courtes (« Peut écrire du code »), sans clé=valeur. */
export function capabilitySentences(capabilities: RuntimeCapabilities): string {
  const items: string[] = [];
  if (capabilities.reasoning === "high") items.push("Raisonnement élevé");
  else if (nonEmpty(capabilities.reasoning)) items.push(`Raisonnement ${capabilities.reasoning}`);
  if (capabilities.coding) items.push("Peut écrire du code");
  if (capabilities.local) items.push("Fonctionne en local");
  if (capabilities.multimodal !== null && capabilities.multimodal !== undefined) items.push("Comprend aussi les images");
  const win = capabilities.context_window;
  if (win !== null && win !== undefined) items.push(`Grande mémoire (${win.toLocaleString("fr-FR")} jetons)`);
  if (items.length === 0) return '<span class="meta">Capacités non précisées</span>';
  return `<ul class="settings-caps-list">${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;
}

/**
 * Métadonnées libres sûres à afficher. Le registre n'est pas un coffre
 * (P6/DEC-0070) : on filtre défensivement les clés sensibles côté UI, même
 * si le serveur les refuse déjà, et on ne rend jamais un objet imbriqué brut.
 */
const SENSITIVE_METADATA_PARTS = [
  "secret",
  "token",
  "password",
  "passwd",
  "private_key",
  "privatekey",
  "api_key",
  "apikey",
  "credential",
  "bearer",
  "authorization",
  "jwt",
];

export function safeMetadataEntries(metadata: Record<string, unknown> | null | undefined): { key: string; value: string }[] {
  if (metadata === null || metadata === undefined) return [];
  const entries: { key: string; value: string }[] = [];
  for (const [key, raw] of Object.entries(metadata)) {
    const lowered = key.toLowerCase().replace(/-/g, "_");
    if (SENSITIVE_METADATA_PARTS.some((part) => lowered.includes(part))) continue;
    const value = typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" ? String(raw) : "[valeur structurée masquée]";
    entries.push({ key, value });
  }
  return entries.sort((a, b) => a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Runtimes
// ---------------------------------------------------------------------------

export interface RuntimesPageState {
  query: string;
  provider: string;
  machine: string;
  status: RuntimeStatus | "all";
  includeRevoked: boolean;
}

export function initialRuntimesState(): RuntimesPageState {
  return { query: "", provider: "", machine: "", status: "all", includeRevoked: false };
}

export function isRuntimesDefaultState(state: RuntimesPageState): boolean {
  return state.query.trim() === "" && state.provider === "" && state.machine === "" && state.status === "all" && !state.includeRevoked;
}

function runtimeSearchText(runtime: RuntimeRegistration): string {
  return [runtime.harness_ref, runtime.provider_ref, runtime.model_ref, runtime.id, runtime.machine_id, runtimeStatusFr(runtime.status)]
    .filter(nonEmpty)
    .join("\n")
    .toLowerCase();
}

/** Filtre client honnête sur les runtimes déjà chargés. */
export function filterRuntimes(runtimes: RuntimeRegistration[], state: RuntimesPageState): RuntimeRegistration[] {
  const query = state.query.trim().toLowerCase();
  return runtimes.filter((runtime) => {
    if (state.status !== "all" && runtime.status !== state.status) return false;
    if (state.provider !== "" && (runtime.provider_ref ?? "") !== state.provider) return false;
    if (state.machine !== "" && (runtime.machine_id ?? "") !== state.machine) return false;
    if (query === "") return true;
    return runtimeSearchText(runtime).includes(query);
  });
}

export function runtimeProviderOptions(runtimes: RuntimeRegistration[]): string[] {
  return [...new Set(runtimes.map((runtime) => runtime.provider_ref).filter(nonEmpty))].sort();
}

export function runtimeMachineOptions(runtimes: RuntimeRegistration[]): string[] {
  return [...new Set(runtimes.map((runtime) => runtime.machine_id).filter(nonEmpty))].sort();
}

function runtimeOptions(values: string[], selected: string, allLabel: string, label: (value: string) => string = (value) => value): string {
  const first = `<option value=""${selected === "" ? " selected" : ""}>${esc(allLabel)}</option>`;
  return first + values.map((value) => `<option value="${esc(value)}"${selected === value ? " selected" : ""}>${esc(label(value))}</option>`).join("");
}

export function runtimesToolbarHtml(state: RuntimesPageState, runtimes: RuntimeRegistration[], shown: number, names: Map<string, string> = new Map()): string {
  return (
    `<div class="settings-toolbar" role="search" aria-label="Filtrer les moteurs chargés">` +
    `<div class="ds-search"><span class="ds-search-icon" aria-hidden="true">⌕</span>` +
    `<label class="ds-sr-only" for="settings-runtimes-search">Filtrer les moteurs déjà chargés</label>` +
    `<input class="ds-input" type="search" id="settings-runtimes-search" value="${esc(state.query)}" placeholder="Rechercher par fournisseur, modèle, outil…" autocomplete="off" /></div>` +
    `<label class="settings-filter"><span>Fournisseur</span><select class="ds-select" id="settings-runtimes-provider">${runtimeOptions(runtimeProviderOptions(runtimes), state.provider, "Tous les fournisseurs")}</select></label>` +
    `<label class="settings-filter"><span>Appareil</span><select class="ds-select" id="settings-runtimes-machine">${runtimeOptions(runtimeMachineOptions(runtimes), state.machine, "Tous les appareils", (id) => posteName(id, names))}</select></label>` +
    `<label class="settings-filter"><span>Statut</span><select class="ds-select" id="settings-runtimes-status">` +
    `<option value="all"${state.status === "all" ? " selected" : ""}>Tous les statuts</option>` +
    `<option value="active"${state.status === "active" ? " selected" : ""}>Actif</option>` +
    `<option value="revoked"${state.status === "revoked" ? " selected" : ""}>Révoqué</option>` +
    `</select></label>` +
    `<label class="settings-check"><input type="checkbox" id="settings-runtimes-revoked" data-include-revoked${state.includeRevoked ? " checked" : ""} /> Inclure les révoqués</label>` +
    `<button class="ds-btn ds-btn--ghost" type="button" data-reset${isRuntimesDefaultState(state) ? " disabled" : ""}>Réinitialiser</button>` +
    `<p class="ds-list-sub settings-toolbar-count" role="status" aria-live="polite">${shown} moteur${sfx(shown)} affiché${sfx(shown)} sur ${runtimes.length}.</p>` +
    `</div>`
  );
}

function posteLinkHtml(machineId: string | null | undefined, names: Map<string, string>): string {
  return nonEmpty(machineId)
    ? `<a href="#/reglages/appareils">Appareil ${names.has(machineId) ? esc(names.get(machineId)) : machineRef(machineId)}</a>`
    : '<span class="meta">Aucun appareil précis</span>';
}

export function runtimeCardHtml(runtime: RuntimeRegistration, names: Map<string, string> = new Map()): string {
  const status = dsBadge(runtimeStatusFr(runtime.status), runtimeStatusTone(runtime.status));
  return (
    `<li class="ds-list-item settings-runtime-row"><div class="grow">` +
    `<h3 class="settings-card-title">${esc(runtimeHumanTitle(runtime))}</h3>` +
    `<div class="ds-list-sub">${posteLinkHtml(runtime.machine_id, names)}</div>` +
    `<div class="ds-list-sub settings-caps">${capabilitySentences(runtime.capabilities)}</div>` +
    `</div><div class="settings-row-side">${status}` +
    `<a class="ds-btn ds-btn--sm" href="#/reglages/moteurs/${esc(runtime.id)}">Détails</a></div></li>`
  );
}

export function runtimesListHtml(runtimes: RuntimeRegistration[], names: Map<string, string> = new Map()): string {
  return `<ul class="ds-list settings-list">${runtimes.map((runtime) => runtimeCardHtml(runtime, names)).join("")}</ul>`;
}

function runtimesEmptyHtml(): string {
  return dsEmptyState(
    "Aucun moteur IA pour l'instant",
    "Un moteur IA est ce qui fait tourner un modèle : un outil, un fournisseur et un modèle, parfois sur un appareil précis. " +
      "Utilisez « Ajouter un moteur » en haut de la page.",
  );
}

function runtimesNoMatchHtml(): string {
  return dsEmptyState("Aucun moteur ne correspond", "Modifiez la recherche ou les filtres pour retrouver vos moteurs.");
}

/** Message de formulaire : annoncé (role=status du bloc) puis focalisé en cas d'erreur. */
function setFormMsg(msg: Element | null, text: string): void {
  if (msg === null) return;
  msg.textContent = text;
  if (text !== "" && msg instanceof HTMLElement) focusDsErrorBox(msg);
}

const WIZARD_TITLES = ["Appareil et outil", "Fournisseur et modèle", "Confirmation"] as const;
const TOOL_NAMES: Record<string, string> = { "claude-code": "Claude Code", opencode: "OpenCode", codex: "Codex" };

function pickField(name: string, label: string, values: string[], none: string): string {
  const items = values.map((value) => `<option value="${esc(value)}">${esc(value)}</option>`).join("");
  return `<label class="stack">${esc(label)} <select name="${name}"><option value="">${esc(none)}</option>${items}</select></label>`;
}

/** Ajout d'un moteur en 3 étapes : listes uniquement ; la saisie libre reste en Expert. */
export function createRuntimeFormHtml(machines: MachineOption[] | null = null, known: RuntimeRegistration[] = []): string {
  const tools = ["claude-code", "opencode", "codex"];
  const toolOptions = tools.map((tool) => `<option value="${esc(tool)}">${esc(TOOL_NAMES[tool] ?? tool)}</option>`).join("");
  const uniq = (pick: (runtime: RuntimeRegistration) => string | null | undefined): string[] =>
    [...new Set(known.map(pick).filter(nonEmpty))].sort((x, y) => x.localeCompare(y));
  return (
    `<details class="editor settings-editor"><summary>Ajouter un moteur</summary>` +
    `<form class="stack-form" data-runtime-create data-step="1">` +
    `<h3 data-wizard-title aria-live="polite">Ajouter un moteur — 1 sur 3 : ${WIZARD_TITLES[0].toLowerCase()}</h3>` +
    `<p class="meta">Aucun mot de passe ni clé ne doit être saisi ici.</p>` +
    `<fieldset class="settings-step" data-wizard-step="1"><legend class="ds-sr-only">${WIZARD_TITLES[0]}</legend>` +
    machineFieldHtml(machines, null, false, "Appareil") +
    `<label class="stack">Outil <select name="harness_ref"><option value="">— choisir un outil —</option>${toolOptions}</select></label></fieldset>` +
    `<fieldset class="settings-step" data-wizard-step="2" hidden><legend class="ds-sr-only">${WIZARD_TITLES[1]}</legend>` +
    pickField("provider_ref", "Fournisseur", uniq((r) => r.provider_ref), "— aucun —") +
    pickField("model_ref", "Modèle", uniq((r) => r.model_ref), "— aucun —") +
    `<p class="meta">Les listes reprennent ce que vos autres moteurs utilisent déjà. Autre valeur : section Expert, à l'étape suivante.</p></fieldset>` +
    `<fieldset class="settings-step" data-wizard-step="3" hidden><legend class="ds-sr-only">${WIZARD_TITLES[2]}</legend>` +
    `<dl class="settings-refs" data-wizard-summary></dl>` +
    `<details class="settings-subeditor"><summary>Expert</summary>` +
    `<label class="stack">Fournisseur (autre valeur) <input name="provider_custom" autocomplete="off" /></label>` +
    `<label class="stack">Modèle (autre valeur) <input name="model_custom" autocomplete="off" /></label>` +
    `${capabilityFieldsHtml()}` +
    `<label class="stack">Métadonnées (une par ligne, <code class="mono">clé=valeur</code>) <textarea name="metadata" rows="2"></textarea></label></details></fieldset>` +
    `<div class="settings-actions">` +
    `<button type="button" class="ds-btn" data-wizard-back hidden>Retour</button> ` +
    `<button type="button" class="ds-btn ds-btn--primary" data-wizard-next>Continuer</button>` +
    `<button type="submit" class="ds-btn ds-btn--primary" hidden>Ajouter le moteur</button></div>` +
    `<span class="meta">Un envoi répété ne crée pas de doublon.</span>` +
    `<div data-msg class="meta" role="status" aria-live="polite"></div></form></details>`
  );
}

/** Passe à l'étape `step` du formulaire d'ajout (affichage, titre, boutons, résumé). */
function showWizardStep(form: HTMLFormElement, step: number): void {
  form.dataset.step = String(step);
  form.querySelectorAll<HTMLElement>("[data-wizard-step]").forEach((el) => {
    el.hidden = el.dataset.wizardStep !== String(step);
  });
  const title = form.querySelector("[data-wizard-title]");
  if (title !== null) title.textContent = `Ajouter un moteur — ${step} sur 3 : ${WIZARD_TITLES[step - 1]?.toLowerCase() ?? ""}`;
  form.querySelector<HTMLElement>("[data-wizard-back]")?.toggleAttribute("hidden", step === 1);
  form.querySelector<HTMLElement>("[data-wizard-next]")?.toggleAttribute("hidden", step === 3);
  form.querySelector<HTMLElement>("button[type=submit]")?.toggleAttribute("hidden", step !== 3);
  if (step === 3) {
    const read = (name: string): string => {
      const field = form.elements.namedItem(name);
      if (field instanceof HTMLSelectElement) return field.selectedOptions[0]?.textContent?.trim() ?? "";
      return field instanceof HTMLInputElement ? field.value.trim() : "";
    };
    const rows: [string, string][] = [
      ["Appareil", read("machine_id")],
      ["Outil", read("harness_ref")],
      ["Fournisseur", read("provider_ref")],
      ["Modèle", read("model_ref")],
    ];
    const summary = form.querySelector("[data-wizard-summary]");
    if (summary !== null) {
      summary.innerHTML = rows
        .map(([label, value]) => `<div class="settings-ref"><dt>${esc(label)}</dt><dd>${value === "" || value.startsWith("—") ? '<span class="meta">non précisé</span>' : esc(value)}</dd></div>`)
        .join("");
    }
  }
  form.querySelector<HTMLElement>(`[data-wizard-step="${step}"] select, [data-wizard-step="${step}"] input`)?.focus();
}

/** Valeurs « autre valeur » de l'Expert : elles remplacent le choix de la liste. */
function applyCustomRefs(form: HTMLFormElement): void {
  for (const name of ["provider_ref", "model_ref"]) {
    const custom = form.elements.namedItem(name === "provider_ref" ? "provider_custom" : "model_custom");
    const select = form.elements.namedItem(name);
    if (!(custom instanceof HTMLInputElement) || !(select instanceof HTMLSelectElement) || custom.value.trim() === "") continue;
    const option = document.createElement("option");
    option.value = custom.value.trim();
    option.textContent = option.value;
    select.append(option);
    select.value = option.value;
  }
}

let runtimesState: RuntimesPageState = initialRuntimesState();

export async function renderRuntimes(root: HTMLElement, ctx: ConfigurationContext, create = false): Promise<void> {
  const head = configTabsHtml("runtimes");
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${head}` +
      `${dsEmptyState(UI_LABEL.signInRequired, "Connectez-vous pour voir et régler vos moteurs IA.")}</div>`;
    return;
  }
  root.innerHTML = `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${head}${dsSkeleton(4)}</div>`;
  let runtimes: RuntimeRegistration[];
  let machines: MachineOption[] | null;
  try {
    [runtimes, machines] = await Promise.all([
      listRuntimes(ctx.client, { includeRevoked: runtimesState.includeRevoked }),
      loadMachineOptions(ctx.client),
    ]);
  } catch (error) {
    root.innerHTML =
      `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION, [{ label: UI_LABEL.refresh, id: "settings-runtimes-reload" }])}${head}` +
      `<div class="state error" role="alert">Impossible de charger les moteurs IA : ${esc(describeError(error))}</div></div>`;
    root.querySelector("#settings-runtimes-reload")?.addEventListener("click", () => {
      void renderRuntimes(root, ctx);
    });
    return;
  }
  root.innerHTML = runtimesPageHtml(runtimes, machines);
  bindRuntimes(root, ctx, runtimes, machineNamesFrom(machines));
  if (create) {
    // `#/reglages/moteurs/nouveau` : le formulaire d'ajout s'ouvre, jamais un moteur existant.
    const editor = root.querySelector<HTMLDetailsElement>("details.settings-editor");
    if (editor !== null) editor.open = true;
  }
}

export function runtimesPageHtml(runtimes: RuntimeRegistration[], machines: MachineOption[] | null = null): string {
  const names = machineNamesFrom(machines);
  const visible = filterRuntimes(runtimes, runtimesState);
  const body = runtimes.length === 0 ? runtimesEmptyHtml() : visible.length === 0 ? runtimesNoMatchHtml() : runtimesListHtml(visible, names);
  return (
    `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION, [{ label: "Ajouter un moteur", id: "settings-runtimes-add", variant: "primary" }, { label: UI_LABEL.refresh, id: "settings-runtimes-reload" }])}${configTabsHtml("runtimes")}` +
    `<section class="settings-domain"><h2 class="ds-sr-only">Liste des moteurs</h2>` +
    `<p class="settings-intro">Un moteur IA est ce qui fait tourner un modèle : un outil, un fournisseur et un modèle, parfois sur un appareil précis.</p>` +
    runtimeVocabularyHtml(runtimes.length === 0) +
    // shortcut: liste vide sans révoqués inclus => pas de filtres ; les moteurs révoqués seuls restent invisibles, à revoir si le cas se présente.
    (runtimes.length === 0 && !runtimesState.includeRevoked ? "" : runtimesToolbarHtml(runtimesState, runtimes, visible.length, names)) +
    `<div id="settings-runtimes-list" aria-live="polite">${body}</div>` +
    `${createRuntimeFormHtml(machines, runtimes)}` +
    `<p class="meta">Les moteurs IA sont privés à leur propriétaire. Le niveau gagnant lors d'une résolution est décidé par le serveur — voir l'<a href="#/reglages/avance/inspecteur">Inspecteur</a>.</p>` +
    `</section></div>`
  );
}

/** Boutons Continuer / Retour de l'assistant d'ajout. */
export function bindRuntimeCreateWizard(form: HTMLFormElement): void {
  form.querySelector("[data-wizard-next]")?.addEventListener("click", () => {
    const step = Number(form.dataset.step);
    const msg = form.querySelector("[data-msg]");
    const harness = form.elements.namedItem("harness_ref");
    if (step === 1 && harness instanceof HTMLSelectElement && harness.value === "") {
      harness.setAttribute("aria-invalid", "true");
      setFormMsg(msg, "Choisissez l'outil IA de ce moteur.");
      harness.focus();
      return;
    }
    clearInvalid(form);
    setFormMsg(msg, "");
    showWizardStep(form, step + 1);
  });
  form.querySelector("[data-wizard-back]")?.addEventListener("click", () => {
    showWizardStep(form, Math.max(1, Number(form.dataset.step) - 1));
  });
}

/** Bouton principal d'en-tête : déplie le formulaire d'ajout de la page et y place le focus. */
function bindOpenEditor(root: HTMLElement, buttonSelector: string): void {
  root.querySelector(buttonSelector)?.addEventListener("click", () => {
    const editor = root.querySelector<HTMLDetailsElement>("details.settings-editor");
    if (editor === null) return;
    editor.open = true;
    editor.scrollIntoView?.({ block: "start" });
    editor.querySelector<HTMLElement>("select, input, button")?.focus();
  });
}

function bindRuntimes(root: HTMLElement, ctx: ConfigurationContext, runtimes: RuntimeRegistration[], names: Map<string, string>): void {
  root.querySelector("#settings-runtimes-reload")?.addEventListener("click", () => {
    void renderRuntimes(root, ctx);
  });
  bindOpenEditor(root, "#settings-runtimes-add");
  bindRuntimesToolbar(root, ctx, runtimes, names);
  const form = root.querySelector<HTMLFormElement>("[data-runtime-create]");
  if (form !== null) bindRuntimeCreateWizard(form);
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const msg = form.querySelector("[data-msg]");
    if (form.dataset.step !== "3") {
      form.querySelector<HTMLElement>("[data-wizard-next]")?.click();
      return;
    }
    const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
    applyCustomRefs(form);
    const value = buildOrReport(form, () => buildRuntimeCreate(formReader(form)));
    if (value === null) return;
    if (submit !== null) submit.disabled = true;
    registerRuntime(ctx.client, value)
      .then(() => {
        runtimesState = initialRuntimesState();
        void renderRuntimes(root, ctx);
      })
      .catch((error: unknown) => {
        setFormMsg(msg, describeError(error));
        if (submit !== null) submit.disabled = false;
      });
  });
}

function refreshRuntimesList(root: HTMLElement, runtimes: RuntimeRegistration[], names: Map<string, string>): void {
  const visible = filterRuntimes(runtimes, runtimesState);
  const list = root.querySelector("#settings-runtimes-list");
  if (list !== null) {
    list.innerHTML = runtimes.length === 0 ? runtimesEmptyHtml() : visible.length === 0 ? runtimesNoMatchHtml() : runtimesListHtml(visible, names);
  }
  const toolbar = root.querySelector(".settings-toolbar");
  if (toolbar !== null) {
    const fresh = document.createElement("div");
    fresh.innerHTML = runtimesToolbarHtml(runtimesState, runtimes, visible.length, names);
    toolbar.replaceWith(...fresh.childNodes);
  }
}

function bindRuntimesToolbar(root: HTMLElement, ctx: ConfigurationContext, runtimes: RuntimeRegistration[], names: Map<string, string>): void {
  const search = root.querySelector<HTMLInputElement>("#settings-runtimes-search");
  search?.addEventListener("input", () => {
    runtimesState.query = search.value;
    refreshRuntimesList(root, runtimes, names);
    bindRuntimesToolbar(root, ctx, runtimes, names);
    const again = root.querySelector<HTMLInputElement>("#settings-runtimes-search");
    if (again !== null) {
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    }
  });
  const provider = root.querySelector<HTMLSelectElement>("#settings-runtimes-provider");
  provider?.addEventListener("change", () => {
    runtimesState.provider = provider.value;
    refreshRuntimesList(root, runtimes, names);
    bindRuntimesToolbar(root, ctx, runtimes, names);
  });
  const machine = root.querySelector<HTMLSelectElement>("#settings-runtimes-machine");
  machine?.addEventListener("change", () => {
    runtimesState.machine = machine.value;
    refreshRuntimesList(root, runtimes, names);
    bindRuntimesToolbar(root, ctx, runtimes, names);
  });
  const status = root.querySelector<HTMLSelectElement>("#settings-runtimes-status");
  status?.addEventListener("change", () => {
    runtimesState.status = status.value === "active" || status.value === "revoked" ? status.value : "all";
    refreshRuntimesList(root, runtimes, names);
    bindRuntimesToolbar(root, ctx, runtimes, names);
  });
  const revoked = root.querySelector<HTMLInputElement>("[data-include-revoked]");
  revoked?.addEventListener("change", () => {
    runtimesState.includeRevoked = revoked.checked;
    void renderRuntimes(root, ctx);
  });
  root.querySelector("[data-reset]")?.addEventListener("click", () => {
    runtimesState = initialRuntimesState();
    void renderRuntimes(root, ctx);
  });
}

// ---------------------------------------------------------------------------
// Runtime — détail
// ---------------------------------------------------------------------------

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

export function runtimeDetailHtml(
  runtime: RuntimeRegistration,
  bindings: RuntimeBinding[] | null,
  bindingsError: string | null,
  machines: MachineOption[] | null = null,
): string {
  const names = machineNamesFrom(machines);
  const links = bindings === null ? "" : runtimeBindingsTableHtml(bindings);
  const bindingsBlock =
    bindings === null
      ? `<p class="state error" role="alert">Affectations indisponibles : ${esc(bindingsError ?? "erreur inconnue")} — le moteur reste consultable.</p>`
      : links;
  const metadata = safeMetadataEntries(runtime.runtime_metadata);
  const metadataHtml =
    metadata.length === 0
      ? '<p class="ds-list-sub">Aucune métadonnée libre.</p>'
      : `<dl class="settings-refs">${metadata.map((entry) => `<div class="settings-ref"><dt>${esc(entry.key)}</dt><dd><code class="mono">${esc(entry.value)}</code></dd></div>`).join("")}</dl>`;
  const technical =
    `<details class="settings-technical"><summary>Informations techniques</summary><dl class="settings-refs">` +
    `<div class="settings-ref"><dt>Identifiant</dt><dd><code class="mono">${esc(runtime.id)}</code></dd></div>` +
    `<div class="settings-ref"><dt>Identifiant de l’appareil</dt><dd>${nonEmpty(runtime.machine_id) ? `<code class="mono">${esc(runtime.machine_id)}</code>` : "aucun"}</dd></div>` +
    `<div class="settings-ref"><dt>Version</dt><dd>v${runtime.version}</dd></div>` +
    `<div class="settings-ref"><dt>Source des capacités</dt><dd><code class="mono">${esc(runtime.capability_source)}</code></dd></div>` +
    `<div class="settings-ref"><dt>Créé le</dt><dd>${fmtTime(runtime.created_at)}</dd></div>` +
    `<div class="settings-ref"><dt>Mis à jour le</dt><dd>${fmtTime(runtime.updated_at)}</dd></div>` +
    `</dl><h4>Capacités déclarées (détail)</h4>${capabilitySummary(runtime.capabilities)}<h4>Métadonnées</h4>${metadataHtml}</details>`;
  return (
    `<section class="settings-domain"><h2>Réglages du moteur IA</h2>` +
    `<p class="settings-intro">Un moteur IA est ce qui fait tourner un modèle d'IA pour vos agents. Ce n'est ni un agent, ni un appareil.</p>` +
    `<dl class="settings-refs">` +
    `<div class="settings-ref"><dt>Statut</dt><dd>${dsBadge(runtimeStatusFr(runtime.status), runtimeStatusTone(runtime.status))}</dd></div>` +
    `<div class="settings-ref"><dt>Propriétaire</dt><dd>${esc(FALLBACK_LABEL.user)}</dd></div>` +
    `<div class="settings-ref"><dt>Appareil</dt><dd>${posteLinkHtml(runtime.machine_id, names)}</dd></div>` +
    refLine("Fournisseur", runtime.provider_ref) +
    refLine("Modèle", runtime.model_ref) +
    refLine("Outil IA", runtime.harness_ref) +
    `</dl>` +
    `<h3>Capacités déclarées</h3>${capabilitySentences(runtime.capabilities)}` +
    `<h3>Affectations qui utilisent ce moteur</h3>${bindingsBlock}` +
    `<p class="meta settings-origin">Origine du choix effectif : voir l'<a href="#/reglages/avance/inspecteur">Inspecteur</a>.</p>` +
    updateRuntimeFormHtml(runtime, machines) +
    revokeRuntimeFormHtml(runtime) +
    technical +
    `</section>`
  );
}

/** Métadonnées éditables : clés non sensibles à valeur simple (les autres ne sont ni affichées ni renvoyées). */
function editableMetadata(runtime: RuntimeRegistration): Record<string, string> {
  const raw = runtime.runtime_metadata ?? {};
  const safe = new Set(safeMetadataEntries(raw).map((entry) => entry.key));
  const editable: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (safe.has(key) && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) editable[key] = String(value);
  }
  return editable;
}

export function updateRuntimeFormHtml(runtime: RuntimeRegistration, machines: MachineOption[] | null = null): string {
  const revoked = runtime.status === "revoked";
  const disabled = revoked ? " disabled" : "";
  return (
    `<details class="editor settings-editor"><summary>Modifier ce moteur</summary><form class="stack-form" data-runtime-update>` +
    `<p class="meta">Les champs affichent les valeurs actuelles ; seuls les champs modifiés sont envoyés. Si le moteur a changé entre-temps, la modification est refusée plutôt que d'écraser les changements.</p>` +
    machineFieldHtml(machines, runtime.machine_id ?? null, revoked) +
    harnessFieldHtml("settings-harness-update", runtime.harness_ref ?? null, revoked) +
    `<label class="stack">Fournisseur <input name="provider_ref" value="${esc(runtime.provider_ref ?? "")}" autocomplete="off"${disabled} /></label>` +
    `<label class="stack">Modèle <input name="model_ref" value="${esc(runtime.model_ref ?? "")}" autocomplete="off"${disabled} /></label>` +
    `<details class="settings-subeditor"><summary>Capacités déclarées</summary>${capabilityFieldsHtml(revoked, runtime.capabilities)}</details>` +
    `<label class="stack">Métadonnées (une par ligne, <code class="mono">clé=valeur</code>) <textarea name="metadata" rows="2"${disabled}>${esc(metadataLinesFrom(editableMetadata(runtime)))}</textarea></label>` +
    `<details class="settings-subeditor"><summary>Avancé</summary>` +
    `<label class="stack">Version attendue <input name="expected_version" type="number" min="1" step="1" value="${runtime.version}" required${disabled} /></label>` +
    `<p class="meta">Garde-fou contre l'écrasement : la version lue lors de l'ouverture de la page.</p></details>` +
    `<button type="submit" class="ds-btn ds-btn--primary"${disabled}>Enregistrer</button>` +
    `<span class="meta">En cas de conflit de version, rien n'est écrasé ni renvoyé automatiquement.</span>` +
    `<div data-msg class="meta" role="status" aria-live="polite"></div></form></details>`
  );
}

function revokeRuntimeFormHtml(runtime: RuntimeRegistration): string {
  const disabled = runtime.status === "revoked" ? "disabled" : "";
  return (
    `<details class="editor settings-editor settings-danger"><summary>Révoquer ce moteur</summary><form class="stack-form" data-revoke>` +
    `<p class="meta">Le moteur reste consultable mais n'est plus utilisé ; les affectations qui le visent n'auront plus d'effet. Rien n'est supprimé définitivement.</p>` +
    `<button type="submit" class="ds-btn ds-btn--danger" ${disabled}>Révoquer le moteur</button>` +
    `<div data-msg class="meta" role="status" aria-live="polite"></div>` +
    `</form></details>`
  );
}

export async function renderRuntimeDetail(root: HTMLElement, ctx: ConfigurationContext, runtimeId: string): Promise<void> {
  const head = configTabsHtml("runtimes");
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${head}` +
      `${dsEmptyState(UI_LABEL.signInRequired, "Connectez-vous pour consulter ce moteur.")}</div>`;
    return;
  }
  root.innerHTML = `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${head}${dsSkeleton(4)}</div>`;
  const [runtime, bindings, machines] = await Promise.all([
    settle(getRuntime(ctx.client, runtimeId)),
    settle(listRuntimeBindings(ctx.client)),
    loadMachineOptions(ctx.client),
  ]);
  if (!runtime.ok) {
    root.innerHTML =
      `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION, [{ label: UI_LABEL.refresh, id: "settings-runtime-reload" }])}${head}` +
      `<div class="state error" role="alert">Impossible de charger ce moteur : ${esc(describeError(runtime.error))}</div>` +
      `<p><a href="#/reglages/moteurs">← Retour aux moteurs IA</a></p></div>`;
    root.querySelector("#settings-runtime-reload")?.addEventListener("click", () => {
      void renderRuntimeDetail(root, ctx, runtimeId);
    });
    return;
  }
  const related = bindings.ok ? bindings.value.filter((binding) => binding.target.runtime_id === runtime.value.id) : null;
  root.innerHTML =
    `<div class="settings">${settingsHeader(runtimeHumanTitle(runtime.value), "Détail d'un moteur IA — ce qui fait tourner un modèle pour vos agents.", [
      { label: UI_LABEL.refresh, id: "settings-runtime-reload" },
    ])}${head}` +
    `<p class="settings-back"><a href="#/reglages/moteurs">← Retour aux moteurs IA</a></p>` +
    runtimeDetailHtml(runtime.value, related, bindings.ok ? null : describeError(bindings.error), machines) +
    `</div>`;
  bindRuntimeDetail(root, ctx, runtime.value);
}

function bindRuntimeDetail(root: HTMLElement, ctx: ConfigurationContext, runtime: RuntimeRegistration): void {
  root.querySelector("#settings-runtime-reload")?.addEventListener("click", () => {
    void renderRuntimeDetail(root, ctx, runtime.id);
  });
  const updateForm = root.querySelector<HTMLFormElement>("[data-runtime-update]");
  updateForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const msg = updateForm.querySelector("[data-msg]");
    const submit = updateForm.querySelector<HTMLButtonElement>("button[type=submit]");
    const value = buildOrReport(updateForm, () => buildRuntimeUpdate(formReader(updateForm), { ...runtime, runtime_metadata: editableMetadata(runtime) }));
    if (value === null) return;
    if (submit !== null) submit.disabled = true;
    updateRuntime(ctx.client, runtime.id, value)
      .then(() => {
        void renderRuntimeDetail(root, ctx, runtime.id);
      })
      .catch((error: unknown) => {
        setFormMsg(msg, describeError(error));
        if (submit !== null) submit.disabled = false;
      });
  });
  const revokeForm = root.querySelector<HTMLFormElement>("[data-revoke]");
  revokeForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const msg = revokeForm.querySelector("[data-msg]");
    const submit = revokeForm.querySelector<HTMLButtonElement>("button[type=submit]");
    if (!(await confirmDs("Révoquer ce moteur ? Il restera consultable mais ne sera plus utilisé ; les affectations qui le visent n'auront plus d'effet."))) return;
    if (submit !== null) submit.disabled = true;
    revokeRuntime(ctx.client, runtime.id)
      .then(() => {
        void renderRuntimeDetail(root, ctx, runtime.id);
      })
      .catch((error: unknown) => {
        setFormMsg(msg, describeError(error));
        if (submit !== null) submit.disabled = false;
      });
  });
}

// ---------------------------------------------------------------------------
// Bindings
// ---------------------------------------------------------------------------

export interface BindingsPageState {
  query: string;
  scope: RuntimeLevel | "all";
}

export function initialBindingsState(): BindingsPageState {
  return { query: "", scope: "all" };
}

export function isBindingsDefaultState(state: BindingsPageState): boolean {
  return state.query.trim() === "" && state.scope === "all";
}

const BINDING_SCOPE_LABELS: Record<string, string> = {
  user: "Pour moi",
  project_override: "Pour ce projet — remplace le choix du studio",
  project_default: "Pour ce projet",
  studio_default: "Pour tout le studio",
  session: "Pour cette session",
};

const BINDING_SCOPE_DESCRIPTIONS: Record<string, string> = {
  user: "Choix personnel du propriétaire pour ce profil. Privé : jamais visible des autres utilisateurs.",
  project_override: "Choix stocké explicitement au niveau d'un projet (remplacement).",
  project_default: "Choix de repli stocké pour un projet.",
  studio_default: "Choix de repli stocké au niveau du studio.",
  session: "Contexte éphémère de résolution, jamais persisté par cette surface.",
};

export function bindingScopeLabel(level: RuntimeLevel): string {
  return BINDING_SCOPE_LABELS[level] ?? String(level);
}

export function bindingScopeDescription(level: RuntimeLevel): string {
  return BINDING_SCOPE_DESCRIPTIONS[level] ?? "";
}

export function bindingScopeTone(level: RuntimeLevel): DsTone {
  if (level === "user") return "info";
  if (level === "project_override") return "warning";
  if (level === "studio_default") return "ai";
  return "neutral";
}

/** Cible lisible d'un binding ; `runtimesById` résout un `runtime_id` en titre humain. */
export function bindingTargetHtml(binding: RuntimeBinding, runtimesById: Map<string, RuntimeRegistration>): string {
  const runtimeId = binding.target.runtime_id;
  if (nonEmpty(runtimeId)) {
    const runtime = runtimesById.get(runtimeId);
    const label = runtime !== undefined ? runtimeHumanTitle(runtime) : "Moteur sans nom";
    return `<code class="mono">${esc(label)}</code>`;
  }
  return runtimeTargetSummary(binding.target);
}

function bindingSearchText(binding: RuntimeBinding): string {
  return [binding.target_stable_key, binding.target_kind, binding.id, binding.project_id, bindingScopeLabel(binding.level), binding.target.runtime_id, binding.target.harness_ref, binding.target.provider_ref, binding.target.model_ref]
    .filter(nonEmpty)
    .join("\n")
    .toLowerCase();
}

export function filterBindings(bindings: RuntimeBinding[], state: BindingsPageState): RuntimeBinding[] {
  const query = state.query.trim().toLowerCase();
  return bindings.filter((binding) => {
    if (state.scope !== "all" && binding.level !== state.scope) return false;
    if (query === "") return true;
    return bindingSearchText(binding).includes(query);
  });
}

export function bindingsToolbarHtml(state: BindingsPageState, shown: number, total: number): string {
  const scopeOptions = (STORED_RUNTIME_LEVELS as readonly RuntimeLevel[])
    .map((level) => `<option value="${esc(level)}"${state.scope === level ? " selected" : ""}>${esc(bindingScopeLabel(level))}</option>`)
    .join("");
  return (
    `<div class="settings-toolbar" role="search" aria-label="Filtrer les affectations chargées">` +
    `<div class="ds-search"><span class="ds-search-icon" aria-hidden="true">⌕</span>` +
    `<label class="ds-sr-only" for="settings-bindings-search">Filtrer les affectations déjà chargées</label>` +
    `<input class="ds-input" type="search" id="settings-bindings-search" value="${esc(state.query)}" placeholder="Rechercher un profil, un moteur…" autocomplete="off" /></div>` +
    `<label class="settings-filter"><span>Pour qui</span><select class="ds-select" id="settings-bindings-scope">` +
    `<option value="all"${state.scope === "all" ? " selected" : ""}>Tout le monde</option>${scopeOptions}</select></label>` +
    `<button class="ds-btn ds-btn--ghost" type="button" data-reset${isBindingsDefaultState(state) ? " disabled" : ""}>Réinitialiser</button>` +
    `<p class="ds-list-sub settings-toolbar-count" role="status" aria-live="polite">${shown} affectation${sfx(shown)} affichée${sfx(shown)} sur ${total}.</p>` +
    `</div>`
  );
}

export function bindingCardHtml(binding: RuntimeBinding, runtimesById: Map<string, RuntimeRegistration>): string {
  const project = nonEmpty(binding.project_id)
    ? `<a href="#/projets/${esc(binding.project_id)}">${esc(projectLabel(binding.project_id))}</a>`
    : '<span class="meta">Sans projet</span>';
  return (
    `<li class="ds-list-item settings-binding-row"><div class="grow">` +
    `<h3 class="settings-card-title">Pour ${esc(binding.target_stable_key)}, utiliser ${bindingTargetHtml(binding, runtimesById)}</h3>` +
    `<div class="ds-list-sub">${dsBadge(bindingScopeLabel(binding.level), bindingScopeTone(binding.level))} <span class="meta">${esc(bindingScopeDescription(binding.level))}</span></div>` +
    `<div class="ds-list-sub">${project} · créé le ${fmtTime(binding.created_at)}</div>` +
    `</div><div class="settings-row-side">` +
    `<button class="ds-btn ds-btn--sm ds-btn--danger" type="button" data-delete-binding="${esc(binding.id)}">Supprimer…</button></div></li>`
  );
}

export function bindingsListHtml(bindings: RuntimeBinding[], runtimesById: Map<string, RuntimeRegistration>): string {
  return `<ul class="ds-list settings-list">${bindings.map((binding) => bindingCardHtml(binding, runtimesById)).join("")}</ul>`;
}

export function runtimeBindingsTableHtml(bindings: RuntimeBinding[]): string {
  if (bindings.length === 0) return dsEmptyState("Aucune affectation", "Aucune affectation ne vise ce moteur.");
  const rows = bindings
    .map(
      (binding) =>
        `<tr><td>${esc(kindFr(binding.target_kind).singular)}</td><td>${esc(binding.target_stable_key)}</td>` +
        `<td>${esc(bindingScopeLabel(binding.level))}</td>` +
        `<td>${nonEmpty(binding.project_id) ? esc(projectLabel(binding.project_id)) : '<span class="meta">—</span>'}</td><td>${fmtTime(binding.created_at)}</td></tr>`,
    )
    .join("");
  return `<div class="ds-table-wrap" tabindex="0" role="region" aria-label="Affectations qui utilisent ce moteur"><table class="ds-table"><caption class="ds-sr-only">Affectations qui utilisent ce moteur</caption><thead><tr><th scope="col">Type</th><th scope="col">Profil</th><th scope="col">Niveau</th><th scope="col">Projet</th><th scope="col">Créé le</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function bindingsTableHtml(bindings: RuntimeBinding[], emptyMessage: string): string {
  if (bindings.length === 0) return dsEmptyState("Aucune affectation", emptyMessage);
  const rows = bindings
    .map(
      (binding) =>
        `<tr><td>${esc(kindFr(binding.target_kind).singular)}</td><td>${esc(binding.target_stable_key)}</td>` +
        `<td>${esc(bindingScopeLabel(binding.level))}</td><td>${runtimeTargetSummary(binding.target)}</td></tr>`,
    )
    .join("");
  return `<div class="ds-table-wrap"><table class="ds-table"><caption class="ds-sr-only">Affectations runtime</caption><thead><tr><th scope="col">Type</th><th scope="col">Profil</th><th scope="col">Niveau</th><th scope="col">Moteur IA visé</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function bindingsEmptyHtml(): string {
  return dsEmptyState(
    "Aucune affectation pour l'instant",
    "Une affectation dit quel moteur IA utiliser pour un profil d'agent. Utilisez « Nouvelle affectation » en haut de la page.",
  );
}

function bindingsNoMatchHtml(): string {
  return dsEmptyState("Aucune affectation ne correspond", "Modifiez la recherche ou le filtre « Pour qui » pour retrouver vos affectations déjà chargées.");
}

/** Bloc « Écarts déclarés » : indicatif, jamais bloquant — le serveur tranche. */
export function capabilityGapsNoticeHtml(gaps: CapabilityGap[]): string {
  if (gaps.length === 0) {
    return `<p class="meta">Ce moteur couvre ce que demande ce profil — indicatif, le serveur tranche (voir l'<a href="#/reglages/avance/inspecteur">Inspecteur</a>).</p>`;
  }
  const items = gaps
    .map((gap) => `<li><strong>${esc(gap.label)}</strong> : exigé ${esc(gap.required)}, déclaré ${esc(gap.declared)}</li>`)
    .join("");
  return (
    `<div class="ds-notice ds-notice--warning settings-gaps"><strong>Ce moteur ne couvre pas tout</strong>` +
    `<ul>${items}</ul>` +
    `<p class="meta">Comparaison indicative des déclarations : le serveur tranche, voir l'<a href="#/reglages/avance/inspecteur">Inspecteur</a>. Vous pouvez enregistrer quand même.</p></div>`
  );
}

export interface ProfileChoice {
  kind: "agent_definition" | "model_profile";
  stableKey: string;
}

export function createBindingFormHtml(runtimes: RuntimeRegistration[], profiles: ProfileChoice[], machines: MachineOption[] | null): string {
  const names = machineNamesFrom(machines);
  const runtimeOptions = runtimes
    .map((runtime) => `<option value="${esc(runtime.id)}">${esc(runtimeOptionLabel(runtime, names))}</option>`)
    .join("");
  const profileOptions = profiles
    .map((p) => `<option value="${esc(p.stableKey)}" data-kind="${esc(p.kind)}"${p.kind === "agent_definition" ? "" : " hidden disabled"}>${esc(p.stableKey)}</option>`)
    .join("");
  const noProfile = profiles.length === 0 ? "aucun profil enregistré — voir Expert" : "choisir un profil, sinon voir Expert";
  const defaultProject = uiState.selectedProjectId ?? "";
  return (
    `<details class="editor settings-editor"><summary>Nouvelle affectation</summary><form class="stack-form" data-binding-create>` +
    `<p class="meta">Dites quel moteur IA utiliser, pour quel profil d'agent, et pour qui. Quelle règle gagne ? Studi'OS cherche d'abord un choix « pour moi », puis « pour ce projet », puis « pour tout le studio ». Le serveur tranche ; le diagnostic montre le résultat.</p>` +
    `<label class="stack">Pour qui <select name="level">${(STORED_RUNTIME_LEVELS as readonly RuntimeLevel[]).map((level) => `<option value="${esc(level)}">${esc(bindingScopeLabel(level))}</option>`).join("")}</select></label>` +
    `<label class="stack">Projet (pour les choix « pour ce projet ») <select name="project_id"><option value="">Tous les projets</option>${projectChoices().map((p) => `<option value="${esc(p.id)}"${p.id === defaultProject ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>` +
    `<label class="stack">Pour <select name="target_kind"><option value="agent_definition">Profil d'agent</option><option value="model_profile">Profil de modèle</option></select></label>` +
    `<label class="stack">Profil <select name="target_stable_key"><option value="">— ${noProfile} —</option>${profileOptions}</select></label>` +
    `<label class="stack">Utiliser ce moteur <select name="runtime_id"><option value="">— choisir un moteur —</option>${runtimeOptions}</select></label>` +
    `<div data-gaps aria-live="polite"></div>` +
    `<details class="settings-subeditor"><summary>Expert : ancres directes (sans moteur enregistré)</summary>` +
    `<label class="stack">Autre profil (nom exact, remplace la liste) <input name="target_stable_key_other" autocomplete="off" /></label>` +
    machineFieldHtml(machines, null) +
    harnessFieldHtml("settings-harness-binding", null) +
    `<label class="stack">Fournisseur <input name="provider_ref" autocomplete="off" /></label>` +
    `<label class="stack">Modèle <input name="model_ref" autocomplete="off" /></label>` +
    `${capabilityFieldsHtml()}</details>` +
    `<button type="submit" class="ds-btn ds-btn--primary">Créer l'affectation</button>` +
    `<span class="meta">Un envoi répété ne crée pas de doublon.</span>` +
    `<div data-msg class="meta" role="status" aria-live="polite"></div></form></details>`
  );
}

let bindingsState: BindingsPageState = initialBindingsState();

export async function renderBindings(root: HTMLElement, ctx: ConfigurationContext): Promise<void> {
  const head = configTabsHtml("bindings");
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${head}` +
      `${dsEmptyState(UI_LABEL.signInRequired, "Connectez-vous pour lire et configurer vos affectations.")}</div>`;
    return;
  }
  root.innerHTML = `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${head}${dsSkeleton(4)}</div>`;
  const [bindings, runtimes, library, machines] = await Promise.all([
    settle(listRuntimeBindings(ctx.client)),
    settle(listRuntimes(ctx.client)),
    settle(listAllLibraryResources(ctx.client)),
    loadMachineOptions(ctx.client),
  ]);
  if (!bindings.ok) {
    root.innerHTML =
      `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION, [{ label: UI_LABEL.refresh, id: "settings-bindings-reload" }])}${head}` +
      `<div class="state error" role="alert">Impossible de charger les affectations : ${esc(describeError(bindings.error))}</div></div>`;
    root.querySelector("#settings-bindings-reload")?.addEventListener("click", () => {
      void renderBindings(root, ctx);
    });
    return;
  }
  const runtimeList = runtimes.ok ? runtimes.value : [];
  const runtimesById = new Map(runtimeList.map((runtime) => [runtime.id, runtime]));
  const profiles = profileChoices(library.ok ? library.value : []);
  const visible = filterBindings(bindings.value, bindingsState);
  const body = bindings.value.length === 0 ? bindingsEmptyHtml() : visible.length === 0 ? bindingsNoMatchHtml() : bindingsListHtml(visible, runtimesById);
  const degraded = runtimes.ok ? "" : `<p class="state error" role="alert">Moteurs IA indisponibles : ${esc(describeError(runtimes.error))} — les cibles du registre sont affichées sous forme d'identifiant.</p>`;
  root.innerHTML =
    `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION, [{ label: "Nouvelle affectation", id: "settings-bindings-add", variant: "primary" }, { label: UI_LABEL.refresh, id: "settings-bindings-reload" }])}${head}` +
    `<section class="settings-domain"><h2>Affectations</h2>` +
    `<p class="settings-intro">Dites quel moteur IA utiliser, pour quel profil d'agent, et pour qui. Les choix « pour moi » restent privés.</p>` +
    (bindings.value.length === 0 ? "" : bindingsToolbarHtml(bindingsState, visible.length, bindings.value.length)) +
    degraded +
    `<div id="settings-bindings-list">${body}</div>` +
    `${createBindingFormHtml(runtimeList, profiles, machines)}` +
    `<p class="meta"><a href="#/reglages/avance/inspecteur">Ouvrir le diagnostic</a> pour voir quel choix l'emporte réellement.</p>` +
    `</section></div>`;
  bindBindings(root, ctx, bindings.value, runtimesById, library.ok ? library.value : []);
}

function bindBindings(
  root: HTMLElement,
  ctx: ConfigurationContext,
  bindings: RuntimeBinding[],
  runtimesById: Map<string, RuntimeRegistration>,
  resources: LibraryResource[],
): void {
  root.querySelector("#settings-bindings-reload")?.addEventListener("click", () => {
    void renderBindings(root, ctx);
  });
  bindOpenEditor(root, "#settings-bindings-add");
  bindBindingsToolbar(root, ctx, bindings, runtimesById);
  const form = root.querySelector<HTMLFormElement>("[data-binding-create]");
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const msg = form.querySelector("[data-msg]");
    const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
    const value = buildOrReport(form, () => buildBindingCreate(formReader(form)));
    if (value === null) return;
    if (submit !== null) submit.disabled = true;
    createRuntimeBinding(ctx.client, value)
      .then(() => {
        bindingsState = initialBindingsState();
        void renderBindings(root, ctx);
      })
      .catch((error: unknown) => {
        setFormMsg(msg, describeError(error));
        if (submit !== null) submit.disabled = false;
      });
  });
  if (form !== null) {
    bindProfileKindFilter(form);
    bindCapabilityGaps(form, ctx, runtimesById, resources);
  }
  bindBindingDeletes(root, ctx);
}

/** Exigence déclarée par la version active d'un ModelProfile ; `null` sans version active. */
async function activeRequirement(ctx: ConfigurationContext, resource: LibraryResource): Promise<CapabilityRequirement | null> {
  if (resource.active_version < 1) return null;
  const versions = await listLibraryVersions(ctx.client, resource.id);
  const active = versions.find((version) => version.version === resource.active_version);
  const requirements = active?.content["requirements"];
  return typeof requirements === "object" && requirements !== null ? (requirements as CapabilityRequirement) : null;
}

/** Profils proposés à l'affectation : agents et profils de modèle de la Library, sans doublon. */
export function profileChoices(resources: LibraryResource[]): ProfileChoice[] {
  const seen = new Set<string>();
  const out: ProfileChoice[] = [];
  for (const resource of resources) {
    if (resource.kind !== "agent_definition" && resource.kind !== "model_profile") continue;
    const id = `${resource.kind}:${resource.stable_key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ kind: resource.kind, stableKey: resource.stable_key });
  }
  return out.sort((a, b) => a.stableKey.localeCompare(b.stableKey));
}

/** La liste « Profil » ne montre que les profils du type choisi dans « Pour ». */
export function bindProfileKindFilter(form: HTMLFormElement): void {
  const kind = form.querySelector<HTMLSelectElement>("select[name=target_kind]");
  const profile = form.querySelector<HTMLSelectElement>("select[name=target_stable_key]");
  if (kind === null || profile === null) return;
  kind.addEventListener("change", () => {
    for (const option of Array.from(profile.options)) {
      if (option.value === "") continue;
      const off = option.dataset.kind !== kind.value;
      option.hidden = off;
      option.disabled = off;
    }
    if (profile.selectedOptions[0]?.disabled === true) profile.value = "";
  });
}

function bindCapabilityGaps(
  form: HTMLFormElement,
  ctx: ConfigurationContext,
  runtimesById: Map<string, RuntimeRegistration>,
  resources: LibraryResource[],
): void {
  const output = form.querySelector<HTMLElement>("[data-gaps]");
  if (output === null) return;
  const cache = new Map<string, Promise<CapabilityRequirement | null>>();
  let generation = 0;
  const update = (): void => {
    generation += 1;
    const current = generation;
    const read = formReader(form);
    const stableKey = bindingStableKey(read);
    const profile =
      read.text("target_kind") === "model_profile" && stableKey !== ""
        ? resources.find((resource) => resource.kind === "model_profile" && resource.stable_key === stableKey)
        : undefined;
    const runtimeId = read.text("runtime_id").trim();
    let capabilities: RuntimeCapabilities | null = null;
    if (runtimeId !== "") {
      capabilities = runtimesById.get(runtimeId)?.capabilities ?? null;
    } else {
      const inline = readCapabilities(read);
      capabilities = inline.ok ? inline.value : null;
    }
    if (profile === undefined || capabilities === null) {
      output.innerHTML = "";
      return;
    }
    let pending = cache.get(profile.id);
    if (pending === undefined) {
      pending = activeRequirement(ctx, profile);
      cache.set(profile.id, pending);
    }
    const declared = capabilities;
    pending
      .then((requirement) => {
        if (current !== generation) return;
        output.innerHTML = requirement === null ? "" : capabilityGapsNoticeHtml(declaredCapabilityGaps(requirement, declared));
      })
      .catch(() => {
        cache.delete(profile.id);
        if (current !== generation) return;
        output.innerHTML = `<p class="meta">Exigences du profil indisponibles — la compatibilité se lit dans l'<a href="#/reglages/avance/inspecteur">Inspecteur</a>.</p>`;
      });
  };
  form.addEventListener("input", update);
  form.addEventListener("change", update);
}

function bindBindingDeletes(root: HTMLElement, ctx: ConfigurationContext): void {
  root.querySelectorAll<HTMLButtonElement>("[data-delete-binding]").forEach((button) => {
    button.addEventListener("click", async () => {
      const bindingId = button.dataset["deleteBinding"];
      if (bindingId === undefined) return;
      if (!(await confirmDs("Supprimer cette affectation ? La règle disparaît ; le moteur n'est pas supprimé."))) return;
      button.disabled = true;
      deleteRuntimeBinding(ctx.client, bindingId)
        .then(() => {
          void renderBindings(root, ctx);
        })
        .catch((error: unknown) => {
          button.disabled = false;
          dsNotify(`Suppression impossible. ${describeError(error)}`, "danger");
        });
    });
  });
}

function bindBindingsToolbar(
  root: HTMLElement,
  ctx: ConfigurationContext,
  bindings: RuntimeBinding[],
  runtimesById: Map<string, RuntimeRegistration>,
): void {
  const refresh = (): void => {
    const visible = filterBindings(bindings, bindingsState);
    const list = root.querySelector("#settings-bindings-list");
    if (list !== null) {
      list.innerHTML = bindings.length === 0 ? bindingsEmptyHtml() : visible.length === 0 ? bindingsNoMatchHtml() : bindingsListHtml(visible, runtimesById);
    }
    const toolbar = root.querySelector(".settings-toolbar");
    if (toolbar !== null) {
      const fresh = document.createElement("div");
      fresh.innerHTML = bindingsToolbarHtml(bindingsState, visible.length, bindings.length);
      toolbar.replaceWith(...fresh.childNodes);
    }
    bindBindingsToolbar(root, ctx, bindings, runtimesById);
    bindBindingDeletes(root, ctx);
  };
  const search = root.querySelector<HTMLInputElement>("#settings-bindings-search");
  search?.addEventListener("input", () => {
    bindingsState.query = search.value;
    refresh();
    const again = root.querySelector<HTMLInputElement>("#settings-bindings-search");
    if (again !== null) {
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    }
  });
  const scope = root.querySelector<HTMLSelectElement>("#settings-bindings-scope");
  scope?.addEventListener("change", () => {
    bindingsState.scope = scope.value === "all" ? "all" : (scope.value as RuntimeLevel);
    refresh();
  });
  root.querySelector("[data-reset]")?.addEventListener("click", () => {
    bindingsState = initialBindingsState();
    void renderBindings(root, ctx);
  });
}

// ---------------------------------------------------------------------------
// Projet (ressources, versions figées, versions personnalisées)
// ---------------------------------------------------------------------------

export type ProjectConfigTab = "resources" | "locks" | "overrides";

export interface ProjectChoice {
  id: string;
  name: string;
}

export interface ProjectOverrideSection {
  title: string;
  description: string;
  empty: string;
}

const PROJECT_TAB_LABELS: Record<ProjectConfigTab, string> = {
  resources: "Ressources du projet",
  locks: "Versions figées",
  overrides: "Moteurs affectés",
};

export const PROJECT_LOCK_HELP =
  "Une version figée garde une ressource à une version précise pour ce projet. La version réellement utilisée reste décidée par le serveur.";

export const PROJECT_OVERRIDE_SECTIONS: readonly ProjectOverrideSection[] = [
  {
    title: "Pour ce projet",
    description: "Moteur affecté explicitement pour ce projet.",
    empty: "Aucun moteur affecté pour ce projet.",
  },
  {
    title: "Par défaut du projet",
    description: "Repli utilisé pour ce projet quand aucun moteur affecté ne s'applique.",
    empty: "Aucun défaut pour ce projet.",
  },
  {
    title: "Par défaut du studio",
    description: "Repli commun à tout le studio, quand le projet n'en définit pas.",
    empty: "Aucun défaut visible pour tout le studio.",
  },
];

const PROJECT_FALLBACK_RESOURCE = "Ressource sans nom";

let projectConfigOverride: string | null = null;

export function setProjectConfigProject(projectId: string | null): void {
  projectConfigOverride = projectId === null || projectId.trim() === "" ? null : projectId.trim();
}

function effectiveProjectId(): string | null {
  return projectConfigOverride ?? uiState.selectedProjectId;
}

/** Titre de la sous-vue : le nom du projet, jamais son UUID. */
export function projectConfigHeading(projectId: string | null): string {
  return projectId === null ? "Réglages du projet" : projectLabel(projectId);
}

export async function renderProjectConfig(root: HTMLElement, ctx: ConfigurationContext, tab: ProjectConfigTab): Promise<void> {
  const tabs = projectTabsHtml(tab);
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${tabs}` +
      `${dsEmptyState(UI_LABEL.signInRequired, "Connectez-vous pour lire la configuration de projet.")}</div>`;
    return;
  }
  root.innerHTML = `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${tabs}${dsSkeleton(3)}</div>`;
  const projectId = effectiveProjectId();
  let body: string;
  try {
    body =
      projectId === null
        ? statusBlock("empty", "Choisissez un projet pour voir ses ressources")
        : await projectTabBody(ctx, projectId, tab);
  } catch (error) {
    body = statusBlock("error", describeError(error));
  }
  root.innerHTML =
    `<div class="settings">${settingsHeader(ENGINES_TITLE, SETTINGS_DESCRIPTION)}${tabs}` +
    `<section class="settings-domain"><h2>${esc(projectConfigHeading(projectId))}</h2>` +
    (tab === "locks" ? `<p class="settings-intro">${esc(PROJECT_LOCK_HELP)}</p>` : "") +
    `${projectSelectorHtml(projectId)}${body}</section></div>`;
  bindProjectTab(root, ctx, tab, projectId);
}

export function projectSelectorHtml(projectId: string | null, choices: readonly ProjectChoice[] = projectChoices()): string {
  const all: ProjectChoice[] = [...choices];
  if (projectId !== null && !all.some((choice) => choice.id === projectId)) {
    all.push({ id: projectId, name: projectLabel(projectId) });
  }
  all.sort((a, b) => a.name.localeCompare(b.name));
  const options = all
    .map((choice) => `<option value="${esc(choice.id)}"${choice.id === projectId ? " selected" : ""}>${esc(choice.name)}</option>`)
    .join("");
  return (
    `<form class="inline-form settings-project-picker" data-project-select>` +
    `<label class="settings-filter" for="settings-project-select"><span>Projet</span>` +
    `<select class="ds-select" id="settings-project-select" name="project_id">` +
    `<option value="">Choisissez un projet…</option>${options}</select></label>` +
    `<button type="submit" class="ds-btn">Afficher</button>` +
    `<span class="meta">${projectId === null ? "Choisissez un projet pour voir ses ressources" : "Le choix reste mémorisé pour cette session."}</span></form>`
  );
}

export function projectTabsHtml(active: ProjectConfigTab): string {
  return `<nav class="tabs" aria-label="Sections du projet">${(["resources", "locks", "overrides"] as const)
    .map((name) => `<a class="tab${name === active ? " active" : ""}" href="#/reglages/avance/projet/${name}"${name === active ? ' aria-current="page"' : ""}>${esc(PROJECT_TAB_LABELS[name])}</a>`)
    .join("")}</nav>`;
}

async function projectTabBody(ctx: ConfigurationContext, projectId: string, tab: ProjectConfigTab): Promise<string> {
  if (tab === "resources") return projectResourcesHtml(ctx, projectId);
  if (tab === "locks") return projectLocksHtml(ctx, projectId);
  return projectOverridesHtml(ctx, projectId);
}

function bindProjectTab(root: HTMLElement, ctx: ConfigurationContext, tab: ProjectConfigTab, projectId: string | null): void {
  const selector = root.querySelector<HTMLFormElement>("[data-project-select]");
  const applySelection = (): void => {
    const select = root.querySelector<HTMLSelectElement>("#settings-project-select");
    setProjectConfigProject(select?.value ?? "");
    void renderProjectConfig(root, ctx, tab);
  };
  selector?.addEventListener("submit", (event) => {
    event.preventDefault();
    applySelection();
  });
  root.querySelector<HTMLSelectElement>("#settings-project-select")?.addEventListener("change", applySelection);
  if (tab !== "locks" || projectId === null) return;
  const lockForm = root.querySelector<HTMLFormElement>("[data-lock]");
  lockForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const read = formReader(lockForm);
    const resourceId = read.text("resource_id").trim();
    const version = Number(read.text("lock_version"));
    const msg = lockForm.querySelector("[data-msg]");
    if (resourceId === "" || !Number.isInteger(version) || version < 1) {
      if (msg !== null) msg.textContent = "Choisissez une ressource dans la liste et une version ≥ 1.";
      return;
    }
    const submit = lockForm.querySelector<HTMLButtonElement>("button[type=submit]");
    if (submit !== null) submit.disabled = true;
    createLibraryLock(ctx.client, { project_id: projectId, resource_id: resourceId, locked_version: version })
      .then(() => {
        void renderProjectConfig(root, ctx, "locks");
      })
      .catch((error: unknown) => {
        setFormMsg(msg, describeError(error));
        if (submit !== null) submit.disabled = false;
      });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-release-lock]").forEach((button) => {
    button.addEventListener("click", async () => {
      const lockId = button.dataset["releaseLock"];
      if (lockId === undefined) return;
      const confirmed = await confirmDs(
        "Libérer cette version figée ? La ressource ne sera plus maintenue à cette version pour ce projet ; la version réellement utilisée reste décidée par le serveur.",
        { title: "Libérer la version figée", confirmLabel: "Libérer", danger: true },
      );
      if (!confirmed) return;
      button.disabled = true;
      releaseLibraryLock(ctx.client, lockId)
        .then(() => {
          void renderProjectConfig(root, ctx, "locks");
        })
        .catch((error: unknown) => {
          button.disabled = false;
          dsNotify(`Libération impossible. ${describeError(error)}`, "danger");
        });
    });
  });
}

export function projectResourcesTableHtml(resources: LibraryResource[]): string {
  if (resources.length === 0) return statusBlock("empty", "Aucune ressource de savoir-faire propre à ce projet.");
  const rows = resources
    .map(
      (resource) =>
        `<tr><td><a href="${esc(libraryKindHref(resource.kind, resource.id))}"><code class="mono">${esc(resource.stable_key)}</code></a></td>` +
        `<td>${esc(kindFr(resource.kind).singular)}</td><td>${esc(scopeLabel(resource.scope))}</td>` +
        `<td>${resource.active_version === 0 ? '<span class="meta">aucune</span>' : `v${resource.active_version}`}</td><td>${esc(statusLabelFr(resource.status))}</td></tr>`,
    )
    .join("");
  return `<div class="ds-table-wrap"><table class="ds-table"><caption class="ds-sr-only">Ressources de savoir-faire du projet</caption><thead><tr><th scope="col">Ressource</th><th scope="col">Type</th><th scope="col">Portée</th><th scope="col">Active</th><th scope="col">Statut</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

async function projectResourcesHtml(ctx: ConfigurationContext, projectId: string): Promise<string> {
  const resources: LibraryResource[] = await listAllLibraryResources(ctx.client, { projectId });
  return (
    `<h3>Ressources du projet</h3><p class="meta">Définitions propres au projet. Les ressources de portée Studio ou Utilisateur n'appartiennent pas à un projet.</p>` +
    projectResourcesTableHtml(resources)
  );
}

/** Figeables pour ce projet : studio, utilisateur, ou propres à ce projet (pas ceux d'un autre projet). */
export function lockableResources(resources: LibraryResource[], projectId: string): LibraryResource[] {
  return resources.filter((resource) => resource.scope !== "project" || resource.project_id === projectId);
}

function projectResourceName(resources: LibraryResource[], resourceId: string): string {
  return resources.find((resource) => resource.id === resourceId)?.stable_key ?? PROJECT_FALLBACK_RESOURCE;
}

export function projectLockDetailsHtml(lock: LibraryProjectLock): string {
  return (
    `<details class="settings-technical"><summary>Détails techniques</summary><dl class="settings-ref">` +
    `<div><dt>Ressource</dt><dd><code class="mono">${esc(lock.resource_id)}</code></dd></div>` +
    `<div><dt>Projet</dt><dd><code class="mono">${esc(lock.project_id)}</code></dd></div>` +
    `<div><dt>Version figée</dt><dd>v${lock.locked_version}</dd></div>` +
    `<div><dt>Identifiant de la version figée</dt><dd><code class="mono">${esc(lock.id)}</code></dd></div>` +
    `<div><dt>Créée par</dt><dd><code class="mono">${esc(lock.created_by_user_id ?? FALLBACK_LABEL.user)}</code></dd></div>` +
    `</dl></details>`
  );
}

export function projectLocksListHtml(locks: LibraryProjectLock[], resources: LibraryResource[]): string {
  if (locks.length === 0) return dsEmptyState("Aucune version figée", "Aucune version figée pour ce projet.");
  const rows = locks
    .map((lock) => {
      const name = projectResourceName(resources, lock.resource_id);
      return (
        `<li class="ds-list-item settings-lock-row"><div class="grow">` +
        `<span class="ds-list-title">${esc(name)}</span>` +
        `<div class="ds-list-sub">figée en v${lock.locked_version} · par ${esc(FALLBACK_LABEL.user)} · ${fmtTime(lock.created_at)}</div>` +
        projectLockDetailsHtml(lock) +
        `</div><div class="settings-row-side">` +
        `<button type="button" class="ds-btn ds-btn--sm ds-btn--danger" data-release-lock="${esc(lock.id)}" aria-label="Libérer la version figée de ${esc(name)}">Libérer…</button>` +
        `</div></li>`
      );
    })
    .join("");
  return `<ul class="ds-list settings-lock-list">${rows}</ul>`;
}

export function projectLockFormHtml(resources: LibraryResource[]): string {
  if (resources.length === 0) {
    return `<p class="meta">Aucune ressource à figer pour le moment.</p>`;
  }
  const options = [...resources]
    .sort((a, b) => a.stable_key.localeCompare(b.stable_key))
    .map((resource) => `<option value="${esc(resource.id)}">${esc(resource.stable_key)}</option>`)
    .join("");
  return (
    `<form class="inline-form settings-lock-form" data-lock>` +
    `<label class="settings-filter"><span>Ressource</span>` +
    `<select class="ds-select" name="resource_id" required><option value="">Choisir une ressource…</option>${options}</select></label>` +
    `<label class="settings-filter"><span>Version</span>` +
    `<input class="ds-input" name="lock_version" type="number" min="1" step="1" value="1" required /></label>` +
    `<button type="submit" class="ds-btn ds-btn--primary">Figer</button>` +
    `<div data-msg class="meta" role="status" aria-live="polite"></div></form>`
  );
}

async function projectLocksHtml(ctx: ConfigurationContext, projectId: string): Promise<string> {
  const [locks, readable] = await Promise.all([
    listLibraryLocks(ctx.client, projectId),
    listAllLibraryResources(ctx.client),
  ]);
  const resources = lockableResources(readable, projectId);
  return `<h3>Versions figées</h3>${projectLocksListHtml(locks, resources)}${projectLockFormHtml(resources)}`;
}

export function projectBindingsListHtml(bindings: RuntimeBinding[]): string {
  const rows = bindings
    .map(
      (binding) =>
        `<li class="ds-list-item settings-binding-row"><div class="grow">` +
        `<span class="ds-list-title">${esc(kindFr(binding.target_kind).singular)} · ${esc(binding.target_stable_key)}</span>` +
        `<div class="ds-list-sub">${runtimeTargetSummary(binding.target)}</div>` +
        `<details class="settings-technical"><summary>Détails techniques</summary><dl class="settings-ref">` +
        `<div><dt>Profil</dt><dd><code class="mono">${esc(binding.target_stable_key)}</code></dd></div>` +
        `<div><dt>Type</dt><dd><code class="mono">${esc(binding.target_kind)}</code></dd></div>` +
        `<div><dt>Niveau</dt><dd><code class="mono">${esc(binding.level)}</code></dd></div>` +
        `<div><dt>Projet</dt><dd><code class="mono">${esc(binding.project_id ?? "—")}</code></dd></div>` +
        `<div><dt>Identifiant</dt><dd><code class="mono">${esc(binding.id)}</code></dd></div>` +
        `<div><dt>Créée le</dt><dd>${fmtTime(binding.created_at)}</dd></div>` +
        `</dl></details></div></li>`,
    )
    .join("");
  return `<ul class="ds-list settings-list">${rows}</ul>`;
}

export function projectBindingSectionHtml(
  section: ProjectOverrideSection,
  bindings: RuntimeBinding[] | null,
  errorMessage: string | null,
): string {
  const body =
    errorMessage !== null
      ? `<div class="ds-notice ds-notice--warning" role="alert"><strong>Section indisponible.</strong> ${esc(errorMessage)}</div>`
      : bindings === null || bindings.length === 0
        ? dsEmptyState("Aucune entrée", section.empty)
        : projectBindingsListHtml(bindings);
  return `<section class="settings-project-scope"><h3>${esc(section.title)}</h3><p class="meta">${esc(section.description)}</p>${body}</section>`;
}

async function projectOverridesHtml(ctx: ConfigurationContext, projectId: string): Promise<string> {
  const results = await Promise.all([
    settle(listRuntimeBindings(ctx.client, { projectId, level: "project_override" })),
    settle(listRuntimeBindings(ctx.client, { projectId, level: "project_default" })),
    settle(listRuntimeBindings(ctx.client, { level: "studio_default" })),
  ]);
  const sections = PROJECT_OVERRIDE_SECTIONS.map((section, index) => {
    const result = results[index]!;
    return projectBindingSectionHtml(section, result.ok ? result.value : null, result.ok ? null : describeError(result.error));
  }).join("");
  return (
    sections +
    `<p class="meta"><a href="#/reglages/avance/inspecteur">Ouvrir le diagnostic</a> pour voir quel niveau gagne réellement pour une définition d'agent donnée.</p>`
  );
}
