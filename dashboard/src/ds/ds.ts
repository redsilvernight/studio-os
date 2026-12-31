/**
 * StudiOS Design System — helpers (UI-1, DEC-0078).
 *
 * Chaînes HTML échappées par défaut, aucun style inline, aucune logique
 * métier : ces primitives seront la base des pages UI-2 → UI-16.
 * Comportements DOM (onglets, modale, tiroir, toasts) via
 * addEventListener uniquement (contrainte CSP, DEC-0061).
 */
import { esc } from "../ui";

export type DsTone = "neutral" | "success" | "warning" | "danger" | "ai" | "info";

export type DsStatusState = "success" | "warning" | "danger" | "ai" | "info" | "idle";

const TONE_CLASS: Record<DsTone, string> = {
  neutral: "",
  success: "ds-badge--success",
  warning: "ds-badge--warning",
  danger: "ds-badge--danger",
  ai: "ds-badge--ai",
  info: "ds-badge--info",
};

/** Pastille + libellé (la couleur n'est jamais le seul signal). */
export function dsBadge(label: string, tone: DsTone = "neutral"): string {
  const modifier = TONE_CLASS[tone];
  const cls = modifier === "" ? "ds-badge" : `ds-badge ${modifier}`;
  return `<span class="${cls}">${esc(label)}</span>`;
}

/** Statut : point coloré + libellé explicite obligatoire. */
export function dsStatus(state: DsStatusState, label: string): string {
  const modifier = state === "idle" ? "" : ` ds-status--${state}`;
  return `<span class="ds-status${modifier}"><span class="dot" aria-hidden="true"></span>${esc(label)}</span>`;
}

export interface DsPageAction {
  label: string;
  href?: string;
  id?: string;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  /** Action momentanément impossible (ex. stockage plein) : annoncée, jamais masquée. */
  disabled?: boolean;
}

/** En-tête de page : un titre, une description courte, des actions rares. */
export function dsPageHeader(title: string, description = "", actions: DsPageAction[] = []): string {
  const buttons = actions
    .map((action) => {
      const variant = action.variant ?? "secondary";
      const cls = variant === "secondary" ? "ds-btn" : `ds-btn ds-btn--${variant}`;
      const id = action.id !== undefined ? ` id="${esc(action.id)}"` : "";
      const disabled = action.disabled === true ? ` disabled aria-disabled="true"` : "";
      if (action.href !== undefined) {
        // Un lien désactivé n'a pas de href : `disabled` est sans effet sur <a>.
        return action.disabled === true
          ? `<a class="${cls}" role="link" aria-disabled="true"${id}>${esc(action.label)}</a>`
          : `<a class="${cls}" href="${esc(action.href)}"${id}>${esc(action.label)}</a>`;
      }
      return `<button class="${cls}" type="button"${id}${disabled}>${esc(action.label)}</button>`;
    })
    .join("");
  const desc = description === "" ? "" : `<p>${esc(description)}</p>`;
  const acts = actions.length === 0 ? "" : `<div class="ds-page-actions">${buttons}</div>`;
  return `<div class="ds-page-header"><div class="grow"><h1>${esc(title)}</h1>${desc}</div>${acts}</div>`;
}

/** En-tête de section avec lien « Voir tout » optionnel. */
export function dsSectionHeader(title: string, seeAll?: { label: string; href: string; ariaLabel?: string }): string {
  const link =
    seeAll === undefined ? "" : `<a href="${esc(seeAll.href)}"${seeAll.ariaLabel === undefined ? "" : ` aria-label="${esc(seeAll.ariaLabel)}"`}>${esc(seeAll.label)}</a>`;
  return `<div class="ds-section-header"><h2>${esc(title)}</h2>${link}</div>`;
}

/** Indicateur : un chiffre fort + un libellé, jamais de micro-KPI. */
export function dsMetric(label: string, value: string | number): string {
  return `<div class="ds-metric"><span class="ds-metric-value">${esc(String(value))}</span><span class="ds-metric-label">${esc(label)}</span></div>`;
}

