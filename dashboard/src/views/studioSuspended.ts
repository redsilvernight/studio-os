/**
 * Fiche N5 — Studio suspendu (docs/maquettes-atelier/nouveaux.html).
 *
 * Un studio suspendu passe en lecture seule : on explique pourquoi, ce qui
 * reste possible et comment en sortir. Bandeau persistant en tête de page,
 * jamais de suppression de données (DEC-0385). L'entrée « Exporter mes
 * données » reste toujours accessible (fiche N7 : export permis même suspendu).
 *
 * Le motif (`suspension_reason`) est affiché quand le serveur le fournit ; à
 * défaut, le texte fixe de la fiche reste utilisé — jamais un motif inventé.
 * Le variant « propriétaire » (impayé) garde son guide de régularisation. Le
 * variant « suspendu par l'administration » et les états erreur/limite restent
 * disponibles (builders + tests) pour les autres origines de suspension.
 */
import { describeError, esc } from "../ui";
import { dsBadge, dsEmptyState, dsErrorState, dsSkeleton } from "../ds/ds";
import { dsIcon } from "../ds/lot1";
import { getStudio, listStudioMembers, request, type Studio, type StudioMember } from "../studioLifecycleApi";
import "./studioLifecycle.css";

export interface StudioSuspendedContext {
  baseUrl: string;
  authed: boolean;
}

/** Ligne de contenu en lecture seule (fiche : projet + dernière activité). */
export interface SuspendedContentRow {
  name: string;
  lastActivity: string;
}

const SUPPORT_EMAIL = "contact@binaweb.fr";

/** Texte fixe (S3b) : motif du propriétaire, tel que la fiche le montre. */
export const SUSPENDED_OWNER_REASON =
  "Ce studio est suspendu. Régularisez la situation pour rouvrir l'écriture immédiatement.";

const READ_ONLY_SUB =
  "Lecture seule : vous pouvez consulter et exporter, mais plus rien ne peut être modifié ni envoyé.";

/** Bandeau danger persistant : titre gras + corps (actions incluses, fiche N5). */
function dangerBanner(title: string, bodyHtml: string): string {
  return (
    `<div class="ds-banner ds-banner--danger" role="alert">${dsIcon("alert-triangle", 20)}` +
    `<div class="ds-banner-body"><strong>${esc(title)}</strong><span>${bodyHtml}</span></div></div>`
  );
}

function contentRowsHtml(rows: SuspendedContentRow[]): string {
  if (rows.length === 0) return EMPTY_CARD;
  const items = rows
    .map(
      (row) =>
        `<li class="ds-list-item"><div class="grow"><div class="ds-list-title">${esc(row.name)}</div>` +
        `<div class="ds-list-sub">${esc(row.lastActivity)}</div></div>${dsBadge("Lecture seule", "neutral")}</li>`,
    )
    .join("");
  return `<section class="ds-card" aria-label="Contenu du studio"><ul class="ds-list">${items}</ul></section>`;
}

/** `rows` null : contenu non lu, rien n'est affirmé ; vide : studio sans projet. */
function suspendedPage(banner: string, studioName: string, rows: SuspendedContentRow[] | null): string {
  return (
    banner +
    `<div class="studio-sections"><div><h1>${esc(studioName)}</h1>` +
    `<p class="ds-list-sub">${esc(READ_ONLY_SUB)}</p></div>` +
    (rows === null ? "" : contentRowsHtml(rows)) +
    `</div>`
  );
}

const EMPTY_CARD =
  `<section class="ds-card"><div class="ds-empty ds-empty--illustrated" role="status">` +
  `<span class="ds-empty-art" aria-hidden="true">${dsIcon("inbox", 40)}</span>` +
  `<h3>Rien à consulter pour l'instant</h3><p>Ce studio ne contient encore aucun projet.</p></div></section>`;

