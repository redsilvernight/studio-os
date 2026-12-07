/**
 * P12 — Resolution Inspector (the centrepiece).
 *
 * The dashboard has exactly one authority for "what would Studi'OS use":
 * `POST /resolutions`. This view renders the canonical `ResolvedAgentDefinition`
 * and its structured failures as-is; it never ranks scopes, never picks a
 * binding level, never checks compatibility and never falls back on its own.
 */
import type { StudioClient } from "../api";
import type { components } from "../openapi-schema";
import {
  bindingLevelLabel,
  capabilityEntries,
  kindMeta,
  libraryKindHref,
  provenanceReason,
  provenanceSourceLabel,
  relationLabel,
  requirementEntries,
  scopeLabel,
  versionOriginLabel,
  type CapabilityRequirement,
  type LibraryKind,
} from "../libraryFormat";
import { listAllLibraryResources } from "../libraryApi";
import { fetchAgentProjects, type AgentProject } from "../agentsApi";
import { postResolution, resolutionErrorView, type ResolvedAgentDefinition, type ResolutionErrorView } from "../resolutionApi";
import { listRuntimes, type RuntimeRegistration } from "../runtimesApi";
import { machineLabel } from "../actorNames";
import { buildBindingCreateTarget } from "./configForms";
import { runtimeHumanTitle, runtimeOptionLabel } from "./configuration";
import { formReader, type FormReader } from "./libraryForms";
import { uiState } from "../store";
import { describeError, esc, isOfflineError } from "../ui";
import { dsEmptyState, dsPageHeader, dsSkeleton, dsStateHtml, dsStatus, dsTechDetails } from "../ds/ds";
import "./inspector.css";
import { sfx } from "../format";
import { UI_LABEL } from "../language";

export interface InspectorContext {
  client: StudioClient;
  authed: boolean;
  stableKey: string | null;
}

/** Défilement interne : les sauts du héros ne changent pas de route. */
const INSPECTOR_JUMP = "[data-inspector-jump]";

type ResolvedRule = components["schemas"]["ResolvedRule"];
type ResolvedSkill = components["schemas"]["ResolvedSkill"];
type ResolvedModelProfile = components["schemas"]["ResolvedModelProfile"];
type ResolvedRuntime = components["schemas"]["ResolvedRuntime"];

export interface InspectorOverrideInput {
  targetKind: string;
  stableKey: string;
  runtimeId: string;
  machineId: string;
  harnessRef: string;
  providerRef: string;
  modelRef: string;
}

export interface InspectorInput {
  stableKey: string;
  projectId: string;
  enableOverride: boolean;
  override: InspectorOverrideInput;
}

export type InspectorBuildResult = { ok: true; value: components["schemas"]["AgentResolutionRequest"] } | { ok: false; error: string };

/** Builds the canonical resolution request; ephemeral overrides never persist. */
export function buildResolutionRequest(input: InspectorInput): InspectorBuildResult {
  const stableKey = input.stableKey.trim();
  if (stableKey === "") return { ok: false, error: "Choisissez un profil d'agent." };
  const projectId = input.projectId.trim();
  const overrides: components["schemas"]["SessionRuntimeOverride"][] = [];
  if (input.enableOverride) {
    // Par défaut, l'essai porte sur le profil choisi.
    const overrideKey = input.override.stableKey.trim() || stableKey;
    const kind = input.override.targetKind || "agent_definition";
    if (kind !== "agent_definition" && kind !== "model_profile") {
      return { ok: false, error: "L'essai porte sur un profil d'agent ou un profil de modèle." };
    }
    const target = buildBindingCreateTarget(input.override);
    if (target === null) {
      return { ok: false, error: "Choisissez un moteur pour l'essai, ou renseignez au moins un détail technique." };
    }
    overrides.push({ target_kind: kind as LibraryKind, target_stable_key: overrideKey, target });
  }
  const value: components["schemas"]["AgentResolutionRequest"] = { stable_key: stableKey, session_overrides: overrides };
  if (projectId !== "") value.project_id = projectId;
  return { ok: true, value };
}

function resourceLink(kind: LibraryKind, resourceId: string, label: string): string {
  return `<a href="${esc(libraryKindHref(kind, resourceId))}"><code class="mono">${esc(label)}</code></a>`;
}

function configLink(href: string, label: string): string {
  return `<a href="${esc(href)}"><code class="mono">${esc(label)}</code></a>`;
}

/** Profil d'agent proposé dans la liste : clé technique + libellé lisible. */
export interface InspectorAgentOption {
  key: string;
  label: string;
}

