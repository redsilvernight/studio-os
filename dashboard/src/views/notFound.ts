/**
 * Fiche 16 — page introuvable (UI-2). Aucune redirection surprenante : un
 * écran centré explique, propose le retour à Aujourd'hui et la recherche.
 * L'adresse fautive n'apparaît qu'en mode Expert (pas de fuite d'existence,
 * l'URL brute n'est pas une information grand public).
 */
import { dsSystemState } from "../ds/ds";
import { loadUiMode } from "../uiMode";

const DEFAULT_HASH = "#/";

export function notFoundHtml(hash: string, expert = false): string {
  const shown = hash === "" ? DEFAULT_HASH : hash;
  return dsSystemState({
    tone: "neutral",
    title: "Cette page n'existe pas",
    message: "Le lien est peut-être ancien ou la page a été déplacée.",
    primary: { label: "Retour à Aujourd'hui", href: DEFAULT_HASH },
    secondary: { label: "Rechercher…", id: "not-found-search" },
    heading: "h1",
    testId: "not-found",
    details: expert ? [{ label: "Adresse demandée", value: shown, mono: true }] : [],
    detailsSummary: "Adresse demandée",
  });
}

export function renderNotFound(view: HTMLElement, hash: string): void {
  view.innerHTML = notFoundHtml(hash, loadUiMode() === "expert");
  const search = view.querySelector<HTMLButtonElement>("#not-found-search");
  search?.addEventListener("click", () => {
    // La palette est le seul « recherche » de l'application : même geste
    // que Ctrl K, sans popup ni navigation détournée.
    void import("../commandPalette").then((module) => module.openPaletteNow(search));
  });
}
