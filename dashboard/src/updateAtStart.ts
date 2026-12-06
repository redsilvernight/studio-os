import type { Platform } from "./platform/types";
import { installUpdateOnce, resetUpdateInstallerForTests, updateErrorMessage } from "./updateInstaller";

const BANNER_ID = "desktop-update-banner";
type UpdatePlatform = Pick<Platform, "checkForUpdate" | "installUpdate" | "restartDesktop">;

/**
 * Delay between two background update checks (the start check always runs at
 * once). Four hours: a dismissed banner ("Plus tard") comes back at most a
 * few times a day, and a release published while the app is open is offered
 * without a restart.
 */
export const PERIODIC_UPDATE_CHECK_MS = 4 * 60 * 60 * 1000;

let available: string | null = null;
let updater: UpdatePlatform | null = null;
let phase: "available" | "installing" | "restarting" | "error" = "available";
let failure = "";
/**
 * « Plus tard » hides the banner for this session only (never persisted: a
 * restart re-checks anyway). The next check that finds a version shows it
 * again, so « Plus tard » always means « remind me later », never « never ».
 */
let dismissed = false;
let periodicTimer: ReturnType<typeof setInterval> | null = null;

export async function checkUpdateAtStart(platform: UpdatePlatform): Promise<void> {
  const result = await platform.checkForUpdate().catch(() => null);
  if (result === null || !result.ok || result.status.state !== "available") return;
  updater = platform;
  available = result.status.version;
  // A fresh answer replaces a stale one (including a previous error): the
  // banner always reflects the latest known state.
  phase = "available";
  failure = "";
  dismissed = false;
  paintUpdateBanner(document);
}

async function install(root: Document): Promise<void> {
  if (updater === null || phase === "installing" || phase === "restarting") return;
  const retry = phase === "error";
  phase = "installing";
  paintUpdateBanner(root);
  if (retry) {
    const checked = await updater.checkForUpdate().catch(() => null);
    if (checked === null || !checked.ok || checked.status.state !== "available") {
      phase = "error";
      failure = checked !== null && !checked.ok
        ? updateErrorMessage(checked.code)
        : "La mise à jour n'a pas pu être retrouvée. Réessayez lorsque le serveur est disponible.";
      paintUpdateBanner(root);
      return;
    }
    available = checked.status.version;
  }
  const result = await installUpdateOnce(updater);
  phase = result.ok ? "restarting" : "error";
  failure = result.ok ? "" : updateErrorMessage(result.code);
  paintUpdateBanner(root);
}

export function paintUpdateBanner(root: Document): void {
  if (available === null) return;
  const banner = root.getElementById(BANNER_ID);
  if (banner === null) return;
  if (dismissed) {
    banner.replaceChildren();
    banner.hidden = true;
    return;
  }
  banner.replaceChildren();
  banner.hidden = false;
  banner.setAttribute("aria-busy", String(phase === "installing"));
  const text = root.createElement("span");
  text.textContent = phase === "installing"
    ? `Version ${available} : téléchargement, vérification et installation en cours. L'application redémarrera automatiquement.`
    : phase === "restarting"
      ? `Version ${available} installée. Redémarrage de l'application nécessaire.`
      : phase === "error" ? failure : `Une nouvelle version est prête (${available}). Installation en 1 minute, l'application redémarre ensuite.`;
  if (phase === "error") text.setAttribute("role", "alert");
  banner.append(text, " ");
  if (phase === "installing") {
    const progress = root.createElement("progress");
    progress.setAttribute("aria-label", "Installation de la mise à jour en cours");
    banner.append(progress);
  }
  const button = root.createElement("button");
  button.type = "button";
  button.className = "ds-btn ds-btn--sm";
  button.dataset.testid = "update-install";
  button.disabled = phase === "installing";
  button.textContent = phase === "installing" ? "Installation en cours…"
    : phase === "restarting" ? "Redémarrer l'application"
      : phase === "error" ? "Réessayer l'installation" : "Installer et redémarrer";
  button.addEventListener("click", () => {
    if (phase !== "restarting") {
      void install(root);
      return;
    }
    button.disabled = true;
    void updater?.restartDesktop().then((started) => {
      if (!started) {
        text.textContent = "Fermez puis rouvrez l'application pour utiliser la version installée.";
        button.disabled = false;
      }
    });
  });
  banner.append(button);
  if (phase === "available") {
    const whatsNew = root.createElement("button");
    whatsNew.type = "button";
    whatsNew.className = "ds-btn ds-btn--ghost ds-btn--sm";
    whatsNew.dataset.testid = "update-whats-new";
    whatsNew.textContent = "Quoi de neuf ?";
    whatsNew.addEventListener("click", () => {
      void import("./releaseNotes").then((module) => module.openWhatsNew(document, module.allNotes()));
    });
    banner.append(" ", whatsNew);
  }
  if (phase === "available" || phase === "error") {
    const later = root.createElement("button");
    later.type = "button";
    later.className = "ds-btn ds-btn--ghost ds-btn--sm";
    later.dataset["testid"] = "update-later";
    later.textContent = "Plus tard";
    later.addEventListener("click", () => dismissUpdateBanner(root));
    banner.append(" ", later);
  }
}

/**
 * « Plus tard » : hide the banner for this session. A later successful check
 * (start of the app, Réglages › Application, or the periodic check) shows it
 * again, so the update can never be buried by mistake.
 */
export function dismissUpdateBanner(root: Document): void {
  dismissed = true;
  const banner = root.getElementById(BANNER_ID);
  if (banner === null) return;
  banner.replaceChildren();
  banner.hidden = true;
}

/**
 * Re-check in the background while the app stays open (a release published
 * mid-session is offered without a restart, and a dismissed banner comes
 * back). Never overlaps an install or a restart. Returns a stop function.
 */
export function startPeriodicUpdateChecks(
  platform: UpdatePlatform,
  intervalMs: number = PERIODIC_UPDATE_CHECK_MS,
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError("intervalMs must be a positive finite number of milliseconds");
  }
  stopPeriodicUpdateChecks();
  periodicTimer = setInterval(() => {
    if (phase === "installing" || phase === "restarting") return;
    void checkUpdateAtStart(platform);
  }, intervalMs);
  return stopPeriodicUpdateChecks;
}

export function stopPeriodicUpdateChecks(): void {
  if (periodicTimer !== null) {
    clearInterval(periodicTimer);
    periodicTimer = null;
  }
}

export function resetUpdateAtStartForTests(): void {
  available = null;
  updater = null;
  phase = "available";
  failure = "";
  dismissed = false;
  stopPeriodicUpdateChecks();
  resetUpdateInstallerForTests();
}
