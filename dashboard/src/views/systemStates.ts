/**
 * Fiche 16 — états système transverses (maquette Atelier, N4).
 *
 * - « Hors ligne » : un bandeau unique, calme et persistant (jamais une
 *   pastille isolée) avec « Réessayer », qui re-sonde le serveur sans
 *   recharger ni perdre le travail local.
 * - « Limite du plan » : un seul gabarit pour toutes les limites (stockage,
 *   places, appareils, studios…). Il dit ce qui est bloqué, ce qui reste
 *   possible (lecture et export) et propose toujours « Voir l'abonnement ».
 */
import { ApiError, type StudioClient } from "../api";
import { dsSystemState, type DsSystemAction } from "../ds/ds";
import { dsIcon } from "../ds/lot1";
import { getEntitlements } from "../billingApi";
import { UI_LABEL } from "../language";
import { getActiveStudioId } from "../studioContext";
import { humanBytes } from "../transfersFormat";

/* ------------------------------------------------------------------ */
/* Hors ligne                                                          */
/* ------------------------------------------------------------------ */

export const OFFLINE_BANNER_ID = "web-offline-banner";

export const OFFLINE_MESSAGE =
  "Vous êtes hors ligne. Vos modifications sont gardées sur cet appareil et partiront au retour du réseau.";

export function offlineBannerHtml(): string {
  return (
    `<div class="ds-banner ds-banner--warning" id="${OFFLINE_BANNER_ID}" role="status">` +
    `${dsIcon("alert-triangle", 20)}` +
    `<div class="ds-banner-body"><strong>Hors ligne</strong><span>${OFFLINE_MESSAGE}</span></div>` +
    `<button type="button" class="ds-btn ds-btn--sm" data-offline-retry>${UI_LABEL.retry}</button></div>`
  );
}

/**
 * Peint (ou masque) l'unique bandeau hors ligne dans la coque. Le nœud est
 * créé à la demande : aucun changement de `shell.ts`, et le bandeau survit aux
 * remplacements de `#view`. `onRetry` re-sonde le serveur.
 */
export function paintOfflineBanner(root: Document, offline: boolean, onRetry: () => void): void {
  let banner = root.getElementById(OFFLINE_BANNER_ID);
  if (banner === null) {
    const column = root.querySelector(".app-col");
    if (column === null) return;
    banner = root.createElement("div");
    banner.id = OFFLINE_BANNER_ID;
    const anchor = root.getElementById("conflict-banner");
    if (anchor !== null && anchor.parentElement === column) column.insertBefore(banner, anchor);
    else column.prepend(banner);
  }
  banner.hidden = !offline;
  if (!offline) {
    banner.replaceChildren();
    return;
  }
  banner.outerHTML = offlineBannerHtml();
  root.querySelector(`#${OFFLINE_BANNER_ID} [data-offline-retry]`)?.addEventListener("click", onRetry);
}

/* ------------------------------------------------------------------ */
/* Limite du plan (N4)                                                 */
/* ------------------------------------------------------------------ */

export interface PlanLimitInfo {
  limit: string;
  used: number | null;
  max: number | null;
  upgradeUrl: string | null;
}

const LIMIT_LABEL: Record<string, string> = {
  storage_bytes: "Stockage",
  file_size_bytes: "Taille de fichier",
  sse_connections: "Flux en direct",
  projects: "Projets",
  members: "Places",
  machines: "Appareils",
  studios_per_account: "Studios",
  vault_versions_per_note: "Versions de note",
  requests_per_minute: "Requêtes",
};

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Lit l'erreur canonique `402 plan_limit_reached`, jamais un statut seul. */
export function planLimitFromError(error: unknown): PlanLimitInfo | null {
  if (!(error instanceof ApiError) || error.errorCode !== "plan_limit_reached") return null;
  const details = error.details !== null && typeof error.details === "object" ? (error.details as Record<string, unknown>) : null;
  const limit = str(details?.["limit"]);
  if (limit === null) return null;
  return {
    limit,
    used: num(details?.["current"]),
    max: num(details?.["max_value"]),
    upgradeUrl: str(details?.["upgrade_url"]),
  };
}

function planLimitLabel(limit: string): string {
  return LIMIT_LABEL[limit] ?? "Limite du plan";
}

export function planLimitTitle(info: PlanLimitInfo): string {
  if (info.limit === "storage_bytes") return "Stockage plein";
  if (info.limit === "file_size_bytes") return "Fichier trop volumineux";
  const label = planLimitLabel(info.limit);
  return info.used !== null && info.max !== null
    ? `Limite atteinte : ${label} ${info.used} sur ${info.max}`
    : `Limite atteinte : ${label}`;
}

export function planLimitMessage(info: PlanLimitInfo): string {
  if (info.limit === "storage_bytes" || info.limit === "file_size_bytes") {
    const remaining = info.used !== null && info.max !== null ? humanBytes(Math.max(info.max - info.used, 0)) : null;
    const total = info.max !== null ? humanBytes(info.max) : null;
    const figures = remaining !== null && total !== null ? `Il reste ${remaining} sur ${total}. ` : "";
    return `${figures}Cet envoi est refusé ; vos fichiers restent consultables et exportables.`;
  }
  const figures =
    info.used !== null && info.max !== null ? `${planLimitLabel(info.limit)} : ${info.used} sur ${info.max}. ` : "";
  return `${figures}Cette action est bloquée par votre formule. La consultation et l'export restent possibles.`;
}