/** État vide : explication + action. */
export function dsEmptyState(
  title: string,
  message: string,
  action?: { label: string; href: string; external?: boolean },
): string {
  const target = action?.external === true ? ' target="_blank" rel="noopener noreferrer"' : "";
  const link =
    action === undefined
      ? ""
      : `<a class="ds-btn ds-btn--primary" href="${esc(action.href)}"${target}>${esc(action.label)}</a>`;
  return `<div class="ds-empty" role="status"><span class="ds-empty-icon" aria-hidden="true">○</span><h3>${esc(title)}</h3><p>${esc(message)}</p>${link}</div>`;
}

/**
 * État d'erreur : même gabarit visuel que dsEmptyState (états
 * vide/chargement/erreur cohérents), annoncé en alerte. `retry` rouvre
 * l'action sans changer de page : lien quand `href` est fourni, bouton
 * (à câbler en addEventListener sur `id`) sinon.
 */
export function dsErrorState(
  title: string,
  message: string,
  retry?: { label: string; href?: string; id?: string },
  heading: "h1" | "h3" = "h3",
): string {
  let action = "";
  if (retry !== undefined) {
    const id = retry.id !== undefined ? ` id="${esc(retry.id)}"` : "";
    action =
      retry.href !== undefined
        ? `<a class="ds-btn ds-btn--primary" href="${esc(retry.href)}"${id}>${esc(retry.label)}</a>`
        : `<button class="ds-btn ds-btn--primary" type="button"${id}>${esc(retry.label)}</button>`;
  }
  return `<div class="ds-empty ds-empty--error" role="alert"><span class="ds-empty-icon" aria-hidden="true">△</span><${heading}>${esc(title)}</${heading}><p>${esc(message)}</p>${action}</div>`;
}

/** Statut compact ou étendu : même contrat que dsStatus, point + libellé. */
export function dsStatusDot(state: DsStatusState, label: string, compact = false): string {
  if (!compact) return dsStatus(state, label);
  const modifier = state === "idle" ? "" : ` ds-status--${state}`;
  return `<span class="ds-status${modifier}"><span class="dot" aria-hidden="true"></span><span class="ds-sr-only">${esc(label)}</span></span>`;
}

export interface DsHeroAction {
  label: string;
  href: string;
}

/**
 * Carte héros : accroche, titre, résumé, statut optionnel (fragment déjà
 * rendu, p. ex. dsStatus), UNE seule action primaire (bouton DS), les
 * secondaires en liens discrets. Tout tient sur place, sans changer de page.
 */
export function dsHeroCard(options: {
  eyebrow?: string;
  title: string;
  body?: string;
  status?: string;
  primary: DsHeroAction;
  secondary?: DsHeroAction[];
}): string {
  const eyebrow =
    options.eyebrow === undefined || options.eyebrow === "" ? "" : `<p class="ds-hero-eyebrow">${esc(options.eyebrow)}</p>`;
  const body = options.body === undefined || options.body === "" ? "" : `<p class="ds-hero-body">${esc(options.body)}</p>`;
  const status = options.status === undefined || options.status === "" ? "" : `<p class="ds-hero-status">${options.status}</p>`;
  const secondary = (options.secondary ?? [])
    .map((action) => `<a class="ds-hero-link" href="${esc(action.href)}">${esc(action.label)}</a>`)
    .join("");
  return `<section class="ds-hero">${eyebrow}<h2>${esc(options.title)}</h2>${body}${status}` +
    `<div class="ds-hero-actions"><a class="ds-btn ds-btn--primary" href="${esc(options.primary.href)}">${esc(options.primary.label)}</a>${secondary}</div></section>`;
}

export interface DsTechRow {
  label: string;
  value: string;
  mono?: boolean;
}

/**
 * Détails techniques : <details> fermé par défaut, liste <dl>, valeurs
 * mono pour UUID, versions et événements bruts. Tout est échappé via esc ;
 * rows vide → chaîne vide (l'appelant n'affiche rien).
 */
export function dsTechDetails(rows: DsTechRow[], summary = "Détails techniques"): string {
  if (rows.length === 0) return "";
  const items = rows
    .map((row) => {
      const value = row.mono === true ? `<code class="mono">${esc(row.value)}</code>` : esc(row.value);
      return `<div><dt>${esc(row.label)}</dt><dd>${value}</dd></div>`;
    })
    .join("");
  return `<details class="ds-tech"><summary>${esc(summary)}</summary><dl class="ds-tech-list">${items}</dl></details>`;
}