/** Variant « Propriétaire · impayé » : régulariser rouvre l'écriture. */
export function studioSuspendedOwnerHtml(
  studioName: string,
  rows: SuspendedContentRow[] | null = null,
  exportHref = "#/studios",
  reason?: string | null,
): string {
  const why =
    reason !== undefined && reason !== null && reason.trim() !== ""
      ? `Motif : ${esc(reason)}. Régularisez la situation pour rouvrir l'écriture immédiatement.`
      : esc(SUSPENDED_OWNER_REASON);
  return suspendedPage(
    dangerBanner(
      "Ce studio est suspendu",
      `${why}` +
        `<div class="studio-banner-actions"><a class="ds-btn" href="${esc(exportHref)}">Exporter mes données</a>` +
        `<button type="button" class="ds-btn ds-btn--primary" data-regularize-payment>Régulariser le paiement</button></div>`,
    ),
    studioName,
    rows,
  );
}

/** Variant « Membre · explication sans reproche ». */
export function studioSuspendedMemberHtml(
  studioName: string,
  ownerName?: string,
  rows: SuspendedContentRow[] | null = null,
  exportHref = "#/studios",
  ownerEmail?: string,
): string {
  const who = ownerName === undefined ? "Le propriétaire" : `Le propriétaire (${esc(ownerName)})`;
  // Sans adresse connue, pas de bouton « Prévenir » : il ne ferait rien.
  const notify =
    ownerEmail === undefined
      ? ""
      : `<a class="ds-btn" data-notify-owner href="mailto:${esc(ownerEmail)}?subject=${encodeURIComponent(`Studio suspendu : ${studioName}`)}">Prévenir ${ownerName === undefined ? "le propriétaire" : esc(ownerName)}</a>`;
  return suspendedPage(
    dangerBanner(
      "Ce studio est suspendu",
      `${who} peut le rouvrir. En attendant, vous gardez la lecture et l'export de vos contributions.` +
        `<div class="studio-banner-actions"><a class="ds-btn ds-btn--primary" href="${esc(exportHref)}">Exporter mes données</a>${notify}</div>`,
    ),
    studioName,
    rows,
  );
}

/** Variant « Suspendu par l'administration » (motif non exposé par l'API). */
export function studioSuspendedAdminHtml(
  studioName: string,
  rows: SuspendedContentRow[] | null = null,
  exportHref = "#/studios",
): string {
  return suspendedPage(
    dangerBanner(
      "Ce studio est suspendu",
      `Votre studio a été suspendu par l'équipe Studi'OS. Écrivez-nous pour en comprendre la raison ; aucun contenu n'a été supprimé.` +
        `<div class="studio-banner-actions"><a class="ds-btn ds-btn--primary" href="${esc(exportHref)}">Exporter mes données</a>` +
        `<a class="ds-btn" data-contact-support href="mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Studio suspendu : ${studioName}`)}">Contacter le support</a></div>`,
    ),
    studioName,
    rows,
  );
}

/** État « Chargement · levée de suspension ». */
export function studioSuspendedLoadingHtml(): string {
  return `<h1>Réouverture du studio…</h1><section class="ds-card" aria-label="Chargement">${dsSkeleton(3)}</section>`;
}

/** État « Erreur · paiement refusé » (aucune donnée perdue). */
export function studioSuspendedPaymentErrorHtml(): string {
  return dangerBanner(
    "Le paiement n'a pas abouti",
    `Votre banque a refusé la transaction. Aucune donnée n'est perdue ; le studio reste en lecture seule.` +
      `<div class="studio-banner-actions"><button type="button" class="ds-btn ds-btn--primary" data-regularize-payment>Réessayer</button>` +
      `<button type="button" class="ds-btn" data-change-card>Changer de carte</button></div>`,
  );
}

/** État « Vide · rien à exporter ». */
export function studioSuspendedEmptyHtml(): string {
  return (
    dangerBanner("Ce studio est suspendu", "Lecture seule.") +
    `<div class="studio-sections">${EMPTY_CARD}</div>`
  );
}

