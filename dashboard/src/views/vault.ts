/**
 * P14 — Vault : connaissances transverse (studio) et par projet.
 *
 * - Liste : navigation par portée (Studio / projet courant via le sélecteur,
 *   prérempli du projet sélectionné), recherche serveur (`GET /vault/search`
 *   dès qu'une requête est saisie, sinon `GET /vault/tree` paginé),
 *   filtres par type et statut (requêtes serveur, jamais inventés).
 * - Détail : corps Markdown rendu de façon sûre (`renderNoteMarkdown`,
 *   même rendu que les notes de version — échappement puis titres/listes/
 *   gras), liens vers les notes liées, ancres.
 * - Validation : `proposed → validated` (accepter), `proposed → archived`
 *   (refuser), boutons visibles seulement si le rôle le permet (portée
 *   studio : admin ; portée projet : rôle d'écriture, `readonly` exclu —
 *   le serveur revérifie l'appartenance projet), envoi avec
 *   `expected_version`, `409` → message humain + rechargement serveur.
 * - Historique : liste des versions immuables + affichage d'une version.
 *
 * Libellés FR en surface ; slugs, types, statuts et JSON restent anglais.
 */
import { loadUiMode } from "../uiMode";
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { canWriteStudio, fetchIdentity, isStudioManager } from "../identityApi";
import { renderNoteMarkdown } from "../releaseNotes";
import { closeDsDialog, dsBadge, dsEmptyState, dsNotify, dsPageHeader, dsSkeleton, openDsDialog } from "../ds/ds";
import { uiState } from "../store";
import { describeError, esc, fmtTime } from "../ui";
import { formatRelative } from "../format";
import {
  getVaultNote,
  listVaultTree,
  listVaultVersions,
  searchVault,
  updateVaultNote,
  type VaultNote,
  type VaultNoteStatus,
  type VaultNoteSummary,
  type VaultNoteType,
  type VaultNoteVersion,
} from "../vaultApi";
import type { components } from "../openapi-schema";
import { sfx } from "../format";
import { FALLBACK_LABEL, UI_LABEL } from "../language";
import { getTask } from "../tasksApi";

type Project = components["schemas"]["Project"];
type VaultNoteLinkKind = NonNullable<VaultNote["links"]>[number]["kind"];
type AuthRole = components["schemas"]["AuthIdentity"]["role"];

export interface VaultContext {
  client: StudioClient;
  authed: boolean;
}

export type VaultScopeFilter = "studio" | "project";

export type VaultSort = "relevance" | "title_asc" | "title_desc" | "recent" | "oldest";

export const VAULT_SORT_LABEL: Record<VaultSort, string> = {
  relevance: "Ordre du serveur",
  title_asc: "Titre A → Z",
  title_desc: "Titre Z → A",
  recent: "Modification récente",
  oldest: "Modification ancienne",
};

export interface VaultListState {
  scope: VaultScopeFilter;
  projectId: string | null;
  query: string;
  noteType: VaultNoteType | "all";
  status: VaultNoteStatus | "all";
  sort?: VaultSort;
}

export const VAULT_TYPE_LABEL: Record<VaultNoteType, string> = {
  decision: "Décision",
  rule: "Règle",
  convention: "Convention",
  procedure: "Procédure",
  reference: "Référence",
  lesson: "Leçon",
  note: "Note",
};

export const VAULT_STATUS_LABEL: Record<VaultNoteStatus, string> = {
  draft: UI_LABEL.draft,
  proposed: "Proposée",
  validated: "Validée",
  superseded: "Remplacée",
  archived: "Archivée",
};

const VAULT_STATUS_TONE: Record<VaultNoteStatus, "neutral" | "info" | "success" | "warning"> = {
  draft: "neutral",
  proposed: "info",
  validated: "success",
  superseded: "warning",
  archived: "neutral",
};

/** Nature d'un lien : slug anglais côté API, libellé français en surface. */
export const VAULT_LINK_LABEL: Record<VaultNoteLinkKind, string> = {
  links_to: "Renvoie vers",
  relates_to: "Se rapporte à",
  derived_from: "Dérivée de",
  supersedes: "Remplace",
};

export const VAULT_TREE_LIMIT = 50;

/** Accroche de la page : la liste montre tous les statuts, pas seulement des notes validées. */
export const VAULT_SUBTITLE = "Ce que l'équipe a décidé et appris, pour le studio et pour chaque projet.";

/**
 * Boutons Accepter/Refuser visibles seulement si le rôle le permet :
 * portée studio → owner/admin du studio ; portée projet → rôle d'écriture
 * (`readonly` et `viewer` exclus, le serveur revérifie l'appartenance au projet). Seule une note
 * `proposed` se tranche ici.
 */
export function canDecideVaultNote(
  scope: VaultNote["scope"],
  status: VaultNote["status"],
  role: AuthRole | null,
): boolean {
  if (status !== "proposed" || role === null || !canWriteStudio({ role })) return false;
  return scope !== "studio" || isStudioManager();
}

export function vaultScopeLabel(scope: VaultNote["scope"]): string {
  return scope === "studio" ? "Studio" : UI_LABEL.project;
}

function noteHref(noteId: string): string {
  return `#/connaissances/notes/${encodeURIComponent(noteId)}`;
}