function agentOptionsHtml(stableKey: string | null, agents: InspectorAgentOption[]): string {
  const list = [...agents];
  // Préremplissage par l'URL : une clé hors liste reste sélectionnable.
  if (stableKey !== null && stableKey !== "" && !list.some((agent) => agent.key === stableKey)) list.unshift({ key: stableKey, label: stableKey });
  const selected = stableKey ?? "";
  return (
    `<option value=""${selected === "" ? " selected" : ""}>Choisissez un profil…</option>` +
    list.map((agent) => `<option value="${esc(agent.key)}"${agent.key === selected ? " selected" : ""}>${esc(agent.label)}</option>`).join("")
  );
}

export function inspectorFormHtml(
  stableKey: string | null,
  projectId: string | null,
  agents: InspectorAgentOption[],
  projects: AgentProject[] = [],
  runtimes: RuntimeRegistration[] = [],
): string {
  const projectOptions = projects.map((project) => `<option value="${esc(project.id)}"${project.id === projectId ? " selected" : ""}>${esc(project.name)}</option>`).join("");
  const runtimeOptions = runtimes.map((runtime) => `<option value="${esc(runtime.id)}">${esc(runtimeOptionLabel(runtime))}</option>`).join("");
  return (
    `<form class="stack-form inspector-form" data-resolve>` +
    `<div class="inspector-form-section">` +
    `<h3>Votre question</h3>` +
    `<label class="stack">Pour quel profil d'agent ? <select name="stable_key" required>${agentOptionsHtml(stableKey, agents)}</select>` +
    `${agents.length === 0 ? `<span class="meta">Aucun profil d'agent trouvé. <a href="#/connaissances/savoir-faire">Voir les profils</a></span>` : ""}</label>` +
    `<label class="stack">Dans quel projet ? <select name="project_id"><option value="">Aucun projet en particulier</option>${projectOptions}</select><span class="meta">${projects.length === 0 ? "Aucun projet accessible. Le diagnostic reste possible sans projet." : "Les choix propres à ce projet seront pris en compte."}</span></label>` +
    `</div>` +
    `<details class="editor inspector-form-section" data-inspector-trial><summary>Essayer avec un autre moteur (sans rien enregistrer)</summary>` +
    `<label class="stack">Moteur à essayer <select name="override_runtime_id"><option value="">Garder le moteur prévu</option>${runtimeOptions}</select>` +
    `<span class="meta">${runtimes.length === 0 ? `Aucun moteur enregistré. <a href="#/reglages/moteurs">Gérer les moteurs IA</a>` : "Le diagnostic montre ce qui se passerait avec ce moteur ; rien n'est enregistré."}</span></label>` +
    `<details class="ds-tech"><summary>Détails techniques</summary>` +
    `<label class="stack">L'essai porte sur <select name="override_target_kind"><option value="agent_definition">le profil d'agent</option><option value="model_profile">un profil de modèle</option></select></label>` +
    `<label class="stack">Clé du profil visé <input name="override_stable_key" placeholder="vide : le profil choisi plus haut" /></label>` +
    `<label class="stack">Appareil (identifiant) <input name="override_machine_id" /></label>` +
    `<label class="stack">Outil IA <input name="override_harness_ref" /></label>` +
    `<label class="stack">Fournisseur <input name="override_provider_ref" /></label>` +
    `<label class="stack">Modèle <input name="override_model_ref" /></label>` +
    `<p class="meta">Utilisez soit un moteur de la liste, soit ces champs libres.</p>` +
    `</details>` +
    `</details>` +
    `<button type="submit" class="ds-btn ds-btn--primary">Lancer le diagnostic</button>` +
    `<div data-msg class="meta" role="status" aria-live="polite"></div></form>`
  );
}

/**
 * Verdict canonique du serveur, repris tel quel : jamais « compatible » par
 * défaut ni de repli local (P12).
 */
function verdictHtml(resolved: ResolvedAgentDefinition): string {
  const runtime = resolved.runtime;
  if (runtime == null) return dsStatus("idle", "Compatibilité inconnue");
  const unsatisfied = runtime.unsatisfied ?? [];
  return unsatisfied.length === 0
    ? dsStatus("success", "Compatible")
    : dsStatus("danger", `Incompatible — ${unsatisfied.length} exigence${sfx(unsatisfied.length)} non satisfaite${sfx(unsatisfied.length)}`);
}

export function identityHtml(resolved: ResolvedAgentDefinition): string {
  const agent = resolved.agent;
  const deprecated = agent.deprecated ? ' <span class="status bad">Déprécié</span>' : "";
  return (
    `<dl class="detail-grid">` +
    `<dt>Profil d'agent</dt><dd>${resourceLink("agent_definition", agent.resource_id, agent.stable_key)}${deprecated}</dd>` +
    `<dt>Version effective</dt><dd><strong>v${agent.version}</strong> · origine : ${esc(versionOriginLabel(agent.version_origin))} · portée : ${esc(scopeLabel(agent.scope))}</dd>` +
    `<dt>Provenance</dt><dd>Pourquoi : ${esc(provenanceReason(agent.provenance))}</dd>` +
    `</dl>` +
    dsTechDetails(
      [
        { label: UI_LABEL.identifier, value: agent.resource_id, mono: true },
        ...(agent.title !== "" ? [{ label: UI_LABEL.title, value: agent.title }] : []),
      ],
      "Identifiant de la ressource",
    )
  );
}