/** Squelette de chargement : annonce unique, barres décoratives. */
export function dsSkeleton(lines = 3): string {
  const bars = [`<div class="ds-skeleton-bar ds-skeleton-bar--title"></div>`];
  for (let i = 0; i < lines; i += 1) {
    bars.push(`<div class="ds-skeleton-bar${i === lines - 1 ? " ds-skeleton-bar--short" : ""}"></div>`);
  }
  return `<div class="ds-skeleton" role="status"><span class="ds-sr-only">Chargement en cours…</span><div aria-hidden="true">${bars.join("")}</div></div>`;
}

/** Champ + label + aide/erreur associés (aria-describedby). */
export function dsField(inputId: string, label: string, control: string, hint = "", error = ""): string {
  const describedBy: string[] = [];
  let hintHtml = "";
  let errorHtml = "";
  if (hint !== "") {
    describedBy.push(`${inputId}-hint`);
    hintHtml = `<span class="ds-field-hint" id="${esc(inputId)}-hint">${esc(hint)}</span>`;
  }
  if (error !== "") {
    describedBy.push(`${inputId}-error`);
    errorHtml = `<span class="ds-field-error" id="${esc(inputId)}-error">${esc(error)}</span>`;
  }
  const described = describedBy.length === 0 ? "" : ` aria-describedby="${esc(describedBy.join(" "))}"`;
  const invalid = error === "" ? "" : ` aria-invalid="true"`;
  const accessibleControl = control.replace('id="FIELD"', `id="${esc(inputId)}"${described}${invalid}`);
  return `<label class="ds-field" for="${esc(inputId)}"><span>${esc(label)}</span>${accessibleControl}${hintHtml}${errorHtml}</label>`;
}

/**
 * Progression : élément natif + libellé texte (pas de % couleur seule).
 * `name` nomme la barre pour les lecteurs d'écran.
 */
export function dsProgress(value: number, max: number, label: string, name?: string): string {
  const safeMax = max <= 0 ? 100 : max;
  const safeValue = Math.min(Math.max(value, 0), safeMax);
  return `<div class="ds-progress"><progress value="${safeValue}" max="${safeMax}"${name === undefined ? "" : ` aria-label="${esc(name)}"`}>${esc(label)}</progress><span class="ds-progress-label">${esc(label)}</span></div>`;
}

/** Initiales d'un nom (avatar), jamais d'image sans alternative. */
function avatarInitials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .map((part) => part.slice(0, 1))
      .join("")
      .slice(0, 2)
      .toUpperCase() || "?"
  );
}

/** Avatar : initiales + nom accessible (image informative). */
export function dsAvatar(name: string): string {
  return `<span class="ds-avatar" role="img" title="${esc(name)}" aria-label="${esc(name)}">${esc(avatarInitials(name))}</span>`;
}

/** Badge agent IA : pastille violette + avatar décoratif + nom (annoncé une fois). */
export function dsAgentBadge(name: string): string {
  return `<span class="ds-agent"><span class="ds-avatar" aria-hidden="true">${esc(avatarInitials(name))}</span><span>${dsBadge(`IA · ${name}`, "ai")}</span></span>`;
}

export interface DsTab {
  id: string;
  label: string;
  panel: string;
}

/**
 * Onglets accessibles : tablist/tab/tabpanel, sélection au clic et au
 * clavier (flèches gauche/droite, Début/Fin). Activer avec initDsTabs().
 * `label` nomme le tablist en français ; à défaut, l'identifiant technique
 * est conservé (compatibilité, jamais un nom vide).
 */
export function dsTabsHtml(groupId: string, tabs: DsTab[], activeId?: string, label?: string): string {
  const current = tabs.some((tab) => tab.id === activeId) ? (activeId as string) : tabs[0]?.id;
  const buttons = tabs
    .map(
      (tab) =>
        `<button class="ds-tab" type="button" role="tab" id="${esc(groupId)}-tab-${esc(tab.id)}" aria-controls="${esc(groupId)}-panel-${esc(tab.id)}" aria-selected="${tab.id === current ? "true" : "false"}" tabindex="${tab.id === current ? "0" : "-1"}" data-ds-tab="${esc(tab.id)}">${esc(tab.label)}</button>`,
    )
    .join("");
  const panels = tabs
    .map(
      (tab) =>
        `<div class="ds-tabpanel" role="tabpanel" id="${esc(groupId)}-panel-${esc(tab.id)}" aria-labelledby="${esc(groupId)}-tab-${esc(tab.id)}"${tab.id === current ? "" : " hidden"}>${tab.panel}</div>`,
    )
    .join("");
  return `<div data-ds-tabs="${esc(groupId)}"><div class="ds-tabs" role="tablist" aria-label="${esc(label ?? groupId)}">${buttons}</div>${panels}</div>`;
}