/** `upgrade_url` du serveur si c'est une route interne, sinon la page Abonnement. */
export function planLimitUpgradeHref(info: PlanLimitInfo): string {
  return info.upgradeUrl !== null && info.upgradeUrl.startsWith("#/") ? info.upgradeUrl : "#/abonnement";
}

export function planLimitHtml(
  info: PlanLimitInfo,
  options: { secondary?: DsSystemAction; testId?: string } = {},
): string {
  return dsSystemState({
    tone: "warning",
    title: planLimitTitle(info),
    message: planLimitMessage(info),
    primary: { label: "Voir l'abonnement", href: planLimitUpgradeHref(info), id: "plan-limit-subscribe" },
    secondary: options.secondary ?? { label: UI_LABEL.close, id: "plan-limit-close" },
    testId: options.testId ?? "plan-limit",
    detailsSummary: "Réponse du serveur",
    details: [
      { label: "Code", value: "HTTP 402 / plan_limit_reached" },
      { label: "limit", value: info.limit },
      { label: "used", value: String(info.used ?? "—") },
      { label: "max", value: String(info.max ?? "—") },
      { label: "upgrade_url", value: info.upgradeUrl ?? "—" },
    ],
  });
}

export type CapacityKey = "members" | "machines";

/** N4 « en ligne » : plafond déjà atteint, annoncé avant toute tentative. */
export function capacityLimitHtml(key: CapacityKey, used: number, max: number): string {
  return dsSystemState({
    tone: "warning",
    title:
      key === "members"
        ? `Toutes les places sont prises : ${used} sur ${max}`
        : `Plafond atteint : ${used} appareils sur ${max}`,
    message:
      key === "members"
        ? "Retirez un membre ou passez à Pro pour inviter quelqu'un."
        : "Retirez un appareil que vous n'utilisez plus ou passez à Pro.",
    primary: { label: "Voir l'abonnement", href: "#/abonnement", id: "plan-limit-subscribe" },
    testId: `capacity-limit-${key}`,
  });
}

/** Compteur du studio actif ; lecture impossible : rien n'est affirmé. */
export async function showCapacityLimit(
  host: HTMLElement,
  key: CapacityKey,
  baseUrl: string,
  client: StudioClient,
): Promise<void> {
  try {
    const studioId = getActiveStudioId() ?? (await client.GET("/api/v1/studios")).data?.[0]?.id;
    if (studioId === undefined) return;
    const { counters, limits } = await getEntitlements(baseUrl, studioId);
    const used = counters.find((counter) => counter.key === key)?.value;
    const max = limits.find((limit) => limit.key === key)?.max_value;
    if (used === undefined || max === undefined || max === null || used < max) return;
    host.innerHTML = capacityLimitHtml(key, used, max);
    await addPlanOwnerContact(host, client);
  } catch {
    // Sans compteur, le serveur reste seul juge à l'écriture.
  }
}

/**
 * N4, variante non-propriétaire : seul le propriétaire change de plan. La carte
 * peinte remplace « Voir l'abonnement » par un e-mail réel (l'API n'envoie pas
 * de notification : on ne l'annonce jamais). Lecture impossible : carte inchangée.
 */
export async function addPlanOwnerContact(host: HTMLElement, client: StudioClient): Promise<void> {
  try {
    const studios = (await client.GET("/api/v1/studios")).data ?? [];
    const studio = studios.find((item) => item.id === getActiveStudioId()) ?? studios[0];
    if (studio === undefined || studio.role === "owner") return;
    const members = (await client.GET("/api/v1/studios/{studio_id}/members", { params: { path: { studio_id: studio.id } } })).data;
    const owner = members?.find((member) => member.role === "owner");
    const action = host.querySelector<HTMLAnchorElement>("#plan-limit-subscribe");
    const message = host.querySelector(".ds-statecard-message");
    if (owner === undefined || action === null || message === null) return;
    const name = owner.display_name || owner.email;
    message.append(` Seul ${name}, propriétaire du studio, peut changer de plan.`);
    action.href = `mailto:${owner.email}?subject=${encodeURIComponent("Limite du plan atteinte dans Studi'OS")}`;
    action.textContent = `Prévenir ${name}`;
  } catch {
    // La carte garde « Voir l'abonnement ».
  }
}

/* ------------------------------------------------------------------ */
/* Sans droit                                                          */
/* ------------------------------------------------------------------ */

export function noAccessHtml(message: string): string {
  return dsSystemState({
    tone: "warning",
    title: "Accès refusé",
    message,
    primary: { label: "Retour aux projets", href: "#/projets" },
    secondary: { label: "Retour à Aujourd'hui", href: "#/" },
    testId: "no-access",
  });
}