function rulePathsHtml(rule: ResolvedRule): string {
  if (rule.paths.length === 0) return '<span class="meta">direct</span>';
  return rule.paths
    .map(
      (path) =>
        `${esc(relationLabel(path.relation))} via ${esc(kindMeta(path.via_kind).singular)} <code class="mono">${esc(path.via_stable_key)}</code> v${path.via_version}`,
    )
    .join("<br />");
}

export function rulesTableHtml(rules: ResolvedRule[] | undefined): string {
  const list = rules ?? [];
  if (list.length === 0) return dsEmptyState("Aucune règle résolue", "Ce profil d'agent n'applique aucune règle.");
  const rows = list
    .map(
      (rule) =>
        `<tr><td>${resourceLink("rule", rule.resource_id, rule.stable_key)}${rule.deprecated ? ' <span class="status bad">Déprécié</span>' : ""}</td>` +
        `<td>v${rule.version}</td><td>${esc(versionOriginLabel(rule.version_origin))}</td><td>${esc(scopeLabel(rule.scope))}</td>` +
        `<td>${rulePathsHtml(rule)}</td></tr>`,
    )
    .join("");
  return `<div class="ds-table-wrap"><table class="ds-table"><caption>Règles résolues — ${list.length}</caption><thead><tr><th scope="col">Règle</th><th scope="col">Version</th><th scope="col">Origine</th><th scope="col">Portée</th><th scope="col">Chemin / raison</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function skillsTableHtml(skills: ResolvedSkill[] | undefined): string {
  const list = skills ?? [];
  if (list.length === 0) return dsEmptyState("Aucune compétence résolue", "Ce profil d'agent n'utilise aucune compétence.");
  const rows = list
    .map(
      (skill) =>
        `<tr><td>${resourceLink("skill", skill.resource_id, skill.stable_key)}${skill.deprecated ? ' <span class="status bad">Déprécié</span>' : ""}</td>` +
        `<td>v${skill.version}</td><td>${esc(versionOriginLabel(skill.version_origin))}</td><td>${esc(scopeLabel(skill.scope))}</td>` +
        `<td>${esc(provenanceReason(skill.provenance))}</td></tr>`,
    )
    .join("");
  return `<div class="ds-table-wrap"><table class="ds-table"><caption>Compétences résolues — ${list.length}</caption><thead><tr><th scope="col">Compétence</th><th scope="col">Version</th><th scope="col">Origine</th><th scope="col">Portée</th><th scope="col">Raison</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function entriesTable(entries: { label: string; value: string }[], emptyMessage: string, caption = "Détails"): string {
  if (entries.length === 0) return `<p class="meta">${esc(emptyMessage)}</p>`;
  const rows = entries.map((entry) => `<tr><td>${esc(entry.label)}</td><td><code class="mono">${esc(entry.value)}</code></td></tr>`).join("");
  return `<div class="ds-table-wrap"><table class="ds-table"><caption class="ds-sr-only">${esc(caption)}</caption><thead><tr><th scope="col">Dimension</th><th scope="col">Valeur</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function modelProfileHtml(profile: ResolvedModelProfile | null | undefined): string {
  if (profile == null) {
    return dsEmptyState(
      "Aucun profil de modèle lié",
      "Ce profil d'agent n'exprime aucune exigence. La compatibilité du moteur n'est donc pas évaluée.",
    );
  }
  return (
    `<dl class="detail-grid">` +
    `<dt>Profil de modèle</dt><dd>${resourceLink("model_profile", profile.resource_id, profile.stable_key)} v${profile.version}${profile.deprecated ? ' <span class="status bad">Déprécié</span>' : ""}</dd>` +
    `<dt>Origine</dt><dd>${esc(versionOriginLabel(profile.version_origin))} · portée : ${esc(scopeLabel(profile.scope))} · raison : ${esc(provenanceReason(profile.provenance))}</dd>` +
    `<dt>Exigences déclarées</dt><dd>${entriesTable(requirementEntries(profile.requirements as CapabilityRequirement), "aucune exigence déclarée", "Exigences déclarées")}</dd>` +
    `</dl>`
  );
}

export function runtimeHtml(runtime: ResolvedRuntime | null | undefined): string {
  if (runtime == null) {
    return dsEmptyState(
      "Aucune affectation de moteur sélectionnée",
      "Le profil est résolu sans moteur applicable : c'est un résultat valide, pas un échec.",
      { label: "Affecter un moteur", href: "#/reglages/moteurs" },
    );
  }
  const target = runtime.target;
  const refs = [
    target.runtime_id !== null && target.runtime_id !== undefined
      ? `Moteur enregistré : ${configLink(`#/reglages/moteurs/${target.runtime_id}`, target.runtime_id)}`
      : null,
    target.harness_ref !== null && target.harness_ref !== undefined ? `Outil IA : <code class="mono">${esc(target.harness_ref)}</code>` : null,
    target.provider_ref !== null && target.provider_ref !== undefined ? `Fournisseur : <code class="mono">${esc(target.provider_ref)}</code>` : null,
    target.model_ref !== null && target.model_ref !== undefined ? `Modèle : <code class="mono">${esc(target.model_ref)}</code>` : null,
    target.machine_id !== null && target.machine_id !== undefined
      ? `Appareil : ${esc(machineLabel(target.machine_id))} (<a href="#/reglages/appareils">voir les appareils</a>)`
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  return (
    `<dl class="detail-grid">` +
    `<dt>Affectation retenue</dt><dd><strong>${esc(bindingLevelLabel(runtime.level))}</strong></dd>` +
    `<dt>Affectée à</dt><dd>${esc(kindMeta(runtime.matched_kind).singular)} <code class="mono">${esc(runtime.matched_stable_key)}</code></dd>` +
    `<dt>Moteur</dt><dd>${refs !== "" ? refs : '<span class="meta">aucun détail</span>'}</dd>` +
    `<dt>Capacités déclarées</dt><dd>${entriesTable(capabilityEntries(target.capabilities), "aucune déclarée", "Capacités déclarées")}</dd>` +
    `<dt>Provenance</dt><dd>${runtime.provenance != null ? esc(provenanceReason(runtime.provenance)) : '<span class="meta">—</span>'}</dd>` +
    `</dl>`
  );
}

/** Requirements vs runtime capabilities, with the canonical verdict. */
export function compatibilityComparisonHtml(resolved: ResolvedAgentDefinition): string {
  const requirements = entriesTable(requirementEntries(resolved.requirements as CapabilityRequirement), "Aucune exigence exprimée.", "Exigences du profil de modèle");
  const runtime = resolved.runtime;
  if (runtime == null) {
    return `${requirements}<p class="meta">Aucun moteur sélectionné : la compatibilité n'est pas évaluée.</p>`;
  }
  const capabilities = entriesTable(capabilityEntries(runtime.target.capabilities), "aucune déclarée", "Capacités déclarées du moteur");
  const unsatisfied = runtime.unsatisfied ?? [];
  const verdict =
    unsatisfied.length === 0
      ? `<p class="status ok"><strong>Compatible</strong> : le moteur offre tout ce que le profil demande.</p>`
      : `<p class="status bad"><strong>Incompatible</strong> : il manque ${unsatisfied.map((item) => esc(item)).join(" · ")}</p>`;
  return (
    `<div class="compare"><div><h4>Ce que le profil demande</h4>${requirements}</div>` +
    `<div><h4>Ce que le moteur offre</h4>${capabilities}</div></div>${verdict}`
  );
}