function statusBadge(status: VaultNoteStatus): string {
  return dsBadge(VAULT_STATUS_LABEL[status] ?? String(status), VAULT_STATUS_TONE[status] ?? "neutral");
}

function typeBadge(noteType: VaultNoteType): string {
  return dsBadge(VAULT_TYPE_LABEL[noteType] ?? String(noteType), "neutral");
}

export function sortVaultNotes(notes: VaultNoteSummary[], sort: VaultSort = "relevance"): VaultNoteSummary[] {
  const copy = [...notes];
  const titleOf = (note: VaultNoteSummary): string => (note.title.trim() === "" ? note.slug : note.title);
  const timeOf = (note: VaultNoteSummary): number => {
    const value = Date.parse(note.updated_at || note.created_at);
    return Number.isNaN(value) ? 0 : value;
  };
  switch (sort) {
    case "title_asc":
      return copy.sort((a, b) => titleOf(a).localeCompare(titleOf(b), "fr", { sensitivity: "base", numeric: true }));
    case "title_desc":
      return copy.sort((a, b) => titleOf(b).localeCompare(titleOf(a), "fr", { sensitivity: "base", numeric: true }));
    case "recent":
      return copy.sort((a, b) => timeOf(b) - timeOf(a));
    case "oldest":
      return copy.sort((a, b) => timeOf(a) - timeOf(b));
    default:
      return copy;
  }
}

