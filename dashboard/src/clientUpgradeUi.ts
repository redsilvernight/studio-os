/**
 * C1 compatibility surfaces (fiche 16) : un bandeau d'information discret
 * (une version plus récente existe, fenêtre de grâce) et un écran bloquant
 * quand le serveur refuse cette version (426). L'écran n'est jamais fermable
 * et porte toujours une issue : « Mettre à jour » sur Desktop, « Recharger la
 * page » sur le Web. Le texte précis du serveur reste disponible dans les
 * détails techniques ; rien n'est injecté en HTML (textContent/esc only).
 */
import { advisoryText, upgradeRequiredText, type UpgradeInfo } from "./clientCompatibility";
import { dsSystemState } from "./ds/ds";
import { getPlatform, type Platform } from "./platform";
import { updateErrorMessage } from "./updateInstaller";

const ADVISORY_ID = "client-update-banner";
const BLOCKING_ID = "client-upgrade-required";
const TITLE_ID = "client-upgrade-required-title";
const STATUS_ID = "client-upgrade-required-status";

/** Show the advisory banner if present and there is something to say. */
export function showClientUpdateAdvisory(latest: string | null): void {
  const text = advisoryText(latest);
  if (text === null) return;
  const banner = document.getElementById(ADVISORY_ID);
  if (banner === null) return;
  banner.textContent = text;
  banner.hidden = false;
}

const URGENT_COPY = "Cette version de Studi'OS n'est plus acceptée par le serveur. Mettez-la à jour pour continuer.";

function upgradePanelHtml(info: UpgradeInfo, desktop: boolean): string {
  return (
    dsSystemState({
      tone: "warning",
      role: "status",
      title: "Mise à jour nécessaire",
      titleId: TITLE_ID,
      message: URGENT_COPY,
      primary: { label: desktop ? "Mettre à jour" : "Recharger la page", id: "client-upgrade-action" },
      secondary: { label: "Voir ce qui change", id: "client-upgrade-whats-new" },
      testId: "client-upgrade-required-card",
      details: [{ label: "Réponse du serveur", value: upgradeRequiredText(info) }],
      detailsSummary: "Détails de la réponse",
    }) + `<p class="ds-list-sub" id="${STATUS_ID}" role="status"></p>`
  );
}

function setStatus(panel: HTMLElement, message: string): void {
  const status = panel.querySelector<HTMLElement>(`#${STATUS_ID}`);
  if (status !== null) status.textContent = message;
}

/** Desktop : recherche puis installe la mise à jour, avec un retour honnête. */
async function installDesktopUpdate(
  panel: HTMLElement,
  button: HTMLButtonElement,
  platform: Pick<Platform, "checkForUpdate" | "installUpdate">,
): Promise<void> {
  button.disabled = true;
  button.textContent = "Recherche de la mise à jour…";
  const checked = await platform.checkForUpdate().catch(() => null);
  if (checked === null || !checked.ok) {
    button.disabled = false;
    button.textContent = "Mettre à jour";
    setStatus(
      panel,
      checked === null
        ? "La vérification a échoué. Réessayez quand le réseau revient."
        : updateErrorMessage(checked.code),
    );
    return;
  }
  if (checked.status.state !== "available") {
    button.disabled = false;
    button.textContent = "Mettre à jour";
    setStatus(panel, "Aucune mise à jour n'est proposée pour le moment. Réessayez dans un instant.");
    return;
  }
  button.textContent = "Installation en cours…";
  const result = await platform
    .installUpdate()
    .catch(() => ({ ok: false as const, code: "failed" as const }));
  if (result.ok) {
    setStatus(panel, "Mise à jour installée. L'application redémarre.");
    return;
  }
  button.disabled = false;
  button.textContent = "Mettre à jour";
  setStatus(panel, updateErrorMessage(result.code));
}

/**
 * The server refused this build: show a blocking, non-dismissable screen.
 * Retrying the same build is pointless — updating (or reloading the page the
 * server may have refreshed) is the only way forward. The screen always
 * carries its action: it is blocking, never a dead end.
 */
export function showClientUpgradeRequired(info: UpgradeInfo, platform: Platform = getPlatform()): void {
  let overlay = document.getElementById(BLOCKING_ID);
  if (overlay === null) {
    overlay = document.createElement("div");
    overlay.id = BLOCKING_ID;
    overlay.className = "ds-overlay client-upgrade-required";
    overlay.setAttribute("role", "alertdialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", TITLE_ID);
    document.body.append(overlay);
  }
  overlay.replaceChildren();
  const panel = document.createElement("div");
  panel.className = "ds-overlay-panel client-upgrade-required-panel";
  panel.innerHTML = upgradePanelHtml(info, platform.mode === "desktop");
  overlay.append(panel);

  panel.querySelector<HTMLButtonElement>("#client-upgrade-action")?.addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    if (platform.mode !== "desktop") {
      location.reload();
      return;
    }
    void installDesktopUpdate(panel, button, platform);
  });
  panel.querySelector<HTMLButtonElement>("#client-upgrade-whats-new")?.addEventListener("click", () => {
    void import("./releaseNotes").then((module) => module.openWhatsNew(document, module.allNotes()));
  });
  panel.querySelector<HTMLElement>(`#${TITLE_ID}`)?.focus?.();
}
