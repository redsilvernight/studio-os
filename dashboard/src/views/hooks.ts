/**
 * Réglages › Moteurs IA › Automatismes (Desktop) : les hooks de la bibliothèque
 * sur cet ordinateur (`library_hooks.*`). Un hook est du code exécutable :
 * rien ne s'active sans un accord donné dans une modale qui montre le script
 * complet, lié à l'empreinte du contenu affiché.
 */
import { getPlatform, type Platform } from "../platform";
import type {
  LibraryHookChange,
  LibraryHookChangeResult,
  LibraryHookDetail,
  LibraryHookOrigin,
  LibraryHooksListResult,
  LibraryHookState,
  LibraryHookSummary,
  LocalError,
} from "../platform/generated/local-contracts.generated";
import { call } from "../harnessApi";
import { listWorkspaces } from "../workspaces/api";
import { confirmDs } from "../ds/confirm";
import { dsBadge, dsEmptyState, dsErrorState, dsPageHeader, dsSkeleton, type DsTone } from "../ds/ds";
import { DESKTOP_DOWNLOAD_URL } from "../config";
import { esc } from "../ui";
import { sfx } from "../format";
import { configTabsHtml } from "./configuration";
import { OPTION_LABELS } from "./hookForms";
import { settingsTabsHtml } from "./settings";

const ORIGIN_LABELS: Record<LibraryHookOrigin, string> = {
  platform: "Plateforme",
  studio: "Studio",
  project: "Projet",
  user: "Personnel",
};

const STATE_LABELS: Record<LibraryHookState, string> = {
  enabled: "Activé",
  disabled: "Désactivé",
  needs_reconsent: "Nouvel accord nécessaire",
  unsupported: "Non pris en charge sur ce système",
  missing: "Approuvé, mais non installé",
  unapproved: "Actif sans accord sur ce poste",
  retired: "Retiré, encore installé",
};

const STATE_TONES: Record<LibraryHookState, DsTone> = {
  enabled: "success",
  disabled: "neutral",
  needs_reconsent: "warning",
  unsupported: "neutral",
  missing: "warning",
  unapproved: "warning",
  retired: "warning",
};

const CHANGE_LABELS: Record<LibraryHookChange, string> = {
  trigger: "Déclencheur",
  matcher: "Filtre",
  mode: "Mode",
  timeout: "Délai maximal",
  script: "Script de ce système",
  description: "Description",
  other_platforms: "Scripts d'autres systèmes",
};

const SCOPE_WARNING =
  "Activer ou désactiver synchronise aussi le même périmètre (votre compte sur cet ordinateur, ou le dossier du projet) : les automatismes déjà approuvés sont réinstallés et ceux retirés de la bibliothèque sont désinstallés. Un automatisme en attente d'un nouvel accord garde sa version approuvée.";

// Caractères de contrôle, de format (bidirectionnels, sans chasse) et séparateurs
// de ligne Unicode : ils peuvent faire lire autre chose que ce qui s'exécute.
const HIDDEN = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function hooksErrorMessage(error: LocalError | null | undefined): string {
  switch (error?.code) {
    case "plan_expired":
      return "Le script a changé depuis son affichage : relisez-le avant de donner votre accord.";
    case "not_supported":
    case "capability_missing":
      return "Cette fonction n'est pas disponible avec ce système ou cette version de Studi'OS Desktop.";
    case "daemon_unavailable":
      return "L'assistant local de Studi'OS Desktop n'est pas disponible.";
    case "secret_absent":
    case "secret_revoked":
      return "Cet appareil n'est pas connecté à Studi'OS, ou son accès a été refusé : reconnectez-le.";
    case "workspace_config_missing":
      return "Le dossier de ce projet est introuvable sur cet ordinateur.";
    case "invalid_request":
      return "Cet automatisme n'existe plus : actualisez la liste.";
    default:
      return "L'opération a échoué. Aucune modification n'a été confirmée.";
  }
}