/** Câble le clavier et le clic d'un groupe d'onglets rendu par dsTabsHtml. */
export function initDsTabs(root: ParentNode, groupId: string): void {
  const group = root.querySelector(`[data-ds-tabs="${CSS.escape(groupId)}"]`);
  if (group === null) return;
  const tabs = [...group.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  if (tabs.length === 0) return;

  const select = (tab: HTMLButtonElement, focus: boolean): void => {
    for (const other of tabs) {
      const selected = other === tab;
      other.setAttribute("aria-selected", selected ? "true" : "false");
      other.tabIndex = selected ? 0 : -1;
      const panel = group.querySelector(`#${CSS.escape(other.getAttribute("aria-controls") ?? "")}`);
      if (panel !== null) {
        if (selected) panel.removeAttribute("hidden");
        else panel.setAttribute("hidden", "");
      }
    }
    if (focus) tab.focus();
  };

  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => select(tab, false));
    tab.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        const next =
          event.key === "ArrowRight"
            ? tabs[(index + 1) % tabs.length]
            : tabs[(index - 1 + tabs.length) % tabs.length];
        if (next !== undefined) select(next, true);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        const first = tabs[0];
        if (first !== undefined) select(first, true);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        const last = tabs[tabs.length - 1];
        if (last !== undefined) select(last, true);
      }
    });
  }
}

export interface DsDialog {
  id: string;
  title: string;
  body: string;
  actions?: DsPageAction[];
}

/** Modale : role=dialog + aria-modal, fermée par défaut (hidden). */
export function dsModalHtml(dialog: DsDialog): string {
  const actions = (dialog.actions ?? [])
    .map((action) => {
      const variant = action.variant ?? "secondary";
      const cls = variant === "secondary" ? "ds-btn" : `ds-btn ds-btn--${variant}`;
      const id = action.id !== undefined ? ` id="${esc(action.id)}"` : "";
      return `<button class="${cls}" type="button"${id} data-ds-close>${esc(action.label)}</button>`;
    })
    .join("");
  return `<div class="ds-overlay" id="${esc(dialog.id)}" hidden><div class="ds-modal" role="dialog" aria-modal="true" aria-labelledby="${esc(dialog.id)}-title"><h2 id="${esc(dialog.id)}-title">${esc(dialog.title)}</h2><div>${dialog.body}</div><div class="ds-dialog-actions">${actions}</div></div></div>`;
}

/** Tiroir : même contrat que la modale, ancré à droite. */
export function dsDrawerHtml(dialog: DsDialog): string {
  const actions = (dialog.actions ?? [])
    .map((action) => {
      const variant = action.variant ?? "secondary";
      const cls = variant === "secondary" ? "ds-btn" : `ds-btn ds-btn--${variant}`;
      const id = action.id !== undefined ? ` id="${esc(action.id)}"` : "";
      return `<button class="${cls}" type="button"${id} data-ds-close>${esc(action.label)}</button>`;
    })
    .join("");
  return `<div class="ds-overlay ds-drawer-overlay" id="${esc(dialog.id)}" hidden><div class="ds-drawer" role="dialog" aria-modal="true" aria-labelledby="${esc(dialog.id)}-title"><h2 id="${esc(dialog.id)}-title">${esc(dialog.title)}</h2><div>${dialog.body}</div><div class="ds-dialog-actions">${actions}</div></div></div>`;
}

let dsLastTrigger: HTMLElement | null = null;
/** Onglet du déclencheur : reprend le focus si le déclencheur a été repeint. */
let dsLastTab: HTMLElement | null = null;

