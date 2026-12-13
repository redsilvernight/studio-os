/**
 * UI-10 — Fichiers (ex-Transferts) : surface d'échange de fichiers du studio.
 *
 * Un FICHIER échangé est identifié entre un expéditeur et, éventuellement, un
 * destinataire (ou « Toute l'équipe »), rattaché ou non à un projet et,
 * éventuellement, à une tâche. Le stockage (clé S3, URL présignées) reste un
 * détail technique replié, visible en mode Expert uniquement.
 *
 * Sources réelles (aucune inventée) :
 * - GET  /api/v1/transfers                    (liste filtrée par visibilité)
 * - GET  /api/v1/transfers/consumption        (quota advisory, avant envoi ;
 *   indisponible = signalé, jamais deviné — le serveur vérifie à l'envoi)
 * - POST /api/v1/transfers                    (déclaration + Idempotency-Key)
 * - POST /api/v1/transfers/{id}/upload/initiate|complete  (envoi direct)
 * - POST /api/v1/transfers/{id}/download-url  (URL signée courte, nouvel onglet)
 * - GET  /api/v1/studios/{studio_id}/members  (annuaire par nom, lisible par
 *   tout membre du studio ; indisponible = signalé, repli « Toute l'équipe »)
 * - GET  /api/v1/projects, /api/v1/tasks       (contexte lisible, secondaire)
 *
 * DELETE /transfers/{id} : expéditeur ou admin, après confirmation du fichier.
 *
 * Statut backend réel : created, uploading, ready, downloaded, expired,
 * deleted. L'expiration encore visible est DÉRIVÉE de `expires_at` (le
 * service marque `deleted`, jamais `expired`) et signalée comme telle.
 * Les onglets En cours / Disponibles / Historique regroupent ces statuts :
 * jamais un identifiant ni un statut brut n'est montré.
 */
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { newIdempotencyKey } from "../claimsApi";
import {
  createTransfer,
  deleteTransfer,
  downloadUrl,
  findResumableUpload,
  getConsumption,
  getTransfer,
  listTransfers,
  uploadTransfer,
  type ResumeState,
  type Transfer,
  type TransferCategory,
  type TransferConsumption,
  type UploadProgress,
} from "../transfersApi";
import { clearUploadResume } from "../uploadResume";
import {
  effectiveStatus,
  expiryLabelFr,
  humanBytes,
  isDownloadable,
  sortTransfers,
  transferErrorMessage,
  transferProjectIds,
  type StatusLabel,
  type TransfersFilterContext,
} from "../transfersFormat";
import { listTasks, type Task } from "../tasksApi";
import {
  dsAvatar,
  dsBadge,
  dsDrawerHtml,
  dsField,
  dsModalHtml,
  dsNotify,
  dsPageHeader,
  dsProgress,
  dsSkeleton,
  dsStateHtml,
  dsStatus,
  dsTabsHtml,
  dsTechDetails,
  closeDsDialog,
  focusDsErrorBox,
  initDsTabs,
  openDsDialog,
  type DsStatusState,
} from "../ds/ds";
import { describeError, esc, fmtTime } from "../ui";
import { FALLBACK_LABEL, UI_LABEL } from "../language";
import type { components } from "../openapi-schema";
import { searchStudioMembers, type DirectoryUser } from "../membersApi";
import { fetchIdentity, type AuthIdentity } from "../identityApi";
import { getActiveStudio } from "../studioStore";
import { SINGLE_STUDIO_FALLBACK } from "../studiosApi";
import { loadUiMode } from "../uiMode";
import { addPlanOwnerContact, planLimitFromError, planLimitHtml } from "./systemStates";
import "./listRows.css";
import "./transfers.css";

type Project = components["schemas"]["Project"];
type MemberRead = components["schemas"]["MemberRead"];

