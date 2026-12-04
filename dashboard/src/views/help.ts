/**
 * Aide (fiche E7) — route `#/aide`.
 *
 * Prise en main (trois intentions), lexique des termes du produit — chaque
 * terme tient en une phrase et garde son équivalent technique, visible en mode
 * Expert seulement — et nouveautés issues des notes de version réelles
 * (`releaseNotes.generated`), jamais d'une version inventée.
 *
 * L'Aide reste accessible dans tous les états : studio suspendu, limite
 * atteinte, hors ligne. Relancer les premiers pas réutilise l'état local de
 * l'assistant (`#/bienvenue`), comme « Réglages › Application ».
 */
import { dsEmptyState, dsErrorState, dsPageHeader, dsSkeleton } from "../ds/ds";
import { allNotes, type ReleaseNoteEntry } from "../releaseNotes";
import { saveOnboardingState } from "../onboarding/state";
import { esc } from "../ui";
import "./help.css";

export interface LexiconEntry {
  term: string;
  /** Une seule phrase, sans jargon. */
  definition: string;
  /** Équivalent technique, affiché en mode Expert uniquement. */
  technical: string;
}

/** Lexique limité à l'interface : le vocabulaire des écrans, pas celui de l'API. */
export const LEXICON: readonly LexiconEntry[] = [
  {
    term: "Studio",
    definition: "L’espace commun d’une équipe, avec ses projets, ses fichiers et ses savoirs.",
    technical: "tenant",
  },
  {
    term: "Plan",
    definition: "Gratuit ou Pro : ce que votre studio peut stocker et accueillir.",
    technical: "plan / entitlements",
  },
  {
    term: "Place",
    definition: "Une personne dans le studio ; le plan fixe le nombre de places.",
    technical: "seat",
  },
  {
    term: "Quota",
    definition: "La quantité de stockage ou d’envois autorisée par votre plan.",
    technical: "quota / usage limit",
  },
  {
    term: "Propriétaire",
    definition: "La personne qui a créé le studio, gère les membres et l’abonnement.",
    technical: "owner",
  },
  {
    term: "Administrateur",
    definition: "Une personne qui gère les membres et les projets, sans l’abonnement.",
    technical: "admin",
  },
  {
    term: "Membre",
    definition: "Une personne qui crée et modifie le contenu du studio.",
    technical: "member",
  },
  {
    term: "Lecture seule",
    definition: "Une personne qui consulte le studio sans rien modifier.",
    technical: "viewer",
  },
  {
    term: "Suspendu",
    definition: "Un studio dont l’accès est temporairement bloqué, sans perte de données.",
    technical: "suspended",
  },
  {
    term: "Moteur IA",
    definition: "Un outil comme Claude Code, associé à un modèle pour exécuter le travail.",
    technical: "runtime",
  },
];

type NewsState =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; entries: readonly ReleaseNoteEntry[] };

export interface HelpDeps {
  /** Notes de version ; injectable pour tester chargement et erreur. */
  notes?: () => readonly ReleaseNoteEntry[] | Promise<readonly ReleaseNoteEntry[]>;
  /** Relance des premiers pas ; injectable pour les tests (sinon état local + #/bienvenue). */
  restartOnboarding?: () => void;
  /** Planification du chargement des notes (microtâche par défaut). */
  schedule?: (run: () => void) => void;
}

const newsBox = (view: ParentNode): HTMLElement | null =>
  view.querySelector<HTMLElement>("[data-testid=help-news]");

/** Version + première phrase de la note, sans réutiliser le titre Markdown. */
export function newsSummary(entry: ReleaseNoteEntry): { version: string; intro: string } {
  const intro =
    entry.markdown
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("#") && !line.startsWith("-")) ?? "";
  return { version: entry.version, intro };
}

export function newsHtml(state: NewsState): string {
  if (state.state === "loading") return dsSkeleton(2);
  if (state.state === "error") {
    return dsErrorState("Nouveautés indisponibles", state.message, {
      label: "Réessayer",
      id: "help-news-retry",
    });
  }
  if (state.entries.length === 0) {
    return dsEmptyState("Aucune nouveauté", "Aucune note de version n’est disponible pour le moment.");
  }
  const latest = state.entries.slice(-2).reverse();
  const items = latest
    .map((entry) => {
      const { version, intro } = newsSummary(entry);
      return (
        `<div class="help-news-entry" data-version="${esc(version)}">` +
        `<p><b>Version ${esc(version)}</b>${intro === "" ? "" : ` — ${esc(intro)}`}</p>` +
        `</div>`
      );
    })
    .join("");
  const versions = state.entries
    .map((entry) => entry.version)
    .reverse()
    .map((version) => `<li><code class="mono">${esc(version)}</code></li>`)
    .join("");
  return (
    items +
    `<details class="ds-tech"><summary>Toutes les versions</summary>` +
    `<ul class="help-news-versions">${versions}</ul></details>`
  );
}

function lexiconRow(entry: LexiconEntry): string {
  return (
    `<div class="help-lexicon-row" data-help-term="${esc(entry.term)}">` +
    `<div class="help-lexicon-text"><b>${esc(entry.term)}</b><span>${esc(entry.definition)}</span></div>` +
    `<span class="help-term-tech"><code class="mono">${esc(entry.technical)}</code></span>` +
    `</div>`
  );
}

