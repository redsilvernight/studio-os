/** Fenêtres de la synchronisation : une seule mécanique, réponse lue avant la fermeture. */
import { getDesktopShell } from "../desktopShell";
import { dsModalHtml, openDsDialog } from "../ds/ds";
import { forgetLocalIdentity } from "../localIdentity";
import { saveOnboardingState } from "../onboarding/state";
import type { Platform } from "../platform";
import { outdateReading } from "../syncFacts";

export interface SyncDialogAction {
  id: string;
  label: string;
  variant?: "primary" | "danger";
}

export interface SyncDialogOptions<T> {
  title: string;
  /** HTML déjà échappé. */
  body: string;
  actions: SyncDialogAction[];
  /** Branche les champs de la fenêtre (activer un bouton, par exemple). */
  bind?: (root: HTMLElement, button: (id: string) => HTMLButtonElement) => void;
  /** Lit la réponse, avant que la fenêtre ne disparaisse. */
  read?: (root: HTMLElement) => T;
}

let sequence = 0;

/** Résout avec l'action choisie ; `null` = fermée sans rien changer (Échap). */
export function syncDialog<T = undefined>(options: SyncDialogOptions<T>): Promise<{ action: string; value: T } | null> {
  const id = `sync-dialog-${(sequence += 1)}`;
  const host = document.createElement("div");
  host.innerHTML = dsModalHtml({
    id,
    title: options.title,
    body: options.body,
    actions: options.actions.map((action) => ({
      label: action.label,
      id: `${id}-${action.id}`,
      ...(action.variant ? { variant: action.variant } : {}),
    })),
  });
  document.body.append(host);
  const overlay = host.querySelector<HTMLElement>(`#${id}`) as HTMLElement;
  overlay.classList.add("sync-dialog");
  const button = (name: string): HTMLButtonElement => host.querySelector(`#${id}-${name}`) as HTMLButtonElement;
  options.bind?.(overlay, button);
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  return new Promise((resolve) => {
    const finish = (action: string | null): void => {
      observer.disconnect();
      const answer = action === null ? null : { action, value: options.read?.(overlay) as T };
      host.remove();
      if (trigger?.isConnected) trigger.focus();
      if (answer) outdateReading();
      resolve(answer);
    };
    const observer = new MutationObserver(() => {
      if (overlay.hidden) finish(null);
    });
    // Capture : la réponse est lue avant que le bouton ne ferme la fenêtre.
    for (const action of options.actions) button(action.id).addEventListener("click", () => finish(action.id), true);
    observer.observe(overlay, { attributes: true, attributeFilter: ["hidden"] });
    openDsDialog(document.body, id, trigger);
  });
}

/** Une question fermée : vrai seulement si l'action est confirmée. */
export async function syncConfirm(
  title: string,
  body: string,
  confirm: string,
  options: { cancel?: string; danger?: boolean } = {},
): Promise<boolean> {
  const answer = await syncDialog({
    title,
    body,
    actions: [
      { id: "no", label: options.cancel ?? "Annuler" },
      { id: "yes", label: confirm, variant: options.danger ? "danger" : "primary" },
    ],
  });
  return answer?.action === "yes";
}

/**
 * Session refusée : l'écran de connexion. Ordinateur refusé : une session valide n'y change
 * rien, il doit être enregistré à nouveau par l'assistant.
 */
export async function reconnect(platform: Platform): Promise<void> {
  const shell = getDesktopShell();
  if (shell?.hooks && shell.monitor.snapshot().state === "auth_expired") return shell.hooks.authExpired();
  const sure = await syncConfirm(
    "Reconnecter cet ordinateur ?",
    `<p>Le studio ne reconnaît plus cet ordinateur. L'assistant de connexion va s'ouvrir pour l'enregistrer à nouveau.</p>` +
      `<p>S'il propose de reprendre la machine qui porte le nom de cet ordinateur, choisissez-la : vos envois en attente partiront. Avec une nouvelle machine, ils resteraient ici sans partir.</p>`,
    "Se reconnecter",
  );
  if (!sure) return;
  await forgetLocalIdentity(platform);
  saveOnboardingState({ schema: 1, status: "in_progress", current: "verification" });
  location.hash = "#/bienvenue";
}
