/**
 * Fiche N7 — Export et suppression d'un studio (docs/maquettes-atelier/nouveaux.html).
 *
 * « Le client possède ses données » : export complet d'abord, suppression
 * confirmée ensuite (dialogue de conséquences, nom à retaper, délai de grâce
 * de 14 jours annulable). Jamais de suppression silencieuse.
 *
 * Contrat : POST /studios/{id}/exports -> {id} ; GET /studios/{id}/exports/{eid}
 * -> {download_url, expires_at} (lien pré-signé court) ; POST /studios/{id}/deletion
 * {confirm_slug} -> {deletion_scheduled_at} ; DELETE /studios/{id}/deletion annule
 * pendant le délai. L'export est permis dans tous les états (limite, suspendu) ;
 * la suppression est réservée au propriétaire.
 *
 * Les chiffres du dialogue de conséquences (projets, notes, volume) sont des
 * illustrations de la maquette : aucun endpoint de statistiques n'existe dans
 * le contrat — le texte par défaut est celui de la fiche.
 */
import { describeError, esc, fmtTime } from "../ui";
import { ApiError, parseErrorBody, type StudioClient } from "../api";
import { confirmDs } from "../ds/confirm";
import {
  dsEmptyState,
  dsField,
  dsModalHtml,
  dsNotify,
  dsSkeleton,
  dsTechDetails,
  focusDsErrorBox,
  openDsDialog,
} from "../ds/ds";
import { dsIcon } from "../ds/lot1";
import { getActiveStudio } from "../studioStore";
import { SINGLE_STUDIO_FALLBACK } from "../studiosApi";
import { settingsPageHeader } from "./settings";
import type { components } from "../openapi-schema";
import {
  cancelStudioDeletion,
  createStudioExport,
  getStudio,
  getStudioExport,
  scheduleStudioDeletion,
  type Studio,
} from "../studioLifecycleApi";
import { formatDayLabel } from "../studioLifecycleFormat";
import "./studioLifecycle.css";

export interface StudioDataContext {
  baseUrl: string;
  authed: boolean;
  /** Lecture du journal break-glass (propriétaire / administrateur). */
  client?: StudioClient;
}

export type BreakGlassAuditRead = components["schemas"]["BreakGlassAuditRead"];
export type BreakGlassRequestRead = components["schemas"]["BreakGlassRequestRead"];

/**
 * État du journal d'accès : lecture réservée, chargement, erreur, vide ou
 * entrées. `canDecide` distingue le propriétaire (accorde, refuse, révoque)
 * de l'administrateur (lit seulement), conformément à DEC-0384.
 */
export interface AccessJournal {
  canRead: boolean;
  canDecide?: boolean;
  events: BreakGlassAuditRead[];
  /** Demandes break-glass ; absent = contrat non interrogé (tests/ancien rendu). */
  requests?: BreakGlassRequestRead[];
  loading?: boolean;
  error?: string;
}

const ACCESS_EVENT_LABEL: Record<string, string> = {
  requested: "Demande d'accès",
  approved: "Accès accordé",
  denied: "Accès refusé",
  expired: "Accès expiré",
  revoked: "Accès révoqué",
};

const BREAK_GLASS_SCOPE_LABEL: Record<string, string> = {
  metadata: "métadonnées du studio, sans contenu",
  support: "journaux techniques pour l'assistance, sans contenu",
};

/** Fenêtre de décision côté serveur (REQUEST_WINDOW : 24 h). */
const BREAK_GLASS_REQUEST_WINDOW_MS = 24 * 3600 * 1000;

function scopeLabel(scope: string): string {
  return BREAK_GLASS_SCOPE_LABEL[scope] ?? `portée inconnue (${scope})`;
}

