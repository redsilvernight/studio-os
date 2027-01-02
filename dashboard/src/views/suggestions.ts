/**
 * Suggestions d'amélioration (P02-ecran), sous « À valider » : trois portées,
 * une carte par suggestion, l'effet exact lu avant toute décision.
 *
 * Tout est lu à l'ouverture ou après un geste, jamais en boucle
 * (docs/IMPROVEMENT_CONTRACT.md, section 9). Changer de studio remonte la
 * coquille : rien de l'ancien studio ne reste à l'écran.
 */
import { projectLabel } from "../actorNames";
import { ApiError, type StudioClient } from "../api";
import { confirmDs } from "../ds/confirm";
import {
  closeDsDialog,
  dsBadge,
  dsEmptyState,
  dsErrorState,
  dsField,
  dsModalHtml,
  dsPageHeader,
  dsSkeleton,
  dsTabsHtml,
  dsTechDetails,
  focusDsErrorBox,
  initDsTabs,
  openDsDialog,
  type DsTone,
} from "../ds/ds";
import { dsSegmented } from "../ds/lot1";
import { formatDateTime, plural } from "../format";
import { canWriteStudio, fetchIdentity, isStudioManager, type AuthIdentity } from "../identityApi";
import {
  approveImprovement,
  countAlerts,
  deferImprovement,
  editImprovement,
  getImprovement,
  getImprovementAccount,
  getImprovementTotals,
  listImprovements,
  refuseImprovement,
  reopenImprovement,
  resumeImprovements,
  revertImprovement,
  decideTrial,
  setAnalyst,
  shareImprovement,
  type DefinitionText,
  type Improvement,
  type ImprovementAccountView,
  type ImprovementTrial,
  type ImprovementCreate,
  type ImprovementPage,
  type ImprovementScope,
  type ImprovementState,
  type ImprovementSummary,
  type ImprovementTotals,
} from "../improvementsApi";
import { listAllLibraryResources } from "../libraryApi";
import type { Platform } from "../platform";
import { esc, userError } from "../ui";
import { diffHtml } from "./syncParts";
import { lineDiff, showHidden } from "./syncProtections";
import "./suggestions.css";

export interface SuggestionsContext {
  client: StudioClient;
  authed: boolean;
  platform: Platform;
}

type Change = NonNullable<Improvement["change"]>;
type DefinitionWrite = Extract<Change, { content: unknown }>;

const SCOPES: ReadonlyArray<{ id: ImprovementScope; label: string; empty: string }> = [
  { id: "user", label: "Pour moi", empty: "Aucune suggestion pour vous. Vous seul verriez celles qui arrivent ici." },
  { id: "project", label: "Projet", empty: "Aucune suggestion pour vos projets." },
  { id: "studio", label: "Studio", empty: "Aucune suggestion pour le studio." },
];

const STATE: Record<ImprovementState, [label: string, tone: DsTone]> = {
  proposed: ["À décider", "info"],
  deferred: ["Reportée", "neutral"],
  refused: ["Refusée", "danger"],
  approved: ["Validée, pas encore appliquée", "warning"],
  applied: ["Appliquée, gain en cours de mesure", "success"],
  confirmed: ["Appliquée, gain confirmé", "success"],
  inconclusive: ["Appliquée, gain non prouvé", "neutral"],
  reverted: ["Annulée", "neutral"],
  failed: ["Application échouée", "danger"],
};

const RISK: Record<ImprovementSummary["risk"], [label: string, tone: DsTone]> = {
  low: ["Risque faible", "success"],
  medium: ["Risque moyen", "warning"],
  high: ["Risque élevé", "danger"],
};

const ACTION: Record<ImprovementSummary["action"], string> = {
  create_definition: "Créer une définition",
  new_definition_version: "Modifier une définition",
  disable_definition: "Désactiver une définition",
  delete_definition: "Supprimer une définition (restaurable)",
  local_setting: "Changer un réglage sur un de vos postes",
  repository_pr: "Créer une branche, la pousser et ouvrir une demande de fusion",
};

const KIND: Record<DefinitionWrite["kind"], string> = {
  rule: "Règle",
  skill: "Compétence",
  agent_definition: "Agent",
  workflow: "Flux de travail",
  model_profile: "Profil de modèle",
  hook: "Automatisme",
};

const SCOPE_NAME: Record<string, string> = { user: "personnelle", project: "du projet", studio: "du studio", platform: "de Studi'OS" };

const BLOCKED: Record<NonNullable<ImprovementAccountView["analyses_blocked_by"]>, string> = {
  stopped: "Arrêtées : deux périodes de 30 jours de suite ont coûté plus qu'elles n'ont rapporté.",
  unknown_cost: "En attente : le coût d'un travail de cette période est inconnu.",
  budget_exhausted: "En attente : le budget de cette période est dépensé.",
  daily_limit: "En attente : une analyse par jour au maximum.",
  gain_too_low: "En attente : le gain possible est trop faible.",
  envelope_not_set: "En attente : aucun budget n'est fixé.",
};

/** L'écran et le serveur ne lisent plus la même version : on relit, on ne force jamais. */
const STALE_CODES = new Set([
  "version_conflict",
  "invalid_improvement_transition",
  "improvement_base_changed",
  "improvement_already_approved",
  "improvement_warning_unconfirmed",
  "improvement_not_found",
]);

const ERRORS: Record<string, string> = {
  improvement_newer_version: "Cette définition a changé depuis : revenir en arrière écraserait ce travail. Rien n'a été modifié.",
  improvement_open: "Une suggestion proche est déjà ouverte à cet endroit. Traitez-la d'abord.",
  improvement_already_refused: "Ce changement a déjà été refusé à cet endroit.",
  improvement_change_forbidden: "Ce changement touche une zone protégée ou contient un secret ou un chemin personnel. Rien n'a été enregistré.",
  improvement_too_large: "Le texte est trop long (64 Ko au plus). Rien n'a été enregistré.",
  invalid_deferral: "Choisissez une date à venir, dans un an au plus.",
};

const failure = (error: unknown): string =>
  (error instanceof ApiError && error.errorCode !== null ? ERRORS[error.errorCode] : undefined) ?? userError(error);

// --- Textes ---------------------------------------------------------------------

/** `null` = inconnu, jamais zéro. */
export function usd(amount: string | number | null | undefined): string {
  return amount === null || amount === undefined
    ? "inconnu"
    : `${Number(amount).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
}

/** Une somme partielle dit ce qui lui manque ; sans rien de connu, elle est inconnue. */
function known(amount: string, unknown: number, one: string, many: string): string {
  if (unknown === 0) return usd(amount);
  return Number(amount) === 0 ? `inconnu (${plural(unknown, one, many)})` : `${usd(amount)}, plus ${plural(unknown, one, many)}`;
}

function repayment(row: ImprovementSummary): string {
  const days = row.repayment_days;
  if (days === null || days === undefined) return "inconnu";
  return days === 0 ? "tout de suite" : `${plural(days, "jour")} après l'application`;
}

const facts = (rows: [label: string, value: string][]): string =>
  `<dl class="sugg-facts">${rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>`;

const bullets = (texts: string[]): string => `<ul>${texts.map((text) => `<li>${esc(text)}</li>`).join("")}</ul>`;

