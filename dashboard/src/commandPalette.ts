/**
 * Palette « Aller à… » (Ctrl K, UX V2 P03-shell).
 *
 * Elle liste les destinations de la barre latérale, puis les sections,
 * actions et studios (paletteCommands.ts). La recherche par nom filtre
 * localement les projets et tâches chargés à l'ouverture.
 */
import type { Route } from "./router";
import { icon, shellNavGroups, type ShellNavItem } from "./shell";
import type { StudioRole } from "./studiosApi";
import type { UiMode } from "./uiMode";
import { esc } from "./ui";

export interface PaletteEntry {
  href: string;
  label: string;
  group: string;
  icon: string;
  /** Action sans navigation (ex. bascule de mode) : remplace `href`. */
  run?: () => void;
  /** Mots qui trouvent l'entrée sans être affichés. */
  keywords?: string;
  /** Masquée tant que rien n'est tapé (résultats de recherche). */
  searchOnly?: boolean;
  /** Remplit le champ au lieu de fermer (étape « choisir quoi »). */
  prefill?: string;
}

export function paletteEntries(
  route: Route,
  desktop = false,
  role: StudioRole = "owner",
  plan = "Gratuit",
  mode: UiMode = "simple",
  toggleMode?: () => void,
): PaletteEntry[] {
  const pages = shellNavGroups(route, desktop, mode, role, plan).flatMap((group) =>
    group.items.map((item: ShellNavItem) => ({ href: item.href, label: item.label, group: group.title, icon: item.icon })),
  );
  if (toggleMode === undefined) return pages;
  const expert = mode === "expert";
  return [...pages, { href: "", label: expert ? "Revenir au mode Simple" : "Passer en mode Expert", group: "Affichage", icon: "settings", run: toggleMode }];
}

/** Minuscules sans accents : « a valider » trouve « À valider ». */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

/** Filtre : chaque mot de la requête doit apparaître ; les débuts de libellé d'abord. */
export function filterPalette(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const words = fold(query).split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return entries.filter((entry) => entry.searchOnly !== true);
  const hits = entries.filter((entry) => {
    // Étape « choisir quoi » déjà engagée : l'entrée qui y mène s'efface.
    if (entry.prefill !== undefined && fold(query).startsWith(fold(entry.prefill))) return false;
    const hay = fold(`${entry.label} ${entry.group} ${entry.keywords ?? ""}`);
    return words.every((word) => hay.includes(word));
  });
  const first = words[0] as string;
  return [...hits.filter((e) => fold(e.label).startsWith(first)), ...hits.filter((e) => !fold(e.label).startsWith(first))];
}

export function paletteListHtml(entries: PaletteEntry[], activeIndex: number): string {
  if (entries.length === 0) return `<li class="app-palette-empty" role="presentation">Aucun résultat.</li>`;
  return entries
    .map((entry, index) => {
      const selected = index === activeIndex;
      return (
        `<li class="app-palette-item${selected ? " active" : ""}" id="app-palette-opt-${index}" role="option" ` +
        `aria-selected="${selected ? "true" : "false"}" data-index="${index}"${entry.href === "" ? "" : ` data-href="${esc(entry.href)}"`}>` +
        `${icon(entry.icon)}<span class="app-palette-label">${esc(entry.label)}</span>` +
        `<span class="app-palette-group">${esc(entry.group)}</span></li>`
      );
    })
    .join("");
}

interface PaletteState {
  entries: PaletteEntry[];
  shown: PaletteEntry[];
  active: number;
  trigger: HTMLElement | null;
}

let state: PaletteState | null = null;
let keyListener = false;
let source: () => PaletteEntry[] = () => [];
let later: Array<() => Promise<PaletteEntry[]>> = [];

function overlay(): HTMLElement | null {
  return document.getElementById("app-palette");
}

export function isPaletteOpen(): boolean {
  const node = overlay();
  return node !== null && !node.hidden;
}

function paint(): void {
  const list = document.getElementById("app-palette-list");
  const input = document.getElementById("app-palette-input") as HTMLInputElement | null;
  if (list === null || input === null || state === null) return;
  list.innerHTML = paletteListHtml(state.shown, state.active);
  if (state.shown.length > 0) {
    input.setAttribute("aria-activedescendant", `app-palette-opt-${state.active}`);
    document.getElementById(`app-palette-opt-${state.active}`)?.scrollIntoView({ block: "nearest" });
  } else {
    input.removeAttribute("aria-activedescendant");
  }
}