/** Durée restante lisible ; `null` quand la fenêtre est close. Pur (tests). */
export function breakGlassRemaining(expiresAt: string | null, now: Date = new Date()): string | null {
  if (expiresAt === null) return null;
  const remainingMs = new Date(expiresAt).getTime() - now.getTime();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${String(minutes).padStart(2, "0")}`;
}

/** « Demande en attente · à accorder ou refuser » (fiche N6). */
export function pendingBreakGlassHtml(
  request: BreakGlassRequestRead,
  canDecide = false,
  now: Date = new Date(),
): string {
  const deadline = Date.parse(request.requested_at) + BREAK_GLASS_REQUEST_WINDOW_MS;
  const lapse = Number.isFinite(deadline) ? breakGlassRemaining(new Date(deadline).toISOString(), now) : null;
  const lapsed = Number.isFinite(deadline) && lapse === null;
  const expiry = lapsed
    ? "Cette demande a expiré."
    : lapse === null
      ? "Une demande non traitée expire seule au bout de 24 heures."
      : `Une demande non traitée expire seule : il reste ${lapse}.`;
  const decisions = lapsed
    ? ""
    : canDecide === false
      ? `<p class="ds-list-sub" role="note">Seul le propriétaire accorde ou refuse un accès.</p>`
      : `<div class="studio-actions">` +
        `<button type="button" class="ds-btn ds-btn--primary" data-bg-approve="${esc(request.id)}">Accorder…</button>` +
        `<button type="button" class="ds-btn" data-bg-deny="${esc(request.id)}">Refuser</button></div>`;
  return (
    `<section class="ds-card" data-break-glass-pending="${esc(request.id)}" aria-label="Demande d'accès d'exception">` +
    `<h2>Le support demande un accès d'exception</h2>` +
    `<p class="ds-list-sub">Motif : « ${esc(request.reason)} » · Portée demandée : ${esc(scopeLabel(request.scope))} · ` +
    `${expiry}</p>` +
    decisions +
    `</section>`
  );
}

/** « Accès en cours · compte à rebours et révocation » (fiche N6). */
export function activeBreakGlassHtml(
  request: BreakGlassRequestRead,
  canDecide = false,
  now: Date = new Date(),
): string {
  const remaining = breakGlassRemaining(request.expires_at ?? null, now);
  if (remaining === null) return "";
  const actions =
    canDecide === false
      ? `<p class="ds-list-sub" role="note">Seul le propriétaire peut mettre fin à cet accès.</p>`
      : `<div class="studio-actions"><button type="button" class="ds-btn ds-btn--danger" data-bg-revoke="${esc(request.id)}">Mettre fin maintenant</button></div>`;
  return (
    `<section class="ds-card" data-break-glass-active="${esc(request.id)}" aria-label="Accès d'exception actif">` +
    `<h2>Accès d'exception actif — il reste ${esc(remaining)}</h2>` +
    `<p class="ds-list-sub">Le support consulte : ${esc(scopeLabel(request.scope))}. Chaque consultation est journalisée.</p>` +
    actions +
    `</section>`
  );
}

/** Cartes « demande en attente » puis « accès en cours », avant le journal. */
export function breakGlassRequestsHtml(journal: AccessJournal, now: Date = new Date()): string {
  if (!journal.canRead || journal.loading === true || journal.error !== undefined) return "";
  const requests = journal.requests ?? [];
  const pending = requests
    .filter((request) => request.status === "requested")
    .map((request) => pendingBreakGlassHtml(request, journal.canDecide === true, now));
  const active = requests
    .filter((request) => request.status === "approved")
    .map((request) => activeBreakGlassHtml(request, journal.canDecide === true, now))
    .filter((html) => html !== "");
  return [...pending, ...active].join("");
}