/** Un texte reçu : les caractères invisibles y sont montrés. */
const received = (value: string): string => showHidden(esc(value));

const CONTENT: Record<string, string> = {
  text: "Texte",
  applies_to: "S'applique à",
  files: "Fichiers joints",
  summary: "Résumé",
  intended_use: "Usage prévu",
  instructions: "Consignes",
  triggers: "Déclencheurs",
  edit_policy: "Droit de modifier",
  tools: "Outils",
};
const contentLabel = (key: string): string => CONTENT[key] ?? key;
const pinText = (pin: { kind: string; stable_key: string; version: number }): string => `${pin.kind}:${pin.stable_key} v${pin.version}`;

/** Tout ce que la définition contient, en lignes comparables. */
function definitionText(definition: DefinitionText | null | undefined): string {
  if (definition === null || definition === undefined) return "";
  const head = [`Titre : ${definition.title}`];
  if (definition.description) head.push(`Description : ${definition.description}`);
  if (definition.dependencies?.length) head.push(`Dépend de : ${definition.dependencies.join(", ")}`);
  const body = Object.entries(definition.content)
    .filter(([key]) => key !== "content_schema")
    .map(([key, value]) => `${contentLabel(key)} :\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);
  return [...head, ...body].join("\n");
}

function comparisonHtml(row: Improvement): string {
  const change = row.change;
  if (change === null || change === undefined) return "<p>Le détail n'est gardé que 12 mois après la fin d'une suggestion.</p>";
  if (change.action === "repository_pr") return showHidden(diffHtml(change.diff, "Changements du dépôt"));
  if (change.action === "local_setting") {
    return `<p>Automatisme <strong>${received(change.hook_key)}</strong> : ${change.setting === "disable" ? "actif → désactivé" : "actif → restreint"}.</p>`;
  }
  const shown = row.review?.comparisons ?? [];
  const pairs = shown.length > 0 || !("content" in change)
    ? shown.map(({ before, after }) => [definitionText(before), definitionText(after)] as const)
    : [["", definitionText({ ...change, dependencies: (change.dependencies ?? []).map(pinText) })] as const];
  const compared = shown.length > 0 || change.action === "create_definition";
  const title = `<p>${esc(KIND[change.kind])} <strong>${received(change.stable_key)}</strong></p>`;
  return title + pairs.map(([before, after]) => {
    if (!compared) return `<p>Le texte d'avant n'est plus comparé ici. Texte proposé :</p>${showHidden(diffHtml(after, "Texte proposé"))}`;
    const note = before === "" ? "Avant : rien." : after === "" ? "Après : plus rien." : "";
    return (note === "" ? "" : `<p>${note}</p>`) + showHidden(diffHtml(lineDiff(before, after), "Avant (lignes -) et après (lignes +)"));
  }).join("");
}

function reach(row: Improvement): string {
  const review = row.review;
  if (review === null || review === undefined) return "inconnu";
  const people = plural(review.affected_members ?? 0, "membre");
  return row.action === "repository_pr" ? `${people}, aucun poste avant la fusion` : `${people} et ${plural(review.affected_machines ?? 0, "poste")}`;
}

/** Ce que la carte ne prouve pas, ou que l'on ne devinerait pas. */
function limits(row: Improvement): string[] {
  const texts: string[] = [];
  const evidence = row.evidence;
  if (row.spent_usd === null || row.spent_usd === undefined) texts.push("Le coût de la recherche est inconnu : ce n'est pas zéro.");
  if (row.expected_gain_usd_30d === null || row.expected_gain_usd_30d === undefined) texts.push("Le gain attendu est inconnu.");
  else texts.push("Le gain est une estimation basse. Il ne sera prouvé que 30 jours après l'application.");
  if (evidence && (evidence.avoidable_usd === null || evidence.avoidable_usd === undefined)) texts.push("Le coût du problème n'a pas pu être mesuré.");
  for (const hidden of row.review?.affected_definitions ?? []) {
    texts.push(
      row.action === "create_definition"
        ? `La définition ${SCOPE_NAME[hidden.scope] ?? ""} « ${hidden.stable_key} » ne s'appliquera plus ici.`
        : `La définition ${SCOPE_NAME[hidden.scope] ?? ""} « ${hidden.stable_key} » s'appliquera de nouveau.`,
    );
  }
  if (row.action === "local_setting") texts.push("Ce réglage vaut pour tout le poste, donc pour tous vos studios.");
  else if (row.scope === "user") texts.push("Cette suggestion reste privée, mais un administrateur du studio pourra lire la définition créée.");
  if (row.action === "repository_pr") texts.push("Votre accord couvre la branche, son envoi et la demande de fusion. Une personne fusionne ensuite.");
  return texts;
}

function approvalsHtml(row: Improvement): string {
  if (row.scope !== "studio") return "";
  const given = (row.approvals ?? []).map((approval) => `${approval.name} a validé le ${formatDateTime(approval.approved_at)}`);
  const missing = row.review?.missing_approvals ?? 0;
  const possible = row.review?.possible_approvers ?? [];
  const lost = missing > 0 && given.length > (row.approvals_required ?? 1) - missing;
  const wait = missing === 0
    ? ""
    : `<p><strong>${missing === 1 ? "Il manque 1 accord" : `Il manque ${missing} accords`}</strong>${possible.length === 0 ? "." : ` parmi : ${esc(possible.join(", "))}.`}</p>`;
  return `<h4>Accords</h4>${given.length === 0 ? "<p>Personne n'a encore validé.</p>" : bullets(given)}${lost ? "<p>L'accord d'une personne qui n'est plus responsable du studio ne compte plus.</p>" : ""}${wait}`;
}

const SYNC: Record<keyof NonNullable<NonNullable<Improvement["deployment"]>["machines"]>, string> = {
  synced: "à jour",
  pending: "en attente : éteint, ou pas encore synchronisé",
  to_approve: "automatisme à autoriser sur le poste",
  conflict: "modifié sur le poste : sa version est gardée",
  failed: "échec de la synchronisation",
  disabled: "synchronisation automatique désactivée",
};