const DS_FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** Tab n'entre qu'une fois dans un groupe de boutons radio : par le bouton coché, sinon par le premier. */
function dsTabStop(overlay: Element, node: Element | null): Element | null {
  if (!(node instanceof HTMLInputElement) || node.type !== "radio" || node.name === "") return node;
  const group = [...overlay.querySelectorAll<HTMLInputElement>('input[type="radio"]:not([disabled])')].filter(
    (radio) => radio.name === node.name && radio.form === node.form,
  );
  return group.find((radio) => radio.checked) ?? group[0] ?? node;
}

/** Éléments atteignables au clavier dans un dialogue ouvert. */
function dsDialogFocusables(overlay: Element): HTMLElement[] {
  return [...overlay.querySelectorAll<HTMLElement>(DS_FOCUSABLE)].filter(
    (node) =>
      node.closest("[hidden]") === null &&
      (node.tagName === "SUMMARY" || node.closest("details:not([open])") === null) &&
      dsTabStop(overlay, node) === node,
  );
}

/**
 * Câble un dialogue UNE fois (marqueur data-ds-wired) : Échap ferme,
 * Tab/Shift+Tab restent piégés dans le dialogue, les boutons
 * [data-ds-close] ferment. Un bouton désactivé ne fait pas sortir le focus. Idempotent entre réouvertures.
 */
function wireDsDialog(root: ParentNode, dialogId: string): void {
  const overlay = root.querySelector(`#${CSS.escape(dialogId)}`);
  if (overlay === null || overlay.hasAttribute("data-ds-wired")) return;
  overlay.setAttribute("data-ds-wired", "true");
  overlay.addEventListener("keydown", (event) => {
    if (!(event instanceof KeyboardEvent)) return;
    if (event.key === "Escape") {
      closeDsDialog(root, dialogId);
      return;
    }
    if (event.key !== "Tab") return;
    const items = dsDialogFocusables(overlay);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const active = dsTabStop(overlay, overlay.ownerDocument.activeElement);
    if (event.shiftKey && (active === first || active === overlay.querySelector("h2") || !overlay.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  });
  // Un bouton désactivé pendant l'envoi perd le focus au profit de <body> :
  // Échap et Tab n'atteindraient plus le dialogue. Le titre le reprend.
  new MutationObserver(() => {
    const active = overlay.ownerDocument.activeElement;
    const lost = active === overlay.ownerDocument.body || (overlay.contains(active) && active?.matches(":disabled") === true);
    if (lost && overlay.closest("[hidden]") === null) focusDsDialogTitle(overlay);
  }).observe(overlay, { attributes: true, attributeFilter: ["disabled"], subtree: true });
  // Délégation : les boutons [data-ds-close] re-rendus après le câblage
  // (corps de dialogue remplacé par innerHTML) ferment aussi.
  overlay.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("[data-ds-close]") !== null) {
      closeDsDialog(root, dialogId);
    }
  });
}

function focusDsDialogTitle(overlay: Element): void {
  const title = overlay.querySelector<HTMLElement>("h2");
  if (title === null) return;
  title.setAttribute("tabindex", "-1");
  title.focus();
}

/** Ouvre un dialogue : mémorise le déclencheur, focus le titre, piège Tab, Échap ferme. */
export function openDsDialog(root: ParentNode, dialogId: string, trigger: HTMLElement | null = null): void {
  const overlay = root.querySelector(`#${CSS.escape(dialogId)}`);
  if (overlay === null) return;
  wireDsDialog(root, dialogId);
  dsLastTrigger = trigger;
  const tabId = trigger?.closest('[role="tabpanel"]')?.getAttribute("aria-labelledby") ?? "";
  dsLastTab = tabId === "" ? null : root.querySelector<HTMLElement>(`#${CSS.escape(tabId)}`);
  overlay.removeAttribute("hidden");
  focusDsDialogTitle(overlay);
}

export function closeDsDialog(root: ParentNode, dialogId: string): void {
  const overlay = root.querySelector(`#${CSS.escape(dialogId)}`);
  if (overlay === null) {
    dsLastTrigger = null;
    return;
  }
  overlay.setAttribute("hidden", "");
  const trigger = dsLastTrigger;
  dsLastTrigger = null;
  if (trigger === null) return;
  if (root.contains(trigger)) trigger.focus();
  else if (dsLastTab !== null && root.contains(dsLastTab)) dsLastTab.focus();
}

