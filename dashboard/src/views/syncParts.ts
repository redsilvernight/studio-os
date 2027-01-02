/** Briques des pages de synchronisation : carte, ligne, repli, et un rendu qui garde le focus. */
import type { LocalError } from "../platform/generated/local-contracts.generated";
import { DESKTOP_DOWNLOAD_URL } from "../config";
import { dsBadge, dsNotify, dsPageHeader, dsSkeleton, type DsTone } from "../ds/ds";
import { syncErrorMessage } from "../syncApi";
import { outdateReading } from "../syncFacts";
import { esc } from "../ui";
import "./sync.css";

export const SYNC_HREF = "#/reglages/synchronisation";
export const PROTECTIONS_HREF = `${SYNC_HREF}/protections`;
export const PENDING_HREF = `${SYNC_HREF}/envois`;
export const projectHref = (workspaceId: string): string => `${SYNC_HREF}/projets/${encodeURIComponent(workspaceId)}`;
export const tidyHref = (workspaceId: string): string => `${projectHref(workspaceId)}/rangement`;

export type Badge = readonly [label: string, tone: DsTone];
const badge = ([label, tone]: Badge): string => dsBadge(label, tone);

/** Un bouton (`act`) ou un lien (`href`), jamais les deux. */
export interface Action {
  label: string;
  act?: string;
  arg?: string;
  href?: string;
  external?: boolean;
  variant?: "primary" | "danger";
  /** Nom complet pour un lecteur d'écran quand le libellé visible se répète. */
  name?: string;
}

export function action(item: Action, small = false): string {
  const cls = `ds-btn${item.variant ? ` ds-btn--${item.variant}` : ""}${small ? " ds-btn--sm" : ""}`;
  const name = item.name ? ` aria-label="${esc(item.name)}"` : "";
  return item.href
    ? `<a class="${cls}" href="${esc(item.href)}"${item.external ? ' target="_blank" rel="noopener noreferrer"' : ""}${name}>${esc(item.label)}</a>`
    : `<button type="button" class="${cls}" data-act="${esc(item.act ?? "")}" data-arg="${esc(item.arg ?? "")}"${name}>${esc(item.label)}</button>`;
}

export interface Row {
  title: string;
  sub?: string;
  badges?: Badge[];
  actions?: Action[];
  /** Chemin ou identifiant : mode Expert seulement, choisi par l'appelant. */
  mono?: string;
}

/** Les boutons d'une ligne portent son titre : « Désactiver » seul ne dit pas quoi. */
function row(item: Row): string {
  const actions = (item.actions ?? []).map((entry) => action({ name: `${entry.label} : ${item.title}`, ...entry }, true));
  return (
    `<li class="sync-row"><div class="sync-row-text"><strong>${esc(item.title)}</strong>` +
    (item.sub ? `<span>${esc(item.sub)}</span>` : "") +
    (item.mono ? `<code class="mono">${esc(item.mono)}</code>` : "") +
    `</div><div class="sync-row-side">${(item.badges ?? []).map(badge).join("")}${actions.join("")}</div></li>`
  );
}
export const rows = (items: readonly Row[]): string => `<ul class="sync-rows">${items.map(row).join("")}</ul>`;

export function card(title: string, body: string, options: { intro?: string; testid?: string } = {}): string {
  return `<section class="ds-card sync-card"${options.testid ? ` data-testid="${options.testid}"` : ""}><h2>${esc(title)}</h2>${options.intro ? `<p class="sync-muted">${esc(options.intro)}</p>` : ""}${body}</section>`;
}

export function fold(
  title: string,
  body: string,
  options: { badge?: Badge; intro?: string; open?: boolean; id: string },
): string {
  return (
    `<details class="ds-card sync-fold" data-fold="${esc(options.id)}"${options.open ? " open" : ""}>` +
    `<summary><span>${esc(title)}</span>${options.badge ? badge(options.badge) : ""}</summary>` +
    (options.intro ? `<p class="sync-muted">${esc(options.intro)}</p>` : "") +
    `${body}</details>`
  );
}