/** Codes donnés par le poste ou le serveur : jamais un texte libre. */
const REASON: Record<string, string> = {
  revert_no_answer: "le poste n'a pas fait l'annulation en 7 jours : redemandez-la",
  not_measured: "aucun poste n'a pu mesurer l'effet en 120 jours",
  no_answer: "aucun poste n'a appliqué ce changement en 7 jours",
  protected_key: "ce réglage est protégé",
  blocking_hook: "cet automatisme bloque des actions : il ne se désactive pas par une suggestion",
  unknown_hook: "cet automatisme n'existe plus dans la bibliothèque",
  unknown_machine: "ce poste ne vous appartient pas ou plus",
  unsupported_setting: "aucun poste ne sait faire ce réglage",
  hook_not_running: "cet automatisme n'est pas actif sur ce poste",
  file_modified: "un fichier a changé depuis la suggestion : rien n'a été écrasé",
  redirected_path: "un dossier de réglages passe par un lien",
  write_failed: "les fichiers de réglages n'ont pas pu être lus ou écrits",
  not_applied: "le réglage n'a pas pris : les fichiers d'origine ont été remis",
  forbidden_path: "un fichier de ce changement est protégé",
  unreadable_path: "un chemin de ce changement est illisible",
  unreadable_diff: "ce changement est illisible",
  unknown_base: "la version de départ n'existe pas dans le dépôt",
  patch_rejected: "le changement ne s'applique pas au dépôt",
  unsupported_remote: "le dépôt n'est pas sur GitHub",
  github_unavailable: "l'outil GitHub (gh) manque ou n'est pas connecté sur le poste",
  no_target_branch: "aucune branche cible n'a été trouvée",
  branch_exists: "une branche de ce nom existe déjà avec un autre contenu : supprimez-la sur GitHub, puis remettez la suggestion à décider",
  commit_failed: "le commit n'a pas pu être créé : vérifiez votre nom et votre adresse dans Git",
  push_failed: "l'envoi de la branche a été refusé par GitHub ou par un contrôle local du dépôt (pre-push)",
  pull_request_failed: "la demande de fusion n'a pas pu être ouverte",
  asked: "annulée à la demande d'une personne",
  degraded: "la situation s'est nettement dégradée après ce changement",
  degraded_not_attributable: "la situation s'est dégradée, mais autre chose a changé en même temps",
  newer_version: "la situation s'est dégradée, mais une version plus récente existe : elle est gardée",
  hook_changed: "cet automatisme a changé depuis : réactivez-le vous-même après lecture",
  pull_request_closed: "la demande de fusion a été fermée sans fusion : pour la reprendre, rouvrez-la ou supprimez sa branche sur GitHub",
};

function pendingHtml(row: Improvement): string {
  const url = row.pull_request_url;
  const link = url?.startsWith("https://github.com/") ? `<p><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Voir la demande de fusion</a></p>` : "";
  if (row.state !== "approved") return link === "" ? "" : `<h4>Application</h4>${link}`;
  const text = url
    ? "La demande de fusion est ouverte. La suggestion sera appliquée quand une personne l'aura fusionnée."
    : row.action === "local_setting"
      ? "Le poste choisi fera ce réglage dans l'heure, s'il est allumé. Sans réponse en 7 jours, la suggestion passe en échec."
      : "Un poste de la personne qui a validé en dernier ouvrira la demande de fusion dans l'heure, s'il a ce dépôt. Sans réponse en 7 jours, la suggestion passe en échec.";
  return `<h4>Application</h4><p>${text}</p>${link}`;
}

const percent = (ratio: number): string => `${ratio > 0 ? "+" : ""}${Math.round(ratio * 100)} %`;

function changeText(label: string, change: NonNullable<Improvement["result"]>["cause"]): string[] {
  if (!change) return [];
  return [`${label} : entre ${percent(change.low)} et ${percent(change.high)} (${change.before} avant, ${change.after} après)`];
}

function resultHtml(row: Improvement): string {
  const result = row.result;
  const asked = row.revert_requested_at
    ? `<p>Annulation demandée le ${esc(formatDateTime(row.revert_requested_at))}. ${row.action === "repository_pr" ? "Un poste de la personne qui l'a demandée ouvrira une demande de fusion qui annule le changement. Une personne la fusionnera." : "Le poste choisi remettra le réglage dans l'heure, s'il est allumé."}</p>`
    : "";
  const undo = row.revert_pull_request_url?.startsWith("https://github.com/")
    ? `<p><a href="${esc(row.revert_pull_request_url)}" target="_blank" rel="noopener noreferrer">Voir la demande qui annule le changement</a></p>`
    : "";
  if (!result) {
    const wait = row.state === "applied" ? "<p>Première mesure 14 jours après l'application, verdict à 30 jours.</p>" : "";
    return wait + asked + undo === "" ? "" : `<h4>Résultat</h4>${wait}${asked}${undo}`;
  }
  const lines = [
    ...changeText("Erreurs par appel", result.cause),
    ...changeText("Coût des tâches comparables", result.cost),
    ...(row.measured_gain_usd_30d ? [`Gain mesuré sur 30 jours : ${usd(row.measured_gain_usd_30d)} au moins`] : []),
    ...(result.verdict ? [] : ["Pas encore de verdict : la mesure continue."]),
    ...(result.attributable ? [] : ["Autre chose a changé pendant la mesure : aucun gain n'est compté."]),
  ];
  return `<h4>Résultat</h4><p>Mesuré ${plural(result.window_days, "jour")} après l'application, comparé à la même durée avant.</p>${bullets(lines)}${asked}${undo}`;
}

/** Les postes des autres sont comptés, jamais nommés : le serveur ne les donne pas. */
function deploymentHtml(row: Improvement): string {
  const deployment = row.deployment;
  if (!deployment) return "";
  const { version, previous_version: previous } = deployment;
  const change = version
    ? `Version ${version} active depuis le ${formatDateTime(deployment.applied_at)}${previous ? `, à la place de la version ${previous}` : ""}.`
    : `Retirée le ${formatDateTime(deployment.applied_at)}. Son historique est gardé : elle peut être réactivée.`;
  const own = deployment.own_machines ?? [];
  const total = Object.values(deployment.machines ?? {}).reduce((sum, count) => sum + count, 0);
  const counts = (Object.keys(SYNC) as (keyof typeof SYNC)[]).flatMap((state) => {
    const count = deployment.machines?.[state] ?? 0;
    return count === 0 ? [] : [`${plural(count, "poste")} : ${SYNC[state]}`];
  });
  return (
    `<h4>Application</h4><p>${esc(change)}</p>` +
    (own.length === 0 ? "" : `<p>Vos postes :</p><ul>${own.map((machine) => `<li>${received(machine.name)} : ${SYNC[machine.state]}</li>`).join("")}</ul>`) +
    (total === own.length ? "" : `<p>Tous les postes concernés :</p>${bullets(counts)}`) +
    (total === 0 ? "<p>Aucun poste n'est concerné pour le moment.</p>" : "") +
    "<p>Une session Claude déjà ouverte garde l'ancien contexte jusqu'à sa fermeture.</p>"
  );
}

/** Empêche un accord aujourd'hui ; les autres décisions restent possibles. */
function blocker(row: Improvement): string {
  if (row.review?.base_changed) return "La définition a changé depuis cette suggestion : la valider écraserait ce travail. Reportez-la, ou refusez-la si elle n'est plus utile.";
  if (row.review?.refusal) return "Ce changement touche maintenant une zone protégée : il ne peut plus être validé.";
  return "";
}

const button = (act: string, label: string, variant = "", disabled = false): string =>
  `<button class="ds-btn${variant === "" ? "" : ` ds-btn--${variant}`}" type="button" data-sugg-act="${act}"${disabled ? " disabled" : ""}>${label}</button>`;