export function provenanceReasonsHtml(resolved: ResolvedAgentDefinition): string {
  const parts: string[] = [];
  parts.push(`<div><strong>Pourquoi cette version ?</strong> ${esc(provenanceReason(resolved.agent.provenance))}</div>`);
  for (const rule of resolved.rules ?? []) {
    parts.push(`<div><strong>Pourquoi la règle ${esc(rule.stable_key)} ?</strong> v${rule.version} · ${rulePathsHtml(rule)}</div>`);
  }
  for (const skill of resolved.skills ?? []) {
    parts.push(`<div><strong>Pourquoi la compétence ${esc(skill.stable_key)} ?</strong> ${esc(provenanceReason(skill.provenance))}</div>`);
  }
  if (resolved.model_profile != null) {
    parts.push(`<div><strong>Pourquoi ce profil de modèle ?</strong> ${esc(provenanceReason(resolved.model_profile.provenance))}</div>`);
  }
  if (resolved.runtime != null) {
    const provenance = resolved.runtime.provenance;
    parts.push(
      `<div><strong>Quelle affectation a été retenue ?</strong> ${esc(bindingLevelLabel(resolved.runtime.level))}` +
        `${provenance != null ? ` · source : ${esc(provenanceSourceLabel(provenance.source))}` : ""}` +
        `${provenance?.via != null ? ` · via ${esc(provenance.via)}` : ""}</div>`,
    );
  } else {
    parts.push(`<div><strong>Quelle affectation a été retenue ?</strong> aucune : pas d'affectation de moteur applicable.</div>`);
  }
  return `<div class="reasons">${parts.join("")}</div>`;
}

/** Issue proposée par un échec : refocalise un champ du formulaire, ou relance. */
type FailureAction = { label: string; field: string } | { label: string; href: string } | { label: string; retry: true };