/** Journal d'accès exceptionnel : chaque ligne dit qui, quand et quoi. */
export function accessJournalHtml(journal: AccessJournal, now: Date = new Date()): string {
  const intro =
    `<p class="ds-list-sub">Par défaut, personne chez Studi'OS ne lit le contenu de votre studio. ` +
    `Seuls des accès d'exception, accordés par vous, peuvent faire exception — et ils sont tous listés ci-dessous.</p>`;
  const guarantee =
    journal.canRead && journal.loading !== true && journal.error === undefined
      ? `<div class="ds-notice ds-notice--info" role="status"><strong>Sans votre accord, aucun accès n'est possible.</strong> ` +
        `Une demande non traitée expire seule au bout de 24 heures.</div>`
      : "";
  const roleNote =
    journal.canRead && journal.canDecide !== true
      ? `<p class="ds-list-sub" role="note">Seul le propriétaire accorde ou refuse un accès. Vous voyez le journal.</p>`
      : "";
  let body: string;
  if (!journal.canRead) {
    body = `<p class="ds-list-sub" role="note">Le journal d'accès est visible par le propriétaire et les administrateurs du studio.</p>`;
  } else if (journal.loading === true) {
    body = dsSkeleton(2);
  } else if (journal.error !== undefined) {
    body = `<div class="ds-notice ds-notice--danger" role="alert">Journal indisponible. ${esc(journal.error)}</div>`;
  } else if (journal.events.length === 0) {
    body = `<p class="ds-list-sub">Aucun accès exceptionnel enregistré. Si le support en demande un, vous le verrez ici, et rien ne se passera sans votre accord.</p>`;
  } else {
    body =
      `<ul class="ds-list">` +
      journal.events
        .map((event) => {
          const label = ACCESS_EVENT_LABEL[event.event] ?? "Accès exceptionnel";
          const request = journal.requests?.find((candidate) => candidate.id === event.request_id);
          const detail =
            request === undefined
              ? ""
              : ` · Portée : ${esc(scopeLabel(request.scope))} · Motif : « ${esc(request.reason)} »`;
          return (
            `<li class="ds-list-item"><div class="grow"><div class="ds-list-title">${esc(label)}</div>` +
            `<div class="ds-list-sub">${esc(event.actor)} · ${esc(fmtTime(event.at))}${detail}</div></div></li>`
          );
        })
        .join("") +
      `</ul>`;
  }
  return (
    breakGlassRequestsHtml(journal, now) +
    `<section class="ds-card" aria-label="Journal d'accès"><h2>Journal d'accès</h2>${intro}${guarantee}${roleNote}${body}</section>`
  );
}

/* ------------------------------------------------------------------ */
/* Décision break-glass (propriétaire)                                 */
/* ------------------------------------------------------------------ */

export const BREAK_GLASS_DIALOG_ID = "break-glass-approve-dialog";

/** Durées proposées : le serveur accepte 1 à 24 heures (BreakGlassApproval). */
export const BREAK_GLASS_HOURS: ReadonlyArray<number> = [1, 2, 4, 8, 12, 24];

/** Dialogue d'accord : durée bornée par le contrat, portée rappelée sans contenu. */
export function breakGlassApproveDialogHtml(): string {
  const options = BREAK_GLASS_HOURS.map(
    (hours) => `<option value="${hours}"${hours === 2 ? " selected" : ""}>${hours} heure${hours > 1 ? "s" : ""}</option>`,
  ).join("");
  return dsModalHtml({
    id: BREAK_GLASS_DIALOG_ID,
    title: "Accorder un accès d'exception",
    body:
      `<p>L'accès est limité dans le temps et dans sa portée : le support ne voit jamais le contenu de votre studio. ` +
      `Chaque consultation est journalisée, et vous pouvez y mettre fin à tout moment.</p>` +
      dsField(
        "break-glass-duration",
        "Durée de l'accès",
        `<select class="ds-select" id="FIELD" name="duration_hours">${options}</select>`,
      ),
    actions: [
      { label: "Annuler", id: "break-glass-cancel" },
      { label: "Accorder l'accès", id: "break-glass-confirm", variant: "primary" },
    ],
  });
}

export const DELETE_DIALOG_ID = "studio-delete-dialog";

/** Polling de l'export : le serveur prévient quand c'est prêt (fiche « prep »). */
export const EXPORT_POLL_INTERVAL_MS = 3000;
export const EXPORT_POLL_MAX_ATTEMPTS = 40;

/** Texte de conséquences par défaut — celui de la fiche (valeurs illustratives). */
export const DELETION_CONSEQUENCES_DEFAULT =
  "Seront effacés : tous les projets, notes, fichiers et l'historique du studio. " +
  "Les sauvegardes disparaissent à la fin de la rétention annoncée (30 jours). Vous pourrez annuler pendant le délai de grâce.";