function actionsHtml(row: Improvement, identity: AuthIdentity | null): string {
  const undoable = ["applied", "confirmed", "inconclusive"].includes(row.state) && (!row.revert_requested_at || Boolean(row.revert_pull_request_url)) && Boolean(row.change);
  const waiting = row.state === "approved" && Boolean(row.pull_request_url);
  if (!undoable && !waiting && !["proposed", "deferred", "failed"].includes(row.state)) return "";
  if (identity === null) return "<p>Vos droits n'ont pas pu être lus. Rechargez la page pour décider.</p>";
  if (!canWriteStudio(identity) || (row.scope === "studio" && !isStudioManager())) {
    return `<p>${row.scope === "studio" ? "Seuls les propriétaires et administrateurs du studio décident." : "Votre accès est en lecture seule."}</p>`;
  }
  if (undoable) return `<div class="sugg-actions">${button("revert", row.revert_requested_at ? "Faire suivre l'annulation par un de mes postes" : "Annuler ce changement")}</div>`;
  if (waiting) return `<p>Pour abandonner, refusez la suggestion, puis fermez la demande sur GitHub.</p><div class="sugg-actions">${button("refuse", "Refuser")}</div>`;
  const approved = (row.approvals ?? []).some((approval) => approval.user_id === identity?.user_id);
  const decide = row.state !== "proposed"
    ? button("reopen", "Remettre à décider", "primary")
    : approved ? "<p>Vous avez déjà validé.</p>" : button("approve", "Valider", "primary", blocker(row) !== "");
  return (
    `<div class="sugg-actions">${decide}${button("edit", "Modifier")}${button("refuse", "Refuser")}` +
    (row.state === "failed" ? "" : button("defer", "Plus tard")) +
    (row.scope === "user" && row.action !== "local_setting" && row.action !== "repository_pr" ? button("share", "Proposer au studio") : "") +
    "</div>"
  );
}

export function detailHtml(row: Improvement, identity: AuthIdentity | null): string {
  const evidence = row.evidence;
  const proof = evidence
    ? [
        `${plural(evidence.occurrences, "fois", "fois")} dans ${plural(evidence.sessions, "session")}, sur ${plural(evidence.window_days, "jour")}`,
        ...(evidence.tasks ? [plural(evidence.tasks, "tâche concernée", "tâches concernées")] : []),
        ...(evidence.people ? [plural(evidence.people, "personne concernée", "personnes concernées")] : []),
        `Coût du problème sur cette durée : ${usd(evidence.avoidable_usd)}`,
      ]
    : ["Les compteurs ne sont gardés que 12 mois après la fin d'une suggestion."];
  const words = row.review?.warning_terms ?? [];
  const blocked = blocker(row);
  return (
    `<h4>Preuve</h4>${bullets(proof)}` +
    `<h4>Avant et après</h4>${comparisonHtml(row)}` +
    (row.review ? `<h4>Qui est touché</h4><p>${esc(reach(row))}</p>` : "") +
    `<h4>Limites</h4>${bullets(limits(row))}` +
    (words.length === 0 ? "" : `<div class="ds-notice ds-notice--warning"><strong>À relire avec attention</strong>Une ligne modifiée parle de : ${esc(words.join(", "))}.</div>`) +
    (blocked === "" ? "" : `<div class="ds-notice ds-notice--danger"><strong>Validation impossible</strong>${esc(blocked)}</div>`) +
    deploymentHtml(row) +
    pendingHtml(row) +
    resultHtml(row) +
    approvalsHtml(row) +
    actionsHtml(row, identity) +
    dsTechDetails([{ label: "Cause", value: row.cause, mono: true }, { label: "Identifiant", value: row.id, mono: true }])
  );
}

export function cardHtml(row: ImprovementSummary): string {
  const [state, stateTone] = STATE[row.state];
  const [risk, riskTone] = RISK[row.risk];
  const when = row.state === "deferred" && row.deferred_until ? `<p>Revient le ${esc(formatDateTime(row.deferred_until))}.</p>` : "";
  return (
    `<li class="sugg-card" data-sugg="${esc(row.id)}"><h3 id="sugg-${esc(row.id)}" tabindex="-1">${received(row.title)}</h3>` +
    `<div class="sugg-badges">${dsBadge(state, stateTone)}${dsBadge(risk, riskTone)}${row.result?.verdict === "degraded" ? dsBadge("Dégradation mesurée", "danger") : ""}${row.project_id ? dsBadge(projectLabel(row.project_id)) : ""}</div>` +
    `<p>${received(row.summary)}</p>${when}` +
    (row.state_reason ? `<p>Motif : ${received(REASON[row.state_reason] ?? row.state_reason)}</p>` : "") +
    facts([
      ["Action", ACTION[row.action]],
      ["Gain attendu sur 30 jours", usd(row.expected_gain_usd_30d)],
      ...(row.measured_gain_usd_30d ? [["Gain mesuré sur 30 jours", usd(row.measured_gain_usd_30d)] as [string, string]] : []),
      ["Coût de la recherche", usd(row.spent_usd)],
      ["Remboursé", repayment(row)],
    ]) +
    `<button class="ds-btn" type="button" data-sugg-toggle aria-expanded="false" aria-controls="sugg-detail-${esc(row.id)}" aria-describedby="sugg-${esc(row.id)}">Voir le détail</button>` +
    `<div class="sugg-detail" id="sugg-detail-${esc(row.id)}" hidden></div></li>`
  );
}

// --- Essai à autoriser --------------------------------------------------------------

const TRIAL_SCOPE: Record<ImprovementTrial["scope"], string> = {
  user: "suggestion déposée pour vous seul",
  project: "suggestion déposée dans le projet",
  studio: "suggestion déposée pour tout le studio",
};
const TRIAL_END: Record<NonNullable<ImprovementAccountView["last_trial"]>["state"], string> = {
  refused: "refusé, rien n'a été essayé",
  running: "en cours sur ce poste",
  deposited: "gain mesuré, suggestion déposée ou en cours d'envoi",
  no_gain: "aucun gain mesuré, rien n'a été déposé",
  changed: "annulé, la définition a changé depuis votre lecture",
  failed: "interrompu, rien n'a été déposé",
};

/** Texte écrit par l'analyste : rien n'est essayé sur le poste avant cet accord. */
export function trialHtml(trial: ImprovementTrial): string {
  return (
    `<section class="sugg-card" data-sugg-trial="${esc(trial.id)}"><h3>${trial.accepted ? "Essai autorisé" : "Essai à autoriser"} : ${received(trial.title)}</h3>` +
    `<p>${received(trial.summary)}</p>` +
    facts([
      [trial.kind === "rule" ? "Règle" : "Skill", `${trial.stable_key}${trial.is_new ? " (nouvelle)" : ""}`],
      ["Risque annoncé", RISK[trial.risk][0]],
      ["Coût estimé de l'essai", usd(trial.estimated_usd)],
      ["Si l'essai réussit", TRIAL_SCOPE[trial.scope]],
      ["À décider avant le", formatDateTime(trial.expires_at)],
    ]) +
    showHidden(diffHtml(lineDiff(trial.before, trial.after), "Avant (lignes -) et après (lignes +)")) +
    (trial.accepted
      ? `<div class="ds-notice"><strong>Essai autorisé</strong>Il démarrera quand aucune session Claude ne travaillera sur ce poste et que le budget le permettra. S'il devait coûter plus cher, votre accord serait redemandé.</div>`
      : `<div class="ds-notice ds-notice--warning"><strong>Lisez ce texte avant d'autoriser</strong>L'essai le donne à un agent Claude qui exécute du code sur ce poste, avec vos droits.</div>` +
        `<button class="ds-btn ds-btn--primary" type="button" data-sugg-trial-answer="yes">Autoriser l'essai</button> `) +
    `<button class="ds-btn" type="button" data-sugg-trial-answer="no">${trial.accepted ? "Annuler l'essai" : "Refuser"}</button></section>`
  );
}