function failureActionHtml(action: FailureAction): string {
  if ("href" in action) return `<a class="ds-btn ds-btn--sm" href="${esc(action.href)}">${esc(action.label)}</a>`;
  if ("field" in action) return `<button type="button" class="ds-btn ds-btn--sm" data-inspector-focus="${esc(action.field)}">${esc(action.label)}</button>`;
  return `<button type="button" class="ds-btn ds-btn--sm" id="inspector-retry">${esc(action.label)}</button>`;
}

/** `message` est du texte brut, échappé ici. */
function failureNotice(title: string, message: string, action: FailureAction | null, tech: { label: string; value: string }[]): string {
  return (
    `<div class="ds-notice ds-notice--danger" role="alert"><strong>${esc(title)}</strong><div>${esc(message)}</div>` +
    (action === null ? "" : `<div class="inspector-failure-action">${failureActionHtml(action)}</div>`) +
    dsTechDetails(tech.map((row) => ({ ...row, mono: true }))) +
    `</div>`
  );
}

export function resolutionFailureHtml(
  view: ResolutionErrorView,
  resolved: ResolvedAgentDefinition | null = null,
  projectChosen = true,
): string {
  if (resolved !== null) return "";
  const code = { label: "Code", value: view.code ?? `HTTP ${view.status}` };
  if (view.code === "runtime_incompatible") {
    const missing = view.unsatisfied.length > 0 ? view.unsatisfied.join(" · ") : "des capacités non précisées";
    const level = view.bindingLevel !== null ? ` (${bindingLevelLabel(view.bindingLevel)})` : "";
    return failureNotice(
      "Le moteur prévu ne convient pas",
      `Le moteur affecté${level} n'offre pas tout ce que le profil demande : il manque ${missing}. Studi'OS ne choisit jamais un autre moteur à votre place.`,
      { label: "Choisir un autre moteur", field: "override_runtime_id" },
      [code, ...(view.matchedKind !== null && view.matchedStableKey !== null ? [{ label: "Affectée à", value: `${view.matchedKind}:${view.matchedStableKey}` }] : [])],
    );
  }
  if (view.notFound) {
    return failureNotice(
      "Profil introuvable",
      "Ce profil n'existe pas, ou il n'est pas visible pour votre compte.",
      { label: "Choisir un autre profil", field: "stable_key" },
      [code],
    );
  }
  if (view.projectAccessDenied) {
    return failureNotice(
      "Projet inaccessible",
      "Votre compte n'a pas accès à ce projet. Choisissez-en un autre, ou demandez l'accès à un administrateur.",
      { label: "Choisir un autre projet", field: "project_id" },
      [code],
    );
  }
  if (view.forbidden) {
    const action = projectChosen ? { label: "Choisir un autre projet", field: "project_id" } : null;
    return failureNotice("Accès refusé", "Votre compte n'a pas le droit de lancer ce diagnostic.", action, [
      code,
      { label: "Message", value: view.message },
    ]);
  }
  if (view.isAuth) {
    return failureNotice("Session expirée", "Reconnectez-vous pour lancer le diagnostic.", { label: "Se reconnecter", href: "#/" }, [code, { label: "Message", value: view.message }]);
  }
  return failureNotice("Le diagnostic n'a pas abouti", "Le serveur n'a pas pu répondre à cette question.", { label: UI_LABEL.retry, retry: true }, [
    code,
    ...(view.reason !== null ? [{ label: "Raison", value: view.reason }] : []),
    { label: "Message", value: view.message },
  ]);
}

/** Safe allowlisted projection of the canonical response for the raw-data drawer. */
export function safeResponseJson(resolved: ResolvedAgentDefinition): string {
  const safe = {
    agent: {
      resource_id: resolved.agent.resource_id,
      stable_key: resolved.agent.stable_key,
      scope: resolved.agent.scope,
      version: resolved.agent.version,
      version_origin: resolved.agent.version_origin,
      deprecated: resolved.agent.deprecated,
      title: resolved.agent.title,
      provenance: resolved.agent.provenance,
    },
    rules: (resolved.rules ?? []).map((r) => ({
      resource_id: r.resource_id,
      stable_key: r.stable_key,
      scope: r.scope,
      version: r.version,
      version_origin: r.version_origin,
      deprecated: r.deprecated,
      paths: r.paths,
    })),
    skills: (resolved.skills ?? []).map((s) => ({
      resource_id: s.resource_id,
      stable_key: s.stable_key,
      scope: s.scope,
      version: s.version,
      version_origin: s.version_origin,
      deprecated: s.deprecated,
      provenance: s.provenance,
    })),
    model_profile: resolved.model_profile
      ? {
          resource_id: resolved.model_profile.resource_id,
          stable_key: resolved.model_profile.stable_key,
          scope: resolved.model_profile.scope,
          version: resolved.model_profile.version,
          version_origin: resolved.model_profile.version_origin,
          deprecated: resolved.model_profile.deprecated,
          requirements: resolved.model_profile.requirements,
          provenance: resolved.model_profile.provenance,
        }
      : null,
    requirements: resolved.requirements,
    composed_agents: resolved.composed_agents,
    workflows: resolved.workflows,
    runtime: resolved.runtime
      ? {
          target: resolved.runtime.target,
          level: resolved.runtime.level,
          matched_kind: resolved.runtime.matched_kind,
          matched_stable_key: resolved.runtime.matched_stable_key,
          compatible: resolved.runtime.compatible,
          unsatisfied: resolved.runtime.unsatisfied,
          provenance: resolved.runtime.provenance,
        }
      : null,
  };
  return JSON.stringify(safe, null, 2);
}