const header = (): string =>
  settingsTabsHtml("engines") +
  dsPageHeader(
    "Automatismes de cet ordinateur",
    "Des scripts de la bibliothèque qui s'exécutent automatiquement avec vos outils IA. Aucun n'est activé sans votre accord.",
    [{ label: "Actualiser", id: "hooks-reload" }],
  ) +
  configTabsHtml("hooks");

function triggerText(trigger: string, matcher: string | null | undefined): string {
  return `${OPTION_LABELS[trigger] ?? trigger}${matcher ? ` (filtre : ${matcher})` : ""}`;
}

function installedNote(hook: LibraryHookSummary): string {
  switch (hook.state) {
    case "needs_reconsent":
      return hook.installed
        ? "L'ancien script, approuvé précédemment, s'exécute toujours tant que vous n'approuvez pas le nouveau ou ne le désactivez pas."
        : "L'ancien script n'est plus installé : rien ne s'exécute sans nouvel accord.";
    case "unapproved":
      return "Ce qui s'exécute ne correspond pas à ce que vous avez approuvé sur cet ordinateur (fichiers reçus avec le dossier ou modifiés). Lisez le script et la commande réels, puis approuvez la version de la bibliothèque ou désactivez-le.";
    case "missing":
      return hook.installed
        ? "Vous l'avez approuvé, mais une partie de l'installation a disparu ; le reste s'exécute encore. Réinstallez-le ou désactivez-le."
        : "Vous l'avez approuvé, mais le script ou sa commande a disparu : rien ne s'exécute. Réinstallez-le.";
    case "retired":
      return "La bibliothèque ne propose plus cet automatisme, mais il s'exécute toujours. Vous pouvez le désactiver.";
    default:
      return "";
  }
}

const modifiedNote = (hook: LibraryHookSummary): string =>
  hook.locally_modified
    ? "Le fichier installé diffère de celui écrit par Studi'OS : activer ou désactiver le remplacera (ou le retirera), après sauvegarde de sa version."
    : "";

function notes(hook: LibraryHookSummary): string {
  return [installedNote(hook), modifiedNote(hook)]
    .filter((text) => text !== "")
    .map((text) => `<p class="settings-notice">${esc(text)}</p>`)
    .join("");
}

function codeHtml(label: string, detail: string, text: string): string {
  const hidden = text.match(HIDDEN)?.length ?? 0;
  const warning = hidden
    ? `<p class="ds-field-error" role="alert" data-testid="hidden-chars">Attention : ${hidden} caractère${sfx(hidden)} invisible${sfx(hidden)} ou bidirectionnel${sfx(hidden)} dans ce texte, signalé${sfx(hidden)} par ⟨U+…⟩. Ce que vous lisez peut différer de ce qui s'exécute.</p>`
    : "";
  const body = esc(text).replace(
    HIDDEN,
    (char) => `<mark>⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩</mark>`,
  );
  // Le saut de ligne après <pre> est absorbé par l'analyseur : le script reste intact.
  return (
    `<p class="settings-intro"><strong>${esc(label)}</strong>${esc(detail)}</p>` +
    warning +
    `<div class="setup-diff"><pre class="mono" tabindex="0" role="region" aria-label="${esc(label)}">\n${body}</pre></div>`
  );
}

function scriptHtml(label: string, source: LibraryHookDetail["source"]): string {
  if (!source) return `<p class="settings-intro">${esc(label)} : aucun script pour ce système.</p>`;
  return codeHtml(label, ` · ${source.interpreter} (${source.os})`, source.body);
}