// --- Compte -----------------------------------------------------------------------

export function accountHtml(totals: ImprovementTotals | null, account: ImprovementAccountView | null): string {
  const unknown = totals?.unknown_costs ?? 0;
  const shared = totals === null
    ? "<p>Le compte du studio n'a pas pu être lu.</p>"
    : facts([
        ["Suggestions partagées", String(totals.suggestions)],
        ["Dépensé pour elles", known(totals.spent_usd, unknown, "coût inconnu", "coûts inconnus")],
        ["Gain attendu sur 30 jours", known(totals.expected_gain_usd_30d, totals.unknown_gains, "gain inconnu", "gains inconnus")],
        ["Gain mesuré sur 30 jours", usd(totals.measured_gain_usd_30d ?? 0)],
      ]);
  let own = "<p>Le compte de votre abonnement reste sur votre poste : ouvrez cet écran dans l'application Studi'OS Desktop pour le lire.</p>";
  if (account !== null) {
    const period = account.periods[0];
    const stop = account.analyses_blocked_by;
    own =
      (period === undefined
        ? "<p>Aucune dépense pour le moment.</p>"
        : facts([
            ["Période en cours", `jusqu'au ${formatDateTime(period.ended_at)}`],
            ["Dépensé", `${known(period.spent_usd, period.unknown_costs, "coût inconnu", "coûts inconnus")}, sur ${usd(period.envelope_usd)}`],
            ["Gain prouvé", usd(period.proven_gain_usd)],
            ["Solde", usd(period.balance_usd)],
            ["Votre temps", `${period.human_minutes} min, non converties en argent`],
          ])) +
      (Number(account.quality_spent_usd) > 0 ? `<p>Qualité non mesurable, comptée à part : ${usd(account.quality_spent_usd)}.</p>` : "") +
      (Number(account.laboratory_usd) > 0 ? `<p>Laboratoire, compté à part : ${usd(account.laboratory_usd)}.</p>` : "") +
      (account.unknown_costs_apart > 0 ? `<p>${plural(account.unknown_costs_apart, "coût inconnu", "coûts inconnus")} dans ces comptes à part.</p>` : "") +
      (stop === null
        ? ""
        : `<div class="ds-notice ds-notice--warning"><strong>Nouvelles analyses</strong>${esc(BLOCKED[stop])}` +
          `${stop === "stopped" ? ` <button class="ds-btn ds-btn--sm" type="button" data-sugg-resume>Relancer les analyses</button>` : ""}</div>`) +
      `<p>Analyses automatiques sur ce poste : ${account.analyst_enabled ? "autorisées, une par jour au maximum" : "désactivées"}. ` +
      `<button class="ds-btn ds-btn--sm" type="button" data-sugg-analyst="${account.analyst_enabled ? "off" : "on"}">${account.analyst_enabled ? "Désactiver" : "Autoriser"}</button></p>` +
      (account.last_trial ? `<p>Dernier essai, « ${received(account.last_trial.title)} » : ${TRIAL_END[account.last_trial.state]}.</p>` : "") +
      (account.trial ? trialHtml(account.trial) : "");
  }
  return (
    `<h2>Ce que les suggestions coûtent et rapportent</h2><p class="ds-list-sub">Équivalents au tarif de l'API, pas une facture.</p>` +
    `<h3>Dans ce studio</h3>${shared}<h3>Mon abonnement</h3>${own}`
  );
}

// --- Formulaires ------------------------------------------------------------------

interface Form {
  title: string;
  submit: string;
  danger?: boolean;
  body: string;
  /** Rejette : le message s'affiche dans la fenêtre, la saisie reste. */
  send(data: FormData): Promise<void>;
  /** Le bouton d'origine a disparu pendant la saisie : où rendre le focus. */
  lost?(): void;
}

let dialogs = 0;

/** La fenêtre vit dans la page : quitter l'écran ou changer de studio la retire. */
function openForm(root: HTMLElement, trigger: HTMLElement, form: Form): void {
  const id = `sugg-dialog-${(dialogs += 1)}`;
  const host = document.createElement("div");
  host.className = "sugg-dialog";
  host.innerHTML = dsModalHtml({
    id,
    title: form.title,
    body:
      `<form novalidate>${form.body}<div class="ds-notice ds-notice--danger" role="alert" hidden></div>` +
      `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>Annuler</button>` +
      `<button class="ds-btn ds-btn--${form.danger ? "danger" : "primary"}" type="submit">${esc(form.submit)}</button></div></form>`,
  });
  root.append(host);
  const overlay = host.firstElementChild as HTMLElement;
  const element = host.querySelector("form") as HTMLFormElement;
  const box = host.querySelector<HTMLElement>('[role="alert"]') as HTMLElement;
  const submit = host.querySelector<HTMLButtonElement>('[type="submit"]') as HTMLButtonElement;
  new MutationObserver(() => {
    if (!overlay.hidden) return;
    host.remove();
    if (!trigger.isConnected) form.lost?.();
  }).observe(overlay, { attributes: true, attributeFilter: ["hidden"] });
  const complain = (message: string): void => {
    box.textContent = message;
    box.hidden = false;
    focusDsErrorBox(box);
  };
  element.addEventListener("submit", (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const invalid = element.querySelector<HTMLInputElement>(":invalid");
    if (invalid !== null) {
      complain(invalid.dataset["missing"] ?? "Remplissez les champs obligatoires.");
      return;
    }
    submit.disabled = true;
    form.send(new FormData(element)).then(
      () => closeDsDialog(root, id),
      (error: unknown) => {
        submit.disabled = false;
        complain(failure(error));
      },
    );
  });
  openDsDialog(root, id, trigger);
}

const field = (name: string, label: string, value: string, options: { long?: boolean; hint?: string; missing?: string; optional?: boolean } = {}): string => {
  const required = options.optional ? "" : ` required data-missing="${esc(options.missing ?? `Remplissez « ${label} ».`)}"`;
  const shared = `id="FIELD" name="${esc(name)}"${required}`;
  const control = options.long ? `<textarea ${shared}>\n${esc(value)}</textarea>` : `<input type="text" ${shared} value="${esc(value)}">`;
  return dsField(`sugg-field-${name.replace(/[^a-z0-9]/gi, "-")}`, label, control, options.hint);
};

/** Ce qui part sans champ de saisie : montré tel quel, jamais envoyé en silence. */
function fixedHtml(change: Change): string {
  if (!("kind" in change)) return "";
  const rest = "content" in change ? Object.entries(change.content).filter(([key, value]) => key !== "content_schema" && typeof value !== "string") : [];
  const lines = [
    `${KIND[change.kind]} : ${change.stable_key}`,
    ...("content" in change ? (change.dependencies ?? []).map((pin) => `Dépend de : ${pinText(pin)}`) : []),
    ...rest.map(([key, value]) => `${contentLabel(key)} : ${JSON.stringify(value, null, 2)}`),
  ];
  return `<div><p><strong>Aussi dans cette définition, non modifiable ici</strong></p><pre class="sync-diff mono" tabindex="0" role="region" aria-label="Autres valeurs de la définition">${received(lines.join("\n"))}</pre></div>`;
}