export function rawJsonHtml(resolved: ResolvedAgentDefinition): string {
  return `<details class="ds-tech inspector-raw"><summary>Détails bruts</summary><p class="meta">Réponse du serveur, filtrée.</p><pre class="code">${esc(safeResponseJson(resolved))}</pre></details>`;
}

/** Réponse en une phrase : quel moteur, sur quel appareil. */
function heroAnswer(resolved: ResolvedAgentDefinition): string {
  const runtime = resolved.runtime;
  if (runtime == null) return "Aucun moteur n'est affecté à ce profil pour l'instant.";
  const target = runtime.target;
  const engine = runtimeHumanTitle(target);
  const machine = target.machine_id !== null && target.machine_id !== undefined ? `, sur l'appareil ${machineLabel(target.machine_id)}` : "";
  return `${engine} fera ce travail${machine}.`;
}

/** Héros : réponse, verdict serveur, une seule action primaire. */
function resultHeroHtml(resolved: ResolvedAgentDefinition): string {
  const agent = resolved.agent;
  const label = agent.title !== "" ? agent.title : agent.stable_key;
  const runtime = resolved.runtime;
  const primary =
    runtime == null
      ? `<a class="ds-btn ds-btn--primary" href="#/reglages/moteurs">Affecter un moteur</a>`
      : `<button class="ds-btn ds-btn--primary" type="button" data-inspector-jump="inspector-provenance">Pourquoi ?</button>`;
  return (
    `<section class="ds-hero inspector-hero">` +
    `<p class="ds-hero-eyebrow">${esc(label)} · version ${agent.version} · ${esc(scopeLabel(agent.scope))}</p>` +
    `<h2>${esc(heroAnswer(resolved))}</h2>` +
    `<p class="ds-hero-body">${
      runtime == null
        ? "Le profil est résolu sans moteur applicable : ce n'est pas une erreur, mais aucun travail ne partira tant qu'un moteur n'est pas affecté."
        : (runtime.unsatisfied ?? []).length === 0
          ? "Ce moteur offre tout ce que le profil demande."
          : "Ce moteur n'offre pas tout ce que le profil demande. Studi'OS ne choisit pas d'autre moteur à votre place."
    }</p>` +
    `<p class="ds-hero-status">${verdictHtml(resolved)}</p>` +
    `<div class="ds-hero-actions">${primary}` +
    `<button class="ds-btn ds-btn--ghost" type="button" data-inspector-jump="inspector-compatibility">Voir la compatibilité</button>` +
    `</div></section>`
  );
}

/** Colonne de contexte : pourquoi ce résultat. */
function resultContextHtml(resolved: ResolvedAgentDefinition): string {
  return (
    `<aside class="ds-card tool-context" aria-label="Pourquoi ce résultat">` +
    `<section><h2 id="inspector-provenance" tabindex="-1">Pourquoi ce résultat ?</h2>${provenanceReasonsHtml(resolved)}</section>` +
    `</aside>`
  );
}

export function resolutionResultHtml(resolved: ResolvedAgentDefinition): string {
  return (
    resultHeroHtml(resolved) +
    `<div class="tool-columns">` +
    `<div class="tool-main">` +
    `<section class="ds-panel inspector-section" aria-labelledby="inspector-identity"><header><h2 id="inspector-identity" tabindex="-1">Profil d'agent</h2></header><div class="body">${identityHtml(resolved)}</div></section>` +
    `<section class="ds-panel inspector-section" aria-labelledby="inspector-model-profile"><header><h2 id="inspector-model-profile" tabindex="-1">Ce que le profil demande</h2></header><div class="body">${modelProfileHtml(resolved.model_profile)}</div></section>` +
    `<section class="ds-panel inspector-section" aria-labelledby="inspector-runtime"><header><h2 id="inspector-runtime" tabindex="-1">Moteur retenu</h2></header><div class="body">${runtimeHtml(resolved.runtime)}</div></section>` +
    `<section class="ds-panel inspector-section" aria-labelledby="inspector-compatibility"><header><h2 id="inspector-compatibility" tabindex="-1">Compatibilité</h2></header><div class="body">${compatibilityComparisonHtml(resolved)}</div></section>` +
    `<section class="ds-panel inspector-section" aria-labelledby="inspector-rules"><header><h2 id="inspector-rules">Règles (${(resolved.rules ?? []).length})</h2></header><div class="body">${rulesTableHtml(resolved.rules)}</div></section>` +
    `<section class="ds-panel inspector-section" aria-labelledby="inspector-skills"><header><h2 id="inspector-skills">Compétences (${(resolved.skills ?? []).length})</h2></header><div class="body">${skillsTableHtml(resolved.skills)}</div></section>` +
    `</div>${resultContextHtml(resolved)}</div>` +
    rawJsonHtml(resolved)
  );
}

