/**
 * UI-8 — Decisions & Review : surface unifiée pour ce qui demande une action
 * (boîte de réception « À valider ») et l'historique des décisions durables.
 *
 * Trois onglets distincts :
 *   - "À traiter" : boîte de réception de la file d'attente agrégée
 *     (ai_work_review, decision_proposal, roadmap_proposal, resource_conflict,
 *     build_failure, pr_ready). Les six types partagent UNE structure de carte :
 *     libellé humain, point de couleur, une ligne de contexte, une phrase
 *     d'effet courte. Un objet n'apparaît qu'une fois (proposition +
 *     révisions d'un même plan regroupées sur une carte « Révision N du plan »),
 *     au plus deux actions par carte, et rien de technique visible par défaut
 *     (C2) : type brut, commit, branches et identifiants restent dans
 *     « Détails techniques » repliés. Filtres Tous / À décider / À surveiller,
 *     tri requested_at décroissant. Le héros promeut l'objet à décider le plus
 *     récent, quel que soit son type.
 *   - "Historique des décisions" : liste des décisions enregistrées
 *     (proposed/accepted/superseded/refused) avec création en modale (POST /decisions
 *     + Idempotency-Key). La création ne demande aucun identifiant : projet et
 *     tâche se choisissent dans des sélecteurs avec recherche, le proposant
 *     est l'utilisateur courant.
 *   - "Fondatrices" : décisions rappelées à chaque agent (`foundationalDecisions.ts`).
 *
 * Refus et retouches : « Refuser » (proposition de décision) et « Demander
 * une retouche » (travail IA) passent par une modale de confirmation
 * accessible (ds, focus piégé, Échap = annuler) qui annonce l'effet réel —
 * jamais de popup native, et aucun champ motif : ni
 * POST /decisions/{id}/refuse ni PATCH /ai-work/{id} n'en prévoient ;
 * le refus d'une proposition passe au statut terminal « Refusée »
 * (distinct de « Remplacée »).
 *
 * Liens vers Agents (#/equipe-ia/<id>), Tâches (#/taches/<id>), Projets
 * (#/projets/<id>) et Roadmap quand les IDs sont fiables. Aucun bouton
 * générique : ce qui ne se résout pas ici affiche ses liens de navigation et
 * le dit (« non résoluble ici »).
 *
 * Reprend la route globale #/a-valider. La vue projet-scopée (#/projets/<id>/decisions)
 * réutilise le même renderer via un context projectId.
 */
import { countAlerts } from "../improvementsApi";
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { getToken } from "../auth";
import { decodeJwtSubject, isUuid } from "../creationsApi";
import { canProvisionStudio, canWriteStudio, fetchIdentity, isStudioManager } from "../identityApi";
import { createApiRoadmapDataSource } from "../roadmapApi";
import type { RoadmapReviewDecision } from "../roadmapTypes";
import {
  dsBadge,
  dsEmptyState,
  dsPageHeader,
  dsSectionHeader,
  dsSkeleton,
  dsTabsHtml,
  dsModalHtml,
  dsField,
  dsTechDetails,
  focusDsErrorBox,
  initDsTabs,
  openDsDialog,
  closeDsDialog,
  dsNotify,
  dsAgentBadge,
  type DsTechRow,
} from "../ds/ds";
import { resolveReview } from "../reviewApi";
import { agentLabel, projectLabel } from "../actorNames";
import { formatRelative, plural } from "../format";
import { describeError, esc, fmtTime, newUuid, userError } from "../ui";
import { ACTION_LABEL, FALLBACK_LABEL, REVIEW_KIND_LABEL as REVIEW_KIND_LABEL_SOURCE, UI_LABEL } from "../language";
import type { components } from "../openapi-schema";
import {
  changeFoundational,
  fetchFoundational,
  foundationalActionsHtml,
  foundationalBadgeHtml,
  foundationalDialog,
  foundationalLossNotice,
  foundationalPanelHtml,
  DECISIONS_HISTORY_HREF,
  type FoundationalAction,
  type FoundationalRights,
} from "./foundationalDecisions";

type Decision = components["schemas"]["Decision"];
type DecisionCreate = components["schemas"]["DecisionCreate"];
type ReviewQueue = components["schemas"]["ReviewQueue"];
type ReviewQueueItem = ReviewQueue["items"][number];

export type { Decision, DecisionCreate, ReviewQueue, ReviewQueueItem };

export interface DecisionsContext {
  client: StudioClient;
  authed: boolean;
  projectId?: string;
  /** Revue d'un plan proposé (`can_provision`) ; absent : mêmes droits que les décisions. */
  canReviewPlan?: boolean;
  /** Droits sur les décisions fondatrices ; absent : aucune action proposée. */
  foundational?: FoundationalRights;
}

const NO_FOUNDATIONAL_RIGHTS: FoundationalRights = { canPropose: false, canValidate: false };

export const REVIEW_KIND_LABEL: Record<ReviewQueueItem["kind"], string> = REVIEW_KIND_LABEL_SOURCE;

export const REVIEW_KIND_TONE: Record<ReviewQueueItem["kind"], "neutral" | "info" | "warning" | "danger" | "ai"> = {
  ai_work_review: "ai",
  decision_proposal: "info",
  resource_conflict: "warning",
  build_failure: "danger",
  pr_ready: "info",
  roadmap_proposal: "warning",
};

export const DECISION_STATUS_LABEL: Record<string, string> = {
  proposed: "Proposée",
  accepted: "Acceptée",
  superseded: "Remplacée",
  refused: "Refusée",
};

export const DECISION_STATUS_TONE: Record<string, "neutral" | "info" | "warning" | "success" | "danger"> = {
  proposed: "info",
  accepted: "success",
  superseded: "warning",
  refused: "danger",
};

export const PROPOSER_TYPE_LABEL: Record<string, string> = {
  user: "Utilisateur",
  agent: UI_LABEL.agent,
  system: "Système",
};

/** Détail lisible selon le kind (agent, readable_id, resource_path, workflow+branch, PR#). */
export function reviewQueueItemDetail(item: ReviewQueueItem): string {
  switch (item.kind) {
    case "ai_work_review":
      return `Relire le travail de ${agentLabel(item.agent_id)}`;
    case "decision_proposal":
      return `${item.readable_id} · ${PROPOSER_TYPE_LABEL[item.proposed_by_type] ?? item.proposed_by_type}`;
    case "resource_conflict":
      return `sur ${item.resource_path}`;
    case "build_failure":
      return `${item.workflow_name} sur ${item.branch}`;
    case "pr_ready":
      return `PR #${item.pr_number} · ${item.head_branch} → ${item.base_branch}`;
    case "roadmap_proposal": {
      const revision = planRevisionNo(item);
      const by = item.actor_type === "agent" ? "par un agent" : item.actor_type === "system" ? "par le système" : "par un membre";
      if (revision === null) return `plan soumis pour validation · ${by}`;
      const base = item.base_revision_no ?? null;
      return base === null ? `révision ${revision} · ${by}` : `révision ${revision} sur base ${base} · ${by}`;
    }
  }
}

/** Numéro d'une révision en attente. Un plan proposé porte le compteur de la roadmap (0), pas une révision. */
function planRevisionNo(item: ReviewQueueItem & { kind: "roadmap_proposal" }): number | null {
  return item.scope === "revision" ? (item.revision_no ?? null) : null;
}

/** ------------------- FILE « À VALIDER » : modèle de carte ------------------- */

/** « decide » : la décision se prend ici. « signal » : informatif, navigation seulement. */
export type ReviewChannel = "decide" | "signal";

export const REVIEW_CHANNEL: Record<ReviewQueueItem["kind"], ReviewChannel> = {
  ai_work_review: "decide",
  decision_proposal: "decide",
  roadmap_proposal: "decide",
  resource_conflict: "signal",
  build_failure: "signal",
  pr_ready: "signal",
};

/** Un objet de la file, dédoublonné : les six kinds partagent cette structure. */
export interface ReviewCard {
  /** Type réel de la file : libellé humain + point de couleur. */
  kind: ReviewQueueItem["kind"];
  /** Clé d'objet — un plan = une carte, même avec proposition et révisions. */
  key: string;
  /** Entrée la plus récente du groupe : celle qui est décrite et actionnable. */
  item: ReviewQueueItem;
  /** Entrées de la file regroupées sur cette carte (1 hors dédoublonnage). */
  grouped: number;
  channel: ReviewChannel;
}

export type ReviewFilter = "all" | "decide" | "signal";

export const REVIEW_FILTERS: ReadonlyArray<{ id: ReviewFilter; label: string }> = [
  { id: "all", label: "Tous" },
  { id: "decide", label: "À décider" },
  { id: "signal", label: "À surveiller" },
];

/** Une phrase d'effet courte par carte : ce que l'action change, sans jargon. */
export const REVIEW_IMPACT: Record<ReviewQueueItem["kind"], string> = {
  ai_work_review: "Approuver publie le travail dans la tâche ; demander une retouche le renvoie à l'agent.",
  decision_proposal: "Accepter en fait la référence du dossier ; refuser l'écarte.",
  roadmap_proposal: "Le plan attend votre relecture ; rien ne change avant approbation.",
  resource_conflict: "Deux personnes modifient le même fichier ; aucun état à trancher ici.",
  build_failure: "La fusion reste bloquée tant que le build échoue.",
  pr_ready: "À relire avant fusion ; le signal disparaît à la fusion.",
};

/** Où l'objet se résout réellement : honnête, jamais un bouton générique. */
export const REVIEW_RESOLUTION: Record<ReviewQueueItem["kind"], string> = {
  ai_work_review: "relecture du travail IA lié",
  decision_proposal: "transition admin (accepter / écarter la proposition)",
  roadmap_proposal: "validation, retouches ou rejet (propriétaire ou administrateur du studio)",
  resource_conflict: "signal de 24 h, sans état persistant",
  build_failure: "aucune transition de build, signal seulement",
  pr_ready: "signal, disparaît à la fusion",
};

