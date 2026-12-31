/**
 * AppShell StudiOS (UI-2, refondu en UX V2 P03-shell).
 *
 * Barre latérale adaptative : tiroir sous 900 px, barre complète au-delà
 * (wireframes P02). Rendu en chaînes HTML
 * (architecture vanilla conservée), comportements montés par main.ts.
 *
 * Navigation = routes existantes uniquement ; cinq destinations
 * quotidiennes, « Administration » (vue d'ensemble + 6 familles) et
 * « Outils experts » repliés en pied, palette « Rechercher ou lancer… »
 * (Ctrl K, champ en haut de la zone principale) sur ces mêmes destinations — pas de recherche globale : aucun
 * backend ne la supporte. Un seul statut de connexion, sous le nom (C4) ;
 * le thème et la déconnexion vivent dans « Mon compte », ouvert par le nom.
 */
import type { UiMode } from "./uiMode";
import type { Route } from "./router";
import { esc } from "./ui";
import type { StudioPlan } from "./studioLifecycleApi";
import { studioPlanLabel } from "./studioLifecycleFormat";
import { studioRoleLabel, type Studio, type StudioRole } from "./studiosApi";
import brandLogoUrl from "./assets/studio-os-logo.png";

export interface ShellNavItem {
  href: string;
  label: string;
  icon: string;
  active: boolean;
  /** Pastille de formule (Abonnement) : texte seul, jamais la couleur seule. */
  pill?: string;
}

export interface ShellNavGroup {
  title: string;
  /** Groupe secondaire replié par défaut (ouvert si un de ses liens est actif). */
  collapsible?: boolean;
  items: ShellNavItem[];
}