function lexiconHtml(): string {
  const rows = LEXICON.map(lexiconRow).join("");
  return (
    `<input class="ds-input help-lexicon-search" id="help-lexicon-search" type="search" autocomplete="off" ` +
    `placeholder="Rechercher un terme…" aria-label="Rechercher dans le lexique">` +
    `<p class="help-lexicon-count" data-testid="help-lexicon-count" aria-live="polite">${LEXICON.length} termes</p>` +
    `<div class="help-lexicon-list">${rows}</div>` +
    `<div class="ds-empty" data-testid="help-lexicon-empty" role="status" hidden>` +
    `<span class="ds-empty-icon" aria-hidden="true">○</span>` +
    `<h3>Aucun résultat pour <span data-help-lexicon-query></span></h3>` +
    `<p>Essayez un mot plus courant (« fichiers », « équipe ») ou parcourez le lexique.</p>` +
    `<button class="ds-btn ds-btn--primary" type="button" data-action="help-lexicon-reset">Voir le lexique</button>` +
    `</div>`
  );
}

export function helpHtml(): string {
  return (
    dsPageHeader("Aide", "Prise en main, lexique et nouveautés.", [
      { label: "Relancer les premiers pas", id: "help-restart" },
    ]) +
    `<div class="help-grid">` +
    `<section class="ds-card" aria-labelledby="help-discover">` +
    `<h2 class="ds-card-title" id="help-discover">Découvrir Studi’OS</h2>` +
    `<p class="ds-card-hint">Trois intentions : suivre, déléguer, retrouver.</p>` +
    `<ul class="help-intentions">` +
    `<li><b>Suivre</b> ce qui avance depuis <a href="#/">Aujourd’hui</a> et <a href="#/taches">Tâches</a>.</li>` +
    `<li><b>Déléguer</b> à vos agents depuis <a href="#/equipe-ia">Équipe IA</a>.</li>` +
    `<li><b>Retrouver</b> un élément avec Ctrl K ou depuis <a href="#/connaissances/savoir-faire">Connaissances</a>.</li>` +
    `</ul>` +
    `<p class="help-links"><a href="#/abonnement">Abonnement et usage</a></p>` +
    `</section>` +
    `<section class="ds-card" aria-labelledby="help-news-title">` +
    `<h2 class="ds-card-title" id="help-news-title">Nouveautés</h2>` +
    `<div class="help-news" data-testid="help-news" aria-live="polite">${newsHtml({ state: "loading" })}</div>` +
    `</section>` +
    `</div>` +
    `<section class="ds-card help-lexicon" aria-labelledby="help-lexicon-title">` +
    `<div class="ds-section-header"><h2 id="help-lexicon-title">Lexique</h2></div>` +
    lexiconHtml() +
    `</section>` +
    `<p class="help-always">Cette page reste accessible dans tous les états : studio suspendu, limite atteinte, hors ligne.</p>`
  );
}

function wireLexicon(view: HTMLElement): void {
  const input = view.querySelector<HTMLInputElement>("#help-lexicon-search");
  const rows = Array.from(view.querySelectorAll<HTMLElement>("[data-help-term]"));
  const empty = view.querySelector<HTMLElement>("[data-testid=help-lexicon-empty]");
  const query = view.querySelector<HTMLElement>("[data-help-lexicon-query]");
  const count = view.querySelector<HTMLElement>("[data-testid=help-lexicon-count]");
  if (input === null) return;
  const apply = (): void => {
    const needle = input.value.trim().toLocaleLowerCase("fr");
    let shown = 0;
    for (const row of rows) {
      const haystack = (row.dataset["helpTerm"] ?? "").toLocaleLowerCase("fr");
      const match = needle === "" || haystack.includes(needle);
      row.hidden = !match;
      if (match) shown += 1;
    }
    if (empty !== null) empty.hidden = shown > 0 || needle === "";
    if (query !== null) query.textContent = `« ${input.value.trim()} »`;
    if (count !== null) count.textContent = shown === 1 ? "1 terme" : `${shown} termes`;
  };
  input.addEventListener("input", apply);
  view.querySelector("[data-action=help-lexicon-reset]")?.addEventListener("click", () => {
    input.value = "";
    apply();
    input.focus();
  });
}

function wireRestart(view: HTMLElement, deps: HelpDeps): void {
  view.querySelector("#help-restart")?.addEventListener("click", () => {
    if (deps.restartOnboarding !== undefined) {
      deps.restartOnboarding();
      return;
    }
    saveOnboardingState({ schema: 1, status: "in_progress", current: "bienvenue" });
    location.hash = "#/bienvenue";
  });
}

function wireNews(view: HTMLElement, deps: HelpDeps): void {
  const box = newsBox(view);
  if (box === null) return;
  const load = (): void => {
    box.innerHTML = newsHtml({ state: "loading" });
    const readNotes = deps.notes ?? (() => allNotes());
    void Promise.resolve(readNotes())
      .then((entries) => {
        box.innerHTML = newsHtml({ state: "ready", entries });
      })
      .catch((error: unknown) => {
        const message =
          error instanceof Error && error.message !== ""
            ? error.message
            : "Les notes de version n’ont pas pu être lues.";
        box.innerHTML = newsHtml({ state: "error", message });
        box.querySelector("#help-news-retry")?.addEventListener("click", load);
      });
  };
  (deps.schedule ?? ((run: () => void) => queueMicrotask(run)))(load);
}

export function renderHelp(view: HTMLElement, deps: HelpDeps = {}): void {
  view.innerHTML = helpHtml();
  wireRestart(view, deps);
  wireLexicon(view);
  wireNews(view, deps);
}