export async function renderInspector(root: HTMLElement, ctx: InspectorContext): Promise<void> {
  const title = "Diagnostic";
  const subtitle = "Quel moteur fera ce travail, et pourquoi ? Cet écran explique, il ne change rien.";
  const eyebrow = `<p class="ds-eyebrow">Réglages · Avancé</p>`;
  if (!ctx.authed) {
    root.innerHTML =
      eyebrow +
      dsPageHeader(title, subtitle) +
      dsStateHtml("empty", {
        title: "Non connecté",
        message: "Connectez-vous pour lancer un diagnostic.",
        action: { label: "Aller à l'accueil", href: "#/" },
      });
    return;
  }

  root.innerHTML = eyebrow + dsPageHeader(title, subtitle) + dsStateHtml("loading", { title: "Préparation", message: "Chargement des profils, des projets et des moteurs." });

  let agents: InspectorAgentOption[] = [];
  let projects: AgentProject[] = [];
  let runtimes: RuntimeRegistration[] = [];
  let projectError: unknown;
  const projectRequest = fetchAgentProjects(ctx.client).then(
    (result) => { projects = result; },
    (error: unknown) => { projectError = error; },
  );
  // Listes de confort : un échec laisse la liste vide, le diagnostic reste possible.
  const runtimeRequest = listRuntimes(ctx.client).then(
    (result) => { runtimes = result; },
    () => { runtimes = []; },
  );
  try {
    const resources = await listAllLibraryResources(ctx.client, { kind: "agent_definition" });
    const seen = new Set<string>();
    for (const resource of resources) {
      if (seen.has(resource.stable_key)) continue;
      seen.add(resource.stable_key);
      // La liste n'expose pas de titre : la clé sert de libellé, choisie et non saisie.
      agents.push({ key: resource.stable_key, label: resource.stable_key });
    }
  } catch {
    agents = [];
  }
  await Promise.all([projectRequest, runtimeRequest]);

  const projectId = uiState.selectedProjectId;
  root.innerHTML =
    eyebrow +
    dsPageHeader(title, subtitle) +
    `<div class="inspector-grid">` +
    `<div class="inspector-form-panel">${projectError === undefined ? "" : `<div class="ds-notice ds-notice--danger" role="alert">Impossible de charger les projets : ${esc(describeError(projectError))}.<button type="button" class="ds-btn ds-btn--sm" data-projects-retry>Réessayer</button></div>`}${inspectorFormHtml(ctx.stableKey, projectId, agents, projects, runtimes)}</div>` +
    `<div class="inspector-result-panel"><div data-result>${emptyResultHtml()}</div></div>` +
    `</div>`;

  const projectSelect = root.querySelector<HTMLSelectElement>('[name="project_id"]');
  if (projectSelect !== null) projectSelect.value = projects.some((project) => project.id === projectId) ? projectId! : "";
  bindInspector(root, ctx);
  root.querySelector("[data-projects-retry]")?.addEventListener("click", () => { void renderInspector(root, ctx); });

  if (ctx.stableKey !== null && ctx.stableKey !== "" && projectError === undefined) {
    await runResolution(root, ctx);
  }
}

function emptyResultHtml(): string {
  return dsStateHtml("empty", {
    title: "Aucun diagnostic lancé",
    message: "Choisissez un profil d'agent puis lancez le diagnostic : vous saurez quel moteur fera le travail, et pourquoi.",
  });
}

function readInspectorInput(form: HTMLFormElement): InspectorInput {
  const read: FormReader = formReader(form);
  const override: InspectorOverrideInput = {
    targetKind: read.text("override_target_kind"),
    stableKey: read.text("override_stable_key"),
    runtimeId: read.text("override_runtime_id"),
    machineId: read.text("override_machine_id"),
    harnessRef: read.text("override_harness_ref"),
    providerRef: read.text("override_provider_ref"),
    modelRef: read.text("override_model_ref"),
  };
  // L'essai s'active dès qu'un moteur ou un détail technique est renseigné (la clé seule demande un moteur).
  const enableOverride = [override.stableKey, override.runtimeId, override.machineId, override.harnessRef, override.providerRef, override.modelRef].some((value) => value.trim() !== "");
  return { stableKey: read.text("stable_key"), projectId: read.text("project_id"), enableOverride, override };
}