/**
 * Erreur de formulaire : rend le bloc atteignable au clavier puis le
 * focalise (le bloc porte déjà role="alert" : annonce + point de reprise).
 */
export function focusDsErrorBox(box: HTMLElement): void {
  box.setAttribute("tabindex", "-1");
  box.focus();
}

/** Refus d'un champ déjà affiché : même rendu que `dsField(..., error)`, focus et défilement compris. */
export function showDsFieldError(control: HTMLElement, message: string): void {
  const error = document.createElement("span");
  error.className = "ds-field-error";
  error.id = `${control.id}-error`;
  error.textContent = message;
  // Le focus lit la description ; déjà sur le champ, il ne bouge pas : l'alerte seule annonce.
  if (document.activeElement === control) error.setAttribute("role", "alert");
  control.closest(".ds-field")?.append(error);
  control.setAttribute("aria-describedby", `${control.getAttribute("aria-describedby") ?? ""} ${error.id}`.trim());
  control.setAttribute("aria-invalid", "true");
  control.focus();
  error.scrollIntoView?.({ block: "center" });
}

export function clearDsFieldErrors(form: HTMLElement): void {
  form.querySelectorAll(".ds-field .ds-field-error").forEach((error) => {
    const control = error.closest(".ds-field")?.querySelector("[aria-invalid]");
    const described = (control?.getAttribute("aria-describedby") ?? "").split(" ").filter((id) => id !== error.id).join(" ");
    if (described === "") control?.removeAttribute("aria-describedby");
    else control?.setAttribute("aria-describedby", described);
    control?.removeAttribute("aria-invalid");
    error.remove();
  });
}

/**
 * Cinq états transverses, une seule langue (wireframes/tools.html, écran
 * « États ») : introuvable, vide, chargement, erreur, hors ligne.
 *
 * Même gabarit que dsEmptyState / dsErrorState / dsSkeleton — une seule
 * action primaire par état, détails techniques repliés via dsTechDetails,
 * aucune bannière concurrente du statut de connexion (C4). `action` reprend
 * l'action sans changer de page : lien quand `href` est fourni, bouton à
 * câbler en addEventListener sur `id` sinon ; `secondary` reste discrète.
 */
export type DsSharedState = "notFound" | "empty" | "loading" | "error" | "offline";

interface DsStateAction {
  label: string;
  href?: string;
  id?: string;
}

export interface DsStateOptions {
  title: string;
  message: string;
  action?: DsStateAction;
  secondary?: DsStateAction;
  details?: DsTechRow[];
  detailsSummary?: string;
}

function dsStateActionHtml(action: DsStateAction, variant: "primary" | "ghost"): string {
  const cls = variant === "primary" ? "ds-btn ds-btn--primary" : "ds-btn ds-btn--ghost";
  const id = action.id !== undefined ? ` id="${esc(action.id)}"` : "";
  if (action.href !== undefined) {
    return `<a class="${cls}" href="${esc(action.href)}"${id}>${esc(action.label)}</a>`;
  }
  return `<button class="${cls}" type="button"${id}>${esc(action.label)}</button>`;
}

function dsStateActionsHtml(options: DsStateOptions): string {
  const parts: string[] = [];
  if (options.action !== undefined) parts.push(dsStateActionHtml(options.action, "primary"));
  if (options.secondary !== undefined) parts.push(dsStateActionHtml(options.secondary, "ghost"));
  return parts.length === 0 ? "" : `<div class="ds-state-actions">${parts.join("")}</div>`;
}

/**
 * Gabarit commun des cinq états, rendu unique dans le dashboard :
 * onboarding, graphes, inspecteur, catalogue et 404 l'appellent tous.
 */
export function dsStateHtml(state: DsSharedState, options: DsStateOptions): string {
  const details = dsTechDetails(options.details ?? [], options.detailsSummary);
  if (state === "loading") return `${dsSkeleton(3)}${details}`;
  if (state === "error") {
    return `${dsErrorState(options.title, options.message)}${dsStateActionsHtml(options)}${details}`;
  }
  if (state === "offline") {
    return (
      `<div class="ds-notice ds-notice--warning" role="status"><strong>Hors ligne.</strong>${esc(options.message)}</div>` +
      dsStateActionsHtml(options) +
      details
    );
  }
  return `${dsEmptyState(options.title, options.message)}${dsStateActionsHtml(options)}${details}`;
}