export function icon(name: string): string {
  const paths: Record<string, string> = {
    home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h5v-6h4v6h5V10"/>',
    today: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1Z"/>',
    bot: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 14h.01M15 14h.01"/>',
    folder: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    tasks: '<path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    agents: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c1-4 4-5.5 7-5.5s6 1.5 7 5.5"/><path d="M18 4l1 2 2 1-2 1-1 2-1-2-2-1 2-1z"/>',
    person: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c1-4 4-5.5 7-5.5s6 1.5 7 5.5"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5Z"/><path d="M20 17v4H6.5a2.5 2.5 0 0 1 0-4"/>',
    vault: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="12" cy="12" r="3.5"/><path d="M12 8.5V7M12 16.5V17M15.5 12H17M7 12h1.5"/>',
    decision: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    transfers: '<path d="M4 9h13l-3-3M20 15H7l3 3"/>',
    machines: '<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
    inspector: '<circle cx="11" cy="11" r="6"/><path d="M16 16l5 5"/>',
    graph: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="10" cy="18" r="2.5"/><path d="M8.2 7.2l7.4 1.2M7 8.3l2.2 7.4M16.5 10.2l-4.8 6"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    logout: '<path d="M14 4h5v16h-5M10 8l-4 4 4 4M6 12h11"/>',
    goto: '<path d="M5 12h12M13 7l5 5-5 5"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
    help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
    chev: '<path d="M6 9l6 6 6-6"/>',
    shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
  };
  const body = paths[name] ?? '<circle cx="12" cy="12" r="8"/>';
  return `<svg class="app-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/**
 * Groupes de navigation (R2-coque, fiche E1) : 7 entrées quotidiennes puis
 * le groupe « Studio » (Réglages, Abonnement, Aide). Libellés et ordre de la
 * maquette : Aujourd'hui, Projets, Tâches, À valider, Équipe IA,
 * Connaissances, Fichiers — Réglages, Abonnement, Aide.
 *
 * Correspondances : Équipe IA → Agents (+ Inspecteur historique) ;
 * Connaissances → Bibliothèque, Notes (+ carte) ; Fichiers → Transferts. Les routes
 * expertes et d'administration historiques restent routées (liens directs,
 * palette) et activent l'entrée Studio la plus proche — jamais de page sans
 * repère actif. `role` pilote l'entrée Abonnement (propriétaire seul, E1) ;
 * `plan` habille sa pastille (texte, jamais la couleur seule).
 */
export function shellNavGroups(
  route: Route,
  desktop = false,
  mode: UiMode = "simple",
  role: StudioRole = "viewer",
  plan = "Gratuit",
): ShellNavGroup[] {
  const is = (...names: Route["name"][]): boolean => names.includes(route.name);
  void desktop;
  void mode;
  const main: ShellNavItem[] = [
    { href: "#/", label: "Aujourd'hui", icon: "today", active: is("dashboard") },
    { href: "#/projets", label: "Projets", icon: "folder", active: is("projects", "project") },
    { href: "#/taches", label: "Tâches", icon: "tasks", active: is("tasks", "task") },
    { href: "#/a-valider", label: "À valider", icon: "inbox", active: is("decisions") },
    { href: "#/equipe-ia", label: "Équipe IA", icon: "bot", active: is("agents", "agent", "inspector") },
    { href: "#/connaissances/savoir-faire", label: "Connaissances", icon: "book", active: is("library", "libraryDetail", "vault", "vaultDetail", "vaultAtlas") },
    { href: "#/fichiers", label: "Fichiers", icon: "file", active: is("transfers") },
  ];
  const studio: ShellNavItem[] = [
    {
      href: "#/reglages",
      label: "Réglages",
      icon: "settings",
      active: is(
        "admin",
        "adminMeasures",
        "machines",
        "accounts",
        "account",
        "usage",
        "privacy",
        "configRuntimes",
        "configRuntime",
        "configBindings",
        "configProject",
        "configApplication",
        "configIntegrations",
        "configHooks",
        "sync",
        "workspaces",
      ),
    },
    { href: "#/aide", label: "Aide", icon: "help", active: is("help") },
  ];
  if (role === "owner") {
    studio.splice(1, 0, {
      href: "#/abonnement",
      label: "Abonnement",
      icon: "card",
      active: is("subscription"),
      pill: studioPlanLabel(plan as StudioPlan), // l'API envoie le code (`free`, `pro`)
    });
  }
  return [
    { title: "Principal", items: main },
    { title: "Studio", items: studio },
  ];
}

function navItemHtml(item: ShellNavItem): string {
  const current = item.active ? ' aria-current="page"' : "";
  const pill = item.pill === undefined ? "" : `<span class="app-navpill">${esc(item.pill)}</span>`;
  const count = item.href === "#/a-valider" ? `<span class="app-navbadge" id="nav-review-count" hidden></span>` : "";
  return `<li><a class="app-navlink${item.active ? " active" : ""}" href="${esc(item.href)}"${current}>${icon(item.icon)}<span class="app-navlabel">${esc(item.label)}</span>${count}${pill}</a></li>`;
}

/** Onglets de la barre mobile (fiche 15) ; « Plus » ouvre la navigation complète. */
const TABBAR_HREFS = ["#/", "#/projets", "#/a-valider", "#/equipe-ia"] as const;

/**
 * Barre d'onglets en bas (≤ 900 px, fiche 15) : Aujourd'hui · Projets ·
 * À valider (compteur) · Équipe IA · Plus. Masquée au-delà par le CSS.
 */
export function tabbarHtml(route: Route): string {
  const items = shellNavGroups(route)[0]?.items.filter((item) => (TABBAR_HREFS as readonly string[]).includes(item.href)) ?? [];
  const links = items
    .map((item) => {
      const current = item.active ? ' aria-current="page"' : "";
      const count = item.href === "#/a-valider" ? `<span class="app-tabbar-count" id="tabbar-review-count" hidden></span>` : "";
      return `<li><a class="app-tablink${item.active ? " active" : ""}" href="${esc(item.href)}"${current}>${icon(item.icon)}<span class="app-tablabel">${esc(item.label)}</span>${count}</a></li>`;
    })
    .join("");
  const more = `<li><button class="app-tablink" type="button" id="nav-more" aria-controls="app-sidebar" aria-expanded="false">${icon("menu")}<span class="app-tablabel">Plus</span></button></li>`;
  return `<nav class="app-tabbar" aria-label="Navigation rapide"><ul>${links}${more}</ul></nav>`;
}

/** Compteur « À valider » (barre latérale et barre d'onglets) : nombre visible + texte accessible. */
export function paintReviewCount(count: number | null, root: ParentNode = document): void {
  const empty = count === null || count <= 0;
  for (const badge of root.querySelectorAll<HTMLElement>("#tabbar-review-count, #nav-review-count")) {
    badge.hidden = empty;
    badge.innerHTML = empty ? "" : `${count}<span class="ds-sr-only"> élément${count > 1 ? "s" : ""} en attente</span>`;
  }
}

function navGroupHtml(group: ShellNavGroup, index: number): string {
  const items = group.items.map(navItemHtml).join("");
  // Le groupe « Studio » est repoussé en pied (même placement que
  // l'Administration historique) ; « Principal » reste sans titre visible.
  const placement = group.title === "Studio" ? " app-navgroup--admin" : "";
  const titleClass = group.title === "Principal" ? "ds-sr-only" : "app-navgroup-title";
  return `<section class="app-navgroup${placement}" aria-labelledby="app-navgroup-${index}"><h2 id="app-navgroup-${index}" class="${titleClass}">${esc(group.title)}</h2><ul>${items}</ul></section>`;
}

/**
 * Sélecteur de studio (E1) : bouton de menu + rôle sous le nom. Clavier :
 * Entrée/Espace ouvre, flèches haut/bas déplacent, Entrée choisit, Échap
 * ferme (câblé par main.ts). Changer de studio ne recharge pas la page.
 * Studio unique → même menu, sans flèche. Suspendu → mention textuelle.
 */

export type StudioSelectorState =
  | { status: "loading" }
  | { status: "signedOut" }
  | { status: "ready"; studios: Studio[]; activeId: string }
  | { status: "error" };

function studioInitial(name: string): string {
  const letter = name.trim().slice(0, 1).toUpperCase();
  return letter === "" ? "?" : letter;
}

function studioRoleLine(studio: Studio): string {
  const role = studioRoleLabel(studio.role);
  return studio.status === "suspended" ? `${role} · Suspendu` : role;
}

export function studioSelectorHtml(state: StudioSelectorState): string {
  if (state.status === "loading") {
    return `<div class="app-studio" data-testid="studio-selector"><span class="app-studio-loading" role="status">Chargement du studio…</span></div>`;
  }
  // Sans compte, aucun studio à proposer : l'indicateur dit déjà « Non connecté ».
  if (state.status === "signedOut") return "";
  if (state.status === "error") {
    return (
      `<div class="app-studio" data-testid="studio-selector">` +
      `<p class="app-studio-error" role="alert">Studios indisponibles</p>` +
      `<button class="app-studio-retry" type="button" id="studio-retry">Réessayer</button></div>`
    );
  }
  const active = state.studios.find((studio) => studio.id === state.activeId) ?? state.studios[0];
  if (active === undefined) {
    return `<div class="app-studio" data-testid="studio-selector"><span class="app-studio-loading" role="status">Aucun studio</span></div>`;
  }
  const avatar = `<span class="app-studio-avatar" aria-hidden="true">${esc(studioInitial(active.name))}</span>`;
  const text =
    `<span class="app-studio-text"><span class="app-studio-name">${esc(active.name)}</span>` +
    `<span class="app-studio-role">${esc(studioRoleLine(active))}</span></span>`;
  const options = state.studios
    .map(
      (studio) =>
        `<li role="none"><button class="app-studio-option${studio.id === active.id ? " active" : ""}" type="button" role="menuitemradio" ` +
        `aria-checked="${studio.id === active.id ? "true" : "false"}" data-studio-id="${esc(studio.id)}">` +
        `<span class="app-studio-avatar" aria-hidden="true">${esc(studioInitial(studio.name))}</span>` +
        `<span class="app-studio-text"><span class="app-studio-name">${esc(studio.name)}</span>` +
        `<span class="app-studio-role">${esc(studioRoleLabel(studio.role))} · ${esc(studio.plan)}</span></span></button></li>`,
    )
    .join("");
  const links = [["#/studios/create", "＋ Créer un studio"], ["#/studios", "Tous mes studios"]]
    .map(([href, label]) => `<li role="none"><a class="app-studio-option" role="menuitem" href="${href}">${label}</a></li>`)
    .join("");
  return (
    `<div class="app-studio" data-testid="studio-selector">` +
    `<button class="app-studio-btn" type="button" id="studio-button" aria-haspopup="menu" aria-expanded="false" aria-controls="studio-menu">` +
    `${avatar}${text}${state.studios.length > 1 ? icon("chev") : ""}</button>` +
    `<ul class="app-studio-menu" id="studio-menu" role="menu" aria-labelledby="studio-button" hidden>${options}${links}</ul></div>`
  );
}

/** Remplace le sélecteur en place (changement de studio, erreur, chargement). */
export function syncStudioSelector(root: ParentNode, state: StudioSelectorState): void {
  const slot = root.querySelector("#studio-slot");
  if (slot === null) return;
  const holder = document.createElement("template");
  holder.innerHTML = studioSelectorHtml(state);
  slot.replaceChildren(...Array.from(holder.content.childNodes));
}

type ConnectionLevel = "ok" | "info" | "warn" | "error";

export interface ConnectionView {
  level: ConnectionLevel;
  label: string;
  /** Raison machine (Desktop) — absente côté navigateur. */
  reason?: string;
  /** Lien vers le détail (Desktop : Paramètres › Application). */
  href?: string;
  /** Infobulle de détail (santé serveur / assistant local / synchronisation). */
  title?: string;
  /** Action explicite d'un état dégradé (P03-status). */
  action?: ConnectionAction | null;
}

export interface ConnectionAction {
  kind: "retry" | "reconnect" | "detail";
  label: string;
}

/** Bouton ou lien d'action placé juste après l'indicateur. */
function connectionActionHtml(action: ConnectionAction, href: string | undefined): string {
  if (action.kind === "detail" && href !== undefined) {
    return `<a class="app-connection-action" id="connection-action" href="${esc(href)}">${esc(action.label)}</a>`;
  }
  return `<button class="app-connection-action" id="connection-action" type="button" data-action="${action.kind}-status">${esc(action.label)}</button>`;
}

/** État de connexion côté navigateur : seul le jeton est connu. */
function webConnection(authed: boolean): ConnectionView {
  return authed ? { level: "ok", label: "Tout est synchronisé" } : { level: "info", label: "Non connecté" };
}

/**
 * L'unique indicateur de connexion/santé (C4). Le libellé reste dans le DOM
 * dans le tiroir fermé (visuellement masqué) : point de couleur + texte accessible.
 */
export function connectionStatusHtml(view: ConnectionView): string {
  const tag = view.href === undefined ? "span" : "a";
  const href = view.href === undefined ? "" : ` href="${esc(view.href)}"`;
  const reason = view.reason === undefined ? "" : ` data-reason="${esc(view.reason)}"`;
  return (
    `<${tag} class="app-connection app-connection--${view.level}" id="connection-status" data-testid="connection-status" ` +
    `role="status"${reason}${href} title="${esc(view.title ?? view.label)}">` +
    `<span class="app-connection-dot" aria-hidden="true"></span><span class="app-connection-label">${esc(view.label)}</span></${tag}>` +
    (view.action ? connectionActionHtml(view.action, view.href) : "")
  );
}

/** Palette « Aller à… » : rendue fermée, remplie et câblée par commandPalette.ts. */
function paletteHtml(): string {
  return (
    `<div class="ds-overlay app-palette-overlay" id="app-palette" hidden>` +
    `<div class="app-palette" role="dialog" aria-modal="true" aria-labelledby="app-palette-title">` +
    `<h2 id="app-palette-title" class="ds-sr-only">Rechercher ou agir</h2>` +
    `<label class="ds-sr-only" for="app-palette-input">Page, action ou nom</label>` +
    `<input id="app-palette-input" class="app-palette-input" type="text" autocomplete="off" spellcheck="false" ` +
    `role="combobox" aria-expanded="true" aria-controls="app-palette-list" aria-autocomplete="list" placeholder="Aller à, faire, trouver…" />` +
    `<ul class="app-palette-list" id="app-palette-list" role="listbox" aria-label="Résultats"></ul>` +
    `<p class="app-palette-hint">↑ ↓ pour choisir · Entrée pour ouvrir · Échap pour fermer</p>` +
    `</div></div>`
  );
}

/** Écrans « carte seule » : la coque (barre latérale, onglets, recherche, fil) est masquée. */
function isSoloRoute(route: Route): boolean {
  return route.name === "studios";
}

/**
 * Coquille complète. `authed` pilote le bloc compte (jamais de contenu
 * inventé : état jeton + déconnexion = mécanisme existant relocalisé).
 */
export function shellHtml(
  route: Route,
  authed: boolean,
  desktop = false,
  mode: UiMode = "simple",
  role: StudioRole = "viewer",
  plan = "Gratuit",
): string {
  const groups = shellNavGroups(route, desktop, mode, role, plan)
    .map((group, index) => navGroupHtml(group, index))
    .join("");
  // `#token-clear` reste le mécanisme unique de déconnexion (palette, Mon
  // compte) ; la maquette E1 n'en montre pas de bouton dans le pied.
  const account = authed
    ? `<button type="button" id="token-clear" hidden>Se déconnecter</button>`
    : mode === "expert"
      ? `<div class="app-tokenrow"><label class="ds-sr-only" for="token-input">Code d'appareil</label><input id="token-input" type="password" autocomplete="off" spellcheck="false" placeholder="Code d'appareil (mémoire seule)" /><button class="app-tokenbtn" type="button" id="token-set">Connecter</button></div>`
      : `<div class="app-tokenrow"><button class="app-tokenbtn" type="button" id="shell-login">Se connecter</button></div>`;
  return `<a class="ds-skip-link" href="#view">Aller au contenu</a>
<div class="app-shell${isSoloRoute(route) ? " app-shell--solo" : ""}">
  <div class="app-scrim" id="app-scrim" hidden></div>
  <aside class="app-sidebar" id="app-sidebar">
    <div class="app-brand"><img class="app-brand-mark" src="${esc(brandLogoUrl)}" alt="" aria-hidden="true" width="36" height="36"><span class="app-brand-name">Studi'OS</span><button class="app-iconbtn" type="button" id="nav-close" aria-label="Fermer la navigation">${icon("close")}</button></div>
    <div id="studio-slot">${studioSelectorHtml({ status: "loading" })}</div>
    <nav class="app-nav" aria-label="Navigation principale">${groups}</nav>
    <div class="app-me${authed ? "" : " app-me--guest"}">
      <span class="app-avatar" id="me-avatar" aria-hidden="true">${icon("person")}</span>
      <div class="app-me-text">
        ${authed ? `<a class="app-me-name" id="me-name" href="#/reglages/mon-compte">Mon compte</a>` : ""}
        ${connectionStatusHtml(webConnection(authed))}
      </div>
      ${account}
    </div>
  </aside>
  <div class="app-col">
    <header class="app-topbar">
      <button class="app-iconbtn app-iconbtn--light" type="button" id="nav-open" aria-label="Ouvrir la navigation" aria-controls="app-sidebar" aria-expanded="false">${icon("menu")}</button>
      <span class="app-brand-name app-topbar-brand">Studi'OS</span>
      <button class="app-iconbtn app-iconbtn--light app-topbar-search" type="button" id="palette-open-top" aria-haspopup="dialog" aria-controls="app-palette" aria-label="Rechercher ou aller à…">${icon("goto")}</button>
    </header>
    <div id="conflict-banner" class="conflict-banner" role="status" hidden></div>
    <div id="studio-suspended-banner" class="studio-suspended-banner" hidden></div>
    <div id="client-update-banner" class="client-update-banner" role="status" aria-live="polite" hidden></div>
    <div id="desktop-update-banner" class="client-update-banner" role="status" aria-live="polite" hidden></div>
    <div class="app-searchbar"><button class="app-cmdk" type="button" id="palette-open" aria-haspopup="dialog" aria-controls="app-palette" aria-keyshortcuts="Control+K"><span>Rechercher ou lancer…</span><kbd aria-hidden="true">Ctrl K</kbd></button></div>
    <div id="breadcrumb-slot"></div>
    <main id="view" tabindex="-1"></main>
  </div>
  ${tabbarHtml(route)}
</div>
${paletteHtml()}
<div id="ds-toast-region" class="ds-toasts" role="status" aria-live="polite"></div>`;
}