export function vaultExcerpt(summary: string, max = 220): string {
  const text = summary.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function vaultZoneLabel(note: VaultNoteSummary, projectNames?: ReadonlyMap<string, string>): string {
  if (note.scope === "studio") return "Studio";
  const project = note.project_id === null || note.project_id === undefined ? undefined : projectNames?.get(note.project_id);
  return project === undefined ? "Projet" : `Projet · ${project}`;
}

export function vaultItemHtml(
  note: VaultNoteSummary,
  projectNames?: ReadonlyMap<string, string>,
  expert = loadUiMode() === "expert",
): string {
  const title = note.title.trim() === "" ? note.slug : note.title;
  const excerpt = vaultExcerpt(note.summary);
  const tech = `<span>Slug <code class="mono">${esc(note.slug)}</code></span>` +
    (note.readable_id !== null && note.readable_id !== undefined
      ? `<span>Identifiant lisible <code class="mono">${esc(note.readable_id)}</code></span>`
      : "") +
    `<span>Version v${note.version}</span>`;
  return `<li class="ds-list-item vault-item" data-id="${esc(note.id)}">` +
    `<span class="grow vault-item-main">` +
    `<span class="ds-list-title"><a href="${esc(noteHref(note.id))}">${esc(title)}</a></span>` +
    (excerpt === "" ? "" : `<p class="vault-item-excerpt">${esc(excerpt)}</p>`) +
    `<span class="vault-item-meta"><span class="vault-item-type">${typeBadge(note.note_type)}</span> <span class="vault-zone" data-scope="${esc(note.scope)}">${esc(vaultZoneLabel(note, projectNames))}</span>` +
    ` · <span class="vault-item-date" title="${esc(fmtTime(note.updated_at))}">${esc(formatRelative(note.updated_at, Date.now()) ?? fmtTime(note.updated_at))}</span></span>` +
    // Fiche 45 : slug et version passent en Expert.
    (expert
      ? `<details class="vault-tech vault-tech--inline"><summary>Détails techniques</summary><p class="vault-item-tech">${tech}</p></details>`
      : "") +
    `</span>` +
    `<span class="vault-badges">${statusBadge(note.status)}</span></li>`;
}

export function vaultListHtml(
  notes: VaultNoteSummary[],
  opts: {
    searching: boolean;
    truncated?: boolean;
    total?: number;
    sort?: VaultSort;
    projectNames?: ReadonlyMap<string, string>;
    /** D'autres pages restent à charger (arbre : curseur, recherche : limite). */
    hasMore?: boolean;
    /** Filtre de type actif hors recherche : l'API d'arbre ne filtre pas par type. */
    typeFiltered?: boolean;
    /** Portée « Pour tout le studio » active : un vide s'explique par la portée. */
    studioScope?: boolean;
  },
): string {
  if (notes.length === 0) {
    return dsEmptyState(
      opts.searching ? "Aucun résultat" : "Aucune note",
      opts.searching
        ? "Aucune note ne correspond à cette recherche et à ces filtres."
        : opts.studioScope === true
          ? "Aucune note n'est rattachée à tout le studio. Les notes d'un projet se lisent en choisissant « Un projet »."
          : "Aucune note dans cette portée pour le moment.",
    );
  }
  const shown = `${notes.length} note${sfx(notes.length)} affichée${sfx(notes.length)}`;
  // Jamais de troncature silencieuse : même sans total serveur, un `truncated`
  // explicite reste annoncé (l'arbre ne donne ni total ni filtre par type).
  const truncatedMsg = opts.truncated === true ? " — liste tronquée, affinez la recherche ou affichez la suite" : "";
  const hint = opts.searching && opts.total !== undefined
    ? `<p class="ds-list-sub" role="status">${shown} sur ${opts.total}${truncatedMsg} — recherche serveur</p>`
    : `<p class="ds-list-sub" role="status">${shown}${truncatedMsg}${opts.hasMore === true ? " — suite disponible" : " — fin de la liste"}.</p>`;
  const typeHint = !opts.searching && opts.typeFiltered === true
    ? `<p class="ds-list-sub" role="status">Filtre de type appliqué aux notes chargées (l'arbre ne filtre pas par type) : affichez la suite pour en charger plus.</p>`
    : "";
  const sorted = sortVaultNotes(notes, opts.sort);
  const list = `<ul class="ds-list ds-list--card vault-list" role="list">${sorted.map((note) => vaultItemHtml(note, opts.projectNames)).join("")}</ul>`;
  const more = opts.hasMore === true
    ? `<div class="vault-more"><button class="ds-btn" type="button" id="vault-more">Afficher la suite</button></div>`
    : "";
  return `${typeHint}${list}${hint}${more}`;
}

function vaultToolbarHtml(
  state: VaultListState,
  projects: Project[],
): string {
  const scopeStudio = state.scope === "studio";
  const projectName = projects.find((project) => project.id === state.projectId)?.name;
  const segment = (value: "studio" | "project", label: string): string =>
    `<label class="ds-seg-item"><input type="radio" name="vault-scope" data-vault-scope="${value}"${state.scope === value ? " checked" : ""} /><span>${esc(label)}</span></label>`;
  const projectOptions = projects
    .map((project) => `<option value="${esc(project.id)}"${state.projectId === project.id ? " selected" : ""}>${esc(project.name)}</option>`)
    .join("");
  const typeChips = (["all", ...Object.keys(VAULT_TYPE_LABEL)] as VaultListState["noteType"][])
    .map(
      (type) =>
        `<button class="ds-btn ds-btn--sm" type="button" data-vault-type="${esc(type)}" aria-pressed="${state.noteType === type}">${esc(type === "all" ? "Toutes" : VAULT_TYPE_LABEL[type])}</button>`,
    )
    .join("");
  const statusOptions = [`<option value="all"${state.status === "all" ? " selected" : ""}>Tous les statuts</option>`]
    .concat(
      (Object.keys(VAULT_STATUS_LABEL) as VaultNoteStatus[]).map(
        (status) => `<option value="${esc(status)}"${state.status === status ? " selected" : ""}>${esc(VAULT_STATUS_LABEL[status])}</option>`,
      ),
    )
    .join("");
  const sort = state.sort ?? "relevance";
  const sortOptions = (Object.keys(VAULT_SORT_LABEL) as VaultSort[])
    .map((key) => `<option value="${esc(key)}"${sort === key ? " selected" : ""}>${esc(VAULT_SORT_LABEL[key])}</option>`)
    .join("");
  return `<div class="vault-toolbar" role="search" aria-label="Filtrer les notes">` +
    `<div class="ds-search"><span class="ds-search-icon" aria-hidden="true">⌕</span>` +
    `<label class="ds-sr-only" for="vault-query">Rechercher dans les notes</label>` +
    `<input class="ds-input" type="search" id="vault-query" value="${esc(state.query)}" placeholder="Rechercher…" autocomplete="off" /></div>` +
    `<fieldset class="ds-seg"><legend class="ds-sr-only">Portée</legend>` +
    segment("studio", "Pour tout le studio") +
    segment("project", scopeStudio ? "Un projet" : projectName ?? "Ce projet") +
    `</fieldset>` +
    (scopeStudio
      ? ""
      : `<label class="vault-filter"><span>Projet</span><select class="ds-select" id="vault-project">${projectOptions === "" ? `<option value="">Aucun projet accessible</option>` : projectOptions}</select></label>`) +
    `<div class="vault-types" role="group" aria-label="Type">${typeChips}</div>` +
    `<label class="vault-filter"><span>Statut</span><select class="ds-select" id="vault-status">${statusOptions}</select></label>` +
    `<label class="vault-filter"><span>Tri</span><select class="ds-select" id="vault-sort">${sortOptions}</select></label>` +
    `<button class="ds-btn ds-btn--sm" type="button" id="vault-reset">Réinitialiser</button>` +
    `</div>`;
}

/** Onglets Notes / Carte / Savoir-faire : trois routes, une seule rubrique Connaissances. */
export function vaultModeNavHtml(mode: "list" | "atlas" | "library"): string {
  const link = (href: string, label: string, current: boolean): string =>
    `<a class="ds-tab" href="${href}"${current ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<nav class="vault-modes ds-tabs" aria-label="Connaissances">` +
    link("#/connaissances/notes", "Notes", mode === "list") +
    link("#/connaissances/carte", "Carte", mode === "atlas") +
    link("#/connaissances/savoir-faire", "Savoir-faire", mode === "library") +
    `</nav>`;
}

export function vaultPageHtml(
  state: VaultListState,
  projects: Project[],
  notes: VaultNoteSummary[],
  opts: {
    searching: boolean;
    truncated?: boolean;
    total?: number;
    error?: string;
    projectNames?: ReadonlyMap<string, string>;
    hasMore?: boolean;
  },
): string {
  const header = vaultModeNavHtml("list") + dsPageHeader(UI_LABEL.vault, VAULT_SUBTITLE);
  if (opts.error !== undefined) {
    return `${header}<div class="ds-notice ds-notice--danger" role="alert"><strong>Notes indisponibles.</strong>${esc(opts.error)}</div>`;
  }
  return `${header}${vaultToolbarHtml(state, projects)}<div class="vault-split"><div>` +
    vaultListHtml(notes, {
      searching: opts.searching,
      truncated: opts.truncated,
      total: opts.total,
      sort: state.sort,
      projectNames: opts.projectNames,
      hasMore: opts.hasMore,
      typeFiltered: !opts.searching && state.noteType !== "all",
      studioScope: state.scope === "studio",
    }) +
    `</div><aside class="vault-preview" aria-label="Aperçu de la note" hidden></aside></div>`;
}

/** Ancre brute `task:<uuid>` / `path:<chemin>` : préfixe retiré, jamais affiché tel quel. */
export type VaultAnchor = { kind: "task"; taskId: string } | { kind: "path"; path: string };

export function parseVaultAnchor(raw: string): VaultAnchor | null {
  const value = raw.trim();
  if (value === "") return null;
  if (value.startsWith("task:")) {
    const taskId = value.slice("task:".length).trim();
    return taskId === "" ? null : { kind: "task", taskId };
  }
  if (value.startsWith("path:")) {
    const path = value.slice("path:".length).trim();
    return path === "" ? null : { kind: "path", path };
  }
  return { kind: "path", path: value };
}

function vaultLinksHtml(note: VaultNote, titles: ReadonlyMap<string, string> = new Map()): string {
  const links = note.links ?? [];
  if (links.length === 0) return `<p class="ds-list-sub">Aucun lien déclaré.</p>`;
  const items = links
    .map((link) => {
      const title = titles.get(link.target_note_id) ?? "Note liée";
      return `<li><a href="${esc(noteHref(link.target_note_id))}">${esc(title)}</a> ` +
        `<span class="ds-list-sub">${esc(VAULT_LINK_LABEL[link.kind] ?? link.kind)}</span></li>`;
    })
    .join("");
  return `<ul class="ds-list">${items}</ul>`;
}

function vaultAnchorsHtml(note: VaultNote, taskNames: ReadonlyMap<string, string> = new Map()): string {
  const anchors = note.anchors ?? [];
  const parsed = anchors
    .map((anchor) => parseVaultAnchor(anchor))
    .filter((anchor): anchor is VaultAnchor => anchor !== null);
  if (parsed.length === 0) return `<p class="ds-list-sub">Aucune ancre.</p>`;
  return `<ul class="vault-anchors">${parsed.map((anchor) => {
    if (anchor.kind === "task") {
      const name = taskNames.get(anchor.taskId) ?? FALLBACK_LABEL.task;
      return `<li><a href="#/taches/${esc(anchor.taskId)}">${esc(name)}</a> ` +
        `<span class="ds-list-sub">Tâche liée</span></li>`;
    }
    return `<li><span>Fichier lié : <code class="mono">${esc(anchor.path)}</code></span></li>`;
  }).join("")}</ul>`;
}

/**
 * `message` est le texte d'erreur de la dernière écriture : il survit au
 * re-rendu (le 409 recharge la note et repeint, le message doit rester lisible).
 */
export function vaultDecisionActionsHtml(note: VaultNote, role: AuthRole | null, message?: string): string {
  if (!canDecideVaultNote(note.scope, note.status, role)) return "";
  return `<div class="vault-actions" role="group" aria-label="Trancher cette note">` +
    `<button class="ds-btn ds-btn--sm ds-btn--primary" type="button" data-vault-accept="${esc(note.id)}">Valider</button>` +
    `<button class="ds-btn ds-btn--sm" type="button" data-vault-reject="${esc(note.id)}">Refuser</button>` +
    `<div data-vault-msg class="ds-field-error" role="alert">${message === undefined ? "" : esc(message)}</div></div>`;
}

export type VaultDecideKind = "accept" | "reject";

/**
 * Dialogues de confirmation (jamais de popup native) : Valider confirme,
 * Refuser annonce l'archivage avant de le faire et propose un motif
 * facultatif (envoyé en `change_summary`, champ existant de l'API).
 */
export function vaultDecideDialogHtml(note: VaultNote): string {
  const acceptId = "vault-accept-dialog";
  const rejectId = "vault-reject-dialog";
  return `<div class="ds-overlay" id="${acceptId}" hidden>` +
    `<div class="ds-modal" role="dialog" aria-modal="true" aria-labelledby="${acceptId}-title">` +
    `<h2 id="${acceptId}-title">Valider cette note ?</h2>` +
    `<div><p>Elle sera marquée « Validée » et restera lisible dans la liste.</p></div>` +
    `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>${esc(UI_LABEL.cancel)}</button>` +
    `<button class="ds-btn ds-btn--primary" type="button" data-vault-confirm="accept" data-vault-note="${esc(note.id)}">Valider</button></div>` +
    `</div></div>` +
    `<div class="ds-overlay" id="${rejectId}" hidden>` +
    `<div class="ds-modal" role="dialog" aria-modal="true" aria-labelledby="${rejectId}-title">` +
    `<h2 id="${rejectId}-title">Refuser cette note ?</h2>` +
    `<div><p>Refuser archive la note : elle reste consultable dans les notes archivées.</p>` +
    `<label class="vault-motif" for="vault-reject-motif"><span>Motif (facultatif)</span>` +
    `<textarea class="ds-input" id="vault-reject-motif" rows="2" maxlength="500" autocomplete="off"></textarea></label></div>` +
    `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>${esc(UI_LABEL.cancel)}</button>` +
    `<button class="ds-btn ds-btn--danger" type="button" data-vault-confirm="reject" data-vault-note="${esc(note.id)}">Refuser et archiver</button></div>` +
    `</div></div>`;
}

/** @see vaultDecideDialogHtml : les dialogues annoncent l'archivage avant Refuser. */
export function vaultDetailHtml(
  note: VaultNote,
  role: AuthRole | null,
  opts: { versionsError?: string; message?: string; preview?: boolean } = {},
): string {
  const title = note.title.trim() === "" ? note.slug : note.title;
  const readable = note.readable_id !== null && note.readable_id !== undefined
    ? ` · <code class="mono">${esc(note.readable_id)}</code>`
    : "";
  // Aperçu (à côté de la liste ou de la carte) : pas de h1 ni de retour, le titre ouvre la page.
  const head = opts.preview === true
    ? `<h2><a href="${esc(noteHref(note.id))}">${esc(title)}</a></h2>` + (note.summary === "" ? "" : `<p>${esc(note.summary)}</p>`)
    : `<p><a href="#/connaissances/notes">← Retour aux notes</a></p>` +
      `<p class="ds-hero-eyebrow">Notes / ${esc(vaultScopeLabel(note.scope))}</p>` +
      dsPageHeader(title, note.summary === "" ? "" : note.summary);
  return head +
    `<p class="vault-badges">${typeBadge(note.note_type)}${statusBadge(note.status)}` +
    (loadUiMode() === "expert" ? `<span class="ds-list-sub"><code class="mono">${esc(note.slug)}</code>${readable} · v${note.version}</span>` : "") + `</p>` +
    vaultDecisionActionsHtml(note, role, opts.message) +
    vaultDecideDialogHtml(note) +
    `<section class="ds-panel" aria-label=UI_LABEL.content><header><h2>Contenu</h2></header><div class="body vault-prose">${renderNoteMarkdown(note.body)}</div></section>` +
    `<section class="ds-panel" aria-label="Liens"><header><h2>Liées à</h2></header><div class="body" data-vault-links>${vaultLinksHtml(note)}</div></section>` +
    `<section class="ds-panel" aria-label="Ancres"><header><h2>Liées à (tâches, fichiers)</h2></header><div class="body" data-vault-anchors>${vaultAnchorsHtml(note)}</div></section>` +
    `<section class="ds-panel" aria-label="Historique des versions"><header><h2>Historique des versions</h2></header><div class="body"><div data-vault-versions>` +
    (opts.versionsError !== undefined
      ? `<div class="ds-notice ds-notice--danger" role="alert"><strong>Historique indisponible.</strong>${esc(opts.versionsError)}</div>`
      : dsSkeleton(2)) +
    `</div></div></section>` +
    `<details class="vault-tech"><summary>Informations techniques</summary><dl class="vault-tech-list">` +
    `<div><dt>Identifiant</dt><dd><code class="mono">${esc(note.id)}</code></dd></div>` +
    `<div><dt>Portée</dt><dd>${esc(note.scope)}</dd></div>` +
    (note.project_id !== null && note.project_id !== undefined ? `<div><dt>Projet</dt><dd><code class="mono">${esc(note.project_id)}</code></dd></div>` : "") +
    `<div><dt>Version</dt><dd>v${note.version}</dd></div>` +
    `<div><dt>Mots-clés</dt><dd>${(note.tags ?? []).length === 0 ? "—" : esc((note.tags ?? []).join(", "))}</dd></div>` +
    `</dl></details>`;
}

/**
 * Historique : une ligne par version, du plus récent au plus ancien, corps
 * déplié seulement pour la version choisie (jamais tous les corps d'un coup).
 */
export function vaultVersionsHtml(versions: VaultNoteVersion[], selected: number | null): string {
  if (versions.length === 0) return dsEmptyState("Aucune version", "Aucune version enregistrée pour cette note.");
  const sorted = [...versions].sort((a, b) => b.version - a.version);
  const blocks = sorted
    .map((version) => {
      const open = selected !== null && version.version === selected;
      const headline = `v${version.version} · ${version.title} · ${VAULT_STATUS_LABEL[version.status] ?? version.status}${version.change_summary ? ` — ${version.change_summary}` : ""}`;
      return `<div class="vault-version" data-version="${version.version}">` +
        `<div class="vault-version-head">` +
        `<button class="vault-version-toggle" type="button" data-vault-show-version="${version.version}" aria-expanded="${open ? "true" : "false"}" aria-controls="vault-version-${version.version}">` +
        `${open ? "Masquer" : "Afficher"} v${version.version}</button>` +
        `<span class="vault-version-label">${esc(headline)}</span>` +
        `<span class="ds-list-sub">${fmtTime(version.created_at)}</span>` +
        `</div>` +
        `<div class="vault-version-body" id="vault-version-${version.version}"${open ? "" : " hidden"}>` +
        (open ? `<div class="vault-prose">${renderNoteMarkdown(version.body)}</div>` : "") +
        `</div></div>`;
    })
    .join("");
  return `<div class="vault-versions">${blocks}</div>`;
}

async function fetchProjects(client: StudioClient): Promise<Project[]> {
  const result = await client.GET("/api/v1/projects");
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export async function renderVault(root: HTMLElement, ctx: VaultContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = dsPageHeader(UI_LABEL.vault, VAULT_SUBTITLE) +
      dsEmptyState(UI_LABEL.signIn, "Connectez-vous pour charger les notes.");
    return;
  }
  root.innerHTML = dsPageHeader(UI_LABEL.vault, VAULT_SUBTITLE) + dsSkeleton(4);
  let projects: Project[] = [];
  try {
    projects = await fetchProjects(ctx.client);
  } catch {
    projects = [];
  }
  const selected = uiState.selectedProjectId;
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const state: VaultListState = {
    scope: selected !== null ? "project" : "studio",
    projectId: selected ?? projects[0]?.id ?? null,
    query: "",
    noteType: "all",
    status: "all",
    sort: "relevance",
  };

  let lastNotes: VaultNoteSummary[] | null = null;
  let lastSearching = false;
  let lastTruncated: boolean | undefined;
  let lastTotal: number | undefined;
  let lastHasMore = false;
  /** Pagination arbre : l'API ne donne ni filtre par type ni total — on suit le curseur. */
  let treeCursor: string | null = null;
  /** Pagination recherche : `total` connu, on élargit la limite. */
  let searchLimit = VAULT_TREE_LIMIT;

  const uniqAppend = (base: VaultNoteSummary[], extra: VaultNoteSummary[]): VaultNoteSummary[] => {
    const seen = new Set(base.map((note) => note.id));
    const out = [...base];
    for (const note of extra) {
      if (!seen.has(note.id)) {
        seen.add(note.id);
        out.push(note);
      }
    }
    return out;
  };

  const paint = async (opts: { more?: boolean } = {}): Promise<void> => {
    const searching = state.query.trim() !== "";
    try {
      if (searching) {
        if (opts.more !== true) searchLimit = VAULT_TREE_LIMIT;
        const result = await searchVault(ctx.client, {
          q: state.query.trim(),
          scope: state.scope,
          ...(state.scope === "project" && state.projectId !== null ? { projectId: state.projectId } : {}),
          ...(state.noteType !== "all" ? { noteTypes: [state.noteType] } : {}),
          ...(state.status !== "all" ? { statuses: [state.status] } : {}),
          limit: searchLimit,
        });
        const notes = result.items.map((hit) => hit.note);
        lastNotes = notes;
        lastSearching = true;
        lastTruncated = result.truncated;
        lastTotal = result.total;
        // `hasMore` seulement si le total annonce plus que l'affiché : jamais de total inventé.
        lastHasMore = result.truncated === true && notes.length < result.total;
        root.innerHTML = vaultPageHtml(state, projects, notes, {
          searching: true,
          truncated: result.truncated,
          total: result.total,
          hasMore: lastHasMore,
          projectNames,
        });
      } else {
        if (opts.more !== true) {
          lastNotes = [];
          treeCursor = null;
        }
        const page = await listVaultTree(ctx.client, {
          scope: state.scope,
          ...(state.scope === "project" && state.projectId !== null ? { projectId: state.projectId } : {}),
          ...(state.status !== "all"
            ? { status: state.status, ...(state.status === "archived" ? { includeArchived: true } : {}) }
            : {}),
          limit: VAULT_TREE_LIMIT,
          ...(opts.more === true && treeCursor !== null ? { cursor: treeCursor } : {}),
        });
        treeCursor = page.next_cursor ?? null;
        lastHasMore = treeCursor !== null;
        // Écart API : `GET /vault/tree` ne filtre pas par type — filtre client sur les notes chargées.
        const loaded = opts.more === true && lastNotes !== null ? uniqAppend(lastNotes, page.items) : page.items;
        const visible = state.noteType === "all"
          ? loaded
          : loaded.filter((note) => note.note_type === state.noteType);
        lastNotes = visible;
        lastSearching = false;
        lastTruncated = undefined;
        lastTotal = undefined;
        root.innerHTML = vaultPageHtml(state, projects, visible, {
          searching: false,
          hasMore: lastHasMore,
          projectNames,
        });
      }
    } catch (error) {
      lastNotes = null;
      lastHasMore = false;
      root.innerHTML = vaultPageHtml(state, projects, [], { searching, error: describeError(error) });
    }
    bind();
  };

  let debounce: ReturnType<typeof setTimeout> | null = null;
  const bind = (): void => {
    root.querySelectorAll<HTMLInputElement>("[data-vault-scope]").forEach((button) => {
      button.addEventListener("change", () => {
        const scope = button.dataset["vaultScope"];
        if (scope !== "studio" && scope !== "project") return;
        state.scope = scope;
        if (scope === "project" && state.projectId === null) {
          state.projectId = projects[0]?.id ?? null;
        }
        void paint().then(() => root.querySelector<HTMLInputElement>(`[data-vault-scope="${scope}"]`)?.focus());
      });
    });
    // Le titre ouvre l'aperçu : à côté de la liste dès 1100 px, au-dessus en dessous ; Ctrl/Maj/Cmd mènent à la page.
    root.querySelector(".vault-list")?.addEventListener("click", (event) => {
      const mouse = event as MouseEvent;
      const link = (event.target as Element).closest(".ds-list-title a");
      const id = link?.closest<HTMLElement>("[data-id]")?.dataset["id"];
      const host = root.querySelector<HTMLElement>(".vault-preview");
      if (id === undefined || host === null || mouse.ctrlKey || mouse.metaKey || mouse.shiftKey) return;
      event.preventDefault();
      root.querySelectorAll(".vault-item .ds-list-title a").forEach((other) => other.removeAttribute("aria-current"));
      link?.setAttribute("aria-current", "true");
      const refresh = (): void => {
        void paint().then(() => {
          const again = root.querySelector<HTMLElement>(".vault-preview");
          if (again !== null) renderVaultPreview(again, ctx, id, refresh);
        });
      };
      renderVaultPreview(host, ctx, id, refresh);
      if (typeof matchMedia === "function" && !matchMedia("(min-width: 1100px)").matches) {
        host.setAttribute("tabindex", "-1");
        host.focus({ preventScroll: true });
        host.scrollIntoView?.({ block: "start" });
      }
    });
    root.querySelector("#vault-project")?.addEventListener("change", (event) => {
      state.projectId = (event.target as HTMLSelectElement).value || null;
      void paint();
    });
    const query = root.querySelector<HTMLInputElement>("#vault-query");
    query?.addEventListener("input", () => {
      if (debounce !== null) clearTimeout(debounce);
      const value = query.value;
      debounce = setTimeout(() => {
        state.query = value;
        void paint();
      }, 250);
    });
    query?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (debounce !== null) clearTimeout(debounce);
        state.query = query.value;
        void paint();
      }
    });
    root.querySelectorAll<HTMLButtonElement>("[data-vault-type]").forEach((button) => {
      button.addEventListener("click", () => {
        const type = button.dataset["vaultType"] as VaultListState["noteType"];
        state.noteType = type;
        void paint().then(() => root.querySelector<HTMLButtonElement>(`[data-vault-type="${type}"]`)?.focus());
      });
    });
    root.querySelector("#vault-status")?.addEventListener("change", (event) => {
      state.status = (event.target as HTMLSelectElement).value as VaultListState["status"];
      void paint();
    });
    root.querySelector("#vault-sort")?.addEventListener("change", (event) => {
      state.sort = (event.target as HTMLSelectElement).value as VaultSort;
      if (lastNotes === null) {
        void paint();
        return;
      }
      root.innerHTML = vaultPageHtml(state, projects, lastNotes, {
        searching: lastSearching,
        truncated: lastTruncated,
        total: lastTotal,
        hasMore: lastHasMore,
        projectNames,
      });
      bind();
      root.querySelector<HTMLSelectElement>("#vault-sort")?.focus();
    });
    root.querySelector("#vault-more")?.addEventListener("click", () => {
      if (state.query.trim() !== "") {
        searchLimit += VAULT_TREE_LIMIT;
        void paint();
        return;
      }
      void paint({ more: true });
    });
    root.querySelector("#vault-reset")?.addEventListener("click", () => {
      state.query = "";
      state.noteType = "all";
      state.status = "all";
      state.sort = "relevance";
      void paint();
      root.querySelector<HTMLInputElement>("#vault-query")?.focus();
    });
  };

  await paint();
}