export type StudioExportState =
  | { kind: "none" }
  | { kind: "preparing" }
  | { kind: "ready"; fileName: string; downloadUrl: string; size?: string }
  | { kind: "error"; message: string }
  | { kind: "limit" };

function bannerHtml(tone: "success" | "warning" | "danger", title: string, bodyHtml: string): string {
  const icon = tone === "success" ? "check" : "alert-triangle";
  return (
    `<div class="ds-banner ds-banner--${tone}" role="${tone === "danger" ? "alert" : "status"}">${dsIcon(icon, 20)}` +
    `<div class="ds-banner-body"><strong>${esc(title)}</strong><span>${bodyHtml}</span></div></div>`
  );
}

/** Carte « Exporter le studio » (état normal de la fiche). */
export function studioExportCardHtml(): string {
  return (
    `<section class="ds-card" aria-label="Exporter le studio"><h2>Exporter le studio</h2>` +
    `<p class="ds-list-sub">Une archive datée de tout votre studio : projets, notes, fichiers, journal. Le lien est valable 15 minutes.</p>` +
    `<div class="studio-actions"><button type="button" class="ds-btn ds-btn--primary" data-export-start>Préparer l'export</button></div></section>`
  );
}

/** Carte « Export en préparation » : squelette + permission de quitter. */
export function studioExportPreparingHtml(): string {
  return (
    `<section class="ds-card" aria-label="Export en préparation"><h2>Export en préparation</h2>` +
    `${dsSkeleton(2)}` +
    `<p class="ds-list-sub">Vous pouvez quitter cette page : nous vous prévenons quand c'est prêt.</p></section>`
  );
}

/** Bandeau « Export · prêt » : archive, lien de téléchargement, relance. */
export function studioExportReadyHtml(ready: { fileName: string; downloadUrl: string; size?: string }): string {
  const size = ready.size === undefined ? "" : ` · ${esc(ready.size)}`;
  return (
    bannerHtml(
      "success",
      "Votre export est prêt",
      `${esc(ready.fileName)}${size} · lien valable 15 minutes.` +
        `<div class="studio-banner-actions"><a class="ds-btn ds-btn--primary" href="${esc(ready.downloadUrl)}" data-export-download>Télécharger</a>` +
        `<button type="button" class="ds-btn" data-export-start>Préparer un nouvel export</button></div>`,
    ) + `<p class="ds-list-sub mono studio-tech-line">lien pré-signé court, une seule utilisation</p>`
  );
}

/** Bandeau « Erreur · export échoué » : rien n'a été modifié, détail replié. */
export function studioExportErrorHtml(message: string): string {
  return (
    bannerHtml(
      "danger",
      "Impossible de charger cette page",
      `L'export n'a pas pu être préparé. Rien n'a été modifié.` +
        `<div class="studio-banner-actions"><button type="button" class="ds-btn" data-export-start>Relancer l'export</button>` +
        `<button type="button" class="ds-btn ds-btn--ghost" data-export-detail>Voir le détail</button></div>`,
    ) + dsTechDetails([{ label: "Erreur", value: message }], "Détail de l'échec")
  );
}

/** Bandeau « Limite · 1 export à la fois ». */
export function studioExportLimitHtml(): string {
  return bannerHtml(
    "warning",
    "Un export est déjà en cours",
    `Un seul export à la fois. Le prochain sera possible dès que celui-ci sera terminé.` +
      `<div class="studio-banner-actions"><button type="button" class="ds-btn" data-export-progress>Voir l'avancement</button></div>`,
  );
}

/** État « Vide · rien à exporter ». */
export function studioDataEmptyHtml(): string {
  return (
    `<section class="ds-card"><div class="ds-empty ds-empty--illustrated" role="status">` +
    `<span class="ds-empty-art" aria-hidden="true">${dsIcon("inbox", 40)}</span>` +
    `<h3>Studio vide</h3><p>Il n'y a encore rien à exporter dans ce studio.</p></div></section>`
  );
}