export function closePalette(restoreFocus = true): void {
  const node = overlay();
  if (node === null || node.hidden) return;
  node.hidden = true;
  const trigger = state?.trigger ?? null;
  state = null;
  if (restoreFocus && trigger !== null && document.contains(trigger)) trigger.focus();
}

function filter(input: HTMLInputElement): void {
  if (state === null) return;
  state.shown = filterPalette(state.entries, input.value);
  state.active = 0;
  paint();
}

function go(entry: PaletteEntry): void {
  const input = document.getElementById("app-palette-input") as HTMLInputElement | null;
  if (entry.prefill !== undefined && input !== null) {
    input.value = entry.prefill;
    input.focus();
    filter(input);
    return;
  }
  if (entry.run !== undefined) {
    closePalette();
    entry.run();
    return;
  }
  const href = entry.href;
  closePalette(false);
  if (location.hash === href) document.getElementById("view")?.focus();
  else location.hash = href;
}

function openPalette(entries: PaletteEntry[], trigger: HTMLElement | null): void {
  const node = overlay();
  const input = document.getElementById("app-palette-input") as HTMLInputElement | null;
  if (node === null || input === null) return;
  const opened: PaletteState = { entries, shown: filterPalette(entries, ""), active: 0, trigger };
  state = opened;
  input.value = "";
  node.hidden = false;
  paint();
  input.focus();
  // Commandes et recherche par nom : ajoutées dès leur arrivée, si la palette est restée ouverte.
  for (const provide of later) {
    void provide().then(
      (found) => {
        if (state !== opened || found.length === 0) return;
        opened.entries = [...opened.entries, ...found];
        filter(input);
      },
      () => {
        /* indisponible : les entrées déjà listées restent utilisables */
      },
    );
  }
}

/** Ouvre la palette depuis une autre surface (ex. « Rechercher… » du 404). */
export function openPaletteNow(trigger: HTMLElement | null = null): void {
  if (source === null) return;
  openPalette(source(), trigger);
}

/**
 * Câble la palette sur un shell fraîchement monté. `entries` est relu à
 * chaque ouverture (la route courante change l'état actif, pas la liste).
 */
export function mountPalette(entries: () => PaletteEntry[], ...providers: Array<() => Promise<PaletteEntry[]>>): void {
  const node = overlay();
  const input = document.getElementById("app-palette-input") as HTMLInputElement | null;
  const list = document.getElementById("app-palette-list");
  const opener = document.getElementById("palette-open");
  if (node === null || input === null || list === null) return;
  source = entries;
  later = providers;
  bindShortcut();
  if (node.hasAttribute("data-palette-wired")) return;
  node.setAttribute("data-palette-wired", "true");
  opener?.addEventListener("click", () => openPalette(source(), opener));
  // Recherche toujours en haut de l'écran sur mobile (fiche 15).
  const topOpener = document.getElementById("palette-open-top");
  topOpener?.addEventListener("click", () => openPalette(source(), topOpener));
  node.addEventListener("click", (event) => {
    if (event.target === node) closePalette();
  });
  input.addEventListener("input", () => filter(input));
  input.addEventListener("keydown", (event) => {
    if (state === null) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (state.shown.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      state.active = (state.active + step + state.shown.length) % state.shown.length;
      paint();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const entry = state.shown[state.active];
      if (entry !== undefined) go(entry);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePalette();
    } else if (event.key === "Tab") {
      // Un seul champ dans le dialogue : le focus y reste (piège modal).
      event.preventDefault();
    }
  });
  list.addEventListener("click", (event) => {
    const item = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-index]");
    const entry = state?.shown[Number(item?.dataset["index"])];
    if (entry !== undefined) go(entry);
  });
}

/** Ctrl K global, câblé une seule fois (coquille comme écran de connexion). */
export function bindShortcut(): void {
  if (!keyListener) {
    keyListener = true;
    document.addEventListener("keydown", (event) => {
      if (event.key.toLowerCase() !== "k" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (overlay() === null) {
        // Écran de connexion (pas de coquille) : Ctrl K mène au formulaire.
        const email = document.getElementById("login-email");
        if (email === null) return;
        event.preventDefault();
        email.focus();
        return;
      }
      event.preventDefault();
      if (isPaletteOpen()) {
        closePalette();
        return;
      }
      // Pas par-dessus un dialogue métier déjà ouvert.
      if (document.querySelector(".ds-overlay:not([hidden]):not(#app-palette)") !== null) return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      openPalette(source(), active);
    });
  }
}

/** Test seam. */
export function resetPaletteForTests(): void {
  state = null;
}