/** Clé d'objet : une roadmap = une carte, quelles que soient ses entrées regroupées. */
export function reviewCardKey(item: ReviewQueueItem): string {
  return item.kind === "roadmap_proposal"
    ? `roadmap:${item.project_id}:${item.roadmap_id}`
    : `${item.kind}:${item.id}`;
}

/** Plus récent d'abord (contrat), repli stable par identifiant si la date est illisible. */
export function sortReviewItems(items: readonly ReviewQueueItem[]): ReviewQueueItem[] {
  return [...items].sort((a, b) => {
    const left = Date.parse(a.requested_at);
    const right = Date.parse(b.requested_at);
    if (!Number.isNaN(left) && !Number.isNaN(right) && left !== right) return right - left;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * File → cartes : un objet par carte (proposition et révisions d'un même plan
 * regroupées), triés du plus récent au plus ancien.
 */
export function buildReviewCards(queue: ReviewQueue | null): ReviewCard[] {
  const cards: ReviewCard[] = [];
  const index = new Map<string, number>();
  for (const item of sortReviewItems(queue?.items ?? [])) {
    const key = reviewCardKey(item);
    const at = index.get(key);
    if (at !== undefined) {
      const grouped = cards[at];
      if (grouped !== undefined) grouped.grouped += 1;
      continue;
    }
    index.set(key, cards.length);
    cards.push({ kind: item.kind, key, item, grouped: 1, channel: REVIEW_CHANNEL[item.kind] });
  }
  return cards;
}

export interface ReviewCounts {
  total: number;
  decide: number;
  signal: number;
  byKind: Partial<Record<ReviewQueueItem["kind"], number>>;
}

/** Compteurs réels : par type, et par canal (décider / signaux). */
export function reviewCounts(cards: readonly ReviewCard[]): ReviewCounts {
  const byKind: Partial<Record<ReviewQueueItem["kind"], number>> = {};
  let decide = 0;
  for (const card of cards) {
    byKind[card.kind] = (byKind[card.kind] ?? 0) + 1;
    if (card.channel === "decide") decide += 1;
  }
  return { total: cards.length, decide, signal: cards.length - decide, byKind };
}

/** Titre humain de la carte : le nom de l'objet, révision comprise. */
export function reviewCardTitle(card: ReviewCard): string {
  const item = card.item;
  if (item.kind !== "roadmap_proposal") return item.title;
  const revision = item.revision_no ?? null;
  if (item.scope === "revision" && revision !== null) return `Révision ${revision} du plan « ${item.title} »`;
  return `Proposition de plan « ${item.title} »`;
}

/** Qui propose : nom de l'agent quand la décision chargée le donne. Jamais d'identifiant. */
function reviewProposer(item: ReviewQueueItem & { kind: "decision_proposal" }, decision?: Decision): string {
  if (item.proposed_by_type === "agent") return decision === undefined ? "un agent" : agentLabel(decision.proposed_by_id);
  return item.proposed_by_type === "user" ? "un membre" : "le système";
}

/** Une seule ligne de contexte : provenance, objet, moment. Jamais d'identifiant. */
function reviewCardContextHtml(card: ReviewCard, decision?: Decision): string {
  const item = card.item;
  const parts: string[] = [];
  if (card.channel === "decide" && item.project_id) {
    parts.push(`<a href="#/projets/${esc(item.project_id)}">${esc(projectLabel(item.project_id))}</a>`);
  }
  if (item.kind === "decision_proposal") parts.unshift(esc(`Proposée par ${reviewProposer(item, decision)}`));
  else if (item.kind !== "ai_work_review") parts.push(esc(reviewQueueItemDetail(item)));
  if (card.grouped > 1) parts.push(esc(`${card.grouped} propositions regroupées`));
  if (card.channel === "decide" && item.task_id) {
    parts.push(`<a href="#/taches/${esc(item.task_id)}">${esc(ACTION_LABEL.openTask)}</a>`);
  }
  const when = formatRelative(item.requested_at, Date.now()) ?? fmtTime(item.requested_at);
  parts.push(`<time datetime="${esc(item.requested_at)}" title="${esc(fmtTime(item.requested_at))}">${esc(when)}</time>`);
  return parts.join(`<span class="review-sep" aria-hidden="true">·</span>`);
}

/** Action d'une carte : bouton de résolution ou lien de navigation, deux au plus. */
export interface ReviewAction {
  label: string;
  element: "button" | "link";
  /** Attribut rendu tel quel (`data-review-approve="…"` ou `href="…"`). */
  attribute: string;
  variant: "primary" | "secondary" | "ghost";
  disabled?: boolean;
}

/** Résoudre ici, ou naviguer vers la surface qui sait résoudre. */
export function reviewCardActions(card: ReviewCard, authed: boolean, isAdmin: boolean, canReviewPlan = isAdmin): ReviewAction[] {
  const item = card.item;
  switch (item.kind) {
    case "ai_work_review":
      return [
        { label: "Approuver", element: "button", attribute: `data-review-approve="${esc(item.id)}"`, variant: "primary", disabled: !authed },
        { label: "Demander une retouche", element: "button", attribute: `data-review-changes="${esc(item.id)}"`, variant: "secondary", disabled: !authed },
      ];
    case "decision_proposal": {
      const allowed = authed && isAdmin;
      return [
        { label: "Accepter", element: "button", attribute: `data-decision-accept="${esc(item.id)}"`, variant: "primary", disabled: !allowed },
        { label: "Refuser", element: "button", attribute: `data-decision-refuse="${esc(item.id)}"`, variant: "secondary", disabled: !allowed },
      ];
    }
    case "roadmap_proposal": {
      const revision = planRevisionNo(item);
      const disabled = !(authed && canReviewPlan);
      const target = `data-plan-project="${esc(item.project_id)}" data-plan-roadmap="${esc(item.roadmap_id)}" data-plan-revision="${revision ?? ""}"`;
      return [
        { label: "Valider et créer les tâches", element: "button", attribute: `data-plan-review="approve" ${target}`, variant: "primary", disabled },
        { label: "Demander des retouches", element: "button", attribute: `data-plan-review="request_changes" ${target}`, variant: "secondary", disabled },
        { label: "Rejeter", element: "button", attribute: `data-plan-review="reject" ${target}`, variant: "secondary", disabled },
        {
          label: revision === null ? "Relire le plan" : `Relire la révision ${revision}`,
          element: "link",
          attribute: `href="#/projets/${esc(item.project_id)}/plan/${esc(item.roadmap_id)}"`,
          variant: "ghost",
        },
      ];
    }
    default: {
      // Signaux (« À surveiller ») : aucune transition n'existe. On offre les deux sorties
      // possibles (le projet, la tâche liée) et la carte le dit.
      const links: ReviewAction[] = [];
      if (item.project_id) {
        links.push({ label: ACTION_LABEL.openProject, element: "link", attribute: `href="#/projets/${esc(item.project_id)}"`, variant: "secondary" });
      }
      if (item.task_id) {
        links.push({ label: ACTION_LABEL.openTask, element: "link", attribute: `href="#/taches/${esc(item.task_id)}"`, variant: "ghost" });
      }
      return links;
    }
  }
}

/** Rendu des actions : boutons ou liens, la première en primaire. */
function reviewActionsHtml(actions: readonly ReviewAction[], small: boolean): string {
  return actions
    .map((action) => {
      const size = small ? " ds-btn--sm" : "";
      const cls = action.variant === "primary" ? `ds-btn${size} ds-btn--primary` : action.variant === "ghost" ? `ds-btn${size} ds-btn--ghost` : `ds-btn${size}`;
      if (action.element === "link") return `<a class="${cls}" ${action.attribute}>${esc(action.label)}</a>`;
      const disabled = action.disabled === true ? " disabled" : "";
      return `<button class="${cls}" type="button" ${action.attribute}${disabled}>${esc(action.label)}</button>`;
    })
    .join("");
}

/** Ce que la carte ne peut pas faire ici — honnêteté affichée, pas de silence. */
function reviewCardNoteHtml(card: ReviewCard, isAdmin: boolean, canReviewPlan: boolean): string {
  if (card.channel === "signal") {
    return `<p class="review-card-note">À traiter ailleurs : le projet ou la tâche liée indique où.</p>`;
  }
  if (card.kind === "decision_proposal" && !isAdmin) {
    return `<p class="review-card-note">Réservé aux propriétaires et administrateurs du studio.</p>`;
  }
  if (card.kind === "roadmap_proposal" && !canReviewPlan) {
    return `<p class="review-card-note">Réservé aux propriétaires et administrateurs du studio.</p>`;
  }
  return "";
}

/** Type brut, identifiants, commit, branches : repliés (C2). */
export function reviewCardTechRows(card: ReviewCard): DsTechRow[] {
  const item = card.item;
  const rows: DsTechRow[] = [
    { label: "Type", value: item.kind },
    { label: UI_LABEL.identifier, value: item.id, mono: true },
    { label: "Résolution", value: REVIEW_RESOLUTION[card.kind] },
  ];
  if (item.project_id) rows.push({ label: UI_LABEL.project, value: item.project_id, mono: true });
  if (item.task_id) rows.push({ label: UI_LABEL.task, value: item.task_id, mono: true });
  switch (item.kind) {
    case "ai_work_review":
      rows.push({ label: UI_LABEL.agent, value: item.agent_id, mono: true });
      break;
    case "decision_proposal":
      rows.push({ label: "Décision", value: item.readable_id, mono: true });
      rows.push({ label: "Proposé par", value: item.proposed_by_type });
      break;
    case "roadmap_proposal":
      rows.push({ label: UI_LABEL.roadmap, value: item.roadmap_id, mono: true });
      rows.push({ label: "Portée", value: item.scope });
      rows.push({ label: UI_LABEL.revision, value: String(planRevisionNo(item) ?? "—") });
      rows.push({ label: "Version de base", value: String(item.base_revision_no ?? "—") });
      rows.push({ label: UI_LABEL.status, value: item.status });
      rows.push({ label: "Entrées regroupées", value: String(card.grouped) });
      if (item.summary) rows.push({ label: "Résumé", value: item.summary });
      break;
    case "resource_conflict":
      rows.push({ label: "Ressource", value: item.resource_path, mono: true });
      break;
    case "build_failure":
      rows.push({ label: "Workflow", value: item.workflow_name });
      rows.push({ label: "Branche", value: item.branch, mono: true });
      rows.push({ label: "Commit", value: item.commit_sha, mono: true });
      if (item.conclusion) rows.push({ label: "Conclusion", value: item.conclusion });
      break;
    case "pr_ready":
      rows.push({ label: "PR", value: `#${item.pr_number}` });
      rows.push({ label: "Branche source", value: item.head_branch, mono: true });
      rows.push({ label: "Branche cible", value: item.base_branch, mono: true });
      break;
  }
  rows.push({ label: "Demandé le", value: fmtTime(item.requested_at) });
  return rows;
}

/** Carte d'inbox : structure identique pour les six types de la file. */
export function reviewCardHtml(card: ReviewCard, authed: boolean, isAdmin: boolean, decision?: Decision, canReviewPlan = isAdmin): string {
  const item = card.item;
  const tone = REVIEW_KIND_TONE[card.kind];
  return `<li class="ds-card review-card" data-kind="${esc(card.kind)}" data-id="${esc(item.id)}" data-channel="${card.channel}">` +
    `<div class="review-card-top">` +
    `<span class="review-card-dot" data-tone="${esc(tone)}" aria-hidden="true"></span>` +
    `<div class="grow">` +
    `<div class="review-card-head">${dsBadge(REVIEW_KIND_LABEL[card.kind], tone)}` +
    `<h3 class="review-card-title">${esc(reviewCardTitle(card))}</h3></div>` +
    `<p class="review-card-context">${reviewCardContextHtml(card, decision)}</p>` +
    `<p class="review-card-impact">${esc(REVIEW_IMPACT[card.kind])}</p>` +
    `</div></div>` +
    `<div class="review-card-actions" role="group" aria-label="Actions pour ${esc(REVIEW_KIND_LABEL[card.kind])}">${reviewActionsHtml(reviewCardActions(card, authed, isAdmin, canReviewPlan), true)}</div>` +
    reviewCardNoteHtml(card, isAdmin, canReviewPlan) +
    dsTechDetails(reviewCardTechRows(card), "Détails techniques") +
    `</li>`;
}

/** Titre d'action du héros : ce qu'il faut faire, pas le type technique. */
export function reviewHeroTitle(card: ReviewCard): string {
  const item = card.item;
  switch (item.kind) {
    case "ai_work_review":
      return `Relire « ${item.title} »`;
    case "decision_proposal":
      return item.title;
    case "roadmap_proposal": {
      const revision = item.revision_no ?? null;
      if (item.scope === "revision" && revision !== null) return `Approuver la révision ${revision} du plan`;
      return `Approuver « ${item.title} »`;
    }
    default:
      return `Examiner « ${item.title} »`;
  }
}

/**
 * Héros : la prochaine action, avec UNE action primaire (C1). Composé ici
 * plutôt qu'avec dsHeroCard, dont l'action primaire est obligatoirement un lien
 * alors que la résolution d'un travail IA ou d'une décision est un bouton.
 * L'objet promu est retiré de la file : un objet n'apparaît qu'une fois.
 */
export function reviewHeroHtml(card: ReviewCard, authed: boolean, isAdmin: boolean, decision?: Decision, canReviewPlan = isAdmin): string {
  const actions = reviewCardActions(card, authed, isAdmin, canReviewPlan);
  const revision = card.item.kind === "roadmap_proposal" ? planRevisionNo(card.item) : null;
  const eyebrow = revision === null
    ? REVIEW_KIND_LABEL[card.kind]
    : `${REVIEW_KIND_LABEL[card.kind]} · révision ${revision}`;
  return `<section class="ds-hero review-hero" aria-labelledby="review-hero-title">` +
    `<p class="review-card-context"><span class="ds-hero-eyebrow">${esc(eyebrow)}</span><span class="review-sep" aria-hidden="true">·</span>${reviewCardContextHtml(card, decision)}</p>` +
    `<h2 id="review-hero-title">${esc(reviewHeroTitle(card))}</h2>` +
    (card.kind === "decision_proposal" ? `<div class="decision-item-body">${decision === undefined ? "Contenu indisponible. Actualisez la page pour recharger la décision." : esc(decision.body)}</div>` : "") +
    `<p class="ds-hero-body">${esc(
      card.item.kind === "ai_work_review"
        ? `Si vous approuvez, le travail est publié dans la tâche. Sinon, il retourne à ${agentLabel(card.item.agent_id)}.`
        : REVIEW_IMPACT[card.kind],
    )}</p>` +
    `<div class="ds-hero-actions">${reviewActionsHtml(actions, false)}</div>` +
    reviewCardNoteHtml(card, isAdmin, canReviewPlan) +
    dsTechDetails(reviewCardTechRows(card), "Détails techniques") +
    `</section>`;
}

/** Filtres Tous / À décider / À surveiller, avec le compte réel de chaque vue. */
export function reviewFiltersHtml(
  cards: readonly ReviewCard[],
  filter: ReviewFilter,
  seeAll?: { label: string; href: string },
  projects?: { ids: string[]; selected: string },
): string {
  const counts = reviewCounts(cards);
  const count = (id: ReviewFilter): number => (id === "all" ? counts.total : id === "decide" ? counts.decide : counts.signal);
  const buttons = REVIEW_FILTERS
    .map((item) => {
      const active = item.id === filter;
      const cls = active ? "ds-btn ds-btn--primary" : "ds-btn";
      return `<button class="${cls}" type="button" data-review-filter="${esc(item.id)}" aria-pressed="${active ? "true" : "false"}">${esc(item.label)} <span class="review-filter-count">${count(item.id)}</span></button>`;
    })
    .join("");
  const link = seeAll === undefined ? "" : `<a class="review-see-all" href="${esc(seeAll.href)}">${esc(seeAll.label)}</a>`;
  const projectSelect = projects === undefined
    ? ""
    : `<select class="ds-select review-project" data-review-project aria-label="Filtrer par projet">` +
      `<option value="">Projet : tous</option>` +
      projects.ids
        .map((id) => `<option value="${esc(id)}"${id === projects.selected ? " selected" : ""}>${esc(projectLabel(id))}</option>`)
        .join("") +
      `</select>`;
  return `<div class="review-toolbar"><div class="review-filters" role="group" aria-label="Filtrer la file À valider">${buttons}</div>${link}${projectSelect}</div>`;
}

/** Charge la review queue (global ou project-scopé). */
async function fetchReviewQueue(
  client: StudioClient,
  projectId?: string,
): Promise<ReviewQueue> {
  const params: Record<string, string> = {};
  if (projectId !== undefined) params.project_id = projectId;
  params.conflict_window_hours = "24";
  const result = await client.GET("/api/v1/review-queue", { params: { query: params } });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Charge les décisions (global ou project-scopé). */
async function fetchDecisions(client: StudioClient): Promise<Decision[]> {
  const result = await client.GET("/api/v1/decisions");
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Fondatrices lues à part : leur échec ne touche que leur onglet. */
interface FoundationalList {
  decisions: Decision[];
  error?: string;
}

async function loadFoundational(ctx: DecisionsContext): Promise<FoundationalList> {
  try {
    return { decisions: await fetchFoundational(ctx.client, ctx.projectId) };
  } catch (error) {
    return { decisions: [], error: describeError(error) };
  }
}

/** Crée une décision avec Idempotency-Key. */
async function createDecision(
  client: StudioClient,
  decisionIn: DecisionCreate,
  idempotencyKey: string,
): Promise<Decision> {
  const result = await client.POST("/api/v1/decisions", {
    body: decisionIn,
    headers: { "Idempotency-Key": idempotencyKey },
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Accepte une décision proposée (transition, admin uniquement — DEC-0098). */
async function acceptDecision(client: StudioClient, decisionId: string): Promise<Decision> {
  const result = await client.POST("/api/v1/decisions/{decision_id}/accept", {
    params: { path: { decision_id: decisionId } },
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Refuse une proposition (transition proposed -> refused, admin uniquement). */
async function refuseDecision(client: StudioClient, decisionId: string, reason?: string): Promise<Decision> {
  const result = await client.POST("/api/v1/decisions/{decision_id}/refuse", {
    params: { path: { decision_id: decisionId } },
    ...(reason === undefined || reason === "" ? {} : { body: { reason } }),
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Supersede une décision (transition, admin uniquement — DEC-0098). */
async function supersedeDecision(
  client: StudioClient,
  decisionId: string,
  replacementId?: string,
  reason?: string,
): Promise<Decision> {
  const body = {
    ...(replacementId === undefined ? {} : { superseded_by: replacementId }),
    ...(reason === undefined || reason === "" ? {} : { reason }),
  };
  const result = await client.POST("/api/v1/decisions/{decision_id}/supersede", {
    params: { path: { decision_id: decisionId } },
    ...(Object.keys(body).length === 0 ? {} : { body }),
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Statuts depuis lesquels chaque transition est autorisée (miroir du service). */
const ACCEPTABLE_FROM = new Set(["proposed"]);
const REFUSABLE_FROM = new Set(["proposed"]);
const SUPERSEDABLE_FROM = new Set(["accepted"]);

function decisionActionsHtml(decision: Decision, isAdmin: boolean): string {
  const canAccept = ACCEPTABLE_FROM.has(decision.status);
  const canRefuse = REFUSABLE_FROM.has(decision.status);
  const canSupersede = SUPERSEDABLE_FROM.has(decision.status);
  if (!canAccept && !canRefuse && !canSupersede) return "";
  const disabled = isAdmin ? "" : " disabled";
  const hint = isAdmin
    ? ""
    : `<span class="ds-list-sub" role="note">Réservé aux propriétaires et administrateurs du studio.</span>`;
  return (
    `<div class="decision-actions" role="group" aria-label="Actions pour cette décision">` +
    (canAccept
      ? `<button class="ds-btn ds-btn--sm ds-btn--primary" type="button" data-decision-accept="${esc(decision.id)}" aria-label="Accepter : ${esc(decision.title)}"${disabled}>Accepter</button>`
      : "") +
    (canRefuse
      ? `<button class="ds-btn ds-btn--sm" type="button" data-decision-refuse="${esc(decision.id)}" aria-label="Refuser : ${esc(decision.title)}"${disabled}>Refuser</button>`
      : "") +
    (canSupersede
      ? `<button class="ds-btn ds-btn--sm" type="button" data-decision-supersede="${esc(decision.id)}" aria-label="Remplacer : ${esc(decision.title)}"${disabled}>Remplacer</button>`
      : "") +
    hint +
    `</div>`
  );
}

/** Génère une clé d'idempotence côté client (UUID v4 simple). */
function generateIdempotencyKey(): string {
  return newUuid();
}

/** ------------------- RENDU FILE « À VALIDER » ------------------- */

export interface ReviewInboxOptions {
  authed: boolean;
  isAdmin: boolean;
  projectId?: string;
  error?: string;
  filter?: ReviewFilter;
  decisions?: Decision[];
  canReviewPlan?: boolean;
  /** Projet retenu par le sélecteur global ; vide = tous. */
  project?: string;
}

/** Message d'un filtre sans résultat : honnête sur ce qui manque. */
function reviewFilterEmpty(filter: ReviewFilter): { title: string; message: string } {
  if (filter === "decide") {
    return { title: "Rien à décider", message: "Aucun travail IA, aucune décision et aucun plan n'attend de validation." };
  }
  return { title: "Rien à surveiller", message: "Aucun conflit, build en échec ou demande de fusion sur la fenêtre récente." };
}

/**
 * Boîte de réception : compteurs par type, filtres, héros de la prochaine
 * action puis les cartes restantes — triées du plus récent au plus ancien.
 */
export function reviewQueueHtml(queue: ReviewQueue | null, options: ReviewInboxOptions): string {
  const { authed, isAdmin, projectId, error } = options;
  const filter = options.filter ?? "all";
  // Sur la page globale, un lien de sortie pointerait vers elle-même : il
  // n'existe que dans l'espace projet.
  const seeAll = projectId !== undefined ? { label: "Voir la file globale", href: "#/a-valider" } : undefined;
  const open = `<section class="review-section review-inbox" aria-label="À valider">`;

  if (error !== undefined) {
    return `${open}<div class="ds-notice ds-notice--danger" role="alert"><strong>File « À valider » indisponible.</strong>${esc(error)}</div></section>`;
  }

  const all = buildReviewCards(queue);
  const projectIds = [...new Set(all.flatMap((card) => (card.item.project_id ? [card.item.project_id] : [])))];
  // Un projet disparu de la file (tout traité) ne doit pas laisser une liste vide.
  const project = options.project !== undefined && projectIds.includes(options.project) ? options.project : "";
  const cards = project === "" ? all : all.filter((card) => card.item.project_id === project);
  if (cards.length === 0) {
    return `${open}${dsEmptyState(
      UI_LABEL.nothingToReview,
      "Aucun élément n'attend une décision humaine pour le moment.",
      seeAll,
    )}</section>`;
  }

  const visible = cards.filter((card) => filter === "all" || card.channel === filter);
  // Le héros promeut l'objet à décider le plus récent, quel que soit son
  // type ; il est retiré de la file pour qu'un objet n'apparaisse qu'une fois.
  const hero = visible.find((card) => card.channel === "decide") ?? null;
  const listed = hero === null ? visible : visible.filter((card) => card.key !== hero.key);
  const filters = reviewFiltersHtml(
    cards,
    filter,
    seeAll,
    projectId === undefined ? { ids: projectIds, selected: project } : undefined,
  );

  if (visible.length === 0) {
    const empty = reviewFilterEmpty(filter);
    return `${open}${filters}${dsEmptyState(empty.title, empty.message)}</section>`;
  }

  const decisionOf = (card: ReviewCard): Decision | undefined => options.decisions?.find((d) => d.id === card.item.id);
  const rows = listed.map((card) => reviewCardHtml(card, authed, isAdmin, decisionOf(card), options.canReviewPlan)).join("");
  return `${open}${filters}` +
    (hero === null ? "" : reviewHeroHtml(hero, authed, isAdmin, decisionOf(hero), options.canReviewPlan)) +
    `<ul class="ds-list review-list" role="list">${rows}</ul></section>`;
}

/** ------------------- RENDU DECISIONS ------------------- */

export interface DecisionItemOptions {
  /** Décision la plus récente, mise en avant en tête de liste. */
  latest?: boolean;
  /** Lien projet dans la méta ; inutile dans l'espace d'un projet. */
  showProject?: boolean;
  /** Droits sur les décisions fondatrices ; absent : aucune action proposée. */
  foundational?: FoundationalRights;
}

export function decisionHtml(decision: Decision, authed: boolean, isAdmin: boolean, options: DecisionItemOptions = {}): string {
  const { latest = false, showProject = true, foundational = NO_FOUNDATIONAL_RIGHTS } = options;
  const statusLabel = DECISION_STATUS_LABEL[decision.status] ?? decision.status;
  const statusTone = DECISION_STATUS_TONE[decision.status] ?? "neutral";
  const proposerLabel = PROPOSER_TYPE_LABEL[decision.proposed_by_type] ?? decision.proposed_by_type;
  const time = fmtTime(decision.created_at);
  const agentLink = decision.proposed_by_type === "agent"
    ? `<a href="#/equipe-ia/${esc(decision.proposed_by_id)}">${dsAgentBadge(agentLabel(decision.proposed_by_id))}</a>`
    : esc(decision.proposed_by_type === "user" ? FALLBACK_LABEL.user : proposerLabel);

  const meta: string[] = [
    `<span class="decision-item-id">${esc(decision.readable_id)}</span>`,
    `<time datetime="${esc(decision.created_at)}">${esc(time)}</time>`,
    `<span>${agentLink}</span>`,
  ];
  if (showProject && decision.project_id) {
    meta.push(`<a href="#/projets/${esc(decision.project_id)}">${esc(projectLabel(decision.project_id))}</a>`);
  }
  if (decision.task_id) {
    meta.push(`<a href="#/taches/${esc(decision.task_id)}">${esc(ACTION_LABEL.openTask)}</a>`);
  }

  const techDetails = `
    <details class="decision-tech"><summary>Informations techniques</summary><dl>
      <div><dt>Identifiant</dt><dd><code class="mono">${esc(decision.id)}</code></dd></div>
      <div><dt>Identifiant courant</dt><dd><code class="mono">${esc(decision.readable_id)}</code></dd></div>
      <div><dt>Projet</dt><dd>${decision.project_id ? `<code class="mono">${esc(decision.project_id)}</code>` : "—"}</dd></div>
      ${decision.task_id ? `<div><dt>Tâche</dt><dd><code class="mono">${esc(decision.task_id)}</code></dd></div>` : ""}
      <div><dt>Proposé par</dt><dd>${esc(decision.proposed_by_type)} <code class="mono">${esc(decision.proposed_by_id)}</code></dd></div>
      <div><dt>Créée le</dt><dd>${esc(time)}</dd></div>
    </dl></details>`;

  return `<li class="ds-list-item decision-item${latest ? " decision-item--latest" : ""}" data-id="${esc(decision.id)}">` +
    `<div class="grow">` +
    (latest ? `<p class="decision-item-eyebrow">Dernière décision</p>` : "") +
    `<div class="decision-item-title-row">` +
    `<h3 class="decision-item-title">${esc(decision.title)}</h3>` +
    `<span class="decision-item-badges">${foundationalBadgeHtml(decision)}${dsBadge(statusLabel, statusTone)}</span>` +
    `</div>` +
    `<p class="decision-item-meta">${meta.join(`<span class="meta-sep" aria-hidden="true">·</span>`)}</p>` +
    `<div class="decision-item-body">${esc(decision.body)}</div>` +
    (authed ? decisionActionsHtml(decision, isAdmin) + foundationalActionsHtml(decision, foundational) : "") +
    `${techDetails}` +
    `</div>` +
    `</li>`;
}

/** Filtre d'état de l'historique : un statut, ou tout. */
export type DecisionFilter = "all" | "proposed" | "accepted" | "superseded" | "refused";

export const DECISION_FILTERS: ReadonlyArray<{ id: DecisionFilter; label: string }> = [
  { id: "all", label: "Toutes" },
  { id: "proposed", label: UI_LABEL.pending },
  { id: "accepted", label: "Acceptées" },
  { id: "superseded", label: "Remplacées" },
  { id: "refused", label: "Refusées" },
];

export const DECISIONS_PAGE_SIZE = 6;

export interface DecisionsView {
  filter: DecisionFilter;
  page: number;
}

/** Plus récentes d'abord ; repli stable par identifiant si la date est illisible. */
export function sortDecisions(decisions: readonly Decision[]): Decision[] {
  return [...decisions].sort((a, b) => {
    const left = Date.parse(a.created_at);
    const right = Date.parse(b.created_at);
    if (!Number.isNaN(left) && !Number.isNaN(right) && left !== right) return right - left;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Page demandée, bornée à [1, nombre de pages] ; `pages` vaut au moins 1. */
export function paginateDecisions<T>(items: readonly T[], page: number, size = DECISIONS_PAGE_SIZE): { items: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  return { items: items.slice((current - 1) * size, current * size), page: current, pages };
}

function decisionsFiltersHtml(decisions: readonly Decision[], filter: DecisionFilter): string {
  const count = (id: DecisionFilter): number => (id === "all" ? decisions.length : decisions.filter((d) => d.status === id).length);
  const buttons = DECISION_FILTERS
    .filter((item) => item.id === "all" || count(item.id) > 0)
    .map((item) => {
      const active = item.id === filter;
      return `<button class="${active ? "ds-btn ds-btn--primary" : "ds-btn"}" type="button" data-decisions-filter="${item.id}" aria-pressed="${active ? "true" : "false"}">${esc(item.label)} <span class="review-filter-count">${count(item.id)}</span></button>`;
    })
    .join("");
  return `<div class="review-filters" role="group" aria-label="Filtrer l'historique des décisions">${buttons}</div>`;
}

function decisionsPagerHtml(page: number, pages: number): string {
  if (pages <= 1) return "";
  return `<nav class="decisions-pager" aria-label="Pagination des décisions">` +
    `<button type="button" class="ds-btn ds-btn--sm" data-decisions-page="${page - 1}"${page <= 1 ? " disabled" : ""}>Précédent</button>` +
    `<span class="ds-list-sub" aria-live="polite">Page ${page} sur ${pages}</span>` +
    `<button type="button" class="ds-btn ds-btn--sm" data-decisions-page="${page + 1}"${page >= pages ? " disabled" : ""}>Suivant</button></nav>`;
}

export function decisionsHtml(
  decisions: Decision[],
  authed: boolean,
  isAdmin: boolean,
  projectId?: string,
  decisionsError?: string,
  view: DecisionsView = { filter: "all", page: 1 },
  foundational?: FoundationalRights,
): string {
  const seeGlobal = projectId
    ? `<a class="review-see-all" href="${DECISIONS_HISTORY_HREF}">Voir les décisions globales</a>`
    : "";

  if (decisionsError !== undefined) {
    return `<section class="decisions-section" aria-label="Historique des décisions">` +
      `<div class="ds-notice ds-notice--danger" role="alert"><strong>Décisions indisponibles.</strong>${esc(decisionsError)}</div></section>`;
  }

  const createBtn = authed
    ? `<button class="ds-btn ds-btn--primary" type="button" id="create-decision-btn">Créer une décision</button>`
    : "";

  if (decisions.length === 0) {
    return `<section class="decisions-section" aria-label="Historique des décisions">` +
      dsEmptyState(
        "Aucune décision",
        projectId
          ? "Aucune décision liée à ce projet pour le moment."
          : "Aucune décision globale pour le moment.",
      ) +
      (createBtn === "" && seeGlobal === "" ? "" : `<div class="decisions-toolbar">${createBtn}${seeGlobal}</div>`) +
      `</section>`;
  }

  const filtered = sortDecisions(decisions).filter((d) => view.filter === "all" || d.status === view.filter);
  const paged = paginateDecisions(filtered, view.page);
  const rows = paged.items
    .map((d, index) => decisionHtml(d, authed, isAdmin, { latest: paged.page === 1 && index === 0 && view.filter === "all", showProject: projectId === undefined, foundational }))
    .join("");
  const list = filtered.length === 0
    ? dsEmptyState("Aucune décision à afficher", "Aucune décision ne correspond à ce filtre.")
    : `<ul class="ds-list decisions-list" role="list">${rows}</ul>`;
  return `<section class="decisions-section" aria-label="Historique des décisions">` +
    `<h2 class="ds-sr-only">Historique des décisions</h2>` +
    `<div class="decisions-toolbar">${decisionsFiltersHtml(decisions, view.filter)}<span class="decisions-toolbar-end">${seeGlobal}${createBtn}</span></div>` +
    list + decisionsPagerHtml(paged.page, paged.pages) + `</section>`;
}

/** ------------------- MODALE CRÉATION DECISION ------------------- */

/** Option de sélecteur : projets et tâches se choisissent par nom, jamais par UUID. */
export interface DecisionFormProject {
  id: string;
  name: string;
}

export interface DecisionFormTask {
  id: string;
  project_id: string;
  title: string;
}

export interface DecisionFormLists {
  projects: DecisionFormProject[];
  tasks: DecisionFormTask[];
}

/** Projets et tâches pour les sélecteurs : best-effort, jamais bloquant. */
async function fetchDecisionFormLists(client: StudioClient): Promise<DecisionFormLists> {
  const empty: DecisionFormLists = { projects: [], tasks: [] };
  try {
    const [projectsResult, tasksResult] = await Promise.all([
      client.GET("/api/v1/projects"),
      client.GET("/api/v1/tasks", { params: { query: { limit: 100, offset: 0 } } }),
    ]);
    return {
      projects:
        projectsResult.response.ok && Array.isArray(projectsResult.data)
          ? (projectsResult.data as DecisionFormProject[]).map((p) => ({ id: p.id, name: p.name }))
          : [],
      tasks:
        tasksResult.response.ok && Array.isArray(tasksResult.data)
          ? (tasksResult.data as DecisionFormTask[]).map((t) => ({ id: t.id, project_id: t.project_id, title: t.title }))
          : [],
    };
  } catch {
    return empty;
  }
}

/** Une option reste visible quand son libellé contient la recherche (insensible à la casse). */
export function filterOptionVisible(label: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === "" || label.toLowerCase().includes(q);
}

function decisionProjectOptions(projects: readonly DecisionFormProject[]): string {
  return [...projects]
    .sort((a, b) => a.name.localeCompare(b.name, "fr"))
    .map((project) => `<option value="${esc(project.id)}">${esc(project.name)}</option>`)
    .join("");
}

function decisionTaskOptions(tasks: readonly DecisionFormTask[]): string {
  return [...tasks]
    .sort((a, b) => a.title.localeCompare(b.title, "fr"))
    .map((task) => `<option value="${esc(task.id)}" data-project="${esc(task.project_id)}">${esc(task.title)}</option>`)
    .join("");
}

export function createDecisionFormHtml(
  authed: boolean,
  projectId: string | undefined,
  proposerId: string,
  lists: DecisionFormLists = { projects: [], tasks: [] },
): string {
  // Le proposant est l'utilisateur courant : sans identifiant utilisable,
  // aucune saisie manuelle n'est proposée (fini le champ UUID).
  if (!isUuid(proposerId)) {
    return `<div class="ds-notice ds-notice--danger" role="alert"><strong>Création impossible.</strong> Votre jeton ne porte pas d'identifiant utilisateur.</div>`;
  }
  const projectField =
    projectId !== undefined
      ? `<input type="hidden" name="project_id" value="${esc(projectId)}" />` +
        `<p class="ds-list-sub">Projet : la décision sera liée à la page courante.</p>`
      : dsField(
          "decision-project-search",
          "Rechercher un projet",
          `<input class="ds-input" id="FIELD" type="search" placeholder="Tapez pour filtrer la liste…" autocomplete="off" />`,
        ) +
        dsField(
          "decision-project-id",
          "Projet (facultatif)",
          `<select class="ds-select" id="FIELD" name="project_id"><option value="">Aucun (décision globale)</option>${decisionProjectOptions(lists.projects)}</select>`,
          lists.projects.length === 0
            ? "Aucun projet accessible pour le moment ; laissez « Aucun » pour une décision globale."
            : "Choisissez dans la liste ; la recherche ci-dessus filtre les options.",
        );

  return `<form data-create-decision class="decision-form">` +
    `<input type="hidden" name="idempotency_key" value="${generateIdempotencyKey()}" />` +
    `<input type="hidden" name="proposed_by_type" value="user" />` +
    `<input type="hidden" name="proposed_by_id" value="${esc(proposerId)}" />` +
    dsField("decision-title", UI_LABEL.title, `<input class="ds-input" id="FIELD" name="title" type="text" required />`, "Titre clair et concis de la décision.") +
    `${projectField}` +
    dsField(
      "decision-task-search",
      "Rechercher une tâche",
      `<input class="ds-input" id="FIELD" type="search" placeholder="Tapez pour filtrer la liste…" autocomplete="off" />`,
    ) +
    dsField(
      "decision-task-id",
      "Tâche liée (facultatif)",
      `<select class="ds-select" id="FIELD" name="task_id"><option value="">Aucune</option>${decisionTaskOptions(lists.tasks)}</select>`,
      lists.tasks.length === 0
        ? "Aucune tâche accessible pour le moment."
        : "Liez cette décision à une tâche si pertinent ; limitée au projet choisi.",
    ) +
    `${dsField("decision-body", UI_LABEL.content, `<textarea class="ds-input" id="FIELD" name="body" rows="4" required></textarea>`, "Décrivez la décision, son contexte et ses implications.")}` +
    `<p class="ds-list-sub">Proposée par vous.</p>` +
    `<div class="decision-form-actions">` +
    `<button class="ds-btn ds-btn--primary" type="submit" ${authed ? "" : "disabled"}>Créer la décision</button>` +
    `<button class="ds-btn" type="button" data-ds-close>Annuler</button>` +
    `</div>` +
    `<p class="ds-field-error" data-confirm-error role="alert" hidden></p>` +
    `</form>`;
}

/** ------------------- RENDU PRINCIPAL ------------------- */

export function decisionsTabsHtml(activeTab: "review" | "decisions" | "foundational"): string {
  return dsTabsHtml("decisions-main", [
    { id: "review", label: "À traiter", panel: '<div id="review-panel"></div>' },
    { id: "decisions", label: "Historique des décisions", panel: '<div id="decisions-panel"></div>' },
    { id: "foundational", label: "Fondatrices", panel: '<div id="foundational-panel"></div>' },
  ], activeTab, UI_LABEL.toReview);
}

/**
 * Titre de page. Dans l'espace projet (`projectId`), la vue est un onglet du
 * workspace qui porte déjà le h1 : pas de second titre de page.
 */
function pendingDescription(pending: number): string {
  return pending === 0
    ? "Rien n'attend votre avis pour le moment."
    : `${plural(pending, "élément attend", "éléments attendent")} votre avis ou votre attention.`;
}

function decisionsPageHeader(projectId: string | undefined, pending?: number, canCreate = false): string {
  if (projectId !== undefined) return "";
  const description = pending === undefined
    ? "Ce qui attend votre validation, et l'historique des décisions."
    : pendingDescription(pending);
  return dsPageHeader(UI_LABEL.toReview, description, [
    { label: "Suggestions d'amélioration", href: "#/a-valider/suggestions" },
    ...(canCreate ? [{ label: "+ Nouvelle décision", id: "new-decision-btn" }] : []),
  ]);
}

export async function renderDecisionsV2(root: HTMLElement, ctx: DecisionsContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML =
      decisionsPageHeader(ctx.projectId) +
      dsEmptyState(UI_LABEL.signIn, "Connectez-vous pour charger la file d'examen et les décisions.");
    return;
  }

  const projectId = ctx.projectId;
  root.innerHTML = decisionsPageHeader(projectId) + dsSkeleton(4);

  const [reviewResult, decisionsResult, foundational, formLists] = await Promise.all([
    fetchReviewQueue(ctx.client, projectId).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    fetchDecisions(ctx.client).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    loadFoundational(ctx),
    fetchDecisionFormLists(ctx.client),
  ]);

  const reviewQueue = reviewResult.ok ? reviewResult.value : null;
  const reviewError = reviewResult.ok ? undefined : describeError(reviewResult.error);
  const decisions = decisionsResult.ok ? decisionsResult.value : [];
  const decisionsError = decisionsResult.ok ? undefined : describeError(decisionsResult.error);
  const identity = await fetchIdentity(ctx.client);
  const isAdmin = canWriteStudio(identity) && isStudioManager();
  ctx = { ...ctx, canReviewPlan: canWriteStudio(identity) && canProvisionStudio(identity) };
  // Le serveur exige un compte connecté (pas un code d'accès) pour valider ou retirer.
  ctx.foundational = {
    canPropose: canWriteStudio(identity),
    canValidate: isAdmin && decodeJwtSubject(getToken()) !== null,
  };

  // Rendu initial avec onglets
  root.innerHTML =
    decisionsPageHeader(projectId, reviewError === undefined ? buildReviewCards(reviewQueue).length : undefined, true) +
    decisionsTabsHtml(projectId === undefined && location.hash === DECISIONS_HISTORY_HREF ? "decisions" : "review") +
    `<div id="decision-modal-host"></div>`;

  initDsTabs(root, "decisions-main");
  if (projectId === undefined) {
    void countAlerts(ctx.client).then((total) => {
      const link = root.querySelector<HTMLElement>('a[href="#/a-valider/suggestions"]');
      if (link !== null && total > 0) link.textContent = `Suggestions d'amélioration (${plural(total, "alerte")})`;
    });
  }

  const reviewPanel = root.querySelector<HTMLElement>("#review-panel");
  const decisionsPanel = root.querySelector<HTMLElement>("#decisions-panel");

  // Rendu de la boîte de réception « À valider »
  if (reviewPanel !== null) {
    renderReviewInbox(root, reviewPanel, ctx, isAdmin, reviewQueue, reviewError, decisions);
  }

  // Rendu Decisions
  if (decisionsPanel !== null) {
    paintAllDecisions(root, ctx, decisions, foundational, isAdmin, decisionsError);
  }

  mountDecisionForm(root, ctx, formLists, isAdmin);
  const newDecision = root.querySelector<HTMLButtonElement>("#new-decision-btn");
  newDecision?.addEventListener("click", () => openDsDialog(root, "create-decision-modal", newDecision));
}

/** Filtre courant du panneau : survit aux re-rendus (approbation, transition). */
function readReviewFilter(panel: HTMLElement): ReviewFilter {
  const value = panel.dataset["reviewFilter"];
  return value === "decide" || value === "signal" ? value : "all";
}

/** Peint la boîte de réception et recâble ses filtres et ses actions. */
function renderReviewInbox(
  root: HTMLElement,
  panel: HTMLElement,
  ctx: DecisionsContext,
  isAdmin: boolean,
  queue: ReviewQueue | null,
  error: string | undefined,
  decisions: Decision[] = [],
): void {
  const filter = readReviewFilter(panel);
  panel.dataset["reviewFilter"] = filter;
  panel.innerHTML = reviewQueueHtml(queue, {
    authed: ctx.authed,
    isAdmin,
    canReviewPlan: ctx.canReviewPlan,
    projectId: ctx.projectId,
    error,
    filter,
    decisions,
    project: panel.dataset["reviewProject"],
  });
  panel.querySelector<HTMLSelectElement>("[data-review-project]")?.addEventListener("change", (event) => {
    panel.dataset["reviewProject"] = (event.target as HTMLSelectElement).value;
    renderReviewInbox(root, panel, ctx, isAdmin, queue, error, decisions);
    panel.querySelector<HTMLSelectElement>("[data-review-project]")?.focus();
  });
  bindReviewFilter(root, panel, ctx, isAdmin, queue, error, decisions);
  bindReviewActions(root, panel, ctx, isAdmin);
}

/** Filtres Tous / À décider / À surveiller : re-paint local, aucun nouvel appel API. */
function bindReviewFilter(
  root: HTMLElement,
  panel: HTMLElement,
  ctx: DecisionsContext,
  isAdmin: boolean,
  queue: ReviewQueue | null,
  error: string | undefined,
  decisions: Decision[],
): void {
  const buttons = panel.querySelectorAll<HTMLButtonElement>("[data-review-filter]");
  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      panel.dataset["reviewFilter"] = button.dataset["reviewFilter"] ?? "all";
      const active = readReviewFilter(panel);
      renderReviewInbox(root, panel, ctx, isAdmin, queue, error, decisions);
      // Le panneau est repeint : le filtre actif reprend le focus.
      panel.querySelector<HTMLButtonElement>(`[data-review-filter="${CSS.escape(active)}"]`)?.focus();
    });
  });
}

function bindReviewActions(root: HTMLElement, panel: HTMLElement, ctx: DecisionsContext, isAdmin: boolean): void {
  const approveButtons = panel.querySelectorAll<HTMLButtonElement>("[data-review-approve]");
  approveButtons.forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.reviewApprove ?? "";
      approveButtons.forEach((b) => (b.disabled = true));
      button.textContent = "Approuver…";
      try {
        await resolveReview(ctx.client, id, "approved");
        dsNotify("Travail IA approuvé.", "success");
        // Re-rendre la file « À valider » (le filtre courant est conservé)
        await refreshDecisionsAndReview(root, ctx, isAdmin);
        releaseButtons(approveButtons, button, "Approuver");
      } catch (error) {
        dsNotify(describeError(error), "danger");
        button.textContent = "Approuver";
        approveButtons.forEach((b) => (b.disabled = false));
      }
    });
  });
  const changesButtons = panel.querySelectorAll<HTMLButtonElement>("[data-review-changes]");
  changesButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.dataset.reviewChanges ?? "";
      openConfirmDialog(root, button, {
        id: "review-changes-modal",
        title: "Demander une retouche",
        body: {
          effect: "Le travail sera marqué « modifications demandées » et renvoyé à l'agent.",
          confirmLabel: "Envoyer la retouche",
        },
      }, async () => {
        await resolveReview(ctx.client, id, "changes_requested");
      }, async () => {
        dsNotify("Travail IA renvoyé à l'agent.", "success");
        await refreshDecisionsAndReview(root, ctx, isAdmin);
      });
    });
  });
  bindDecisionTransitionButtons(root, panel, ctx, isAdmin);
  bindPlanReviewButtons(root, panel, ctx, isAdmin);
}

/** Validation, retouches ou rejet d'un plan proposé, sans quitter la file. */
function bindPlanReviewButtons(root: HTMLElement, panel: HTMLElement, ctx: DecisionsContext, isAdmin: boolean): void {
  const buttons = panel.querySelectorAll<HTMLButtonElement>("[data-plan-review]");
  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      const decision = button.dataset.planReview as RoadmapReviewDecision;
      const { planProject = "", planRoadmap = "", planRevision = "" } = button.dataset;
      const review = async (comment?: string): Promise<void> => {
        const source = createApiRoadmapDataSource(ctx.client);
        const reviewed = planRevision === ""
          ? await source.reviewProposal(planProject, decision, comment, planRoadmap)
          : await source.reviewProposalRevision?.(planProject, Number(planRevision), decision, comment, planRoadmap);
        if (!reviewed) throw new Error("Cette proposition n'est plus en attente. Rechargez la page.");
      };
      const done = async (): Promise<void> => {
        dsNotify(decision === "approve" ? "Plan validé." : decision === "reject" ? "Proposition rejetée." : "Retouches demandées.", "success");
        await refreshDecisionsAndReview(root, ctx, isAdmin);
      };
      if (decision === "approve") {
        button.disabled = true;
        void review().then(done).catch((error: unknown) => {
          dsNotify(describeError(error), "danger");
          button.disabled = false;
        });
        return;
      }
      const reject = decision === "reject";
      openConfirmDialog(root, button, {
        id: "plan-review-modal",
        title: reject ? "Rejeter la proposition" : "Demander des retouches",
        body: {
          effect: reject ? "La proposition sera écartée. Le motif sera conservé." : "La proposition sera renvoyée avec votre motif pour être retravaillée.",
          confirmLabel: reject ? "Confirmer le rejet" : "Envoyer la demande",
          reasonLabel: "Motif (obligatoire)",
        },
      }, async (reason) => {
        if (reason === "") throw new Error("Indiquez un motif.");
        await review(reason);
      }, done);
    });
  });
}

/**
 * Accept/refuse/supersede buttons appear both on Review Queue `decision_proposal`
 * items and on the Decisions list itself (DEC-0098) — one handler, bound in
 * both panels, that resolves the transition then refreshes both (a
 * transition always changes whether the Decision still belongs in the
 * queue, and always changes its status in the list).
 */
function bindDecisionTransitionButtons(
  root: HTMLElement,
  panel: HTMLElement,
  ctx: DecisionsContext,
  isAdmin: boolean,
): void {
  const buttons = panel.querySelectorAll<HTMLButtonElement>(
    "[data-decision-accept], [data-decision-refuse], [data-decision-supersede]",
  );
  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.dataset.decisionAccept ?? button.dataset.decisionRefuse ?? button.dataset.decisionSupersede ?? "";
      const isAccept = button.dataset.decisionAccept !== undefined;
      if (button.dataset.decisionSupersede !== undefined) {
        openReplacementDialog(root, ctx, isAdmin, id, button);
        return;
      }
      if (!isAccept) {
        openConfirmDialog(root, button, {
          id: "decision-refuse-modal",
          title: "Refuser la proposition",
          body: {
            effect: `La proposition sera écartée et passera au statut « Refusée » (terminal). ${foundationalLossNotice(cachedDecision(root, id))}`.trim(),
            confirmLabel: "Confirmer le refus",
            reasonLabel: "Motif du refus (facultatif)",
          },
        }, async (reason) => {
          await refuseDecision(ctx.client, id, reason);
        }, async () => {
          dsNotify("Décision refusée.", "success");
          await refreshDecisionsAndReview(root, ctx, isAdmin);
        });
        return;
      }
      const label = "Accepter";

      buttons.forEach((b) => (b.disabled = true));
      button.textContent = `${label}…`;

      void (async () => {
        try {
          await acceptDecision(ctx.client, id);
          dsNotify("Décision acceptée.", "success");
          await refreshDecisionsAndReview(root, ctx, isAdmin);
          releaseButtons(buttons, button, label);
        } catch (error) {
          dsNotify(describeError(error), "danger");
          button.textContent = label;
          buttons.forEach((b) => (b.disabled = false));
        }
      })();
    });
  });
}