export function banner(title: string, text: string, actions: Action[] = [], tone: "danger" | "warning" | "info" = "warning", extra = ""): string {
  return (
    `<div class="sync-banner sync-banner--${tone}"><strong>${esc(title)}</strong><p>${esc(text)}</p>${extra}` +
    (actions.length ? `<div class="sync-actions">${actions.map((item) => action(item)).join("")}</div>` : "") +
    `</div>`
  );
}

export function hero(options: { badge?: Badge; title: string; body: string; actions?: Action[]; extra?: string }): string {
  return (
    `<section class="ds-hero sync-hero" data-testid="sync-hero">${options.badge ? `<p class="ds-hero-status">${badge(options.badge)}</p>` : ""}` +
    `<h2>${esc(options.title)}</h2><p class="ds-hero-body">${esc(options.body)}</p>${options.extra ?? ""}` +
    (options.actions?.length ? `<div class="ds-hero-actions">${options.actions.map((item) => action(item)).join("")}</div>` : "") +
    `</section>`
  );
}

export function subHeader(title: string, description: string, back: { label: string; href: string } = { label: "Synchronisation", href: SYNC_HREF }): string {
  return (
    `<nav class="sync-back" aria-label="Retour"><a href="${esc(back.href)}"><span aria-hidden="true">‹ </span>${esc(back.label)}</a></nav>` +
    dsPageHeader(title, description)
  );
}

export const loading = (label: string): string => `<p class="sync-muted" role="status">${esc(label)}</p>${dsSkeleton(4)}`;

const ERROR_ACTIONS: Action[] = [
  { label: "Réessayer", act: "reload", variant: "primary" },
  { label: "Voir le diagnostic", href: "#/reglages/application" },
];
export const failure = (title: string, error: LocalError | null): string =>
  hero({ badge: ["Erreur", "danger"], title, body: syncErrorMessage(error), actions: ERROR_ACTIONS });

/** Dans un navigateur, il n'y a pas d'ordinateur à montrer. */
export const webOnly = (): string =>
  hero({
    title: "Ouvrez l'application sur votre ordinateur",
    body: "La synchronisation concerne les fichiers d'un ordinateur. Un navigateur ne peut pas les voir.",
    actions: [{ label: "Installer l'application", href: DESKTOP_DOWNLOAD_URL, external: true, variant: "primary" }],
  });

/** Un message prêt à envoyer : lisible et sélectionnable, même si la copie échoue. */
export const messageHtml = (label: string, text: string): string =>
  `<div class="sync-message"><p class="sync-muted">${esc(label)}</p><blockquote>${esc(text)}</blockquote>${action({ label: "Copier le message", act: "copy", arg: text, name: `Copier le message : ${label}` }, true)}</div>`;

export async function copyMessage(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    dsNotify("Copié.", "success");
  } catch {
    dsNotify("La copie n'a pas marché : sélectionnez le texte, puis copiez-le.", "warning");
  }
}

const PLAIN: [RegExp, string][] = [
  [/\b[Cc]e dépôt\b/g, "ce projet"],
  [/\b(le|du|au) dépôt\b/g, "$1 projet"],
  [/\bskills\b/g, "savoir-faire"],
  [/\bskill\b/g, "savoir-faire"],
  [/\bhooks\b/g, "protections"],
  [/\bhook\b/g, "protection"],
  [/\bworktree\b/g, "copie de travail"],
  [/\bverrouillée\b/g, "fixée"],
  [/\bposte\b/g, "ordinateur"],
  [/\b[Ll]e ordinateur\b/g, "l'ordinateur"],
  [/\bdu ordinateur\b/g, "de l'ordinateur"],
  [/\bLibrary\b/g, "bibliothèque"],
];
/** Les messages du daemon parlent de dépôt, de poste et de skill : mêmes faits, mots de l'écran. */
export const plainWords = (text: string): string => {
  const plain = PLAIN.reduce((out, [from, to]) => out.replace(from, to), text);
  return /^[^\s]*[/.]/.test(plain) ? plain : plain.charAt(0).toUpperCase() + plain.slice(1); // un chemin reste tel quel
};
export const bullets = (texts: readonly string[]): string => `<ul class="sync-notes">${texts.map((text) => `<li>${esc(plainWords(text))}</li>`).join("")}</ul>`;

