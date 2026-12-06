/**
 * Bandeau « studio suspendu » persistant en tête de toutes les pages du studio
 * actif (fiche N5 : « Bandeau persistant en tête de toutes les pages du
 * studio »). Le statut vient de GET /studios/{id} pour le studio actif
 * (studioContext) ; aucun motif n'est exposé par l'API, donc aucun motif
 * n'est affiché ici — le détail est sur l'écran dédié (#/studios/{id}/suspended).
 */
import { esc } from "./ui";
import { dsIcon } from "./ds/lot1";
import { getActiveStudioId } from "./studioContext";
import { getStudio } from "./studioLifecycleApi";

const SUSPENDED_BANNER_ID = "studio-suspended-banner";

/** Pur : contenu du bandeau pour un studio suspendu. */
export function suspendedShellBannerHtml(studioId: string, studioName: string): string {
  return (
    `<div class="ds-banner ds-banner--danger">${dsIcon("alert-triangle", 20)}` +
    `<div class="ds-banner-body"><strong>${esc(studioName)} est suspendu</strong>` +
    `<span>Lecture seule : créer, envoyer et inviter sont désactivés. Consulter et exporter restent possibles.</span></div>` +
    `<div class="studio-banner-actions"><a class="ds-btn" href="#/studios/${encodeURIComponent(studioId)}/suspended">Voir comment rouvrir</a></div></div>`
  );
}

/** Déclencheurs « créer, envoyer, inviter » désactivés en studio suspendu. */
const WRITE_TRIGGERS = [
  "#home-new-task",
  "#home-new-project",
  "[data-home-create]",
  "#project-new",
  "#task-new",
  "#new-decision-btn",
  "[data-create-roadmap]",
  "#library-new",
  "#library-version-new",
  "form[data-quick] input",
  "form[data-quick] button",
  '[data-discovery-intent="start_project"]',
  "#transfer-upload-open",
  "[data-transfer-upload-open]",
  "#transfers-empty-upload",
  "form[data-upload] input",
  "form[data-upload] select",
  "form[data-upload] button",
  "#invite-open",
  "[data-invitation-resend]",
  "[data-invitation-revoke]",
].join(",");
const MARK = "data-suspended-disabled";
let observer: MutationObserver | null = null;

function disableWriteTriggers(): void {
  document.querySelectorAll(WRITE_TRIGGERS).forEach((node) => {
    if (node.hasAttribute("disabled")) return;
    node.setAttribute("disabled", "");
    node.setAttribute(MARK, "");
  });
}

/** Les vues se peignent en différé : l'observateur couvre les rendus suivants. */
export function setWritesBlocked(blocked: boolean): void {
  observer?.disconnect();
  observer = null;
  if (blocked) {
    disableWriteTriggers();
    observer = new MutationObserver(disableWriteTriggers);
    observer.observe(document.body, { childList: true, subtree: true });
    return;
  }
  document.querySelectorAll(`[${MARK}]`).forEach((node) => {
    node.removeAttribute("disabled");
    node.removeAttribute(MARK);
  });
}

let syncToken = 0;

/**
 * Synchronise le bandeau du shell avec le statut du studio actif. Non bloquant
 * pour le rendu : toute erreur (réseau, 403, studio supprimé) masque le bandeau.
 */
export async function syncSuspendedBanner(baseUrl: string, authed: boolean, onSuspendedPage: boolean): Promise<void> {
  const mine = ++syncToken;
  const slot = document.getElementById(SUSPENDED_BANNER_ID);
  if (slot === null) return;
  const studioId = authed && !onSuspendedPage ? getActiveStudioId() : null;
  if (studioId === null) {
    setWritesBlocked(false);
    slot.hidden = true;
    slot.innerHTML = "";
    return;
  }
  try {
    const studio = await getStudio(baseUrl, studioId);
    if (mine !== syncToken) return;
    if (studio.status === "suspended") {
      slot.innerHTML = suspendedShellBannerHtml(studio.id, studio.name);
      slot.hidden = false;
      setWritesBlocked(true);
      return;
    }
  } catch {
    if (mine !== syncToken) return;
  }
  setWritesBlocked(false);
  slot.hidden = true;
  slot.innerHTML = "";
}