function changesHtml(detail: LibraryHookDetail): string {
  const { hook, approved } = detail;
  if (hook.state !== "needs_reconsent") return "";
  if (!approved) return `<p class="settings-notice">La version approuvée n'est plus lisible : relisez le script en entier.</p>`;
  const values: Partial<Record<LibraryHookChange, [string, string]>> = {
    trigger: [triggerText(approved.trigger, null), triggerText(hook.trigger, null)],
    matcher: [approved.matcher ?? "aucun", hook.matcher ?? "aucun"],
    mode: [OPTION_LABELS[approved.mode] ?? approved.mode, OPTION_LABELS[hook.mode ?? ""] ?? hook.mode ?? ""],
    timeout: [`${approved.timeout_seconds} s`, `${hook.timeout_seconds} s`],
    description: [approved.description ?? "aucune", hook.description ?? "aucune"],
  };
  const items = (detail.changes ?? [])
    .map((change) => {
      const pair = values[change];
      return `<li data-change="${change}">${esc(CHANGE_LABELS[change])}${pair ? ` : <del>${esc(pair[0])}</del> → <ins>${esc(pair[1])}</ins>` : ""}</li>`;
    })
    .join("");
  const script = (detail.changes ?? []).includes("script")
    ? scriptHtml(`Script approuvé (version ${approved.version}) de « ${hook.title} »`, approved.source)
    : "";
  return (
    `<div data-testid="hook-changes"><h3>Ce qui a changé depuis la version ${approved.version} approuvée</h3>` +
    `<ul>${items}</ul>${script}</div>`
  );
}

export function hookDetailHtml(detail: LibraryHookDetail): string {
  const { hook } = detail;
  const facts = [
    `Origine : ${ORIGIN_LABELS[hook.origin]}`,
    `Déclencheur : ${triggerText(hook.trigger, hook.matcher)}`,
    hook.mode ? (OPTION_LABELS[hook.mode] ?? hook.mode) : "",
    hook.timeout_seconds ? `${hook.timeout_seconds} s au plus` : "",
    hook.version ? `version ${hook.version}` : "",
  ].filter(Boolean);
  const onDisk = detail.installed_source
    ? scriptHtml(`Script actuellement installé de « ${hook.title} »`, detail.installed_source)
    : "";
  const commands = detail.installed_commands?.length
    ? codeHtml(`Commandes réellement exécutées par « ${hook.title} »`, "", detail.installed_commands.join("\n"))
    : "";
  const library =
    hook.state === "retired"
      ? ""
      : scriptHtml(`Script ${hook.state === "needs_reconsent" ? "nouveau" : "complet"} (version ${hook.version}) de « ${hook.title} »`, detail.source);
  return `<p class="settings-intro">${esc(facts.join(" · "))}</p>` + notes(hook) + changesHtml(detail) + commands + onDisk + library;
}

export function hookListHtml(hooks: LibraryHookSummary[], folders: Map<string, string> = new Map()): string {
  if (hooks.length === 0) {
    return dsEmptyState("Aucun automatisme", "La bibliothèque ne propose aucun automatisme actif pour cet ordinateur.");
  }
  return hooks
    .map((hook, index) => {
      const folder = hook.workspace_id ? ` · ${folders.get(hook.workspace_id) ?? "Dossier associé"}` : "";
      const name = esc(`${hook.title}${folder}`);
      const review = hook.state === "needs_reconsent" || hook.state === "unapproved";
      const verb = review ? "Revoir et approuver" : hook.state === "missing" ? "Réinstaller" : "Activer";
      const enable =
        review || hook.state === "disabled" || hook.state === "missing"
          ? `<button class="ds-btn ds-btn--primary" type="button" data-action="enable" aria-label="${verb} ${name}">${verb}…</button>`
          : "";
      const disable =
        hook.state === "enabled" || hook.state === "needs_reconsent" || hook.state === "missing" || hook.installed
          ? `<button class="ds-btn" type="button" data-action="disable" aria-label="Désactiver ${name}">Désactiver</button>`
          : "";
      return (
        `<article class="ds-card" data-hook="${index}" data-testid="hook" data-state="${hook.state}">` +
        `<div class="integration-head"><h2>${esc(hook.title)}</h2>${dsBadge(STATE_LABELS[hook.state], STATE_TONES[hook.state])}</div>` +
        (hook.description ? `<p>${esc(hook.description)}</p>` : "") +
        `<p class="settings-intro">Origine : ${esc(ORIGIN_LABELS[hook.origin] + folder)} · Déclencheur : ${esc(triggerText(hook.trigger, hook.matcher))}</p>` +
        notes(hook) +
        `<div class="integration-actions">` +
        `<button class="ds-btn" type="button" data-action="show" aria-expanded="false" aria-label="Voir le script de ${name}">Voir le script</button>` +
        enable +
        disable +
        `</div><div data-hook-detail hidden></div></article>`
      );
    })
    .join("");
}