/** Issue d'un échec : rouvre l'essai si besoin et place le focus sur le champ. */
function focusFormField(form: HTMLFormElement | null, name: string): void {
  const field = form?.querySelector<HTMLElement>(`[name="${CSS.escape(name)}"]`);
  if (field == null) return;
  for (let parent = field.parentElement; parent !== null && parent !== form; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  field.focus();
}

function setFormMessage(form: HTMLFormElement, text: string, isError: boolean): void {
  const msg = form.querySelector("[data-msg]");
  if (msg === null) return;
  msg.textContent = text;
  if (isError) {
    msg.className = "meta ds-field-error";
    msg.setAttribute("role", "alert");
  } else {
    msg.className = "meta";
    msg.removeAttribute("role");
  }
}

function blockSubmit(form: HTMLFormElement): void {
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (submit !== null) {
    submit.disabled = true;
    submit.classList.add("ds-btn--loading");
  }
}

function releaseSubmit(form: HTMLFormElement): void {
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (submit !== null) {
    submit.disabled = false;
    submit.classList.remove("ds-btn--loading");
  }
}

function bindInspector(root: HTMLElement, ctx: InspectorContext): void {
  const form = root.querySelector<HTMLFormElement>("[data-resolve]");
  const panel = root.querySelector<HTMLElement>(".inspector-result-panel");
  // Héros et états partagent trois gestes : saut de section, issue d'un échec, réessai.
  panel?.addEventListener("click", (event) => {
    const target = (event.target as Element | null)?.closest(INSPECTOR_JUMP);
    if (target instanceof HTMLElement) {
      const heading = panel.querySelector<HTMLElement>(`#${CSS.escape(target.dataset.inspectorJump ?? "")}`);
      heading?.scrollIntoView();
      heading?.focus();
      return;
    }
    const focus = (event.target as Element | null)?.closest<HTMLElement>("[data-inspector-focus]");
    if (focus != null) {
      focusFormField(form, focus.dataset.inspectorFocus ?? "");
      return;
    }
    if ((event.target as Element | null)?.closest("#inspector-retry") === null) return;
    form?.requestSubmit();
  });
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const built = buildResolutionRequest(readInspectorInput(form));
    if (!built.ok) {
      setFormMessage(form, built.error, true);
      return;
    }
    blockSubmit(form);
    setFormMessage(form, "Analyse de la résolution…", false);
    void executeResolution(root, ctx, built.value).then((status) => {
      releaseSubmit(form);
      setFormMessage(form, status.text, status.error);
    });
  });
}

interface ResolutionStatus {
  text: string;
  error: boolean;
}

async function runResolution(root: HTMLElement, ctx: InspectorContext): Promise<void> {
  const form = root.querySelector<HTMLFormElement>("[data-resolve]");
  if (form === null) return;
  const built = buildResolutionRequest(readInspectorInput(form));
  if (!built.ok) {
    setFormMessage(form, built.error, true);
    return;
  }
  blockSubmit(form);
  setFormMessage(form, "Analyse de la résolution…", false);
  const status = await executeResolution(root, ctx, built.value);
  releaseSubmit(form);
  setFormMessage(form, status.text, status.error);
}

/** Rendered when the request never reached the server (réseau coupé). */
function offlineResultHtml(error: unknown): string {
  return dsStateHtml("offline", {
    title: "Serveur injoignable",
    message: "L'inspection n'a pas pu partir : le serveur n'a rien décidé. Vérifiez la connexion, puis réessayez.",
    action: { label: UI_LABEL.retry, id: "inspector-retry" },
    details: [{ label: "Cause", value: error instanceof Error ? error.message : String(error), mono: true }],
  });
}

/** Renders the canonical response or its structured failure; returns a status
 *  string for the form message. Never throws. */
async function executeResolution(
  root: HTMLElement,
  ctx: InspectorContext,
  request: components["schemas"]["AgentResolutionRequest"],
): Promise<ResolutionStatus> {
  const result = root.querySelector("[data-result]");
  if (result === null) return { text: "", error: false };
  result.innerHTML = dsSkeleton(6);
  try {
    const resolved = await postResolution(ctx.client, request);
    result.innerHTML = resolutionResultHtml(resolved);
    return { text: "Diagnostic terminé.", error: false };
  } catch (error) {
    if (isOfflineError(error)) {
      result.innerHTML = offlineResultHtml(error);
      return { text: "Serveur injoignable : réessayez quand la connexion revient.", error: true };
    }
    const view = resolutionErrorView(error);
    result.innerHTML = resolutionFailureHtml(view, null, request.project_id != null);
    return { text: "Le diagnostic n'a pas abouti : voir l'explication et l'action proposée.", error: true };
  }
}