/** État actif et entrée Abonnement (rôle, plan), sans reconstruire le shell. */
export function syncNav(
  route: Route,
  root: ParentNode,
  desktop = false,
  mode: UiMode = "simple",
  role: StudioRole = "viewer",
  plan = "Gratuit",
): void {
  const items = shellNavGroups(route, desktop, mode, role, plan).flatMap((group) => group.items);
  root.querySelector(".app-shell")?.classList.toggle("app-shell--solo", isSoloRoute(route));
  syncSubscriptionLink(root, items.find((item) => item.href === "#/abonnement"));
  const targets = new Map(items.map((item) => [item.href, item.active]));
  const links = root.querySelectorAll<HTMLAnchorElement>(".app-sidebar a.app-navlink, .app-tabbar a.app-tablink");
  for (const link of links) {
    const active = targets.get(link.getAttribute("href") ?? "") ?? false;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

/** Ajoute, retire ou rafraîchit (pastille) l'entrée Abonnement quand le rôle ou le plan change. */
function syncSubscriptionLink(root: ParentNode, item: ShellNavItem | undefined): void {
  const link = root.querySelector('.app-sidebar a.app-navlink[href="#/abonnement"]');
  if (item === undefined) {
    link?.parentElement?.remove();
  } else if (link === null) {
    root.querySelector('.app-sidebar a.app-navlink[href="#/reglages"]')?.parentElement?.insertAdjacentHTML("afterend", navItemHtml(item));
  } else {
    const pill = link.querySelector(".app-navpill");
    if (pill !== null) pill.textContent = item.pill ?? "";
  }
}

/** Nom et initiales de la personne connectée, lus après coup (GET /auth/me). */
export function paintAccount(displayName: string | null | undefined, root: ParentNode): void {
  const name = displayName?.trim() ?? "";
  const link = root.querySelector("#me-name");
  const avatar = root.querySelector("#me-avatar");
  if (name === "" || link === null || avatar === null) return;
  const words = name.split(/\s+/);
  link.textContent = name;
  avatar.textContent = (words.length > 1 ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}` : name.slice(0, 2)).toUpperCase();
}

/** Remplace l'unique indicateur de connexion (navigateur ou Desktop). */
export function paintConnection(view: ConnectionView, root: ParentNode): void {
  const existing = root.querySelector("#connection-status");
  if (existing === null) return;
  root.querySelector("#connection-action")?.remove();
  const holder = document.createElement("template");
  holder.innerHTML = connectionStatusHtml(view);
  existing.replaceWith(...Array.from(holder.content.childNodes));
}

/** État d'authentification côté navigateur (le Desktop le repeint ensuite). */
export function syncAuthState(authed: boolean, root: ParentNode): void {
  paintConnection(webConnection(authed), root);
}