/**
 * Écriture faite : si la liste n'a pas pu être repeinte, les boutons restent
 * à l'écran. Tous redeviennent utilisables sauf celui dont l'action est faite.
 */
function releaseButtons(buttons: NodeListOf<HTMLButtonElement>, used: HTMLButtonElement, label: string): void {
  used.textContent = label;
  buttons.forEach((button) => (button.disabled = button === used));
}

/** ------------------- MODALE CONFIRMATION (refus, retouche) ------------------- */

/**
 * Refus d'une décision proposée et retouche d'un travail IA : confirmation
 * explicite dans une modale accessible (ds, focus piégé, Échap = annuler) —
 * jamais de popup native. Le texte annonce l'effet réel de la transition.
 * Le refus propose un motif facultatif (`reason` de `refuse`, 500 signes) ;
 * la retouche d'un travail IA n'en a pas : `PATCH /ai-work` n'en prévoit pas.
 */
export interface ConfirmDialogBody {
  effect: string;
  confirmLabel: string;
  /** Présent : affiche un champ motif facultatif au libellé donné. */
  reasonLabel?: string;
  /** Texte de départ du champ, qui devient alors obligatoire. */
  reasonValue?: string;
}

/** Corps de la modale `id` : effet réel, erreur d'annonce, actions. */
export function confirmDialogBodyHtml(id: string, body: ConfirmDialogBody): string {
  return `<form data-confirm-form>` +
    `<p>${esc(body.effect)}</p>` +
    (body.reasonLabel === undefined
      ? ""
      : `<label class="ds-field-label" for="${esc(id)}-reason">${esc(body.reasonLabel)}</label>` +
        `<textarea class="ds-input" id="${esc(id)}-reason" name="reason" rows="3" maxlength="500" data-confirm-reason${body.reasonValue === undefined ? "" : " required"}>${esc(body.reasonValue)}</textarea>`) +
    `<p class="ds-field-error" data-confirm-error role="alert" hidden></p>` +
    `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>Annuler</button><button class="ds-btn ds-btn--primary" type="submit">${esc(body.confirmLabel)}</button></div></form>`;
}