/** Une différence ligne à ligne : le signe reste lisible sans la couleur. */
export function diffHtml(diff: string, label: string): string {
  const lines = diff.split("\n").map((line) => {
    const kind = /^(---|\+\+\+)/.test(line) ? "head" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    return kind ? `<span class="sync-diff-${kind}">${esc(line)}</span>` : esc(line);
  });
  return `<pre class="sync-diff mono" tabindex="0" role="region" aria-label="${esc(label)}">${lines.join("\n")}</pre>`;
}

export type Handlers = Record<string, (arg: string, button: HTMLElement) => unknown>;

const foldKey = (item: HTMLDetailsElement): string => item.dataset["fold"] ?? item.querySelector("summary")?.textContent ?? "";

/** Ce qui permet de retrouver le même bouton, lien ou repli après un nouveau rendu. */
function focusKey(node: HTMLElement): string {
  if (node.dataset["act"] !== undefined) return `act|${node.dataset["act"]}|${node.dataset["arg"] ?? ""}`;
  if (node.tagName === "SUMMARY") return `fold|${foldKey(node.parentElement as HTMLDetailsElement)}`;
  return `${node.tagName}|${node.getAttribute("href") ?? ""}|${node.getAttribute("aria-label") ?? node.textContent}`;
}

const WAIT_TICK_MS = 300;

export interface Page {
  /** Remplace le contenu ; le focus et les replis ouverts restent où ils étaient. */
  paint(html: string): void;
  /** Repeint pour une réponse que personne n'a demandée : après l'action ou la fenêtre en cours, jamais pendant. */
  paintLate(paint: () => void): void;
  /** Annonce une attente que la page montre déjà, à la place de « Un instant… ». */
  wait(text: string): void;
  /** Faux dès que la personne a quitté la page. */
  alive(): boolean;
}

/** Une zone de la page, avec des clics délégués ; un seul traitement à la fois. */
export function mountPage(root: HTMLElement, handlers: Handlers): Page {
  const area = document.createElement("div");
  area.className = "sync-page";
  // Présente et vide avant toute annonce, et hors de la zone repeinte : sinon un lecteur d'écran n'en dit rien.
  const live = document.createElement("p");
  live.className = "sync-wait";
  live.setAttribute("role", "status");
  root.replaceChildren(area, live);
  let waiting = "";
  // Une fenêtre ouverte attend la personne, pas l'inverse.
  const tell = (): void => {
    const text = document.querySelector(".sync-dialog") ? "" : waiting;
    if (live.textContent !== text) live.textContent = text;
  };
  let busy = false;
  let seen = false;
  let late: (() => void) | null = null;
  area.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
    const handler = button && handlers[button.dataset["act"] ?? ""];
    if (!button || !handler) return;
    if (busy) return tell();
    busy = true;
    outdateReading();
    waiting = "Un instant…";
    live.className = "sync-wait";
    const ticking = setInterval(tell, WAIT_TICK_MS);
    button.setAttribute("aria-busy", "true");
    button.setAttribute("aria-disabled", "true");
    void Promise.resolve(handler(button.dataset["arg"] ?? "", button)).finally(() => {
      busy = false;
      clearInterval(ticking);
      waiting = "";
      tell();
      button.removeAttribute("aria-busy");
      button.removeAttribute("aria-disabled");
      late?.();
      late = null;
    });
  });
  return {
    alive() {
      if (area.isConnected) seen = true; // la page est préparée hors écran, puis affichée
      return area.isConnected || !seen;
    },
    paintLate(paint) {
      if (busy) late = paint;
      else paint();
    },
    wait(text) {
      waiting = text;
      live.className = "ds-sr-only";
      tell();
    },
    paint(html) {
      const active = area.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
      const key = active && focusKey(active);
      const opened = new Map([...area.querySelectorAll("details")].map((item) => [foldKey(item), item.open]));
      area.innerHTML = html;
      for (const item of area.querySelectorAll("details")) item.open = opened.get(foldKey(item)) ?? item.open;
      if (active === null) return;
      const same = [...area.querySelectorAll<HTMLElement>("[data-act], a[href], summary, [tabindex]")].find((item) => focusKey(item) === key);
      const title = area.querySelector<HTMLElement>("h1");
      title?.setAttribute("tabindex", "-1");
      (same ?? title)?.focus();
    },
  };
}