export interface TransfersContext {
  client: StudioClient;
  authed: boolean;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

async function fetchProjects(client: StudioClient): Promise<Project[]> {
  const result = await client.GET("/api/v1/projects");
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

const TONE_STATE: Record<StatusLabel["tone"], DsStatusState> = {
  neutral: "idle",
  info: "info",
  success: "success",
  warning: "warning",
  danger: "danger",
};

/* ------------------------------------------------------------------ */
/* Vocabulaire « Atelier » (fichier, jamais transfert ni UUID).        */
/* ------------------------------------------------------------------ */

/** Trois onglets à la place du filtre d'état brut. */
export type TransfersTab = "ongoing" | "available" | "history";

export const TRANSFERS_TABS: ReadonlyArray<{ id: TransfersTab; label: string }> = [
  { id: "ongoing", label: "En cours" },
  { id: "available", label: "Disponibles" },
  { id: "history", label: "Historique" },
];

export function transferTabOf(transfer: Transfer, now: number): TransfersTab {
  const status = effectiveStatus(transfer, now);
  if (status.key === "deleted" || status.derivedExpiry || status.key === "expired") {
    return "history";
  }
  if (status.key === "ready" || status.key === "downloaded") {
    return "available";
  }
  return "ongoing";
}

export function countTransfersTabs(
  transfers: Transfer[],
  now: number,
): Record<TransfersTab, number> {
  const counts: Record<TransfersTab, number> = { ongoing: 0, available: 0, history: 0 };
  for (const transfer of transfers) {
    counts[transferTabOf(transfer, now)] += 1;
  }
  return counts;
}

const CATEGORY_LABELS: Record<TransferCategory, string> = {
  temporary: "Temporaire",
  build: "Version de test (Build)",
  asset: "Ressource",
  raw_recording: "Enregistrement brut",
};

export function transferCategoryLabel(category: TransferCategory): string {
  return CATEGORY_LABELS[category] ?? category;
}

const CATEGORY_OPTIONS: ReadonlyArray<{ value: TransferCategory; label: string }> = [
  { value: "temporary", label: "Temporaire (7 jours)" },
  { value: "build", label: "Version de test (Build, 30 jours)" },
  { value: "asset", label: "Ressource" },
  { value: "raw_recording", label: "Enregistrement brut" },
];

/** Mention de conservation affichée à l'envoi comme dans la fiche. */
export function transferRetentionNote(category: TransferCategory): string {
  if (category === "temporary") {
    return "Un fichier temporaire est supprimé automatiquement au bout de 7 jours.";
  }
  if (category === "build") {
    return "Une version de test (Build) est conservée 30 jours.";
  }
  return "Conservation manuelle : le fichier reste disponible jusqu'à sa suppression.";
}

/* ------------------------------------------------------------------ */
/* Annuaire des destinataires : des noms, jamais d'identifiants.       */
/* ------------------------------------------------------------------ */

export interface StudioDirectory {
  members: MemberRead[];
  /** Raison affichée quand l'annuaire est indisponible (jamais deviné). */
  unavailable: string | null;
}

/**
 * Studio de l'annuaire : celui du sélecteur, sinon (liste pas encore chargée,
 * studio local de repli) celui que le serveur résout pour l'appelant.
 */
async function directoryStudioId(client: StudioClient): Promise<string | null> {
  const active = getActiveStudio();
  if (active !== null && active.id !== SINGLE_STUDIO_FALLBACK.id) return active.id;
  const result = await client.GET("/api/v1/studio", {});
  if (result.response.status === 404) return null;
  if (result.response.ok && result.data !== undefined) return result.data.id;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/**
 * Membres du studio actif, triés par nom (français insensible aux accents).
 * Lisible par tout membre du studio, y compris `viewer`. En échec : liste
 * vide + motif à afficher (repli « Toute l'équipe » conservé).
 */
export async function loadStudioDirectory(client: StudioClient): Promise<StudioDirectory> {
  try {
    const studioId = await directoryStudioId(client);
    if (studioId === null) {
      return {
        members: [],
        unavailable: "Aucun studio actif : l'annuaire des membres est indisponible.",
      };
    }
    const result = await client.GET("/api/v1/studios/{studio_id}/members", {
      params: { path: { studio_id: studioId } },
    });
    if (result.response.ok && result.data !== undefined) {
      const collator = new Intl.Collator("fr", { sensitivity: "base" });
      const members = [...result.data].sort(
        (a, b) =>
          collator.compare(a.display_name ?? "", b.display_name ?? "") ||
          collator.compare(a.email ?? "", b.email ?? ""),
      );
      return { members, unavailable: null };
    }
    throw new ApiError(parseErrorBody(result.response.status, result.error));
  } catch (error) {
    return { members: [], unavailable: `Annuaire des membres indisponible (${describeError(error)}).` };
  }
}

export function memberDisplayName(member: MemberRead): string {
  const name = (member.display_name ?? "").trim();
  if (name !== "") return name;
  const email = (member.email ?? "").trim();
  return email === "" ? FALLBACK_LABEL.user : email;
}

/** Expéditeur : nom de l'annuaire, jamais l'identifiant brut. */
export function senderDisplayName(
  transfer: Pick<Transfer, "sender_user_id">,
  userNameById: ReadonlyMap<string, string>,
): string {
  return userNameById.get(transfer.sender_user_id) ?? FALLBACK_LABEL.user;
}

/** Destinataire : « Toute l'équipe » par défaut, sinon un nom. */
export function recipientDisplayName(
  transfer: Pick<Transfer, "recipient_user_id">,
  userNameById: ReadonlyMap<string, string>,
): string {
  if (transfer.recipient_user_id === null || transfer.recipient_user_id === undefined) {
    return "Toute l'équipe";
  }
  return userNameById.get(transfer.recipient_user_id) ?? FALLBACK_LABEL.user;
}

export interface TransferInfo {
  projectName: string | null;
  taskTitle: string | null;
}

export function transferInfo(transfer: Transfer, ctx: TransfersFilterContext): TransferInfo {
  return {
    projectName:
      transfer.project_id !== null && transfer.project_id !== undefined
        ? (ctx.projectNameById?.get(transfer.project_id) ?? null)
        : null,
    taskTitle:
      transfer.task_id !== null && transfer.task_id !== undefined
        ? (ctx.taskTitleById?.get(transfer.task_id) ?? null)
        : null,
  };
}

export function transfersLoadingHtml(): string {
  return (
    `<div class="transfers">` +
    `${dsPageHeader("Fichiers", "Envoyez un fichier à une personne ou à toute l'équipe, retrouvez ce qu'on vous a envoyé.")}` +
    `${dsSkeleton(4)}</div>`
  );
}

/* ------------------------------------------------------------------ */
/* Représentation d'un fichier échangé.                                */
/* ------------------------------------------------------------------ */

/** État : pastille + libellé explicite ; « déduit » quand c'est une expiration. */
export function transferStatusHtml(transfer: Transfer, now: number): string {
  const status = effectiveStatus(transfer, now);
  const derived = status.derivedExpiry ? dsBadge("déduit", "neutral") : "";
  return (
    `<span class="transfer-status" title="${esc(status.hint)}">` +
    `${dsStatus(TONE_STATE[status.tone], status.label)}${derived}</span>`
  );
}

function projectLineHtml(transfer: Transfer, info: TransferInfo): string {
  if (transfer.project_id === null || transfer.project_id === undefined) return "";
  if (info.projectName !== null) {
    return ` · <a href="#/projets/${esc(transfer.project_id)}">${esc(info.projectName)}</a>`;
  }
  return ` · <span>${esc(FALLBACK_LABEL.project)}</span>`;
}

function taskLineHtml(transfer: Transfer, info: TransferInfo): string {
  if (transfer.task_id === null || transfer.task_id === undefined) return "";
  const label = info.taskTitle !== null ? info.taskTitle : FALLBACK_LABEL.task;
  return ` · <a href="#/taches/${esc(transfer.task_id)}">${esc(label)}</a>`;
}

export function transferCardHtml(
  transfer: Transfer,
  info: TransferInfo,
  now: number,
  userNameById: ReadonlyMap<string, string>,
): string {
  const downloadable = isDownloadable(transfer, now);
  const when =
    transfer.uploaded_at !== null && transfer.uploaded_at !== undefined
      ? `envoyé le ${fmtTime(transfer.uploaded_at)}`
      : `créé le ${fmtTime(transfer.created_at)}`;
  const download = downloadable
    ? `<button class="ds-btn ds-btn--primary ds-btn--sm" type="button" data-transfer-download="${esc(transfer.id)}">Télécharger</button>`
    : "";
  return (
    `<li class="ds-list-item transfer-row">${dsAvatar(senderDisplayName(transfer, userNameById))}<div class="grow">` +
    `<h3 class="ds-list-title">${esc(transfer.filename)}</h3>` +
    `<div class="ds-list-sub">De ${esc(senderDisplayName(transfer, userNameById))} · Pour ${esc(recipientDisplayName(transfer, userNameById))}${projectLineHtml(transfer, info)}${taskLineHtml(transfer, info)} · ${esc(transferCategoryLabel(transfer.category))} · ${esc(humanBytes(transfer.size_bytes))} · ${esc(when)}</div>` +
    `</div><div class="transfer-side">` +
    `<span class="transfer-pastille">${transferStatusHtml(transfer, now)}</span>` +
    `<div class="transfer-actions">${download}` +
    `<button class="ds-btn ds-btn--sm" type="button" data-transfer-details="${esc(transfer.id)}">Détails</button>` +
    `</div><p class="ds-field-error" data-transfer-download-error role="alert"></p>` +
    `</div></li>`
  );
}

export function transfersListHtml(
  transfers: Transfer[],
  ctx: TransfersFilterContext,
  userNameById: ReadonlyMap<string, string>,
): string {
  return (
    `<ul class="ds-list transfers-list">` +
    transfers.map((transfer) => transferCardHtml(transfer, transferInfo(transfer, ctx), ctx.now, userNameById)).join("") +
    `</ul>`
  );
}

/* ------------------------------------------------------------------ */
/* Fiche de détail (liste déjà complète : aucun endpoint de détail).   */
/* ------------------------------------------------------------------ */

function fact(label: string, value: string): string {
  return `<div><dt>${esc(label)}</dt><dd>${value}</dd></div>`;
}

export function transferDrawerBodyHtml(
  transfer: Transfer,
  ctx: TransfersFilterContext,
  userNameById: ReadonlyMap<string, string>,
  identity: AuthIdentity | null = null,
  expert = false,
): string {
  const status = effectiveStatus(transfer, ctx.now);
  const info = transferInfo(transfer, ctx);
  const downloadable = isDownloadable(transfer, ctx.now);
  const project =
    transfer.project_id === null || transfer.project_id === undefined
      ? "Les fichiers du studio"
      : info.projectName !== null
        ? `<a href="#/projets/${esc(transfer.project_id)}">${esc(info.projectName)}</a>`
        : esc(FALLBACK_LABEL.project);
  const task =
    transfer.task_id === null || transfer.task_id === undefined
      ? "Aucune"
      : info.taskTitle !== null
        ? `<a href="#/taches/${esc(transfer.task_id)}">${esc(info.taskTitle)}</a>`
        : `<a href="#/taches/${esc(transfer.task_id)}">${esc(FALLBACK_LABEL.task)}</a>`;

  const download = downloadable
    ? `<button class="ds-btn ds-btn--primary ds-btn--sm" type="button" data-transfer-download="${esc(transfer.id)}">Télécharger</button>` +
      `<p class="ds-field-error" data-transfer-download-error role="alert"></p>`
    : `<p class="ds-list-sub">Téléchargement indisponible pour cet état.</p>`;
  const deletion = canDeleteTransfer(transfer, identity)
    ? `<section class="transfer-delete"><button class="ds-btn ds-btn--danger" type="button" data-transfer-delete>Supprimer ce fichier</button>` +
      `<div data-transfer-delete-confirm hidden><p>Supprimer définitivement le fichier <strong>${esc(transfer.filename)}</strong> ? Le fichier sera retiré du stockage ; l'historique du fichier sera conservé.</p>` +
      `<div class="transfer-delete-actions"><button class="ds-btn" type="button" data-transfer-delete-cancel>Conserver le fichier</button>` +
      `<button class="ds-btn ds-btn--danger" type="button" data-transfer-delete-submit>Confirmer la suppression</button></div></div>` +
      `<div data-transfer-delete-error role="alert" aria-live="assertive"></div></section>`
    : "";

  const facts =
    `<dl class="transfer-facts">` +
    fact("Code", `<code class="mono">${esc(transfer.transfer_code)}</code>`) +
    fact("Catégorie", esc(transferCategoryLabel(transfer.category))) +
    fact("Taille", esc(humanBytes(transfer.size_bytes))) +
    fact("Envoyé par", esc(senderDisplayName(transfer, userNameById))) +
    fact("Pour", esc(recipientDisplayName(transfer, userNameById))) +
    fact(UI_LABEL.project, project) +
    fact(UI_LABEL.task, task) +
    fact(UI_LABEL.createdOn, fmtTime(transfer.created_at)) +
    fact("Envoyé le", fmtTime(transfer.uploaded_at)) +
    fact("Téléchargé le", fmtTime(transfer.downloaded_at)) +
    fact("Expiration", esc(expiryLabelFr(transfer.expires_at, ctx.now))) +
    `</dl><p class="ds-list-sub">${esc(transferRetentionNote(transfer.category))}</p>`;

  const technical = expert
    ? dsTechDetails(
        [
          { label: UI_LABEL.identifier, value: transfer.id, mono: true },
          {
            label: "Statut technique",
            value: `${transfer.status}${status.derivedExpiry ? " (expiration déduite)" : ""}`,
            mono: true,
          },
          { label: "Référence de stockage", value: transfer.object_key, mono: true },
          { label: "Type MIME", value: transfer.content_type },
          {
            label: "SHA-256",
            value:
              transfer.sha256 === null || transfer.sha256 === undefined
                ? "Non renseigné"
                : `${transfer.sha256} (déclaré par le client)`,
            mono: transfer.sha256 !== null && transfer.sha256 !== undefined,
          },
          {
            label: "Content-MD5",
            value:
              transfer.content_md5 === null || transfer.content_md5 === undefined
                ? "Non renseigné"
                : `${transfer.content_md5} (vérifié par le stockage, voie mono-partie)`,
            mono: transfer.content_md5 !== null && transfer.content_md5 !== undefined,
          },
          {
            label: "Build",
            value:
              transfer.build_id === null || transfer.build_id === undefined
                ? "Aucun"
                : transfer.build_id,
            mono: transfer.build_id !== null && transfer.build_id !== undefined,
          },
          { label: "Supprimé le", value: fmtTime(transfer.deleted_at) },
        ],
        "Détails techniques",
      ) +
      `<p class="ds-list-sub">La suppression est réservée à l'expéditeur et aux administrateurs. Annulation, prolongation et renvoi ne sont pas proposés.</p>`
    : "";

  return (
    `<h3 class="transfer-drawer-title">${esc(transfer.filename)}</h3>` +
    `<div class="transfer-drawer-summary">${transferStatusHtml(transfer, ctx.now)}` +
    `<p class="ds-list-sub">${esc(status.hint)}</p>${download}</div>` +
    facts + deletion +
    technical
  );
}

export function canDeleteTransfer(transfer: Transfer, identity: AuthIdentity | null): boolean {
  return transfer.status !== "deleted" && identity !== null &&
    (identity.role === "admin" || (identity.role === "developer" && identity.user_id === transfer.sender_user_id));
}

/* ------------------------------------------------------------------ */
/* Onglets, recherche, puces, quota.                                   */
/* ------------------------------------------------------------------ */

export interface TransfersViewState {
  query: string;
  tab: TransfersTab;
  category: "all" | TransferCategory;
  /** `""` = tous les projets ; sinon `project_id` chargé. */
  projectId: string;
}

export function initialTransfersViewState(): TransfersViewState {
  return { query: "", tab: "available", category: "all", projectId: "" };
}

export function isTransfersViewDefaultState(state: TransfersViewState): boolean {
  return (
    state.query.trim() === "" &&
    state.tab === "available" &&
    state.category === "all" &&
    state.projectId === ""
  );
}

/**
 * Onglet affiché à l'ouverture : En cours quand il n'est pas vide (geste
 * principal de la maquette), Disponibles sinon. La réinitialisation revient
 * toujours à l'état par défaut (Disponibles).
 */
export function resolveInitialTransfersTab(transfers: Transfer[], now: number): TransfersTab {
  return countTransfersTabs(transfers, now).ongoing > 0 ? "ongoing" : "available";
}

function viewHaystack(
  transfer: Transfer,
  ctx: TransfersFilterContext,
  userNameById: ReadonlyMap<string, string>,
): string {
  const parts = [
    transfer.filename,
    transfer.transfer_code,
    transferCategoryLabel(transfer.category),
    transferTabOf(transfer, ctx.now),
    senderDisplayName(transfer, userNameById),
    recipientDisplayName(transfer, userNameById),
    transfer.project_id !== null && transfer.project_id !== undefined
      ? (ctx.projectNameById?.get(transfer.project_id) ?? "")
      : "",
    transfer.task_id !== null && transfer.task_id !== undefined
      ? (ctx.taskTitleById?.get(transfer.task_id) ?? "")
      : "",
  ];
  return parts.join("\n").toLowerCase();
}

export function filterTransfersView(
  transfers: Transfer[],
  state: TransfersViewState,
  ctx: TransfersFilterContext,
  userNameById: ReadonlyMap<string, string>,
): Transfer[] {
  const query = state.query.trim().toLowerCase();
  return transfers.filter((transfer) => {
    if (transferTabOf(transfer, ctx.now) !== state.tab) return false;
    if (state.category !== "all" && transfer.category !== state.category) return false;
    if (state.projectId !== "" && transfer.project_id !== state.projectId) return false;
    if (query === "") return true;
    return viewHaystack(transfer, ctx, userNameById).includes(query);
  });
}

export function visibleTransfersView(
  transfers: Transfer[],
  state: TransfersViewState,
  ctx: TransfersFilterContext,
  userNameById: ReadonlyMap<string, string>,
): Transfer[] {
  return filterTransfersView(sortTransfers(transfers), state, ctx, userNameById);
}

export function transfersTabsHtml(
  transfers: Transfer[],
  state: TransfersViewState,
  ctx: TransfersFilterContext,
  userNameById: ReadonlyMap<string, string>,
  toolbar = "",
): string {
  const counts = countTransfersTabs(transfers, ctx.now);
  const tabs = dsTabsHtml(
    "transfers-tabs",
    TRANSFERS_TABS.map((tab) => ({
      id: tab.id,
      label: `${tab.label} · ${counts[tab.id]}`,
      panel:
        `<div data-transfers-panel="${tab.id}">` +
        transfersListHtml(visibleTransfersView(transfers, { ...state, tab: tab.id }, ctx, userNameById), ctx, userNameById) +
        `</div>`,
    })),
    state.tab,
    "Fichiers par état",
  );
  // Maquette p71 : onglets, puis recherche et filtres, puis liste. Le premier
  // </div> du composant ferme la barre d'onglets.
  return tabs.replace("</div>", () => `</div>${toolbar}`);
}

/** Filtre compact : une liste en forme de puce (maquette p71). */
function filterSelectHtml(attr: string, label: string, options: ReadonlyArray<{ value: string; label: string }>, selected: string): string {
  const html = options
    .map((option) => `<option value="${esc(option.value)}"${option.value === selected ? " selected" : ""}>${esc(option.label)}</option>`)
    .join("");
  return `<select class="ds-select transfer-filter-select" ${attr} aria-label="${esc(label)}">${html}</select>`;
}

export function transfersToolbarHtml(
  transfers: Transfer[],
  state: TransfersViewState,
  shown: number,
  ctx: TransfersFilterContext,
): string {
  void shown;
  return (
    `<div class="transfers-toolbar" role="search" aria-label="Rechercher et filtrer les fichiers chargés">` +
    `<div class="ds-search"><span class="ds-search-icon" aria-hidden="true">⌕</span>` +
    `<label class="ds-sr-only" for="transfers-search">Rechercher parmi les fichiers chargés</label>` +
    `<input class="ds-input" type="search" id="transfers-search" value="${esc(state.query)}" placeholder="Rechercher un fichier…" autocomplete="off" /></div>` +
    filterSelectHtml("data-transfers-category", "Filtrer par catégorie", [{ value: "all", label: "Toutes catégories" }, ...CATEGORY_OPTIONS], state.category) +
    filterSelectHtml(
      "data-transfers-project",
      "Filtrer par projet",
      [{ value: "", label: "Tous les projets" }, ...transferProjectIds(transfers).map((id) => ({ value: id, label: ctx.projectNameById?.get(id) ?? FALLBACK_LABEL.project }))],
      state.projectId,
    ) +
    `<button class="ds-btn ds-btn--ghost" type="button" data-reset${isTransfersViewDefaultState(state) ? " disabled" : ""}>Réinitialiser</button>` +
    `</div>`
  );
}

export function transfersEmptyHtml(): string {
  return dsStateHtml("empty", {
    title: "Aucun fichier",
    message:
      "Envoyez un fichier à une personne ou à toute l'équipe : il apparaîtra ici, ainsi que ceux qu'on vous a envoyés.",
    action: { label: "Envoyer un fichier", id: "transfers-empty-upload" },
  });
}

export function transfersNoMatchHtml(): string {
  return dsStateHtml("empty", {
    title: "Aucun fichier ne correspond",
    message: "Modifiez la recherche ou les filtres pour retrouver vos fichiers déjà chargés.",
  });
}

export interface StorageFigures {
  used: number;
  total: number;
  remaining: number;
  /** Vrai quand la limite la plus proche est celle du plan du studio. */
  plan: boolean;
}

/**
 * Limite qui refusera l'envoi en premier : quota du compartiment (507) ou
 * plafond de stockage du plan du studio (402, `null` = illimité).
 */
export function storageFigures(consumption: TransferConsumption): StorageFigures {
  const bucket = {
    used: consumption.consumed_bytes,
    total: consumption.quota_bytes,
    remaining: consumption.remaining_bytes,
    plan: false,
  };
  const limit = consumption.plan_storage_limit_bytes;
  if (limit === null || limit === undefined) return bucket;
  const used = consumption.plan_storage_used_bytes ?? 0;
  const remaining = Math.max(limit - used, 0);
  return bucket.total <= 0 || remaining < bucket.remaining ? { used, total: limit, remaining, plan: true } : bucket;
}

/** Quota en barre DS ; indisponible = signalé, jamais deviné. */
export function quotaBarHtml(consumption: TransferConsumption | null): string {
  if (consumption === null) {
    return `<p class="ds-list-sub" data-quota>Quota indisponible pour le moment : la limite sera vérifiée par le serveur à l'envoi.</p>`;
  }
  const { used, total, remaining } = storageFigures(consumption);
  return (
    `<div data-quota>${dsProgress(
      used,
      total,
      `${humanBytes(used)} utilisés sur ${humanBytes(total)} (${humanBytes(remaining)} disponibles)`,
    )}</div>`
  );
}

/** Écriture refusée par le plan (E6) : l'espace restant est nul, jamais négatif. */
export function isQuotaFull(consumption: TransferConsumption | null): boolean {
  if (consumption === null) return false;
  const { total, remaining } = storageFigures(consumption);
  return total > 0 && remaining <= 0;
}

/**
 * Carte « Stockage du studio » (fiche E6) : toujours visible, y compris vide.
 * Le quota du projet sélectionné dans l'envoi est dit par la ligne de la zone
 * de dépôt ; cette carte reste la référence du studio.
 */
export function storageCardHtml(consumption: TransferConsumption | null): string {
  if (consumption === null) {
    return (
      `<section class="transfer-storage" data-storage-quota aria-label="Stockage du studio">` +
      `<p class="ds-list-sub" role="status">Quota indisponible pour le moment : la limite sera vérifiée par le serveur à l'envoi.</p>` +
      `</section>`
    );
  }
  const figures = storageFigures(consumption);
  const title = !figures.plan && consumption.project_id !== null && consumption.project_id !== undefined
    ? "Stockage du projet"
    : "Stockage du studio";
  const full = isQuotaFull(consumption);
  const used = humanBytes(figures.used);
  const total = humanBytes(figures.total);
  return (
    `<section class="transfer-storage${full ? " is-full" : ""}" data-storage-quota aria-label="${esc(title)}">` +
    `<div class="transfer-storage-head"><span>${esc(title)}</span><b>${esc(used)} sur ${esc(total)}</b></div>` +
    dsProgress(figures.used, figures.total, `${used} utilisés sur ${total}`) +
    `</section>`
  );
}

/**
 * Bandeau de limite E6 : l'écriture est refusée, la lecture et l'export
 * restent permis. Affiché avant l'envoi, jamais une popup native.
 */
export function storageLimitHtml(consumption: TransferConsumption | null): string {
  if (consumption === null || !isQuotaFull(consumption)) return "";
  const figures = storageFigures(consumption);
  const used = humanBytes(figures.used);
  const total = humanBytes(figures.total);
  return (
    `<div class="transfers-notice transfers-notice--warning transfer-storage-full" role="status" data-storage-full>` +
    `<p><strong>Stockage plein : ${esc(used)} sur ${esc(total)}</strong></p>` +
    `<p>Les nouveaux envois sont refusés. Vous pouvez toujours ouvrir, télécharger et exporter vos fichiers, ou en supprimer pour libérer de la place.</p>` +
    `<div class="transfer-limit-actions">` +
    `<a class="ds-btn ds-btn--primary" href="#/abonnement">Voir l'abonnement</a>` +
    `<button class="ds-btn" type="button" id="transfer-free-space">Libérer de l'espace</button>` +
    `</div></div>`
  );
}

/* ------------------------------------------------------------------ */
/* Envoi : glisser-déposer + bouton clavier, destinataire par nom.     */
/* ------------------------------------------------------------------ */

export interface UploadDraft {
  recipientId: string;
  projectId: string;
  taskId: string;
  category: TransferCategory;
  fileName: string;
}

function recipientOptionsHtml(members: MemberRead[], selectedId: string, query = ""): string {
  const needle = query.trim().toLowerCase();
  const matching =
    needle === ""
      ? members
      : members.filter((member) =>
          `${member.display_name ?? ""}\n${member.email ?? ""}`.toLowerCase().includes(needle),
        );
  const options = matching
    .map(
      (member) =>
        `<option value="${esc(member.user_id)}"${member.user_id === selectedId ? " selected" : ""}>${esc(memberDisplayName(member))}</option>`,
    )
    .join("");
  return (
    `<option value=""${selectedId === "" ? " selected" : ""}>Toute l'équipe</option>` +
    options
  );
}

function projectSelectHtml(projects: Project[], consumption: TransferConsumption | null, draft: UploadDraft | null): string {
  if (projects.length === 0) {
    return (
      `<p class="ds-list-sub">Aucun projet accessible n'a pu être chargé : le fichier sera déposé dans les fichiers du studio.</p>` +
      quotaBarHtml(consumption)
    );
  }
  const options =
    `<option value="">Aucun projet (fichiers du studio)</option>` +
    projects
      .map((project) => `<option value="${esc(project.id)}"${draft?.projectId === project.id ? " selected" : ""}>${esc(project.name)}</option>`)
      .join("");
  return (
    dsField("transfer-project", "Projet (facultatif)", `<select class="ds-select" id="FIELD" name="project_id">${options}</select>`, "Lier le fichier à un projet ; le quota du projet s'applique alors.") +
    quotaBarHtml(consumption)
  );
}

function taskSelectHtml(tasks: Task[], draft: UploadDraft | null): string {
  const options =
    `<option value="">Aucune (ne pas lier de tâche)</option>` +
    tasks
      .map((task) => `<option value="${esc(task.id)}"${draft?.taskId === task.id ? " selected" : ""}>${esc(task.title)}</option>`)
      .join("");
  const hint =
    tasks.length >= 100
      ? "Les 100 premières tâches sont proposées ; le lien reste facultatif."
      : "Proposer un lien vers une tâche, sans obligation.";
  return dsField("transfer-task", "Tâche (facultatif)", `<select class="ds-select" id="FIELD" name="task_id">${options}</select>`, hint);
}

export function uploadModalBodyHtml(
  projects: Project[],
  consumption: TransferConsumption | null,
  directory: StudioDirectory,
  tasks: Task[],
  draft: UploadDraft | null,
): string {
  const full = isQuotaFull(consumption);
  const categoryOptions = CATEGORY_OPTIONS.map(
    (option) => `<option value="${option.value}"${draft?.category === option.value ? " selected" : ""}>${esc(option.label)}</option>`,
  ).join("");
  const directoryNote =
    directory.unavailable === null
      ? ""
      : `<p class="ds-list-sub" role="status">${esc(directory.unavailable)} Seule la diffusion à toute l'équipe est proposée.</p>`;
  const recipientSearch =
    directory.members.length === 0
      ? ""
      : dsField(
          "transfer-recipient-search",
          "Rechercher une personne",
          `<input class="ds-input" type="search" id="FIELD" name="recipient_search" placeholder="Tapez un nom…" autocomplete="off" />`,
          "",
        );
  const fileHint =
    draft === null
      ? "Le fichier est envoyé directement au stockage, sans passer par le serveur d'API."
      : `Dernier fichier : ${draft.fileName} — choisissez-le à nouveau si besoin. Le fichier est envoyé directement au stockage.`;
  return (
    `<form data-upload class="transfer-upload-form" novalidate>` +
    `<div class="transfer-dropzone" data-dropzone>` +
    `<p class="transfer-dropzone-title"><strong>Glissez un fichier ici</strong></p>` +
    `<p class="ds-list-sub">ou <button class="ds-btn ds-btn--sm" type="button" data-choose-file>Choisissez un fichier</button></p>` +
    `<input class="ds-sr-only" type="file" id="transfer-file" name="file" required />` +
    `<p class="ds-list-sub" data-file-info role="status" aria-live="polite"></p>` +
    `</div>` +
    dsField("transfer-file-label", "Fichier", `<input class="ds-input" type="text" id="FIELD" name="file_name" readonly tabindex="-1" aria-hidden="true" />`, fileHint) +
    projectSelectHtml(projects, consumption, draft) +
    dsField(
      "transfer-recipient",
      "Pour qui ?",
      `<select class="ds-select" id="FIELD" name="recipient_user_id"${directory.members.length === 0 ? " disabled" : ""}>${recipientOptionsHtml(directory.members, draft?.recipientId ?? "")}</select>`,
      "Toute l'équipe par défaut. Choisissez une personne par son nom.",
    ) +
    recipientSearch +
    directoryNote +
    taskSelectHtml(tasks, draft) +
    dsField("transfer-category", "Catégorie", `<select class="ds-select" id="FIELD" name="category">${categoryOptions}</select>`, "Temporaire : 7 jours. Version de test (Build) : 30 jours. Ressource et enregistrement brut : conservation manuelle.") +
    `<p class="ds-list-sub" data-retention role="status" aria-live="polite"></p>` +
    `<button class="ds-btn ds-btn--primary" type="submit"${full ? " disabled" : ""}>Envoyer le fichier</button>` +
    `<div data-upload-progress class="transfer-upload-progress" role="status" aria-live="polite"></div>` +
    `<p data-upload-error class="ds-field-error" role="alert"></p>` +
    `<button class="ds-btn" type="button" data-upload-retry hidden>Reprendre l'envoi</button>` +
    `<div data-upload-limit></div>` +
    `</form>`
  );
}

/** Ligne de quota de la zone de dépôt : « X disponibles sur Y », jamais deviné. */
export function quotaAvailabilityLine(consumption: TransferConsumption | null): string {
  if (consumption === null) {
    return "Quota indisponible pour le moment : l'espace sera revérifié avant l'envoi.";
  }
  const { total, remaining } = storageFigures(consumption);
  return `${humanBytes(remaining)} disponibles sur ${humanBytes(total)}`;
}

/**
 * Envoi affiché sur la page elle-même (maquette « Atelier », de haut en bas) :
 * zone de dépôt avec quota, puis carte « Pour qui ? / Projet (facultatif) /
 * Conserver ». Les valeurs choisies ici sont reprises par l'envoi : ce
 * formulaire envoie réellement, comme la modale.
 */
export function uploadPageBodyHtml(
  projects: Project[],
  consumption: TransferConsumption | null,
  directory: StudioDirectory,
  draft: UploadDraft | null,
): string {
  const full = isQuotaFull(consumption);
  const projectOptions =
    `<option value="">Aucun projet (fichiers du studio)</option>` +
    projects
      .map((project) => `<option value="${esc(project.id)}"${draft?.projectId === project.id ? " selected" : ""}>${esc(project.name)}</option>`)
      .join("");
  const projectControl =
    projects.length === 0
      ? `<p class="ds-list-sub">Aucun projet accessible n'a pu être chargé : le fichier sera déposé dans les fichiers du studio.</p>`
      : dsField("page-transfer-project", "Projet (facultatif)", `<select class="ds-select" id="FIELD" name="project_id">${projectOptions}</select>`, "Lier le fichier à un projet ; le quota du projet s'applique alors.");
  const categoryOptions = CATEGORY_OPTIONS.map(
    (option) => `<option value="${option.value}"${draft?.category === option.value ? " selected" : ""}>${esc(option.label)}</option>`,
  ).join("");
  const directoryNote =
    directory.unavailable === null
      ? ""
      : `<p class="ds-list-sub" role="status">${esc(directory.unavailable)} Seule la diffusion à toute l'équipe est proposée.</p>`;
  const fileHint =
    draft === null
      ? "Le fichier est envoyé directement au stockage, sans passer par le serveur d'API."
      : `Dernier fichier : ${draft.fileName} — choisissez-le à nouveau si besoin. Le fichier est envoyé directement au stockage.`;
  return (
    `<form data-upload data-upload-inline class="transfer-send-form" novalidate>` +
    `<div class="transfer-dropzone" data-dropzone>` +
    `<p class="transfer-dropzone-title"><strong>Glissez un fichier ici</strong></p>` +
    `<p class="ds-list-sub">ou <button class="ds-btn ds-btn--sm" type="button" data-choose-file>cliquez pour le choisir</button> · <span data-quota-line>${esc(quotaAvailabilityLine(consumption))}</span></p>` +
    `<input class="ds-sr-only" type="file" id="page-transfer-file" name="file" required aria-label="Choisir un fichier à envoyer" />` +
    `<p class="ds-list-sub" data-file-info role="status" aria-live="polite"></p>` +
    (draft === null ? "" : `<p class="ds-list-sub">${esc(fileHint)}</p>`) +
    `</div>` +
    `<div class="transfer-send-card">` +
    dsField(
      "page-transfer-recipient",
      "Pour qui ?",
      `<select class="ds-select" id="FIELD" name="recipient_user_id"${directory.members.length === 0 ? " disabled" : ""}>${recipientOptionsHtml(directory.members, draft?.recipientId ?? "")}</select>`,
      "Toute l'équipe par défaut. Choisissez une personne par son nom.",
    ) +
    projectControl +
    dsField("page-transfer-category", "Conserver", `<select class="ds-select" id="FIELD" name="category">${categoryOptions}</select>`, "Temporaire : 7 jours. Version de test (Build) : 30 jours. Ressource et enregistrement brut : conservation manuelle.") +
    `</div>` +
    directoryNote +
    `<button class="ds-btn ds-btn--primary" hidden type="submit"${full ? " disabled" : ""}>Envoyer le fichier</button>` +
    `<div data-upload-progress class="transfer-upload-progress" role="status" aria-live="polite"></div>` +
    `<p data-upload-error class="ds-field-error" role="alert"></p>` +
    `<button class="ds-btn" type="button" data-upload-retry hidden>Reprendre l'envoi</button>` +
    `<div data-upload-limit></div>` +
    `</form>`
  );
}

export function uploadProgressHtml(progress: UploadProgress): string {
  if (progress.phase === "hashing") {
    return `<p class="ds-list-sub">Préparation du fichier…</p>`;
  }
  const total = progress.totalBytes === 0 ? 1 : progress.totalBytes;
  const percent = Math.round((progress.uploadedBytes / total) * 100);
  const label =
    progress.phase === "uploading"
      ? `Envoi… ${percent} %`
      : progress.phase === "completing"
        ? "Finalisation…"
        : "Envoyé.";
  return dsProgress(progress.uploadedBytes, total, label);
}

/* ------------------------------------------------------------------ */
/* Page complète.                                                      */
/* ------------------------------------------------------------------ */

export interface TransfersPageData {
  identity?: AuthIdentity | null;
  transfers: Transfer[];
  state: TransfersViewState;
  ctx: TransfersFilterContext;
  userNameById: ReadonlyMap<string, string>;
  projects: Project[];
  consumption: TransferConsumption | null;
  tasks: Task[];
  directory: StudioDirectory;
  draft: UploadDraft | null;
  expert: boolean;
  problems: string[];
}

export function transfersPageHtml(data: TransfersPageData): string {
  const quotaFull = isQuotaFull(data.consumption);
  const header = dsPageHeader(
    "Fichiers",
    "Envoyez un fichier à une personne ou à toute l'équipe, retrouvez ce qu'on vous a envoyé.",
    [{ label: "Envoyer un fichier", id: "transfer-upload-open", variant: "primary", disabled: quotaFull }],
  );
  const degraded =
    data.problems.length === 0
      ? ""
      : `<div class="transfers-notice transfers-notice--warning" role="status">Données partielles : ${esc(data.problems.join(" · "))} — la liste reste consultable.</div>`;
  const visible = visibleTransfersView(data.transfers, data.state, data.ctx, data.userNameById);
  const toolbar =
    data.transfers.length === 0 ? "" : transfersToolbarHtml(data.transfers, data.state, visible.length, data.ctx);
  const send =
    `<section class="transfer-send" aria-label="Envoyer un fichier">${uploadPageBodyHtml(data.projects, data.consumption, data.directory, data.draft)}</section>`;
  const body =
    data.transfers.length === 0
      ? transfersEmptyHtml()
      : transfersTabsHtml(data.transfers, data.state, data.ctx, data.userNameById, toolbar) +
        (visible.length === 0 ? transfersNoMatchHtml() : "") +
        `<p class="ds-list-sub">Un fichier temporaire est supprimé automatiquement au bout de 7 jours.</p>`;
  const drawer = dsDrawerHtml({
    id: "transfer-drawer",
    title: "Détail du fichier",
    body: `<div id="transfer-drawer-body"></div>`,
    actions: [{ label: UI_LABEL.close, variant: "primary" }],
  });
  const modal = dsModalHtml({
    id: "transfer-upload",
    title: "Envoyer un fichier",
    body: uploadModalBodyHtml(data.projects, data.consumption, data.directory, data.tasks, data.draft),
    actions: [{ label: UI_LABEL.cancel }],
  });
  return (
    `<div class="transfers">${header}${degraded}` +
    `${storageLimitHtml(data.consumption)}${storageCardHtml(data.consumption)}` +
    `${send}` +
    `<div id="transfers-list">${body}</div>` +
    `${drawer}${modal}</div>`
  );
}

/* ------------------------------------------------------------------ */
/* Rendu + liaison DOM (aucun handler inline, contrainte CSP).         */
/* ------------------------------------------------------------------ */

/** Brouillon d'envoi conservé en mémoire de page (choix + clé d'idempotence). */
let lastDraft: UploadDraft | null = null;

export function resetTransfersDraftForTests(): void {
  lastDraft = null;
}

export async function renderTransfers(root: HTMLElement, ctx: TransfersContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="transfers">${dsPageHeader("Fichiers", "Envoyez un fichier à une personne ou à toute l'équipe.")}` +
      dsStateHtml("empty", {
        title: UI_LABEL.signInRequired,
        message: "Connectez-vous pour voir les fichiers de votre studio.",
      }) +
      `</div>`;
    return;
  }
  root.innerHTML = transfersLoadingHtml();

  const [transfersResult, projectsResult, tasksResult, consumptionResult, directoryResult, identity] = await Promise.all([
    settle(listTransfers(ctx.client)),
    settle(fetchProjects(ctx.client)),
    settle(listTasks(ctx.client, { limit: 100 })),
    settle(getConsumption(ctx.client)),
    settle(loadStudioDirectory(ctx.client)),
    fetchIdentity(ctx.client),
  ]);

  if (!transfersResult.ok) {
    root.innerHTML =
      `<div class="transfers">${dsPageHeader("Fichiers", "Envoyez un fichier à une personne ou à toute l'équipe.", [{ label: UI_LABEL.refresh, id: "transfers-reload" }])}` +
      dsStateHtml("error", {
        title: "Fichiers indisponibles",
        message: `Impossible de charger les fichiers : ${describeError(transfersResult.error)}`,
        action: { label: UI_LABEL.retry, id: "transfers-reload" },
      }) +
      `</div>`;
    root.querySelector("#transfers-reload")?.addEventListener("click", () => {
      void renderTransfers(root, ctx);
    });
    return;
  }

  const projects = projectsResult.ok ? projectsResult.value : [];
  const tasks: Task[] = tasksResult.ok ? tasksResult.value : [];
  const directory: StudioDirectory = directoryResult.ok
    ? directoryResult.value
    : { members: [], unavailable: "Annuaire des membres indisponible." };
  const problems: string[] = [];
  if (!projectsResult.ok) problems.push(`projets indisponibles (${describeError(projectsResult.error)})`);
  if (!tasksResult.ok) problems.push(`tâches indisponibles (${describeError(tasksResult.error)})`);
  if (!consumptionResult.ok) problems.push(`quota indisponible (${describeError(consumptionResult.error)})`);
  if (directory.unavailable !== null) problems.push(directory.unavailable);

  const userNameById = new Map<string, string>();
  for (const member of directory.members) {
    if (!userNameById.has(member.user_id)) userNameById.set(member.user_id, memberDisplayName(member));
  }

  const now = Date.now();
  const ctxFilter: TransfersFilterContext = {
    now,
    projectNameById: new Map(projects.map((project) => [project.id, project.name])),
    taskTitleById: new Map(tasks.map((task) => [task.id, task.title])),
  };
  const data: TransfersPageData = {
    identity,
    transfers: transfersResult.value,
    // Le brouillon ne présélectionne que les formulaires, jamais les filtres.
    // En cours est sélectionné s'il n'est pas vide (geste principal).
    state: {
      ...initialTransfersViewState(),
      tab: resolveInitialTransfersTab(transfersResult.value, now),
    },
    ctx: ctxFilter,
    userNameById,
    projects,
    consumption: consumptionResult.ok ? consumptionResult.value : null,
    tasks,
    directory,
    draft: lastDraft,
    expert: loadUiMode() === "expert",
    problems,
  };
  // Le brouillon ne présélectionne que les formulaires, jamais les filtres.
  root.innerHTML = transfersPageHtml(data);
  bindTransfers(root, ctx, data);
}

function refreshList(root: HTMLElement, ctx: TransfersContext, data: TransfersPageData, refocusTab = false): void {
  const visible = visibleTransfersView(data.transfers, data.state, data.ctx, data.userNameById);
  const list = root.querySelector("#transfers-list");
  if (list !== null) {
    list.innerHTML =
      data.transfers.length === 0
        ? transfersEmptyHtml()
        : transfersTabsHtml(
            data.transfers,
            data.state,
            data.ctx,
            data.userNameById,
            transfersToolbarHtml(data.transfers, data.state, visible.length, data.ctx),
          ) + (visible.length === 0 ? transfersNoMatchHtml() : "");
  }
  bindToolbar(root, ctx, data);
  bindListButtons(root, ctx, data);
  bindDownloadButtons(root, root, ctx);
  if (refocusTab) {
    root.querySelector<HTMLElement>(`[data-ds-tab="${data.state.tab}"]`)?.focus();
  }
}

function setUploadError(root: HTMLElement, message: string): void {
  const node = root.querySelector("[data-upload-error]");
  if (node === null) return;
  node.textContent = message;
  if (message !== "" && node instanceof HTMLElement) focusDsErrorBox(node);
}

/**
 * Fiche 16 / N4 : une limite du plan n'est pas une simple ligne d'erreur —
 * la carte dit ce qui est bloqué, ce qui reste possible et ouvre l'abonnement.
 */
function setUploadLimit(root: HTMLElement, error: unknown, client?: StudioClient): boolean {
  const limit = planLimitFromError(error);
  const host = root.querySelector<HTMLElement>("[data-upload-limit]");
  if (host === null) return false;
  if (limit === null) {
    host.innerHTML = "";
    return false;
  }
  const storage = limit.limit === "storage_bytes";
  // `root` est le formulaire : la modale d'envoi est son ancêtre.
  const modal = root.closest<HTMLElement>("#transfer-upload");
  const card = planLimitHtml(limit, storage ? { secondary: { label: "Libérer de l'espace", id: "plan-limit-free" } } : {});
  // N4 « Stockage · dialogue à l'envoi » : depuis la page, la carte s'ouvre en dialogue.
  const dialog = storage && modal === null;
  host.innerHTML = dialog
    ? `<div class="ds-overlay" id="transfer-limit" hidden><div class="ds-modal" role="dialog" aria-modal="true" aria-label="Stockage plein">${card}` +
      `<div class="ds-dialog-actions"><button class="ds-btn" type="button" id="plan-limit-close">${UI_LABEL.close}</button></div></div></div>`
    : card;
  if (dialog) {
    openDsDialog(host, "transfer-limit");
    host.querySelector<HTMLElement>("#plan-limit-subscribe")?.focus();
  }
  const dismiss = (): void => {
    if (modal?.parentElement) closeDsDialog(modal.parentElement, "transfer-upload");
    host.innerHTML = "";
  };
  host.querySelector("#plan-limit-close")?.addEventListener("click", dismiss);
  host.querySelector("#plan-limit-free")?.addEventListener("click", () => {
    dismiss();
    location.hash = "#/transfers";
  });
  if (client !== undefined) void addPlanOwnerContact(host, client);
  return true;
}

/** Erreur de téléchargement à l'endroit du clic + notification. */
function reportDownloadError(scope: ParentNode, root: HTMLElement, error: unknown): void {
  const gone = error instanceof ApiError && error.errorCode === "transfer_deleted";
  const message = gone
    ? "Ce fichier a été supprimé."
    :
    error instanceof ApiError && error.status === 403
      ? "Téléchargement refusé : vos droits sur ce fichier ont changé."
      : error instanceof ApiError && error.errorCode === "storage_unavailable"
        ? "Le stockage est indisponible : le fichier n'a pas pu être récupéré."
        : transferErrorMessage(error);
  const box = scope.querySelector<HTMLElement>("[data-transfer-download-error]");
  if (box !== null) {
    box.textContent = gone ? message : `${message} Cliquez à nouveau sur « Télécharger » pour réessayer.`;
  }
  dsNotify(`Échec du téléchargement : ${message}`, "danger");
}

function bindToolbar(root: HTMLElement, ctx: TransfersContext, data: TransfersPageData): void {
  const search = root.querySelector<HTMLInputElement>("#transfers-search");
  search?.addEventListener("input", () => {
    data.state.query = search.value;
    refreshList(root, ctx, data);
    const again = root.querySelector<HTMLInputElement>("#transfers-search");
    if (again !== null) {
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    }
  });
  const category = root.querySelector<HTMLSelectElement>("[data-transfers-category]");
  category?.addEventListener("change", () => {
    data.state.category = category.value as TransfersViewState["category"];
    refreshList(root, ctx, data);
    root.querySelector<HTMLElement>("[data-transfers-category]")?.focus();
  });
  const project = root.querySelector<HTMLSelectElement>("[data-transfers-project]");
  project?.addEventListener("change", () => {
    data.state.projectId = project.value;
    refreshList(root, ctx, data);
    root.querySelector<HTMLElement>("[data-transfers-project]")?.focus();
  });
  root.querySelector("[data-reset]")?.addEventListener("click", () => {
    data.state = initialTransfersViewState();
    refreshList(root, ctx, data);
  });
  root.querySelector('[data-ds-tabs="transfers-tabs"]')?.addEventListener("click", (event) => {
    const tab = (event.target as Element).closest("[data-ds-tab]");
    if (tab === null) return;
    const next = tab.getAttribute("data-ds-tab") as TransfersTab | null;
    if (next === null || next === data.state.tab) return;
    data.state.tab = next;
    refreshList(root, ctx, data, true);
  });
  initDsTabs(root, "transfers-tabs");
  // Les flèches changent l'onglet dans le DOM (initDsTabs) : la mémoire de vue
  // suit, sinon une recherche ramènerait l'ancien onglet.
  root.querySelector('[data-ds-tabs="transfers-tabs"] [role="tablist"]')?.addEventListener("keydown", (event) => {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes((event as KeyboardEvent).key)) return;
    const selected = (event.currentTarget as Element).querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    const next = selected?.getAttribute("data-ds-tab") as TransfersTab | null;
    if (next !== null) data.state.tab = next;
  });
}

function bindDownloadButtons(scope: ParentNode, root: HTMLElement, ctx: TransfersContext): void {
  scope.querySelectorAll<HTMLButtonElement>("[data-transfer-download]").forEach((button) => {
    button.addEventListener("click", () => {
      button.disabled = true;
      const id = button.getAttribute("data-transfer-download") ?? "";
      downloadUrl(ctx.client, id)
        .then(({ download_url }) => {
          window.open(download_url, "_blank", "noopener");
        })
        .catch((error: unknown) => {
          const row = button.closest("li.transfer-row, .transfer-drawer-summary");
          reportDownloadError(row ?? scope, root, error);
        })
        .finally(() => {
          button.disabled = false;
        });
    });
  });
}

function bindListButtons(root: HTMLElement, ctx: TransfersContext, data: TransfersPageData): void {
  root.querySelectorAll<HTMLButtonElement>("[data-transfer-details]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.getAttribute("data-transfer-details") ?? "";
      const transfer = data.transfers.find((candidate) => candidate.id === id);
      if (transfer === undefined) return;
      const body = root.querySelector("#transfer-drawer-body");
      if (body === null) return;
      body.innerHTML = transferDrawerBodyHtml(transfer, data.ctx, data.userNameById, data.identity ?? null, data.expert);
      bindDownloadButtons(body, root, ctx);
      bindDeleteTransfer(body, root, ctx, data, transfer);
      openDsDialog(root, "transfer-drawer", button);
    });
  });
}

function bindDeleteTransfer(body: Element, root: HTMLElement, ctx: TransfersContext, data: TransfersPageData, transfer: Transfer): void {
  const open = body.querySelector<HTMLButtonElement>("[data-transfer-delete]");
  const confirmation = body.querySelector<HTMLElement>("[data-transfer-delete-confirm]");
  const submit = body.querySelector<HTMLButtonElement>("[data-transfer-delete-submit]");
  const cancel = body.querySelector<HTMLButtonElement>("[data-transfer-delete-cancel]");
  const errorBox = body.querySelector<HTMLElement>("[data-transfer-delete-error]");
  if (open === null || confirmation === null || submit === null || cancel === null || errorBox === null) return;
  open.addEventListener("click", () => {
    confirmation.hidden = false;
    open.hidden = true;
    cancel.focus();
  });
  cancel.addEventListener("click", () => {
    confirmation.hidden = true;
    open.hidden = false;
    errorBox.textContent = "";
    open.focus();
  });
  submit.addEventListener("click", async () => {
    if (submit.disabled) return;
    submit.disabled = true;
    cancel.disabled = true;
    errorBox.textContent = "";
    try {
      await deleteTransfer(ctx.client, transfer.id);
      let deleted: Transfer = { ...transfer, status: "deleted" };
      let refreshed = true;
      try {
        deleted = await getTransfer(ctx.client, transfer.id);
      } catch {
        refreshed = false;
      }
      data.transfers = data.transfers.map((item) => item.id === transfer.id ? deleted : item);
      refreshList(root, ctx, data);
      await refreshStorageState(root, ctx, data);
      body.innerHTML = transferDrawerBodyHtml(deleted, data.ctx, data.userNameById, data.identity ?? null, data.expert);
      dsNotify(`Fichier « ${transfer.filename} » supprimé.`, "success");
      if (!refreshed) body.insertAdjacentHTML("afterbegin", `<p role="status" class="ds-notice ds-notice--warning">Suppression effectuée. Les dates de l'historique n'ont pas pu être rechargées ; actualisez la page pour les consulter.</p>`);
      const title = body.querySelector<HTMLElement>("h3");
      title?.setAttribute("tabindex", "-1");
      title?.focus();
    } catch (error) {
      const message = error instanceof ApiError && error.status === 403
        ? "Suppression refusée : vous devez être l'expéditeur ou un administrateur autorisé sur ce projet."
        : error instanceof ApiError && error.errorCode === "storage_unavailable"
          ? "Le stockage est indisponible. Le fichier n'a pas été marqué supprimé ; réessayez."
          : transferErrorMessage(error);
      errorBox.textContent = `Suppression impossible : ${message}`;
      focusDsErrorBox(errorBox);
    } finally {
      submit.disabled = false;
      cancel.disabled = false;
    }
  });
}

function bindUploadOpen(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>("[data-transfer-upload-open], #transfer-upload-open, #transfers-empty-upload").forEach((button) => {
    button.addEventListener("click", () => openDsDialog(root, "transfer-upload", button));
  });
}

/** E6 « Libérer de l'espace » : mène à la liste pour supprimer un fichier. */
function bindFreeSpace(root: HTMLElement): void {
  root.querySelector("#transfer-free-space")?.addEventListener("click", () => {
    const list = root.querySelector<HTMLElement>("#transfers-list");
    list?.scrollIntoView({ block: "start" });
    root.querySelector<HTMLElement>("[data-transfer-details]")?.focus();
  });
}

/**
 * Après une suppression, le quota du studio a changé : carte, bandeau et
 * bouton d'envoi suivent sans recharger la page.
 */
async function refreshStorageState(root: HTMLElement, ctx: TransfersContext, data: TransfersPageData): Promise<void> {
  let consumption: TransferConsumption | null;
  try {
    consumption = await getConsumption(ctx.client);
  } catch {
    consumption = null;
  }
  data.consumption = consumption;
  root.querySelector("[data-storage-quota]")?.replaceWith(storageCardHtml(consumption));
  const banner = root.querySelector("[data-storage-full]");
  const nextBanner = storageLimitHtml(consumption);
  if (banner !== null) {
    if (nextBanner === "") banner.remove();
    else banner.outerHTML = nextBanner;
  } else if (nextBanner !== "") {
    root.querySelector("[data-storage-quota]")?.insertAdjacentHTML("beforebegin", nextBanner);
  }
  const full = isQuotaFull(consumption);
  const open = root.querySelector<HTMLButtonElement>("#transfer-upload-open");
  if (open !== null) {
    open.disabled = full;
    if (full) open.setAttribute("aria-disabled", "true");
    else open.removeAttribute("aria-disabled");
  }
  root.querySelectorAll<HTMLButtonElement>('form[data-upload] button[type="submit"]').forEach((button) => {
    button.disabled = full;
  });
  bindFreeSpace(root);
}

interface PendingUpload {
  /** Fichier et champs de la tentative : un changement impose une nouvelle déclaration. */
  match: string;
  key: string;
  declared: Transfer | null;
  file: File;
  resume?: ResumeState;
}

/**
 * Reprise d'envoi après rechargement : seule la clé d'idempotence et l'upload_id survivent
 * (sessionStorage, par onglet). Le fichier n'est pas conservable : il faut le rechoisir, la
 * correspondance se fait sur nom, taille et champs du formulaire.
 */
const RESUME_STORAGE_KEY = "studio.transfers.upload-resume";

export interface StoredResume {
  match: string;
  key: string;
  uploadId?: string;
}

export function resumeMatch(file: File, fields: readonly string[]): string {
  return JSON.stringify([file.name, file.size, file.lastModified, ...fields]);
}

export function loadStoredResume(match: string): StoredResume | null {
  try {
    const raw = sessionStorage.getItem(RESUME_STORAGE_KEY);
    const stored = raw === null ? null : (JSON.parse(raw) as StoredResume);
    return stored !== null && stored.match === match && typeof stored.key === "string" ? stored : null;
  } catch {
    return null;
  }
}

export function saveStoredResume(stored: StoredResume | null): void {
  try {
    if (stored === null) sessionStorage.removeItem(RESUME_STORAGE_KEY);
    else sessionStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // shortcut: stockage indisponible (navigation privée, quota), la reprise reste en mémoire seulement.
  }
}

function bindUploadForm(root: HTMLElement, ctx: TransfersContext, data: TransfersPageData): void {
  root.querySelectorAll<HTMLFormElement>("form[data-upload]").forEach((form) => {
    bindOneUploadForm(form, root, ctx, data);
  });
}

function bindOneUploadForm(form: HTMLFormElement, root: HTMLElement, ctx: TransfersContext, data: TransfersPageData): void {
  const fileInfo = form.querySelector<HTMLElement>("[data-file-info]");
  const fileNameMirror = form.querySelector<HTMLInputElement>('input[name="file_name"]');
  const fileInput = form.querySelector<HTMLInputElement>('input[type="file"]');
  const projectSelect = form.querySelector<HTMLSelectElement>('select[name="project_id"]');
  const quotaHost = form.querySelector<HTMLElement>("[data-quota]");
  const recipientSearch = form.querySelector<HTMLInputElement>('input[name="recipient_search"]');
  const recipientSelect = form.querySelector<HTMLSelectElement>('select[name="recipient_user_id"]');
  const categorySelect = form.querySelector<HTMLSelectElement>('select[name="category"]');
  const retention = form.querySelector<HTMLElement>("[data-retention]");
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  const progress = form.querySelector<HTMLElement>("[data-upload-progress]");
  const retry = form.querySelector<HTMLButtonElement>("[data-upload-retry]");
  let pending: PendingUpload | null = null;

  const showFile = (file: File | undefined): void => {
    if (submit !== null && form.hasAttribute("data-upload-inline")) submit.hidden = file === undefined;
    if (fileInfo === null) return;
    fileInfo.textContent =
      file === undefined
        ? ""
        : file.size === 0
          ? `${file.name} — fichier vide, rien à envoyer.`
          : `${file.name} — ${humanBytes(file.size)}.`;
    if (fileNameMirror !== null) fileNameMirror.value = file?.name ?? "";
  };

  const showRetention = (): void => {
    if (retention === null) return;
    retention.textContent = transferRetentionNote(
      (categorySelect?.value as TransferCategory | undefined) ?? "temporary",
    );
  };
  showRetention();

  const dropzone = form.querySelector<HTMLElement>("[data-dropzone]");
  const choose = form.querySelector<HTMLButtonElement>("[data-choose-file]");
  choose?.addEventListener("click", () => fileInput?.click());
  dropzone?.addEventListener("dragover", (event) => {
    event.preventDefault();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
    dropzone.classList.add("is-dragover");
  });
  dropzone?.addEventListener("dragleave", () => dropzone.classList.remove("is-dragover"));
  dropzone?.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-dragover");
    const file = event.dataTransfer?.files?.[0];
    if (fileInput !== null && file !== undefined) {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      fileInput.files = transfer.files;
      showFile(file);
      pending = null;
      if (retry !== null) retry.hidden = true;
    }
  });

  fileInput?.addEventListener("change", () => {
    showFile(fileInput.files?.[0]);
    pending = null;
    if (retry !== null) retry.hidden = true;
  });

  recipientSearch?.addEventListener("input", () => {
    if (recipientSelect === null) return;
    const needle = recipientSearch.value.trim().toLowerCase();
    const current = recipientSelect.value;
    const matching =
      needle === ""
        ? data.directory.members
        : data.directory.members.filter((member) =>
            `${member.display_name ?? ""}\n${member.email ?? ""}`.toLowerCase().includes(needle),
          );
    const keep = matching.some((member) => member.user_id === current) ? current : "";
    recipientSelect.innerHTML = recipientOptionsHtml(data.directory.members, keep, needle);
    const emptyNote = form.querySelector("[data-recipient-empty]");
    if (matching.length === 0) {
      if (emptyNote === null) {
        recipientSelect.insertAdjacentHTML("afterend", `<p class="ds-list-sub" data-recipient-empty role="status">Aucun nom ne correspond : élargissez la recherche ou choisissez « Toute l'équipe ».</p>`);
      }
    } else {
      emptyNote?.remove();
    }
  });

  projectSelect?.addEventListener("change", () => {
    const projectId = projectSelect.value === "" ? undefined : projectSelect.value;
    const quotaLine = form.querySelector("[data-quota-line]");
    if (quotaHost !== null) quotaHost.innerHTML = `<p class="ds-list-sub">Quota : chargement…</p>`;
    void getConsumption(ctx.client, projectId)
      .then((consumption) => {
        if (quotaHost !== null) quotaHost.outerHTML = quotaBarHtml(consumption);
        if (quotaLine !== null) quotaLine.textContent = quotaAvailabilityLine(consumption);
        if (submit !== null) submit.disabled = isQuotaFull(consumption);
        if (retry !== null) retry.disabled = isQuotaFull(consumption);
      })
      .catch(() => {
        if (quotaHost !== null) quotaHost.outerHTML = quotaBarHtml(null);
        if (quotaLine !== null) quotaLine.textContent = quotaAvailabilityLine(null);
        if (submit !== null) submit.disabled = false;
      });
  });

  categorySelect?.addEventListener("change", showRetention);

  let attempt = 0;
  const runUpload = (): void => {
    const currentAttempt = ++attempt;
    setUploadError(form, "");
    setUploadLimit(form, null);
    if (progress !== null) progress.innerHTML = "";
    if (retry !== null) retry.hidden = true;
    const file = fileInput?.files?.[0] ?? pending?.file;
    if (file === undefined || file.size === 0) {
      setUploadError(form, "Choisissez un fichier non vide.");
      return;
    }
    const recipientId = recipientSelect?.value ?? "";
    const projectId = projectSelect?.value ?? "";
    const taskId = form.querySelector<HTMLSelectElement>('select[name="task_id"]')?.value ?? "";
    const category = ((categorySelect?.value ?? "temporary") || "temporary") as TransferCategory;

    if (submit !== null) submit.disabled = true;
    if (retry !== null) retry.disabled = true;
    if (progress !== null) {
      progress.innerHTML = uploadProgressHtml({ phase: "hashing", uploadedBytes: 0, totalBytes: file.size });
    }

    const match = resumeMatch(file, [projectId, recipientId, taskId, category]);
    if (pending !== null && pending.match !== match) pending = null;

    void (async () => {
      const stored = pending === null ? loadStoredResume(match) : null;
      let key = pending?.key ?? stored?.key ?? newIdempotencyKey();
      const resumed = pending !== null || stored !== null;
      let declared = pending?.declared ?? null;
      let resume: ResumeState = pending?.resume ?? (stored?.uploadId === undefined ? {} : { uploadId: stored.uploadId });
      // Écrit avant l'envoi et à chaque morceau : un rechargement ne passe pas par le `catch`.
      const remember = (): void =>
        saveStoredResume({ match, key, ...(resume.uploadId === undefined ? {} : { uploadId: resume.uploadId }) });
      // Après un échec, les morceaux encore en vol n'écrivent plus rien.
      let over = false;
      const input = {
        project_id: projectId === "" ? null : projectId,
        task_id: taskId === "" ? null : taskId,
        recipient_user_id: recipientId === "" ? null : recipientId,
        category,
        filename: file.name,
        content_type: file.type === "" ? "application/octet-stream" : file.type,
        size_bytes: file.size,
      };
      try {
        if (declared === null) {
          // Envoi interrompu par un rechargement : même fichier → reprise des parties manquantes.
          const found = await findResumableUpload(ctx.client, file).catch(() => null);
          // Reprise seulement si l'envoi vise les mêmes destinataire, projet, tâche et catégorie.
          const same = found !== null &&
            (found.transfer.recipient_user_id ?? "") === recipientId &&
            (found.transfer.project_id ?? "") === projectId &&
            (found.transfer.task_id ?? "") === taskId &&
            found.transfer.category === category;
          if (found !== null && !same) clearUploadResume(found.transfer.id);
          if (found !== null && same) {
            declared = found.transfer;
            resume = found.resume;
          }
        }
        if (declared === null) {
          // N4 : sans vérification de l'espace, par prudence, rien n'est lancé.
          if (progress !== null) progress.innerHTML = `<p class="ds-list-sub" role="status">Vérification de l'espace disponible…</p>`;
          try {
            await getConsumption(ctx.client, projectId === "" ? undefined : projectId);
          } catch (error) {
            if (progress !== null) progress.innerHTML = "";
            // 403 = droit d'accès (DEC-0103), pas une panne : le dire, la déclaration serait refusée aussi.
            setUploadError(
              form,
              error instanceof ApiError && error.status === 403
                ? `Envoi impossible : vous n'avez accès à ${projectId === "" ? "aucun projet de ce studio" : "ce projet"}. Demandez à un administrateur du studio de vous y ajouter, puis réessayez.`
                : "Impossible de vérifier l'espace disponible. Par prudence, l'envoi n'est pas lancé. Réessayez dans un instant.",
            );
            if (retry !== null) {
              retry.hidden = false;
              retry.disabled = false;
            }
            if (submit !== null) submit.disabled = false;
            return;
          }
          remember();
          declared = await createTransfer(ctx.client, input, key);
        }
        // La clé rejouée rend la déclaration d'origine : son état réel se relit.
        const current = resumed ? await getTransfer(ctx.client, declared.id) : null;
        if (current?.status === "deleted" || current?.status === "expired") {
          key = newIdempotencyKey();
          delete resume.uploadId;
          declared = null;
          remember();
          declared = await createTransfer(ctx.client, input, key);
        }
        const done = current?.status === "ready" || current?.status === "downloaded"
          ? current
          : await uploadTransfer(ctx.client, declared, file, (state) => {
              if (over) return;
              remember();
              if (progress !== null) progress.innerHTML = uploadProgressHtml(state);
            }, resume);
        lastDraft = { recipientId, projectId, taskId, category, fileName: file.name };
        pending = null;
        saveStoredResume(null);
        if (form.closest("#transfer-upload") !== null) {
          closeDsDialog(root, "transfer-upload");
        }
        dsNotify(`Fichier « ${done.filename} » envoyé à ${recipientId === "" ? "toute l'équipe" : "la personne choisie"}.`, "success");
        await renderTransfers(root, ctx);
        // La liste est repeinte : refocaliser l'envoi, jamais <body>.
        root.querySelector<HTMLElement>("[data-transfer-upload-open], #transfer-upload-open")?.focus();
      } catch (error) {
        // Reprise conservée : la déclaration et la clé sont réutilisées.
        // Si l'échec vient de la déclaration, elle sera rejouée à l'identique.
        over = true;
        if (declared !== null && file.size !== declared.size_bytes) {
          pending = { match, key: newIdempotencyKey(), declared: null, file };
          saveStoredResume(null);
        } else {
          pending = { match, key, declared, file, resume };
          remember();
        }
        const limited = setUploadLimit(form, error, ctx.client);
        const deletedMessage = "Ce fichier a été supprimé pendant l'envoi. « Reprendre l'envoi » le renvoie comme un nouveau fichier.";
        const deleted = error instanceof ApiError && error.errorCode === "transfer_deleted";
        setUploadError(form, limited ? "" : deleted
          ? deletedMessage
          : `${transferErrorMessage(error)} L'envoi est conservé : vérifiez le fichier puis choisissez « Reprendre l'envoi ».`);
        if (progress !== null) progress.innerHTML = "";
        if (retry !== null) {
          retry.hidden = false;
          retry.disabled = false;
        }
        if (submit !== null) submit.disabled = false;
        // En multipart, la suppression ne se voit que côté stockage (PUT refusé) : relire le transfert.
        if (limited || deleted || declared === null) return;
        const reread = await getTransfer(ctx.client, declared.id).catch(() => null);
        if (currentAttempt === attempt && reread?.status === "deleted") setUploadError(form, deletedMessage);
      }
    })();
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    runUpload();
  });
  retry?.addEventListener("click", () => runUpload());
}

function bindTransfers(root: HTMLElement, ctx: TransfersContext, data: TransfersPageData): void {
  root.querySelector("#transfers-reload")?.addEventListener("click", () => {
    void renderTransfers(root, ctx);
  });
  bindToolbar(root, ctx, data);
  bindListButtons(root, ctx, data);
  bindDownloadButtons(root, root, ctx);
  bindUploadOpen(root);
  bindFreeSpace(root);
  bindUploadForm(root, ctx, data);
}