/**
 * Envoie l'écriture d'une modale. Un échec d'écriture s'affiche dans la
 * modale ; une réussite la ferme, puis `onDone` annonce et recharge.
 * Si elle a été fermée pendant l'envoi, on ne touche ni à elle ni à une autre
 * ouverte depuis : l'échec passe alors par une notification.
 */
async function submitDialog(
  root: HTMLElement,
  dialogId: string,
  form: HTMLFormElement,
  write: () => Promise<unknown>,
  onDone: () => Promise<void>,
): Promise<void> {
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (submit === null || submit.disabled) return;
  const isOpen = (): boolean => form.isConnected && form.closest("[hidden]") === null;
  submit.disabled = true;
  try {
    await write();
  } catch (error) {
    submit.disabled = false;
    const notice = form.querySelector<HTMLElement>("[data-confirm-error]");
    if (!isOpen() || notice === null) {
      dsNotify(userError(error), "danger");
      return;
    }
    notice.hidden = false;
    notice.textContent = userError(error);
    focusDsErrorBox(notice);
    return;
  }
  if (isOpen()) closeDsDialog(root, dialogId);
  await onDone();
}

/** Ouvre la modale de confirmation : `write` une fois confirmée, puis `onDone`. */
function openConfirmDialog(
  root: HTMLElement,
  opener: HTMLElement,
  dialog: { id: string; title: string; body: ConfirmDialogBody },
  write: (reason: string) => Promise<void>,
  onDone: () => Promise<void>,
): void {
  const host = root.querySelector<HTMLElement>("#decision-modal-host");
  if (host === null) return;
  host.querySelector(`#${CSS.escape(dialog.id)}`)?.remove();
  host.insertAdjacentHTML("beforeend", dsModalHtml({
    id: dialog.id,
    title: dialog.title,
    body: confirmDialogBodyHtml(dialog.id, dialog.body),
  }));
  openDsDialog(root, dialog.id, opener);
  const form = host.querySelector<HTMLFormElement>(`#${CSS.escape(dialog.id)} [data-confirm-form]`);
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const reason = form.querySelector<HTMLTextAreaElement>("[data-confirm-reason]")?.value.trim() ?? "";
    void submitDialog(root, dialog.id, form, () => write(reason), onDone);
  });
}