/** Zone sensible « Supprimer le studio » : bordée danger, réservée au propriétaire. */
export function studioDangerZoneHtml(options: { isOwner: boolean }): string {
  const hint = options.isOwner
    ? "Effacement définitif après un délai de grâce de 14 jours. Réservé au propriétaire."
    : "Réservé au propriétaire.";
  const disabled = options.isOwner ? "" : ` disabled aria-disabled="true"`;
  return (
    `<section class="ds-card studio-card--danger" aria-label="Supprimer le studio"><h2>Supprimer le studio</h2>` +
    `<p class="ds-list-sub">${esc(hint)}</p>` +
    `<div class="studio-actions"><button type="button" class="ds-btn ds-btn--danger" data-delete-open${disabled}>Supprimer le studio…</button></div></section>`
  );
}

/** Bandeau « Délai de grâce · annulation possible ». */
export function studioDeletionGraceHtml(deletionScheduledAt: string): string {
  return bannerHtml(
    "warning",
    `Suppression programmée le ${formatDayLabel(deletionScheduledAt)}`,
    `Le studio est en lecture seule. Vous pouvez annuler jusqu'à cette date ; ensuite l'effacement est définitif.` +
      `<div class="studio-banner-actions"><button type="button" class="ds-btn ds-btn--primary" data-deletion-cancel>Annuler la suppression</button>` +
      `<button type="button" class="ds-btn" data-export-start>Exporter avant</button></div>`,
  );
}

/** Dialogue de conséquences (alertdialog) : nom à retaper avant confirmation. */
export function studioDeletionDialogHtml(studioName: string, consequences = DELETION_CONSEQUENCES_DEFAULT): string {
  const field = dsField(
    "delete-confirm-name",
    "Tapez le nom du studio pour confirmer",
    `<input class="ds-input" id="FIELD" name="confirm_name" type="text" autocomplete="off">`,
  );
  return (
    `<div class="ds-overlay" id="${DELETE_DIALOG_ID}" hidden><div class="ds-modal" role="alertdialog" aria-modal="true" ` +
    `aria-labelledby="${DELETE_DIALOG_ID}-title"><h2 id="${DELETE_DIALOG_ID}-title">Supprimer ${esc(studioName)} ?</h2>` +
    `<div><p>${esc(consequences)}</p>${field}` +
    `<div class="ds-dialog-actions">` +
    `<button type="button" class="ds-btn ds-btn--danger" data-delete-confirm disabled aria-disabled="true">Supprimer définitivement dans 14 jours</button>` +
    `<button type="button" class="ds-btn" data-ds-close>Annuler</button></div>` +
    `<div data-delete-msg class="ds-list-sub" role="status"></div></div></div></div>`
  );
}

/** Page complète : en-tête, grâce éventuelle, export, zone sensible, dialogue. */
export function studioDataPageHtml(options: {
  studioName: string;
  deletionScheduledAt: string | null;
  exportState: StudioExportState;
  isOwner: boolean;
  empty?: boolean;
  accessJournal?: AccessJournal;
}): string {
  const grace =
    options.deletionScheduledAt === null ? "" : studioDeletionGraceHtml(options.deletionScheduledAt);
  let exportArea: string;
  switch (options.exportState.kind) {
    case "preparing":
      exportArea = studioExportPreparingHtml();
      break;
    case "ready":
      exportArea = studioExportReadyHtml(options.exportState);
      break;
    case "error":
      exportArea = studioExportErrorHtml(options.exportState.message);
      break;
    case "limit":
      exportArea = studioExportLimitHtml();
      break;
    default:
      exportArea = options.empty === true ? studioDataEmptyHtml() : studioExportCardHtml();
  }
  // Fiche N7 : délai de grâce, préparation, prêt et erreur ne montrent que
  // leur bandeau ; la zone « Supprimer le studio… » n'apparaît qu'aux états
  // normal et limite.
  const showDanger =
    options.deletionScheduledAt === null &&
    (options.exportState.kind === "none" || options.exportState.kind === "limit") &&
    options.empty !== true;
  const journal = options.accessJournal === undefined ? "" : accessJournalHtml(options.accessJournal);
  const approveDialog = options.accessJournal?.canDecide === true ? breakGlassApproveDialogHtml() : "";
  return (
    settingsPageHeader("Confidentialité", "Qui peut voir quoi, et les accès exceptionnels au studio.", "privacy") +
    grace +
    `<div class="studio-sections">${journal}${exportArea}${showDanger ? studioDangerZoneHtml({ isOwner: options.isOwner }) : ""}</div>` +
    studioDeletionDialogHtml(options.studioName) +
    approveDialog
  );
}