/** Les textes de la définition ; une valeur structurée reste telle quelle. */
function contentFields(change: Change): string {
  if (change.action === "repository_pr") return field("diff", "Changements du dépôt (diff)", change.diff, { long: true });
  if (!("content" in change)) return fixedHtml(change);
  const texts = Object.entries(change.content).filter(([key, value]) => key !== "content_schema" && typeof value === "string");
  return (
    field("definition", "Titre de la définition", change.title) +
    field("description", "Description de la définition (facultative)", change.description ?? "", { long: true, optional: true }) +
    texts.map(([key, value]) => field(`content.${key}`, `Contenu : ${contentLabel(key)}`, String(value), { long: true, optional: value === "" })).join("") +
    fixedHtml(change)
  );
}

// Un formulaire envoie des fins de ligne CRLF : une définition et un diff sont en LF.
const text = (data: FormData, name: string): string => String(data.get(name) ?? "").replace(/\r\n/g, "\n");

function editedChange(change: Change, data: FormData): Change {
  if (change.action === "repository_pr") return { ...change, diff: text(data, "diff") };
  if (!("content" in change)) return change;
  const content = Object.fromEntries(
    Object.entries(change.content).map(([key, value]) => [key, data.has(`content.${key}`) ? text(data, `content.${key}`) : value]),
  );
  const description = text(data, "description");
  return { ...change, title: text(data, "definition"), description: description || null, content };
}

/** La même définition peut ne pas exister au studio, ou à une autre version. */
async function studioChange(client: StudioClient, change: Change): Promise<Change> {
  if (!("kind" in change)) throw new Error("Cette suggestion ne peut pas être partagée.");
  const key = change.stable_key.toLowerCase();
  const target = (await listAllLibraryResources(client, { kind: change.kind, scope: "studio" })).find((item) => item.stable_key.toLowerCase() === key);
  if (target !== undefined && (target.status !== "active" || !target.active_version)) {
    throw new Error("Le studio a déjà cette définition, mais elle n'est pas active. Un responsable doit d'abord la publier ou la réactiver.");
  }
  if ("content" in change) {
    const { base_version: _personal, ...rest } = change;
    return target === undefined
      ? { ...rest, action: "create_definition" }
      : { ...rest, action: "new_definition_version", stable_key: target.stable_key, base_version: target.active_version };
  }
  if (target === undefined) throw new Error("Le studio n'a pas cette définition : il n'y a rien à retirer chez lui.");
  return { ...change, stable_key: target.stable_key, base_version: target.active_version };
}

const dayInput = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const inDays = (days: number): Date => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date;
};

// --- Page -------------------------------------------------------------------------