function openReplacementDialog(root: HTMLElement, ctx: DecisionsContext, isAdmin: boolean, decisionId: string, opener: HTMLElement): void {
  const decisions = cachedDecisions(root);
  const loss = foundationalLossNotice(cachedDecision(root, decisionId));
  const candidates = decisions.filter((decision) => decision.id !== decisionId && decision.status === "accepted");
  const host = root.querySelector<HTMLElement>("#decision-modal-host");
  if (host === null) return;
  host.querySelector("#replace-decision-modal")?.remove();
  host.insertAdjacentHTML("beforeend", dsModalHtml({
    id: "replace-decision-modal",
    title: "Remplacer une décision acceptée",
    body: `<form id="replace-decision-form">` +
      `<p class="ds-list-sub">Choisissez la décision acceptée qui la remplace. Le lien entre les deux décisions sera enregistré dans l'historique.</p>` +
      (loss === "" ? "" : `<p>${esc(loss)}</p>`) +
      (candidates.length === 0 ? `<p>Aucune autre décision acceptée n'est disponible. Acceptez d'abord la décision de remplacement.</p>` :
        dsField("decision-replacement", "Décision de remplacement", `<select class="ds-select" id="FIELD" name="replacement" required><option value="">Choisir une décision…</option>${candidates.map((decision) => `<option value="${esc(decision.id)}">${esc(decision.readable_id)} · ${esc(decision.title)}</option>`).join("")}</select>`)) +
      `<p class="ds-field-error" data-confirm-error role="alert" hidden></p>` +
      `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>Annuler</button><button class="ds-btn ds-btn--primary" type="submit"${candidates.length === 0 ? " disabled" : ""}>Confirmer le remplacement</button></div></form>`,
  }));
  openDsDialog(root, "replace-decision-modal", opener);
  const form = host.querySelector<HTMLFormElement>("#replace-decision-form");
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const replacementId = String(new FormData(form).get("replacement") ?? "");
    if (!candidates.some((decision) => decision.id === replacementId)) return;
    void submitDialog(root, "replace-decision-modal", form, () => supersedeDecision(ctx.client, decisionId, replacementId), async () => {
      dsNotify("Décision remplacée ; lien de remplacement enregistré.", "success");
      await refreshDecisionsAndReview(root, ctx, isAdmin);
    });
  });
}