type DsSystemTone = "neutral" | "info" | "warning" | "danger" | "success";

export interface DsSystemAction {
  label: string;
  href?: string;
  id?: string;
}

export interface DsSystemStateOptions {
  /** Teinte de la tuile : ambre = mise à jour, danger = suspension, etc. */
  tone?: DsSystemTone;
  /** `alert` pour un blocage, `status` pour une explication calme. */
  role?: "status" | "alert";
  title: string;
  message: string;
  primary: DsSystemAction;
  secondary?: DsSystemAction;
  details?: DsTechRow[];
  detailsSummary?: string;
  testId?: string;
  /** Identifiant du titre (aria-labelledby d'un dialogue qui l'englobe). */
  titleId?: string;
  /** `h1` pour un état qui EST la page (404, attente d'accès), `h2` sinon. */
  heading?: "h1" | "h2";
}

function dsSystemActionHtml(action: DsSystemAction, variant: "primary" | "secondary"): string {
  const cls = variant === "primary" ? "ds-btn ds-btn--primary" : "ds-btn";
  const id = action.id !== undefined ? ` id="${esc(action.id)}"` : "";
  if (action.href !== undefined) {
    return `<a class="${cls}" href="${esc(action.href)}"${id}>${esc(action.label)}</a>`;
  }
  return `<button class="${cls}" type="button"${id}>${esc(action.label)}</button>`;
}

/**
 * Carte d'état système centrée (fiche 16, maquette Atelier) : tuile arrondie
 * teintée avec un petit point corail, titre, phrase, puis une action primaire
 * et une secondaire. Un état n'existe jamais sans issue : `primary` est
 * obligatoire. Même gabarit pour introuvable, mise à jour requise, session
 * terminée, hors ligne, sans droit, en attente d'accès, limite du plan et
 * studio suspendu. `tone` ne fait que teinter la tuile (ambre, danger…).
 */
export function dsSystemState(options: DsSystemStateOptions): string {
  const tone = options.tone ?? "neutral";
  const role = options.role ?? "status";
  const testId = options.testId === undefined ? "" : ` data-testid="${esc(options.testId)}"`;
  const secondary = options.secondary === undefined ? "" : dsSystemActionHtml(options.secondary, "secondary");
  const details = dsTechDetails(options.details ?? [], options.detailsSummary);
  const titleId = options.titleId === undefined ? "" : ` id="${esc(options.titleId)}"`;
  const heading = options.heading ?? "h2";
  return (
    `<div class="ds-statecard ds-statecard--${tone}" role="${role}"${testId}>` +
    `<span class="ds-statecard-tile" aria-hidden="true"><span class="ds-statecard-dot"></span></span>` +
    `<${heading} class="ds-statecard-title"${titleId}>${esc(options.title)}</${heading}>` +
    `<p class="ds-statecard-message">${esc(options.message)}</p>` +
    `<div class="ds-statecard-actions">${dsSystemActionHtml(options.primary, "primary")}${secondary}</div>` +
    details +
    `</div>`
  );
}

export type DsToastTone = "success" | "warning" | "danger" | "info";

/**
 * Toast : ajouté à la région aria-live du shell (#ds-toast-region),
 * refermable, disparition automatique. Une erreur (danger) est annoncée en
 * alerte et persiste plus longtemps ; jamais d'information critique
 * uniquement en toast (doubler d'une surface persistante).
 */
export function dsNotify(message: string, tone: DsToastTone = "info", timeoutMs?: number): void {
  const region = document.getElementById("ds-toast-region");
  if (region === null) return;
  const toast = document.createElement("div");
  toast.className = `ds-toast ds-toast--${tone}`;
  if (tone === "danger") toast.setAttribute("role", "alert");
  const text = document.createElement("p");
  text.textContent = message;
  const close = document.createElement("button");
  close.className = "ds-icon-btn";
  close.type = "button";
  close.setAttribute("aria-label", "Fermer la notification");
  close.textContent = "×";
  close.addEventListener("click", () => toast.remove());
  toast.append(text, close);
  region.append(toast);
  window.setTimeout(() => toast.remove(), timeoutMs ?? (tone === "danger" ? 12000 : 6000));
}