export async function renderSuggestions(root: HTMLElement, ctx: SuggestionsContext): Promise<void> {
  const header = dsPageHeader("Suggestions d'amélioration", "Des changements proposés à partir de problèmes mesurés. Rien ne change sans votre accord.", [
    { label: "Retour à « À valider »", href: "#/a-valider" },
  ]);
  if (!ctx.authed) {
    root.innerHTML = header + dsEmptyState("Connexion requise", "Connectez-vous pour lire les suggestions.");
    return;
  }
  const { client } = ctx;
  const panel = (scope: ImprovementScope, label: string): string =>
    `<h2 class="ds-sr-only">Suggestions : ${esc(label)}</h2>` +
    dsSegmented(`sugg-filter-${scope}`, "Suggestions affichées", [{ value: "proposed", label: "À décider" }, { value: "alert", label: "À surveiller" }, { value: "all", label: "Toutes, avec l'historique" }], "proposed") +
    `<div data-sugg-list="${scope}">${dsSkeleton(3)}</div>`;
  root.innerHTML =
    header +
    `<div class="ds-notice" role="status" tabindex="-1" data-sugg-status hidden></div>` +
    `<div class="ds-notice ds-notice--warning" data-sugg-alert hidden></div>` +
    dsTabsHtml("suggestions", SCOPES.map(({ id, label }) => ({ id, label, panel: panel(id, label) })), "user", "Portée des suggestions") +
    `<section class="sugg-account" aria-label="Compte des suggestions" data-sugg-account>${dsSkeleton(2)}</section>`;
  initDsTabs(root, "suggestions");

  const pages: Partial<Record<ImprovementScope, ImprovementPage>> = {};
  const details = new Map<string, Improvement>();
  const runs: Partial<Record<ImprovementScope, number>> = {};
  let identity: AuthIdentity | null = null;
  const listOf = (scope: ImprovementScope): HTMLElement => root.querySelector<HTMLElement>(`[data-sugg-list="${scope}"]`) as HTMLElement;
  const cardOf = (id: string): HTMLElement | null => root.querySelector<HTMLElement>(`[data-sugg="${CSS.escape(id)}"]`);
  const filterOf = (scope: ImprovementScope): string => root.querySelector<HTMLInputElement>(`[name="sugg-filter-${scope}"]:checked`)?.value ?? "proposed";

  const say = (message: string, tone: "success" | "warning" = "success"): void => {
    const status = root.querySelector<HTMLElement>("[data-sugg-status]") as HTMLElement;
    status.className = `ds-notice ds-notice--${tone}`;
    status.textContent = message;
    status.hidden = false;
    status.focus();
  };

  const count = (scope: ImprovementScope, total: number): void => {
    const tab = root.querySelector(`#suggestions-tab-${scope}`);
    const label = SCOPES.find(({ id }) => id === scope)?.label ?? "";
    if (tab !== null) tab.innerHTML = `${esc(label)} (${total})<span class="ds-sr-only"> à décider</span>`;
  };

  /** Relit une portée depuis le début, ou ajoute la page suivante. */
  const load = async (scope: ImprovementScope, more = false): Promise<void> => {
    const list = listOf(scope);
    const run = (runs[scope] = (runs[scope] ?? 0) + 1);
    const filter = filterOf(scope);
    const pending = filter === "proposed";
    const shown = more ? (pages[scope]?.items ?? []) : [];
    if (!more) list.innerHTML = dsSkeleton(3);
    try {
      const [page, toDecide] = await Promise.all([
        listImprovements(client, { scope, ...(pending ? { state: "proposed" as const } : {}), ...(filter === "alert" ? { alert: true } : {}), offset: shown.length }),
        // L'historique ne dit pas combien il reste à décider.
        pending || more ? null : listImprovements(client, { scope, state: "proposed", limit: 1 }),
      ]);
      if (run !== runs[scope]) return;
      const fresh = page.items.filter((item) => shown.every((known) => known.id !== item.id));
      pages[scope] = { items: [...shown, ...fresh], total: page.total };
      if (pending) count(scope, page.total);
      else if (toDecide !== null) count(scope, toDecide.total);
      const rest = page.total - shown.length - page.items.length;
      const next = rest > 0 && page.items.length > 0 ? `<button class="ds-btn" type="button" data-sugg-more>Voir les suivantes (${rest})</button>` : "";
      if (more) {
        list.querySelector("[data-sugg-more]")?.remove();
        list.querySelector(".sugg-list")?.insertAdjacentHTML("beforeend", fresh.map(cardHtml).join(""));
        list.insertAdjacentHTML("beforeend", next);
        if (fresh[0] !== undefined) cardOf(fresh[0].id)?.querySelector("h3")?.focus();
      } else if (page.items.length === 0) {
        list.innerHTML = filter === "alert"
          ? dsEmptyState("Rien à surveiller", "Aucun changement appliqué n'a dégradé la situation.")
          : dsEmptyState(pending ? "Rien à décider" : "Aucune suggestion", SCOPES.find(({ id }) => id === scope)?.empty ?? "");
      } else {
        list.innerHTML = `<ul class="sugg-list">${page.items.map(cardHtml).join("")}</ul>${next}`;
      }
    } catch (error) {
      if (run !== runs[scope]) return;
      if (more) say(failure(error), "warning");
      else list.innerHTML = `<div role="alert">${dsErrorState("Suggestions illisibles", failure(error))}</div><button class="ds-btn" type="button" data-sugg-retry>Réessayer</button>`;
    }
  };

  const openDetail = async (card: HTMLElement): Promise<void> => {
    const id = card.dataset["sugg"] ?? "";
    const area = card.querySelector<HTMLElement>(".sugg-detail") as HTMLElement;
    const toggle = card.querySelector<HTMLElement>("[data-sugg-toggle]") as HTMLElement;
    toggle.setAttribute("aria-expanded", "true");
    toggle.textContent = "Masquer le détail";
    area.hidden = false;
    area.innerHTML = dsSkeleton(4);
    try {
      const row = await getImprovement(client, id);
      details.set(id, row);
      area.innerHTML = detailHtml(row, identity);
    } catch (error) {
      area.innerHTML = `<div role="alert">${dsErrorState("Détail illisible", failure(error))}</div><button class="ds-btn" type="button" data-sugg-reread>Réessayer</button>`;
    }
  };

  /** Relit la carte sous une fenêtre encore ouverte, sans prendre le focus. */
  const reread = async (scope: ImprovementScope, id: string): Promise<void> => {
    await load(scope);
    const card = cardOf(id);
    if (card !== null) await openDetail(card);
  };

  /** Après une décision, ou quand quelqu'un d'autre a décidé entre-temps. */
  const refresh = async (scope: ImprovementScope, id: string, message: string, tone: "success" | "warning" = "success"): Promise<void> => {
    await reread(scope, id);
    void loadAlert().catch(() => undefined);
    say(message, tone);
  };

  const loadAlert = async (): Promise<void> => {
    const total = await countAlerts(client);
    const box = root.querySelector<HTMLElement>("[data-sugg-alert]") as HTMLElement;
    box.hidden = total === 0;
    box.textContent = total === 0 ? "" : `${plural(total, "changement appliqué a", "changements appliqués ont")} dégradé la situation. Lisez le filtre « À surveiller ».`;
  };

  const loadAccount = async (): Promise<void> => {
    const [totals, account] = await Promise.all([
      getImprovementTotals(client).catch(() => null),
      getImprovementAccount(ctx.platform).then((answer) => (answer.ok ? answer.value : null), () => null),
    ]);
    (root.querySelector("[data-sugg-account]") as HTMLElement).innerHTML = accountHtml(totals, account);
  };

  const act = (name: string, row: Improvement, trigger: HTMLElement): void => {
    const scope = row.scope as ImprovementScope;
    /** Une version dépassée ferme la fenêtre et relit la carte ; rien n'est forcé. */
    const decide = (call: (data: FormData) => Promise<Improvement>, done: (next: Improvement) => string) => async (data: FormData): Promise<void> => {
      let next: Improvement;
      try {
        next = await call(data);
      } catch (error) {
        if (!(error instanceof ApiError) || !STALE_CODES.has(error.errorCode ?? "")) throw error;
        if (name === "edit") {
          void reread(scope, row.id);
          throw new Error("Cette suggestion a changé entre-temps. Rien n'a été enregistré. Copiez votre texte, fermez cette fenêtre, puis rouvrez « Modifier ».");
        }
        void refresh(scope, row.id, "Cette suggestion a changé pendant votre lecture. Rien n'a été enregistré : relisez-la.", "warning");
        return;
      }
      void refresh(scope, row.id, done(next));
    };
    const intro = `<p><strong>${esc(row.title)}</strong></p>`;
    if (name === "approve") {
      const words = row.review?.warning_terms ?? [];
      const last = (row.review?.missing_approvals ?? 1) <= 1;
      openForm(root, trigger, {
        title: "Valider cette suggestion ?",
        submit: "Valider",
        body:
          `${intro}<p>${esc(ACTION[row.action])}. Touche <strong>${esc(reach(row))}</strong>.</p>` +
          `<p>${last ? (row.action === "local_setting" || row.action === "repository_pr" ? "Votre accord suffit : le changement pourra être appliqué." : "Votre accord suffit : la bibliothèque change aussitôt. Les postes suivent à leur prochaine synchronisation, et les sessions déjà ouvertes gardent l'ancien contexte.") : "Il faudra encore l'accord d'un autre responsable du studio."}</p>` +
          (words.length === 0
            ? ""
            : `<label class="sugg-check"><input type="checkbox" name="warning" required data-missing="Cochez la case pour confirmer votre relecture."><span>J'ai relu les lignes qui parlent de : ${esc(words.join(", "))}.</span></label>`),
        send: decide(
          (data) => approveImprovement(client, row, data.has("warning")),
          (next) =>
            next.state === "applied"
              ? "Suggestion validée et appliquée. Les postes se mettent à jour à leur prochaine synchronisation."
              : next.state === "approved" ? "Suggestion validée. Elle n'est pas encore appliquée." : "Votre accord est enregistré. Il en manque un autre.",
        ),
      });
    } else if (name === "refuse") {
      openForm(root, trigger, {
        title: "Refuser cette suggestion ?",
        submit: "Refuser",
        danger: true,
        body: `${intro}<p>Le même changement ne sera plus proposé ici.</p>${field("reason", "Motif", "", { long: true, missing: "Écrivez un motif." })}`,
        send: decide((data) => refuseImprovement(client, row, text(data, "reason")), () => "Suggestion refusée."),
      });
    } else if (name === "revert") {
      const how = row.action === "repository_pr"
        ? "Un de vos postes ouvrira une demande de fusion qui annule ce changement. Une personne la fusionnera."
        : row.action === "local_setting"
          ? "Le poste choisi remettra le réglage d'avant dans l'heure, s'il est allumé."
          : "La version d'avant redevient active aussitôt. Une version plus récente n'est jamais écrasée.";
      openForm(root, trigger, {
        title: "Annuler ce changement ?",
        submit: "Annuler le changement",
        danger: true,
        body: `${intro}<p>${how}</p><p>Le même changement ne sera plus proposé ici.</p>`,
        send: decide(() => revertImprovement(client, row), (next) => (next.state === "reverted" ? "Changement annulé. Les postes suivent à leur prochaine synchronisation." : "Annulation demandée. Le poste s'en charge.")),
      });
    } else if (name === "defer") {
      const input = `<input type="date" id="FIELD" name="until" required min="${dayInput(inDays(1))}" max="${dayInput(inDays(365))}" value="${dayInput(inDays(7))}" data-missing="Choisissez une date à venir, dans un an au plus.">`;
      openForm(root, trigger, {
        title: "Reporter cette suggestion",
        submit: "Reporter",
        body: `${intro}${dsField("sugg-field-until", "La revoir le", input)}${row.approvals?.length ? "<p>Les accords déjà donnés seront annulés.</p>" : ""}`,
        send: decide((data) => deferImprovement(client, row, new Date(`${text(data, "until")}T00:00:00`).toISOString()), () => "Suggestion reportée."),
      });
    } else if (name === "reopen") {
      (trigger as HTMLButtonElement).disabled = true;
      decide(() => reopenImprovement(client, row), () => "Suggestion remise à décider.")(new FormData()).catch((error: unknown) => {
        (trigger as HTMLButtonElement).disabled = false;
        say(failure(error), "warning");
      });
    } else if (name === "edit" && row.change) {
      const change = row.change;
      const moved = row.review?.base_changed === true;
      openForm(root, trigger, {
        title: "Modifier cette suggestion",
        submit: "Enregistrer",
        lost: () => (cardOf(row.id)?.querySelector("h3") ?? root.querySelector<HTMLElement>(`#suggestions-tab-${scope}`))?.focus(),
        body:
          field("title", "Titre", row.title) + field("summary", "Constat", row.summary, { long: true }) +
          (moved ? "<p>La définition a changé depuis cette suggestion : seuls ces deux textes restent modifiables.</p>" : contentFields(change)) +
          (row.scope === "studio" ? "<p>Les accords déjà donnés seront annulés.</p>" : ""),
        send: decide(
          (data) => {
            const edited = moved ? change : editedChange(change, data);
            const same = moved || JSON.stringify(edited) === JSON.stringify({ ...change, ...("content" in change ? { description: change.description || null } : {}) });
            return editImprovement(client, row, { title: text(data, "title"), summary: text(data, "summary"), ...(same ? {} : { change: edited }) });
          },
          () => "Suggestion modifiée. Elle reste à valider.",
        ),
      });
    } else if (name === "share" && row.change && row.evidence) {
      const { change, evidence } = row;
      openForm(root, trigger, {
        title: "Proposer au studio",
        submit: "Proposer au studio",
        body:
          "<p>Une nouvelle suggestion sera créée, lisible par le studio. Relisez chaque texte et retirez ce qui est personnel. La vôtre ne change pas.</p>" +
          `<p>Partent aussi : la cause (${received(row.cause)}), les compteurs de la preuve, le risque, le coût et le gain.</p>` +
          field("title", "Titre", row.title) + field("summary", "Constat", row.summary, { long: true }) + contentFields(change),
        send: async (data) => {
          const body: ImprovementCreate = {
            scope: "studio",
            cause: row.cause,
            title: text(data, "title"),
            summary: text(data, "summary"),
            risk: row.risk,
            change: await studioChange(client, editedChange(change, data)),
            evidence,
            spent_usd: row.spent_usd ?? null,
            expected_gain_usd_30d: row.expected_gain_usd_30d ?? null,
          };
          await shareImprovement(client, row.id, body);
          void Promise.all([load("studio"), loadAccount()]).then(() => say("Proposée au studio. Votre suggestion personnelle ne change pas."));
        },
      });
    }
  };

  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("button") : null;
    if (target === null) return;
    const scope = target.closest<HTMLElement>("[data-sugg-list]")?.dataset["suggList"] as ImprovementScope | undefined;
    const card = target.closest<HTMLElement>("[data-sugg]");
    if (scope !== undefined && target.hasAttribute("data-sugg-more")) void load(scope, true);
    else if (scope !== undefined && target.hasAttribute("data-sugg-retry")) void load(scope);
    else if (card !== null && target.hasAttribute("data-sugg-reread")) void openDetail(card);
    else if (card !== null && target.hasAttribute("data-sugg-toggle")) {
      if (target.getAttribute("aria-expanded") === "false") void openDetail(card);
      else {
        target.setAttribute("aria-expanded", "false");
        target.textContent = "Voir le détail";
        (card.querySelector(".sugg-detail") as HTMLElement).hidden = true;
      }
    } else if (card !== null && target.dataset["suggAct"] !== undefined) {
      const row = details.get(card.dataset["sugg"] ?? "");
      if (row !== undefined) act(target.dataset["suggAct"], row, target);
    } else if (target.hasAttribute("data-sugg-resume")) {
      void confirmDs("Les pertes passées ne bloqueront plus les analyses. Deux nouvelles périodes perdues les arrêteront encore.", {
        title: "Relancer les analyses ?",
        confirmLabel: "Relancer",
      }).then(async (yes) => {
        if (!yes) return;
        const answer = await resumeImprovements(ctx.platform);
        await loadAccount();
        if (answer.ok) say("Analyses relancées.");
        else say("La relance n'a pas abouti. Rien n'a changé.", "warning");
      });
    } else if (target.dataset["suggTrialAnswer"] !== undefined) {
      const yes = target.dataset["suggTrialAnswer"] === "yes";
      const id = target.closest<HTMLElement>("[data-sugg-trial]")?.dataset["suggTrial"] ?? "";
      void confirmDs(
        yes
          ? "Ce texte sera donné à un agent Claude qui exécute du code sur ce poste, avec vos droits. L'essai utilise votre abonnement."
          : "Le texte ne sera pas essayé et ne deviendra pas une suggestion. La même cause sera laissée de côté jusqu'à la date affichée.",
        { title: yes ? "Autoriser l'essai ?" : "Refuser l'essai ?", confirmLabel: yes ? "Autoriser" : "Refuser" },
      ).then(async (sure) => {
        if (!sure) return;
        const answer = await decideTrial(ctx.platform, id, yes);
        await loadAccount();
        const { trial, last_trial: last } = answer.ok ? answer.value : {};
        if (!answer.ok) say("La réponse n'a pas pu être enregistrée. Vérifiez l'état affiché, puis réessayez.", "warning");
        else if (yes ? trial?.id === id && trial.accepted : last?.id === id && last.state === "refused") say(yes ? "Essai autorisé." : "Essai refusé.");
        else say("La réponse n'a pas été prise en compte : ce texte n'attend plus. L'état affiché est à jour.", "warning");
      });
    } else if (target.dataset["suggAnalyst"] !== undefined) {
      const on = target.dataset["suggAnalyst"] === "on";
      void confirmDs(
        on
          ? "Votre abonnement Claude sera utilisé pour chercher et tester des améliorations, dans la limite du budget affiché. Des extraits de vos sessions sont envoyés à Claude. Chaque texte proposé vous est montré : il n'est essayé sur ce poste qu'avec votre accord. Rien n'est installé ni publié sans validation."
          : "Aucune nouvelle analyse ne démarrera sur ce poste. Les suggestions déjà déposées restent.",
        { title: on ? "Autoriser les analyses ?" : "Désactiver les analyses ?", confirmLabel: on ? "Autoriser" : "Désactiver" },
      ).then(async (yes) => {
        if (!yes) return;
        const answer = await setAnalyst(ctx.platform, on);
        await loadAccount();
        if (answer.ok) say(on ? "Analyses autorisées sur ce poste." : "Analyses désactivées sur ce poste.");
        else say("Le réglage n'a pas été enregistré. Rien n'a changé.", "warning");
      });
    }
  });
  for (const { id } of SCOPES) {
    root.querySelectorAll(`[name="sugg-filter-${id}"]`).forEach((input) => input.addEventListener("change", () => void load(id)));
  }

  identity = await fetchIdentity(client);
  await Promise.all([...SCOPES.map(({ id }) => load(id)), loadAccount(), loadAlert()]);
}