/**
 * Recharge après une écriture réussie : un échec ici n'est pas celui de l'action.
 * `focus` : élément à refocaliser si la liste repeinte portait le focus.
 */
async function refreshDecisionsAndReview(
  root: HTMLElement,
  ctx: DecisionsContext,
  isAdmin: boolean,
  focus?: string,
): Promise<void> {
  let reviewQueue: ReviewQueue;
  let decisions: Decision[];
  let foundational: FoundationalList;
  try {
    [reviewQueue, decisions, foundational] = await Promise.all([
      fetchReviewQueue(ctx.client, ctx.projectId),
      fetchDecisions(ctx.client),
      loadFoundational(ctx),
    ]);
  } catch {
    dsNotify("Action enregistrée, liste non actualisée : rechargez la page.", "warning", 12000);
    restoreFocus(root, focus);
    return;
  }
  const reviewPanel = root.querySelector<HTMLElement>("#review-panel");
  if (reviewPanel !== null) {
    renderReviewInbox(root, reviewPanel, ctx, isAdmin, reviewQueue, undefined, decisions);
  }
  // Le sous-titre suit la file ; l'en-tête reste en place (son bouton est déjà branché).
  const subtitle = root.querySelector<HTMLElement>(".ds-page-header p");
  if (subtitle !== null && ctx.projectId === undefined) subtitle.textContent = pendingDescription(buildReviewCards(reviewQueue).length);
  paintAllDecisions(root, ctx, decisions, foundational, isAdmin);
  restoreFocus(root, focus);
}