/* ------------------------------------------------------------------ */
/* Rendu                                                               */
/* ------------------------------------------------------------------ */

function exportFileName(studio: Studio): string {
  const day = new Date().toISOString().slice(0, 10);
  return `${studio.name.replace(/\s+/g, "-")}-${day}.zip`;
}

async function pollExport(baseUrl: string, studioId: string, exportId: string): Promise<{ downloadUrl: string }> {
  for (let attempt = 0; attempt < EXPORT_POLL_MAX_ATTEMPTS; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_INTERVAL_MS));
    try {
      const link = await getStudioExport(baseUrl, studioId, exportId);
      if (link.download_url !== "") return { downloadUrl: link.download_url };
    } catch (error) {
      // Pas encore prêt (404/409) : on continue ; toute autre erreur remonte.
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 409)) throw error;
    }
  }
  throw new Error("L'export prend plus de temps que prévu.");
}

/** Rendu de l'écran N7 : export + zone sensible, avec le délai de grâce. */
export async function renderStudioData(root: HTMLElement, ctx: StudioDataContext, studioId: string): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = studioDataPageHtml({
      studioName: "",
      deletionScheduledAt: null,
      exportState: { kind: "error", message: "Session requise : ouvrez une session pour exporter ou supprimer." },
      isOwner: false,
    });
    return;
  }
  root.innerHTML = `<div class="studio-sections">${dsSkeleton(3)}</div>`;
  let studio: Studio;
  try {
    studio = await getStudio(ctx.baseUrl, studioId);
  } catch (error) {
    root.innerHTML = studioDataPageHtml({
      studioName: "",
      deletionScheduledAt: null,
      exportState: { kind: "error", message: describeError(error) },
      isOwner: false,
    });
    return;
  }

  let currentExport: StudioExportState = { kind: "none" };
  const canReadJournal = studio.role === "owner" || studio.role === "admin";
  const canDecide = studio.role === "owner";
  let journal: AccessJournal = canReadJournal
    ? { canRead: true, canDecide, events: [], requests: [], loading: true }
    : { canRead: false, canDecide: false, events: [] };
  // Demande en cours d'accord : lue au clic « Accorder » puis au dialogue.
  let approveRequestId: string | null = null;

  const paint = (exportState: StudioExportState): void => {
    currentExport = exportState;
    root.innerHTML = studioDataPageHtml({
      studioName: studio.name,
      deletionScheduledAt: studio.deletion_scheduled_at ?? null,
      exportState,
      isOwner: studio.role === "owner",
      accessJournal: journal,
    });
    wire();
  };

  const startExport = (): void => {
    paint({ kind: "preparing" });
    createStudioExport(ctx.baseUrl, studio.id)
      .then((created) => pollExport(ctx.baseUrl, studio.id, created.id))
      .then(({ downloadUrl }) => {
        paint({ kind: "ready", fileName: exportFileName(studio), downloadUrl });
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 409) {
          paint({ kind: "limit" });
          return;
        }
        paint({ kind: "error", message: describeError(error) });
      });
  };

  const decideBreakGlass = async (
    action: "approve" | "deny" | "revoke",
    requestId: string,
    durationHours = 2,
  ): Promise<void> => {
    if (ctx.client === undefined) {
      dsNotify("Action indisponible dans ce contexte.", "danger");
      return;
    }
    try {
      const params = { path: { studio_id: studio.id, request_id: requestId } };
      const result =
        action === "approve"
          ? await ctx.client.POST("/api/v1/studios/{studio_id}/break-glass/requests/{request_id}/approve", {
              params,
              body: { duration_hours: durationHours },
            })
          : action === "deny"
            ? await ctx.client.POST("/api/v1/studios/{studio_id}/break-glass/requests/{request_id}/deny", { params })
            : await ctx.client.POST("/api/v1/studios/{studio_id}/break-glass/requests/{request_id}/revoke", { params });
      if (!result.response.ok) throw new ApiError(parseErrorBody(result.response.status, result.error));
      dsNotify(
        action === "approve"
          ? "Accès d'exception accordé : il est limité dans le temps."
          : action === "deny"
            ? "Demande refusée : rien n'a été ouvert."
            : "Accès d'exception terminé.",
        action === "deny" ? "warning" : "success",
      );
      await loadJournal();
    } catch (error) {
      dsNotify(describeError(error), "danger");
    }
  };

  const wire = (): void => {
    root.querySelectorAll<HTMLElement>("[data-export-start]").forEach((button) => {
      button.addEventListener("click", startExport);
    });
    root.querySelectorAll<HTMLButtonElement>("[data-bg-approve]").forEach((button) => {
      button.addEventListener("click", () => {
        approveRequestId = button.dataset["bgApprove"] ?? null;
        openDsDialog(root, BREAK_GLASS_DIALOG_ID, button);
      });
    });
    root.querySelector<HTMLButtonElement>("#break-glass-confirm")?.addEventListener("click", () => {
      const requestId = approveRequestId;
      approveRequestId = null;
      if (requestId === null) return;
      const select = root.querySelector<HTMLSelectElement>(`#${BREAK_GLASS_DIALOG_ID} select[name="duration_hours"]`);
      void decideBreakGlass("approve", requestId, Number(select?.value ?? "2"));
    });
    root.querySelectorAll<HTMLButtonElement>("[data-bg-deny]").forEach((button) => {
      button.addEventListener("click", async () => {
        const requestId = button.dataset["bgDeny"] ?? "";
        const ok = await confirmDs("Refuser cette demande d'accès ? Rien ne sera ouvert et le refus est journalisé.", {
          title: "Refuser l'accès d'exception",
          confirmLabel: "Refuser",
        });
        if (!ok) return;
        button.disabled = true;
        await decideBreakGlass("deny", requestId);
      });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-bg-revoke]").forEach((button) => {
      button.addEventListener("click", async () => {
        const requestId = button.dataset["bgRevoke"] ?? "";
        const ok = await confirmDs(
          "Mettre fin à cet accès d'exception maintenant ? L'opérateur perd immédiatement l'accès ; la révocation est journalisée.",
          { title: "Mettre fin à l'accès", confirmLabel: "Mettre fin maintenant", danger: true },
        );
        if (!ok) return;
        button.disabled = true;
        await decideBreakGlass("revoke", requestId);
      });
    });
    root.querySelector("[data-export-progress]")?.addEventListener("click", () => paint({ kind: "preparing" }));
    root.querySelector<HTMLElement>("[data-export-detail]")?.addEventListener("click", () => {
      const details = root.querySelector<HTMLDetailsElement>(".ds-tech");
      if (details !== null) {
        details.open = true;
        focusDsErrorBox(details);
      }
    });
    root.querySelector<HTMLElement>("[data-delete-open]")?.addEventListener("click", () => {
      openDsDialog(root, DELETE_DIALOG_ID, root.querySelector<HTMLElement>("[data-delete-open]"));
      wireDeleteDialog();
    });
    root.querySelector<HTMLElement>("[data-deletion-cancel]")?.addEventListener("click", async () => {
      const ok = await confirmDs(
        "Annuler la suppression programmée ? Le studio redeviendra modifiable immédiatement.",
        { title: "Annuler la suppression", confirmLabel: "Annuler la suppression" },
      );
      if (!ok) return;
      try {
        await cancelStudioDeletion(ctx.baseUrl, studio.id);
        studio = { ...studio, deletion_scheduled_at: null };
        paint(currentExport);
        dsNotify("Suppression annulée : le studio est rouvert.", "success");
      } catch (error) {
        dsNotify(describeError(error), "danger");
      }
    });
  };

  const wireDeleteDialog = (): void => {
    const input = root.querySelector<HTMLInputElement>(`#${DELETE_DIALOG_ID} input[name="confirm_name"]`);
    const confirmButton = root.querySelector<HTMLButtonElement>("[data-delete-confirm]");
    const msg = root.querySelector<HTMLElement>("[data-delete-msg]");
    if (input === null || confirmButton === null) return;
    input.addEventListener("input", () => {
      const matches = input.value.trim() === studio.name || input.value.trim() === studio.slug;
      confirmButton.disabled = !matches;
      if (matches) confirmButton.removeAttribute("aria-disabled");
      else confirmButton.setAttribute("aria-disabled", "true");
    });
    confirmButton.addEventListener("click", () => {
      confirmButton.disabled = true;
      scheduleStudioDeletion(ctx.baseUrl, studio.id, studio.slug)
        .then((result) => {
          studio = { ...studio, deletion_scheduled_at: result.deletion_scheduled_at };
          paint({ kind: "none" });
          dsNotify("Suppression programmée. Vous pouvez l'annuler pendant 14 jours.", "warning");
        })
        .catch((error: unknown) => {
          confirmButton.disabled = false;
          if (msg !== null) {
            msg.textContent = describeError(error);
            focusDsErrorBox(msg);
          }
        });
    });
  };

  const loadJournal = async (): Promise<void> => {
    if (!journal.canRead) return;
    if (ctx.client === undefined) {
      journal = { canRead: true, canDecide, events: [], error: "Lecture indisponible dans ce contexte." };
      paint(currentExport);
      return;
    }
    try {
      const path = { path: { studio_id: studio.id } };
      const [audit, requests] = await Promise.all([
        ctx.client.GET("/api/v1/studios/{studio_id}/break-glass/audit", { params: path }),
        ctx.client.GET("/api/v1/studios/{studio_id}/break-glass/requests", { params: path }),
      ]);
      if (!audit.response.ok || audit.data === undefined) {
        throw new ApiError(parseErrorBody(audit.response.status, audit.error));
      }
      if (!requests.response.ok || requests.data === undefined) {
        throw new ApiError(parseErrorBody(requests.response.status, requests.error));
      }
      journal = { canRead: true, canDecide, events: audit.data, requests: requests.data };
    } catch (error) {
      journal = { canRead: true, canDecide, events: [], error: describeError(error) };
    }
    // Réponse tardive : écran quitté ou modale ouverte, ne rien repeindre.
    if (!root.isConnected || root.querySelector('.ds-overlay:not([hidden]) [role="dialog"], dialog[open]') !== null) return;
    paint(currentExport);
  };

  paint({ kind: "none" });
  void loadJournal();
}

/** Réglages › Confidentialité : résout le studio actif, puis réutilise l'écran N7. */
export async function renderPrivacySettings(root: HTMLElement, ctx: StudioDataContext): Promise<void> {
  const studio = getActiveStudio();
  if (studio === null) {
    root.innerHTML =
      settingsPageHeader("Confidentialité", "Qui peut voir quoi, et les accès exceptionnels au studio.", "privacy") +
      dsEmptyState("Aucun studio", "Choisissez un studio pour consulter sa confidentialité.");
    return;
  }
  if (studio.id === SINGLE_STUDIO_FALLBACK.id) {
    root.innerHTML =
      settingsPageHeader("Confidentialité", "Qui peut voir quoi, et les accès exceptionnels au studio.", "privacy") +
      dsEmptyState("Aucun studio d'équipe", "Ce serveur n'a pas de studio d'équipe : il n'y a pas d'accès exceptionnel à consulter.");
    return;
  }
  await renderStudioData(root, ctx, studio.id);
}