/** Rend la note dans un conteneur neuf : une réponse tardive d'un clic précédent écrit dans un nœud détaché. */
export function renderVaultPreview(host: HTMLElement, ctx: VaultContext, noteId: string, onDecided?: () => void): void {
  const pane = document.createElement("div");
  host.replaceChildren(pane);
  host.hidden = false;
  void renderVaultDetail(pane, ctx, noteId, { preview: true, onDecided });
}

export async function renderVaultDetail(
  root: HTMLElement,
  ctx: VaultContext,
  noteId: string,
  view: { preview?: boolean; onDecided?: () => void } = {},
): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = dsPageHeader(UI_LABEL.vault, VAULT_SUBTITLE) +
      dsEmptyState(UI_LABEL.signIn, "Connectez-vous pour lire cette note.");
    return;
  }
  root.innerHTML = dsPageHeader(UI_LABEL.vault, "") + dsSkeleton(4);
  let note: VaultNote;
  try {
    note = await getVaultNote(ctx.client, noteId);
  } catch (error) {
    root.innerHTML = dsPageHeader(UI_LABEL.vault, VAULT_SUBTITLE) +
      `<div class="ds-notice ds-notice--danger" role="alert"><strong>Note indisponible.</strong>${esc(describeError(error))}</div>`;
    return;
  }
  const role = (await fetchIdentity(ctx.client))?.role ?? null;

  // Le message d'une écriture refusée survit au re-rendu (409 → rechargement).
  let message: string | undefined;

  const paintDetail = (current: VaultNote): void => {
    root.innerHTML = vaultDetailHtml(current, role, { preview: view.preview, ...(message === undefined ? {} : { message }) });
    bindDetail(current);
    void loadVersions(current.id);
    void loadLinkedTitles(current);
  };

  /**
   * Titres des notes liées et des tâches ancrées : affichés par titre,
   * jamais par UUID. En échec, le libellé générique reste (pas d'UUID).
   */
  const loadLinkedTitles = async (current: VaultNote): Promise<void> => {
    const linkIds = [...new Set((current.links ?? []).map((link) => link.target_note_id))].slice(0, 20);
    const taskIds = [...new Set(
      (current.anchors ?? [])
        .map((anchor) => parseVaultAnchor(anchor))
        .filter((anchor): anchor is { kind: "task"; taskId: string } => anchor?.kind === "task")
        .map((anchor) => anchor.taskId),
    )].slice(0, 20);
    const [linkTitles, taskNames] = await Promise.all([
      Promise.all(linkIds.map(async (id): Promise<[string, string] | null> => {
        try {
          const target = await getVaultNote(ctx.client, id);
          const title = target.title.trim() === "" ? target.slug : target.title;
          return [id, title];
        } catch {
          return null;
        }
      })).then((entries) => new Map(entries.filter((entry): entry is [string, string] => entry !== null))),
      Promise.all(taskIds.map(async (id): Promise<[string, string] | null> => {
        try {
          const task = await getTask(ctx.client, id);
          const title = task.title.trim() === "" ? FALLBACK_LABEL.task : task.title;
          return [id, title];
        } catch {
          return null;
        }
      })).then((entries) => new Map(entries.filter((entry): entry is [string, string] => entry !== null))),
    ]);
    const linksHost = root.querySelector("[data-vault-links]");
    if (linksHost !== null) linksHost.innerHTML = vaultLinksHtml(current, linkTitles);
    const anchorsHost = root.querySelector("[data-vault-anchors]");
    if (anchorsHost !== null) anchorsHost.innerHTML = vaultAnchorsHtml(current, taskNames);
  };

  const loadVersions = async (id: string): Promise<void> => {
    const host = root.querySelector("[data-vault-versions]");
    if (host === null) return;
    try {
      const page = await listVaultVersions(ctx.client, id, { limit: 100 });
      let selected: number | null = null;
      const repaint = (): void => {
        host.innerHTML = vaultVersionsHtml(page.items, selected);
        host.querySelectorAll<HTMLButtonElement>("[data-vault-show-version]").forEach((button) => {
          button.addEventListener("click", () => {
            const wanted = Number(button.dataset["vaultShowVersion"]);
            selected = selected === wanted ? null : wanted;
            repaint();
            const again = host.querySelector<HTMLButtonElement>(`[data-vault-show-version="${wanted}"]`);
            again?.focus();
          });
        });
      };
      repaint();
    } catch (error) {
      host.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Historique indisponible.</strong>${esc(describeError(error))}</div>`;
    }
  };

  const bindDetail = (current: VaultNote): void => {
    const setMsg = (text: string): void => {
      message = text;
      const host = root.querySelector("[data-vault-msg]");
      if (host !== null) host.textContent = text;
    };
    const decide = (kind: VaultDecideKind, motif?: string): void => {
      const buttons = [...root.querySelectorAll<HTMLButtonElement>("[data-vault-accept], [data-vault-reject]")];
      buttons.forEach((button) => {
        button.disabled = true;
      });
      const target: VaultNoteStatus = kind === "accept" ? "validated" : "archived";
      updateVaultNote(ctx.client, current.id, {
        expected_version: current.version,
        status: target,
        ...(kind === "reject" && motif !== undefined && motif.trim() !== "" ? { change_summary: motif.trim() } : {}),
      })
        .then((updated) => {
          message = undefined;
          dsNotify(kind === "accept" ? "Note validée." : "Note archivée.", kind === "accept" ? "success" : "warning");
          paintDetail(updated);
          view.onDecided?.();
        })
        .catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 409) {
            setMsg("Cet élément a été modifié ailleurs. Rechargement de la dernière version…");
            getVaultNote(ctx.client, current.id)
              .then((fresh) => paintDetail(fresh))
              .catch((reloadError: unknown) => setMsg(describeError(reloadError)));
            return;
          }
          setMsg(describeError(error));
          buttons.forEach((button) => {
            button.disabled = false;
          });
        });
    };
    // Confirmation en dialogue DS (jamais de popup native) : Refuser annonce
    // l'archivage avant de le faire, Valider confirme aussi.
    root.querySelector("[data-vault-accept]")?.addEventListener("click", (event) => {
      openDsDialog(root, "vault-accept-dialog", event.currentTarget instanceof HTMLElement ? event.currentTarget : null);
    });
    root.querySelector("[data-vault-reject]")?.addEventListener("click", (event) => {
      openDsDialog(root, "vault-reject-dialog", event.currentTarget instanceof HTMLElement ? event.currentTarget : null);
    });
    root.querySelector('[data-vault-confirm="accept"]')?.addEventListener("click", () => {
      closeDsDialog(root, "vault-accept-dialog");
      decide("accept");
    });
    root.querySelector('[data-vault-confirm="reject"]')?.addEventListener("click", () => {
      const motif = root.querySelector<HTMLTextAreaElement>("#vault-reject-motif")?.value ?? "";
      closeDsDialog(root, "vault-reject-dialog");
      decide("reject", motif);
    });
  };

  paintDetail(note);
}