/** Focus perdu : `preferred` s'il est visible, sinon l'onglet actif. Ne le prend jamais à un autre élément. */
function restoreFocus(root: HTMLElement, preferred?: string): void {
  if (document.activeElement !== document.body) return;
  if (preferred !== undefined) root.querySelector<HTMLElement>(preferred)?.focus();
  if (document.activeElement !== document.body) return;
  root.querySelector<HTMLElement>('[data-ds-tabs="decisions-main"] [role="tab"][aria-selected="true"]')?.focus();
}

/** Peint l'historique (limité au projet ouvert) et l'onglet des fondatrices, qui montre aussi le studio. */
function paintAllDecisions(root: HTMLElement, ctx: DecisionsContext, decisions: Decision[], foundational: FoundationalList, isAdmin: boolean, error?: string): void {
  const history = root.querySelector<HTMLElement>("#decisions-panel");
  if (history !== null) {
    const scoped = ctx.projectId === undefined ? decisions : decisions.filter((decision) => decision.project_id === ctx.projectId);
    paintDecisions(root, history, ctx, scoped, isAdmin, error);
  }
  const panel = root.querySelector<HTMLElement>("#foundational-panel");
  if (panel === null) return;
  panel.innerHTML = foundationalPanelHtml(foundational.decisions, ctx.foundational ?? NO_FOUNDATIONAL_RIGHTS, ctx.projectId, foundational.error);
  bindFoundationalButtons(root, panel, ctx, isAdmin, foundational.decisions);
  panel.querySelector("[data-foundational-pick]")?.addEventListener("click", () => {
    const tab = root.querySelector<HTMLElement>("#decisions-main-tab-decisions");
    tab?.click();
    tab?.focus();
  });
}