interface Notice {
  text: string;
  error?: boolean;
}

export async function renderHooks(root: HTMLElement, platform: Platform = getPlatform(), notice?: Notice): Promise<void> {
  if (platform.mode === "web") {
    root.innerHTML =
      settingsTabsHtml("engines") +
      dsPageHeader("Automatismes de cet ordinateur", "Les scripts exécutés automatiquement avec vos outils IA.") +
      configTabsHtml("hooks") +
      dsEmptyState(
        "Les automatismes se gèrent depuis l'application",
        "Cette page web ne peut pas lire les fichiers de votre ordinateur. Ouvrez l'application Studi'OS pour les activer ou les désactiver.",
        { label: "Télécharger l'application", href: DESKTOP_DOWNLOAD_URL, external: true },
      );
    return;
  }
  const again = (next?: Notice): Promise<void> => renderHooks(root, platform, next);
  root.innerHTML = header() + dsSkeleton(4);
  const listed = await call<LibraryHooksListResult>(platform, "library_hooks.list", {});
  if (!listed.ok) {
    root.innerHTML = header() + dsErrorState("Automatismes indisponibles", hooksErrorMessage(listed.error), { label: "Réessayer", id: "hooks-retry" });
    for (const id of ["#hooks-reload", "#hooks-retry"]) root.querySelector(id)?.addEventListener("click", () => void again());
    return;
  }
  const hooks = listed.value.hooks ?? [];
  const errors = listed.value.errors ?? [];
  const folders = new Map<string, string>();
  if (hooks.some((hook) => hook.workspace_id) || errors.some((error) => error.workspace_id)) {
    const workspaces = await listWorkspaces(platform);
    for (const workspace of workspaces.ok ? workspaces.value : []) {
      const folder = workspace.config?.roots.workspace_root.split(/[\\/]/).filter(Boolean).at(-1);
      if (folder) folders.set(workspace.workspace_id, folder);
    }
  }
  root.innerHTML =
    header() +
    `<section class="settings-domain" data-testid="hooks">` +
    (notice ? `<p class="${notice.error ? "ds-field-error" : "settings-notice"}" role="${notice.error ? "alert" : "status"}" tabindex="-1" data-testid="hooks-notice">${esc(notice.text)}</p>` : "") +
    `<p class="settings-intro">${esc(SCOPE_WARNING)}</p>` +
    errors
      .map((error) => {
        const where = error.workspace_id ? `le dossier « ${folders.get(error.workspace_id) ?? "Dossier associé"} »` : "votre compte sur cet ordinateur";
        return `<p class="ds-field-error" role="alert" data-testid="hooks-scope-error">${esc(`Impossible de lire les automatismes pour ${where} : un fichier de configuration est illisible ou le consentement est versionné dans Git.`)}</p>`;
      })
      .join("") +
    hookListHtml(hooks, folders) +
    `</section>`;
  root.querySelector<HTMLElement>("[data-testid=hooks-notice]")?.focus();
  root.querySelector("#hooks-reload")?.addEventListener("click", () => void again());

  let busy = false;
  const setBusy = (value: boolean): void => {
    busy = value;
    root.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((button) => { button.disabled = value; });
  };
  const target = (hook: LibraryHookSummary): Record<string, unknown> => ({
    stable_key: hook.stable_key,
    ...(hook.workspace_id ? { workspace_id: hook.workspace_id } : {}),
  });
  const done = (hook: LibraryHookSummary, verb: string, result: LibraryHookChangeResult): Promise<void> => {
    const left = result.left_modified ?? 0;
    return again({
      text:
        `« ${hook.title} » ${verb}.` +
        (result.backups_created ? " Les fichiers remplacés ont été sauvegardés." : "") +
        (left > 0 ? ` ${left} fichier${sfx(left)} modifié${sfx(left)} à la main laissé${sfx(left)} en l'état.` : ""),
    });
  };

  async function enable(hook: LibraryHookSummary, warning = ""): Promise<void> {
    const shown = await call<LibraryHookDetail>(platform, "library_hooks.get", target(hook));
    if (!shown.ok) return again({ text: hooksErrorMessage(shown.error), error: true });
    const detail = shown.value;
    if (!detail.source) return again({ text: `« ${detail.hook.title} » n'a pas de script pour ce système.`, error: true });
    // La liste est peut-être plus ancienne que le détail : on n'approuve que ce qui est affiché.
    const accepted = await confirmDs(warning || "Ce script s'exécutera automatiquement sur cet ordinateur. Lisez-le avant de donner votre accord.", {
      title: `Activer « ${detail.hook.title} » ?`,
      confirmLabel: "Approuver et activer",
      bodyHtml: hookDetailHtml(detail) + `<p class="settings-intro">${esc(SCOPE_WARNING)}</p>`,
    });
    if (!accepted) return;
    const outcome = await call<LibraryHookChangeResult>(platform, "library_hooks.enable", {
      ...target(hook),
      fingerprint: detail.hook.fingerprint,
      confirmed: true,
    });
    if (outcome.ok) return done(detail.hook, "est activé", outcome.value);
    if (outcome.error.code === "plan_expired") return enable(hook, hooksErrorMessage(outcome.error));
    return again({ text: hooksErrorMessage(outcome.error), error: true });
  }

  async function disable(hook: LibraryHookSummary): Promise<void> {
    const accepted = await confirmDs([modifiedNote(hook), SCOPE_WARNING].filter(Boolean).join(" "), {
      title: `Désactiver « ${hook.title} » ?`,
      confirmLabel: "Désactiver",
    });
    if (!accepted) return;
    const outcome = await call<LibraryHookChangeResult>(platform, "library_hooks.disable", target(hook));
    return outcome.ok ? done(hook, "est désactivé", outcome.value) : again({ text: hooksErrorMessage(outcome.error), error: true });
  }

  async function show(hook: LibraryHookSummary, button: HTMLButtonElement, panel: HTMLElement): Promise<void> {
    if (!panel.hidden) {
      panel.hidden = true;
      button.setAttribute("aria-expanded", "false");
      return;
    }
    const shown = await call<LibraryHookDetail>(platform, "library_hooks.get", target(hook));
    panel.innerHTML = shown.ok ? hookDetailHtml(shown.value) : `<p class="ds-field-error" role="alert">${esc(hooksErrorMessage(shown.error))}</p>`;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
  }

  for (const card of root.querySelectorAll<HTMLElement>("[data-hook]")) {
    const hook = hooks[Number(card.dataset["hook"])]!;
    const panel = card.querySelector<HTMLElement>("[data-hook-detail]")!;
    card.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((button) => {
      button.addEventListener("click", () => {
        if (busy) return;
        const action = button.dataset["action"];
        setBusy(true);
        const run = action === "enable" ? enable(hook) : action === "disable" ? disable(hook) : show(hook, button, panel);
        void run.finally(() => {
          setBusy(false);
          // Un bouton désactivé perd le focus : on le rend à celui qui a lancé l'action.
          if (button.isConnected && (document.activeElement === document.body || document.activeElement === null)) button.focus();
        });
      });
    });
  }
}