/** État « Limite · suspendu = toutes les écritures refusées ». */
export function studioSuspendedBlockedHtml(studioName: string): string {
  return (
    dangerBanner(
      "Action indisponible : studio suspendu",
      `Créer, envoyer et inviter sont désactivés. Consulter et exporter restent possibles.` +
        `<div class="studio-banner-actions"><button type="button" class="ds-btn ds-btn--primary" data-see-reopen>Voir comment rouvrir</button></div>`,
    ) +
    `<div class="studio-sections"><div><h1>${esc(studioName)}</h1></div>` +
    `<button type="button" class="ds-btn ds-btn--primary" disabled aria-disabled="true">Nouvelle tâche</button></div>`
  );
}

/** Projets du studio, si c'est bien le studio actif du serveur ; sinon null. */
/** Seul `GET /studio` porte le motif ; `X-Studio-Id` vise ce studio. */
async function loadStudioDetails(
  baseUrl: string,
  studioId: string,
): Promise<{ rows: SuspendedContentRow[] | null; reason: string | null }> {
  let reason: string | null = null;
  try {
    const scoped = await request<{ id: string; suspension_reason?: string | null }>(baseUrl, "/studio", "GET", undefined, studioId);
    if (scoped.id !== studioId) return { rows: null, reason };
    reason = scoped.suspension_reason ?? null;
    const projects = await request<{ name: string; updated_at: string }[]>(baseUrl, "/projects", "GET", undefined, studioId);
    const rows = projects.map((project) => ({
      name: project.name,
      lastActivity: `Dernière modification le ${new Date(project.updated_at).toLocaleDateString("fr-FR")}`,
    }));
    return { rows, reason };
  } catch {
    return { rows: null, reason };
  }
}

/**
 * Rendu de l'écran « studio suspendu » : lecture du statut (GET /studios/{id})
 * puis variant selon le rôle. Un studio actif n'a rien à faire ici : message
 * explicite, sans bandeau.
 */
export async function renderStudioSuspended(
  root: HTMLElement,
  ctx: StudioSuspendedContext,
  studioId: string,
): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = dsErrorState("Session requise", "Ouvrez une session pour voir l'état de ce studio.");
    return;
  }
  root.innerHTML = `<h1>Chargement du studio…</h1>${dsSkeleton(3)}`;
  let studio: Studio;
  try {
    studio = await getStudio(ctx.baseUrl, studioId);
  } catch (error) {
    root.innerHTML = dsErrorState("État du studio indisponible", describeError(error), {
      label: "Réessayer",
      id: "studio-suspended-retry",
    });
    root.querySelector("#studio-suspended-retry")?.addEventListener("click", () => {
      void renderStudioSuspended(root, ctx, studioId);
    });
    return;
  }
  if (studio.status !== "suspended") {
    root.innerHTML = dsEmptyState("Ce studio n'est pas suspendu", "Tout est ouvert : vous pouvez continuer à y travailler.", {
      label: "Ouvrir le studio",
      href: "#/",
    });
    return;
  }
  const exportHref = `#/studios/${encodeURIComponent(studio.id)}/data`;
  const { rows, reason } = await loadStudioDetails(ctx.baseUrl, studio.id);
  let owner: StudioMember | undefined;
  if (studio.role !== "owner") {
    owner = await listStudioMembers(ctx.baseUrl, studio.id).then(
      (members) => members.find((member) => member.role === "owner"),
      () => undefined,
    );
  }
  root.innerHTML =
    studio.role === "owner"
      ? studioSuspendedOwnerHtml(studio.name, rows, exportHref, reason ?? studio.suspension_reason)
      : studioSuspendedMemberHtml(studio.name, owner?.display_name || owner?.email, rows, exportHref, owner?.email);
  // Le paiement en ligne vit sur la page Abonnement (fiche N3) : on y mène
  // plutôt que d'annoncer une régularisation impossible.
  root.querySelectorAll<HTMLElement>("[data-regularize-payment]").forEach((button) => {
    button.addEventListener("click", () => {
      location.hash = "#/abonnement";
    });
  });
}
