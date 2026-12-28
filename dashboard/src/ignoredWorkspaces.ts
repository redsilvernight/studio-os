/**
 * Alerte permanente (Desktop) : des dossiers sont liés via une autre adresse de
 * serveur, donc ignorés par le démon. Elle reste affichée jusqu'à la reprise du
 * suivi, qui se fait dans Réglages, Dossiers du projet.
 */
import { alertStack, dsPersistentNotice } from "./ds/lot1";
import { sfx } from "./format";
import type { Platform } from "./platform";
import { listIgnoredWorkspaces } from "./workspaces/api";

const ALERT_ID = "ignored-workspaces-alert";
const POLL_MS = 5 * 60_000;
let timer: ReturnType<typeof setTimeout> | null = null;

export function paintIgnoredAlert(count: number): void {
  document.getElementById(ALERT_ID)?.parentElement?.remove();
  if (count === 0) return;
  const region = document.createElement("div");
  region.innerHTML = dsPersistentNotice(
    ALERT_ID,
    "warning",
    `${count} dossier${sfx(count)} non suivi${sfx(count)}`,
    "L'adresse du serveur a changé depuis leur liaison : leurs commits ne remontent plus.",
    { action: { label: "Voir les dossiers", href: "#/reglages/dossiers" } },
  );
  alertStack().append(region);
}

export async function watchIgnoredWorkspaces(platform: Platform): Promise<void> {
  if (platform.mode !== "desktop") return;
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => void watchIgnoredWorkspaces(platform), POLL_MS);
  const ignored = await listIgnoredWorkspaces(platform).catch(() => null);
  if (ignored?.ok) paintIgnoredAlert(ignored.value.length);
}