/** Proposer, valider ou retirer une fondatrice : toujours confirmé en modale. */
function bindFoundationalButtons(root: HTMLElement, panel: HTMLElement, ctx: DecisionsContext, isAdmin: boolean, decisions: readonly Decision[]): void {
  panel.querySelectorAll<HTMLButtonElement>("[data-foundational]").forEach((button) => {
    button.addEventListener("click", () => {
      const action = button.dataset["foundational"] as FoundationalAction;
      const decision = decisions.find((item) => item.id === button.dataset["foundationalId"]);
      if (decision === undefined) return;
      const dialog = foundationalDialog(action, decision);
      openConfirmDialog(root, button, {
        id: "foundational-modal",
        title: dialog.title,
        body: {
          effect: dialog.effect,
          confirmLabel: dialog.confirmLabel,
          ...(dialog.summary === undefined ? {} : { reasonLabel: "Résumé rappelé aux agents (500 caractères au plus)", reasonValue: dialog.summary }),
        },
      }, async (summary) => {
        if (dialog.summary !== undefined && summary === "") throw new Error("Écrivez un résumé.");
        await changeFoundational(ctx.client, action, decision.id, summary);
      }, async () => {
        dsNotify(dialog.done, "success");
        await refreshDecisionsAndReview(root, ctx, isAdmin, `#${panel.id} [data-foundational-id="${CSS.escape(decision.id)}"]`);
      });
    });
  });
}

/** Filtre et page courants de l'historique : survivent aux re-rendus. */
const decisionViews = new WeakMap<HTMLElement, DecisionsView>();
const decisionCache = new WeakMap<HTMLElement, { decisions: Decision[]; error?: string }>();

/** Décisions affichées dans l'historique, sans nouvel appel API. */
function cachedDecisions(root: HTMLElement): Decision[] {
  const history = root.querySelector<HTMLElement>("#decisions-panel");
  return history === null ? [] : decisionCache.get(history)?.decisions ?? [];
}

function cachedDecision(root: HTMLElement, id: string): Decision | undefined {
  return cachedDecisions(root).find((decision) => decision.id === id);
}

/** Peint l'historique et recâble ses actions, filtres et pagination. */
function paintDecisions(
  root: HTMLElement,
  panel: HTMLElement,
  ctx: DecisionsContext,
  decisions: Decision[],
  isAdmin: boolean,
  error?: string,
): void {
  const view = decisionViews.get(panel) ?? { filter: "all" as DecisionFilter, page: 1 };
  decisionViews.set(panel, view);
  decisionCache.set(panel, { decisions, error });
  panel.innerHTML = decisionsHtml(decisions, ctx.authed, isAdmin, ctx.projectId, error, view, ctx.foundational);
  bindDecisionTransitionButtons(root, panel, ctx, isAdmin);
  bindFoundationalButtons(root, panel, ctx, isAdmin, decisions);

  const createBtn = panel.querySelector<HTMLButtonElement>("#create-decision-btn");
  createBtn?.addEventListener("click", () => {
    openDsDialog(root, "create-decision-modal", createBtn);
  });

  const repaint = (focus: string): void => {
    const cached = decisionCache.get(panel);
    if (cached === undefined) return;
    paintDecisions(root, panel, ctx, cached.decisions, isAdmin, cached.error);
    panel.querySelector<HTMLElement>(focus)?.focus();
  };
  panel.querySelectorAll<HTMLButtonElement>("[data-decisions-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      view.filter = (button.dataset["decisionsFilter"] as DecisionFilter | undefined) ?? "all";
      view.page = 1;
      repaint(`[data-decisions-filter="${CSS.escape(view.filter)}"]`);
    });
  });
  panel.querySelectorAll<HTMLButtonElement>("[data-decisions-page]").forEach((button) => {
    button.addEventListener("click", () => {
      view.page = Number(button.dataset["decisionsPage"]) || 1;
      repaint(`[data-decisions-page="${CSS.escape(String(view.page))}"]`);
    });
  });
}

/** Recherche côté client : filtre les options d'un sélecteur par libellé. */
function wireDecisionSelectSearch(form: HTMLFormElement, searchId: string, selectName: string): void {
  const search = form.querySelector<HTMLInputElement>(`#${CSS.escape(searchId)}`);
  const select = form.querySelector<HTMLSelectElement>(`select[name="${selectName}"]`);
  if (search === null || select === null) return;
  search.addEventListener("input", () => {
    const query = search.value;
    select.querySelectorAll("option").forEach((option) => {
      if (option.value === "") {
        option.hidden = false;
        return;
      }
      option.hidden = !filterOptionVisible(option.textContent ?? "", query);
    });
  });
}

/** (Re)pose la modale de création, vierge et avec une clé d'idempotence neuve, puis la branche. */
function mountDecisionForm(root: HTMLElement, ctx: DecisionsContext, lists: DecisionFormLists, isAdmin: boolean): void {
  const host = root.querySelector<HTMLElement>("#decision-modal-host");
  if (host === null) return;
  const proposerId = decodeJwtSubject(getToken()) ?? "";
  host.querySelector("#create-decision-modal")?.remove();
  host.insertAdjacentHTML("beforeend", dsModalHtml({
    id: "create-decision-modal",
    title: "Nouvelle décision",
    body: createDecisionFormHtml(ctx.authed, ctx.projectId, proposerId, lists),
  }));
  const form = host.querySelector<HTMLFormElement>("[data-create-decision]");
  // Session sans compte : la modale explique pourquoi, sans formulaire.
  if (form === null) return;
  wireDecisionSelectSearch(form, "decision-project-search", "project_id");
  wireDecisionSelectSearch(form, "decision-task-search", "task_id");
  // La liste des tâches suit le projet choisi (aucun filtre en global).
  const projectSelect = form.querySelector<HTMLSelectElement>('select[name="project_id"]');
  const taskSelect = form.querySelector<HTMLSelectElement>('select[name="task_id"]');
  const applyTaskScope = (): void => {
    if (taskSelect === null) return;
    const scope = ctx.projectId ?? projectSelect?.value ?? "";
    taskSelect.querySelectorAll("option").forEach((option) => {
      if (option.value === "") {
        option.hidden = false;
        return;
      }
      option.hidden = scope !== "" && option.getAttribute("data-project") !== scope;
    });
    const selected = taskSelect.selectedOptions[0];
    if (selected !== undefined && selected.hidden) taskSelect.value = "";
  };
  projectSelect?.addEventListener("change", applyTaskScope);
  applyTaskScope();
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const project = ctx.projectId ?? String(data.get("project_id") ?? "").trim();
    const taskId = String(data.get("task_id") ?? "").trim();
    void submitDialog(root, "create-decision-modal", form, async () => {
      try {
        await createDecision(ctx.client, {
          project_id: project === "" ? null : project,
          task_id: taskId === "" ? null : taskId,
          title: String(data.get("title") ?? "").trim(),
          body: String(data.get("body") ?? "").trim(),
          proposed_by_type: "user",
          proposed_by_id: proposerId,
        }, String(data.get("idempotency_key") ?? ""));
      } catch (error) {
        // Nouvelle tentative indépendante après un échec définitif : clé neuve,
        // jamais réutilisée pour un corps potentiellement modifié.
        const keyInput = form.querySelector<HTMLInputElement>('input[name="idempotency_key"]');
        if (keyInput !== null) keyInput.value = generateIdempotencyKey();
        throw error;
      }
    }, async () => {
      dsNotify("Décision créée.", "success");
      mountDecisionForm(root, ctx, lists, isAdmin);
      await refreshDecisionsAndReview(root, ctx, isAdmin, "#create-decision-btn");
    });
  });
}
