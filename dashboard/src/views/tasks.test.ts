/**
 * UI-5 / P04-work — Tâches (refonte « Atelier », fiche 25) : quatre filtres
 * (Toutes, Mes tâches, Prises par un agent, Abandonnées), Liste et Tableau
 * partout, création rapide, statuts traduits sans toucher aux clés.
 *
 * DOM-free (vitest, environnement node) : assertions sur les chaînes
 * produites + lecture statique de tasks.css pour le responsive.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  filterTasks,
  initialTasksState,
  isTasksDefaultState,
  taskCreateFormHtml,
  taskMoveControlHtml,
  taskQuickCreateHtml,
  tasksBoardHtml,
  tasksListHtml,
  tasksLoadingHtml,
  tasksMsgHtml,
  tasksPageHtml,
  tasksProjectFilterHtml,
  tasksScopeRequests,
  tasksScopeTabsHtml,
  tasksToolbarHtml,
  type TasksPageState,
} from "./tasks";

const P1 = "11111111-2222-4333-8444-555555555555";
const P2 = "22222222-3333-4444-9555-666666666666";

const task = (
  id: string,
  status: string,
  title: string,
  extra: Record<string, unknown> = {},
) =>
  ({
    id,
    project_id: P1,
    readable_id: null,
    title,
    description: null,
    status,
    claimed_by_machine_id: null,
    claimed_by_agent_id: null,
    created_at: "2026-09-10T10:00:00Z",
    updated_at: "2026-09-11T10:00:00Z",
    version: 1,
    ...extra,
  }) as never;

const t1 = task("t1", "created", "Caméra Android bloquée");
const t2 = task("t2", "in_progress", "Optimiser les éclairages", {
  description: "Revoir les sampler densities",
  claimed_by_machine_id: "abcdef12-3456-7890-abcd-ef1234567890",
});
const t2agent = task("t2a", "in_progress", "Relire les textes", {
  claimed_by_machine_id: "abcdef12-3456-7890-abcd-ef1234567890",
  claimed_by_agent_id: "00000000-0000-4000-8000-000000000001",
});
const t3 = task("t3", "blocked", "Corriger le build", { project_id: P2 });
const t4 = task("t4", "completed", "Livrer la démo");
const t5 = task("t5", "abandoned", "Ancienne piste écartée");
const all = [t1, t2, t3] as never[];
const names = { [P1]: "Jeu Phare", [P2]: "Digue" };
const blank: TasksPageState = initialTasksState();
const everything: TasksPageState = { ...blank, scope: "all" };

const pageData = (state: TasksPageState, tasks: typeof all = all) => ({
  tasks,
  state,
  limit: 100,
  exhausted: true,
  authed: true,
  scopeLabel: "Tous les projets",
  projectId: undefined,
  projects: [],
  projectNames: names,
  msg: { human: "" },
});

describe("initialTasksState / isTasksDefaultState", () => {
  it("démarre sur Toutes, en Liste, sans recherche ni projet", () => {
    expect(blank).toEqual({ scope: "all", view: "list", query: "", projectId: "", planId: "" });
    expect(isTasksDefaultState(blank)).toBe(true);
    expect(isTasksDefaultState({ ...blank, view: "board" })).toBe(true);
    expect(isTasksDefaultState({ ...blank, scope: "mine" })).toBe(true);
    expect(isTasksDefaultState({ ...blank, query: "cam" })).toBe(false);
    expect(isTasksDefaultState({ ...blank, projectId: P1 })).toBe(false);
  });

  it("pré-remplit le périmètre en onglet projet", () => {
    expect(initialTasksState(P1).projectId).toBe(P1);
  });
});

describe("tasksScopeRequests (filtres serveur DEC-0185)", () => {
  it("Mes tâches : prises par mes appareils, non terminées, paginées", () => {
    expect(tasksScopeRequests("mine", 200)).toEqual([
      { mine: true, status: ["in_progress", "blocked", "created"], limit: 100 },
    ]);
  });

  it("Toutes : priorise les actives + abandonnées, garde À faire, terminées sur demande", () => {
    expect(tasksScopeRequests("all", 100)).toEqual([
      { status: ["in_progress", "blocked", "abandoned"], limit: 100 },
      { status: ["created"], limit: 100 },
    ]);
  });

  it("Prises par un agent : mêmes requêtes que Toutes (filtre local, sans filtre serveur)", () => {
    expect(tasksScopeRequests("agent", 100)).toEqual(tasksScopeRequests("all", 100));
  });

  it("Abandonnées : un seul filtre serveur", () => {
    expect(tasksScopeRequests("abandoned", 100)).toEqual([{ status: ["abandoned"], limit: 100 }]);
  });
});

describe("filterTasks (client-side, données déjà chargées)", () => {
  it("sans recherche retourne tout, dans l'ordre du serveur", () => {
    expect(filterTasks(all, blank, names)).toEqual(all);
  });

  it("garde-fou : Abandonnées écarte tout le reste, les autres filtres gardent les abandonnées chargées", () => {
    const loaded = [...all, t4, t5] as never[];
    expect(filterTasks(loaded, { ...blank, scope: "abandoned" }, names).map((t) => t.id)).toEqual(["t5"]);
    expect(filterTasks(loaded, everything, names).map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  });

  it("garde-fou : Mes tâches écarte les tâches non prises", () => {
    expect(filterTasks(all, { ...blank, scope: "mine" }, names).map((t) => t.id)).toEqual(["t2"]);
  });

  it("Prises par un agent : seules les tâches à claimed_by_agent_id", () => {
    const loaded = [...all, t2agent] as never[];
    expect(filterTasks(loaded, { ...blank, scope: "agent" }, names).map((t) => t.id)).toEqual(["t2a"]);
  });

  it("périmètre projet : filtre local sur les tâches chargées", () => {
    expect(filterTasks(all, { ...blank, projectId: P2 }, names).map((t) => t.id)).toEqual(["t3"]);
  });

  it("recherche locale titre + description + projet, insensible à la casse", () => {
    expect(filterTasks(all, { ...blank, query: "ÉCLAIRAGES" }, names).map((t) => t.id)).toEqual(["t2"]);
    expect(filterTasks(all, { ...blank, query: "sampler" }, names).map((t) => t.id)).toEqual(["t2"]);
    expect(filterTasks(all, { ...blank, query: "digue" }, names).map((t) => t.id)).toEqual(["t3"]);
    expect(filterTasks(all, { ...blank, query: "  caméra  " }, names).map((t) => t.id)).toEqual(["t1"]);
  });

  it("combine filtre et recherche, sans réordonner", () => {
    expect(filterTasks(all, { ...blank, scope: "mine", query: "caméra" }, names)).toEqual([]);
    expect(filterTasks(all, { ...blank, query: "zzz" }, names)).toEqual([]);
  });

  it("ne touche jamais au réseau (pur) et ne trie pas", () => {
    const reversed = [...all].reverse();
    expect(filterTasks(reversed, blank, names).map((t) => t.id)).toEqual(["t3", "t2", "t1"]);
  });
});

describe("tasksScopeTabsHtml (quatre filtres)", () => {
  it("quatre filtres FR, l'actif marqué par aria-pressed, pas par la couleur seule", () => {
    const html = tasksScopeTabsHtml("all", 3);
    expect(html).toContain('aria-label="Filtres des tâches"');
    expect(html).toContain('data-scope="all" aria-pressed="true"');
    expect(html).toContain('data-scope="mine" aria-pressed="false"');
    expect(html).toContain('data-scope="agent" aria-pressed="false"');
    expect(html).toContain('data-scope="abandoned" aria-pressed="false"');
    expect(html).toContain("Toutes");
    expect(html).toContain("Mes tâches");
    expect(html).toContain("Prises par un agent");
    expect(html).toContain("Abandonnées");
    expect(html).toContain('<span class="tasks-scope-count">3</span>');
  });

  it("aucun compte inventé quand il n'est pas connu", () => {
    expect(tasksScopeTabsHtml("all")).not.toContain("tasks-scope-count");
  });
});

describe("tasksToolbarHtml", () => {
  const html = tasksToolbarHtml(everything, 3, 3);
  const page = (scope: "all" | "mine" | "abandoned") =>
    tasksPageHtml({ tasks: [], state: { ...everything, scope }, limit: 50, exhausted: true, authed: true, scopeLabel: "Tous les projets", projects: [], projectNames: {}, msg: { human: "" } });

  it("Liste/Tableau partout avec état explicite, pas de couleur seule", () => {
    const header = page("all");
    expect(header).toContain('role="group"');
    expect(header).toContain("Présentation des tâches, liste ou tableau");
    expect(header).toContain(">Liste</button>");
    expect(header).toContain(">Tableau</button>");
    expect(header).toContain('data-view="list" aria-pressed="true"');
    expect(header).toContain('data-view="board" aria-pressed="false"');
    expect(page("mine")).toContain("data-view");
    expect(page("abandoned")).toContain("data-view");
  });

  it("filtres exprimés comme boutons : plus de sélecteur de statut ; recherche locale + réinitialisation", () => {
    expect(html).toContain('type="search"');
    expect(html).toContain("Rechercher une tâche");
    expect(html).toContain("Réinitialiser");
    expect(html).not.toContain("Tous les statuts");
    expect(html).not.toContain("TODO");
    expect(html).not.toContain("IN PROGRESS");
  });

  it("CSP : aucun handler inline ni style", () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });
});

describe("tasksProjectFilterHtml", () => {
  it("sélecteur visible en page globale, noms de projets sans slug", () => {
    const html = tasksProjectFilterHtml(
      [{ id: P1, name: "Jeu Phare", slug: "phare" }] as never,
      "",
      undefined,
    );
    expect(html).toContain("Tous les projets");
    expect(html).toContain("Jeu Phare");
    expect(html).not.toContain("phare");
  });

  it("aucun sélecteur en onglet projet (périmètre fixé)", () => {
    expect(tasksProjectFilterHtml([], P1, P1)).toBe("");
  });
});

describe("tasksListHtml (vue par défaut)", () => {
  const html = tasksListHtml(all, { authed: true, showProject: true, projectNames: names });

  it("montre titre, projet, statut FR, signal de prise — pas de technique", () => {
    expect(html).toContain("Caméra Android bloquée");
    expect(html).toContain("Jeu Phare");
    expect(html).toContain("Digue");
    expect(html).toContain("À faire");
    expect(html).toContain("En cours");
    expect(html).toContain("Bloquée");
    expect(html).toContain("Disponible");
    expect(html).toContain("Prise sur Appareil sans nom");
    expect(html).toContain("Revoir les sampler densities");
  });

  it("avatar humain ou agent sur les cartes prises, jamais d'identifiant", () => {
    const taken = tasksListHtml([t2, t2agent] as never[], { authed: true, showProject: false });
    const text = taken.replace(/<[^>]*>/g, " ");
    expect(text).not.toContain("abcdef12-3456");
    expect(text).not.toContain("00000000-0000");
    expect(taken).toContain("task-actor");
  });

  it("ne met ni UUID ni version ni horodatage au premier plan", () => {
    // Texte visible uniquement (hors attributs fonctionnels href/id/data-*).
    const text = html.replace(/<[^>]*>/g, " ");
    expect(text).not.toContain("11111111-2222");
    expect(text).not.toContain("2026-09-1");
    expect(text).not.toMatch(/version \d+/i);
    expect(html).not.toContain("Informations techniques");
    expect(html).not.toContain("<code");
  });

  it("chaque ligne ouvre le détail ; aucun menu de statut répété par ligne", () => {
    expect(html).toContain('href="#/taches/t1"');
    expect(html).not.toContain("Déplacer vers…");
    expect(html).not.toContain("data-move");
  });

  it("groupée par statut réel, dans l'ordre d'attention, groupes vides omis", () => {
    const text = html.replace(/<[^>]*>/g, " ");
    const order = ["En cours", "Bloquées", "À faire"].map((label) => text.indexOf(label));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).not.toContain("Terminées");
    expect(html).not.toContain('aria-labelledby="tasks-group-completed"');
    expect(html).toContain('aria-labelledby="tasks-group-blocked"');
    expect(tasksListHtml([...all, t4] as never[], { authed: true, showProject: true }, "all", true)).toContain("Terminées");
    expect(tasksListHtml([...all, t4] as never[], { authed: true, showProject: true }, "all", false)).not.toContain("Terminées");
    expect(tasksListHtml([...all, t5] as never[], { authed: true, showProject: true }, "all", true)).toContain("Abandonnées");
  });

  it("filtre Abandonnées : un seul groupe", () => {
    const htmlAbandoned = tasksListHtml([...all, t5] as never[], { authed: true, showProject: false }, "abandoned", true);
    expect(htmlAbandoned).toContain("Abandonnées");
    expect(htmlAbandoned).not.toContain("À faire");
    expect(htmlAbandoned).not.toContain("Bloquées");
  });

  it("abandonnée : badge neutre « Abandonnée », pas de fusion avec Terminées", () => {
    const text = tasksListHtml([t5] as never[], { authed: true, showProject: false }, "abandoned", false);
    expect(text).toContain("Abandonnées");
    expect(text).toContain("Abandonnée");
    expect(text).not.toContain("Terminée");
  });

  it("n'affiche ni priorité ni assigné inventés", () => {
    expect(html).not.toMatch(/priorit/i);
    expect(html).not.toMatch(/assign/i);
  });
});

describe("tasksBoardHtml", () => {
  const html = tasksBoardHtml(all, { authed: true, showProject: false, projectNames: names });

  it("cinq colonnes FR avec comptes, cartes épurées", () => {
    expect(html).toContain("À faire");
    expect(html).toContain("En cours");
    expect(html).toContain("Bloquée");
    expect(html).toContain("Terminée");
    expect(html).toContain("Abandonnée");
    expect(html).toContain('data-column="TODO"');
    expect(html).toContain('data-column="IN PROGRESS"');
    expect(html).toContain('data-column="ABANDONED"');
    expect(html).toContain('class="kanban tasks-board"');
    expect(html).not.toContain(">TODO<");
    expect(html).not.toContain(">IN PROGRESS<");
    expect(html).not.toContain(">BLOCKED<");
    expect(html).not.toContain(">DONE<");
    expect(html).not.toContain(">ABANDONED<");
  });

  it("colonne ABANDONED : carte au bon statut courant, navigation clavier inchangée", () => {
    const board = tasksBoardHtml([...all, t5] as never[], { authed: true, showProject: false, projectNames: names });
    expect(board).toContain('data-card="t5"');
    expect(board).toContain('data-status-current="abandoned"');
    expect(board).toContain("Déplacer vers…");
    expect(board).toContain('<option value="abandoned"');
  });

  it("cartes : titre + contexte utile, activation vers le détail", () => {
    expect(html).toContain('data-card="t1"');
    expect(html).toContain('data-version="1"');
    expect(html).toContain('data-status-current="created"');
    expect(html).toContain('href="#/taches/t2"');
    expect(html).toContain("Déplacer vers…");
  });

  it("colonnes vides explicites, pas de silhouette fantôme", () => {
    expect(tasksBoardHtml([], { authed: true, showProject: false })).toContain("Aucune tâche ici.");
  });
});

describe("taskMoveControlHtml (alternative clavier au drag & drop, PATCH versionné)", () => {
  it("libellé explicite, options FR, statut courant présélectionné", () => {
    const html = taskMoveControlHtml(t2 as never, true);
    expect(html).toContain("Déplacer vers…");
    expect(html).toContain('for="move-t2"');
    expect(html).toContain('<option value="in_progress" selected>En cours</option>');
    expect(html).toContain('<option value="abandoned">Abandonnée</option>');
    expect(html).toContain(">Déplacer</button>");
  });

  it("désactivé en lecture seule", () => {
    const html = taskMoveControlHtml(t2 as never, false);
    expect(html).toContain("disabled");
  });
});

describe("taskCreateFormHtml (modale, Idempotency-Key préservée)", () => {
  it("champs FR + sélecteur de projet en contexte global, nom sans slug", () => {
    const html = taskCreateFormHtml(undefined, [{ id: P1, name: "Jeu Phare", slug: "phare" }] as never, "Tous les projets");
    expect(html).toContain("Projet");
    expect(html).toContain("Titre");
    expect(html).toContain("Description (facultative)");
    expect(html).toContain("Jeu Phare");
    expect(html).not.toContain("phare");
    expect(html).toContain("Créer la tâche");
    expect(html).toContain("Annuler");
    expect(html).toContain("Un envoi répété ne crée pas de doublon.");
  });

  it("projet fixé et affiché en contexte scopé", () => {
    const html = taskCreateFormHtml(P1, [], "Projet phare");
    expect(html).not.toContain('name="project_id"');
    expect(html).toContain("Projet phare");
  });

  it("validation accessible : erreur alertée, labels associés", () => {
    const html = taskCreateFormHtml(P1, [], "Projet phare");
    expect(html).toContain('role="alert"');
    expect(html).toContain('for="task-title"');
  });
});

describe("taskQuickCreateHtml (barre rapide, GATE < 10 s)", () => {
  it("titre + projet + création, erreur alertée", () => {
    const html = taskQuickCreateHtml(undefined, [{ id: P1, name: "Jeu Phare", slug: "phare" }] as never, "Tous les projets");
    expect(html).toContain("Nouvelle tâche");
    expect(html).toContain("Saisissez un titre puis Entrée");
    expect(html).toContain('name="project_id"');
    expect(html).toContain("Créer");
    expect(html).toContain('role="alert"');
  });

  it("projet fixé en contexte scopé", () => {
    const html = taskQuickCreateHtml(P1, [], "Projet phare");
    expect(html).not.toContain("<select");
    expect(html).toContain("Projet phare");
  });
});

describe("tasksMsgHtml (erreurs humaines, technique en Expert)", () => {
  it("vide : statut poli vide, sans jargon", () => {
    const html = tasksMsgHtml({ human: "" });
    expect(html).toContain('role="status"');
    expect(html).not.toContain("Détails techniques");
  });

  it("humain d'abord, technique repliée", () => {
    const html = tasksMsgHtml({ human: "Déplacement impossible.", technical: "409 version_conflict" });
    expect(html).toContain("Déplacement impossible.");
    expect(html).not.toContain("<span class=\"tasks-msg-tech\">");
    expect(html).toContain("Détails techniques (Expert)");
    expect(html).toContain("409 version_conflict");
  });
});

describe("tasksPageHtml nominal", () => {
  it("en-tête FR, action de création, Toutes par défaut : pas d'anglais résiduel", () => {
    const html = tasksPageHtml(pageData(blank));
    expect(html).toContain("<h1>Tâches</h1>");
    expect(html).toContain('data-scope="all" aria-pressed="true"');
    expect(html).toContain("Nouvelle tâche");
    expect(html).not.toContain("Actualiser");
    expect(html).toContain("Saisissez un titre puis Entrée");
    expect(html).not.toContain("data-more");
    for (const word of ["Reload", "Load more", "Move", "Create", "New task", "Open", "unclaimed"]) {
      expect(html).not.toContain(word);
    }
  });

  it("pagination honnête sur Tous les filtres chargés en plusieurs fois", () => {
    const loaded = tasksPageHtml(pageData(everything));
    expect(loaded).not.toContain("data-more");
    const more = tasksPageHtml({ ...pageData({ ...blank, scope: "mine" }), exhausted: false });
    expect(more).toContain("data-more");
    expect(more).not.toContain("tasks-scope-count");
  });

  it("Tableau partout, avec aide drag & drop + clavier", () => {
    const html = tasksPageHtml(pageData({ ...everything, view: "board" }));
    expect(html).toContain('data-view="board" aria-pressed="true"');
    expect(html).toContain("Glissez une carte");
    expect(html).toContain("Déplacer vers…");
    const mineBoard = tasksPageHtml(pageData({ ...blank, scope: "mine", view: "board" }));
    expect(mineBoard).toContain("tasks-board");
    expect(mineBoard).toContain("Glissez une carte");
  });

  it("changement de filtre : squelette plutôt qu'un vide trompeur", () => {
    const html = tasksPageHtml({ ...pageData(blank, []), loading: true });
    expect(html).toContain("Chargement en cours");
    expect(html).not.toContain("Aucune tâche");
  });

  it("vides propres à chaque filtre", () => {
    expect(tasksPageHtml(pageData({ ...blank, scope: "mine" }, []))).toContain("Aucune tâche prise par vos appareils");
    expect(tasksPageHtml(pageData({ ...blank, scope: "agent" }, []))).toContain("Aucune tâche prise par un agent");
    expect(tasksPageHtml(pageData({ ...blank, scope: "abandoned" }, []))).toContain("Aucune tâche abandonnée");
    expect(tasksPageHtml(pageData(everything, []))).toContain("Aucune tâche");
  });

  it("vide global vs vide après filtre : deux messages distincts", () => {
    expect(tasksPageHtml(pageData(everything, []))).toContain("Aucune tâche");
    const filtered = tasksPageHtml(pageData({ ...blank, query: "zzz" }));
    expect(filtered).toContain("Aucune tâche ne correspond aux filtres");
    expect(filtered).toContain("Réinitialiser les filtres");
  });

  it("lecture seule : pas de création ni de déplacement, mention claire", () => {
    const html = tasksPageHtml({ ...pageData(blank), authed: false });
    expect(html).not.toContain("Nouvelle tâche");
    expect(html).toContain("Lecture seule");
    expect(html).toContain("disabled");
  });

  it("contexte projet : pas de colonne projet redondante, pas de sélecteur", () => {
    const html = tasksPageHtml({ ...pageData(blank), projectId: P1, scopeLabel: "Projet phare" });
    expect(html).toContain("Projet phare");
    expect(html).not.toContain("Jeu Phare");
  });

  it("chargement : squelette DS, pas de jargon", () => {
    const html = tasksLoadingHtml("Tous les projets");
    expect(html).toContain("<h1>Tâches</h1>");
    expect(html).toContain("Chargement en cours");
    expect(html).not.toMatch(/GET \//);
  });

  it("embarqué workspace : titre masqué, un seul h1 par page", () => {
    const html = tasksPageHtml({ ...pageData(blank), projectId: P1, headingLevel: 2 });
    expect(html).not.toContain("<h1>");
    expect(html).toContain("data-quick");
    expect(html).toContain("Nouvelle tâche");
  });

  it("CSP : aucun handler inline ni style", () => {
    expect(tasksPageHtml(pageData(blank))).not.toMatch(/\son[a-z]+\s*=/i);
    expect(tasksPageHtml(pageData(blank))).not.toMatch(/\sstyle\s*=/i);
  });
});

describe("tasks.css responsive", () => {
  const css = readFileSync(join(__dirname, "tasks.css"), "utf8");

  it("tableau : défilement horizontal LOCAL sous 900px, colonnes confortables", () => {
    expect(css).toContain("@media (max-width: 900px)");
    expect(css).toContain(".tasks-board");
    expect(css).toContain("overflow-x: auto");
    expect(css).toContain("minmax(250px");
  });

  it("mobile 375 : barre d'outils empilée, cartes enveloppées", () => {
    expect(css).toContain("@media (max-width: 640px)");
  });

  it("aucun scroll horizontal global imposé par les tâches", () => {
    expect(css).not.toMatch(/body\s*\{[^}]*overflow-x/s);
  });

  it("aucune couleur ni radius en dur (DS uniquement)", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/rgba?\(/);
    expect(css).not.toContain("border-radius: 0");
  });
});

describe("badge « plan »", () => {
  const ref = { roadmap_id: "r1", step_key: "S1", roadmap_status: "active" };
  const linked = task("l1", "created", "Liée", { roadmap_refs: [ref] });
  const free = task("f1", "created", "Libre", { roadmap_refs: [] });
  const opts = { authed: true, showProject: false };

  it("marque seulement les tâches liées, en liste et en tableau", () => {
    const list = tasksListHtml([linked, free] as never[], opts);
    expect(list.match(/>plan</g)).toHaveLength(1);
    const board = tasksBoardHtml([linked, free] as never[], opts);
    expect(board.match(/>plan</g)).toHaveLength(1);
  });

  it("avec les titres connus : « plan · <étape> »", () => {
    const plans = { r1: { title: "Version 1.0", steps: { S1: "Décors du niveau 2" } } };
    expect(tasksListHtml([linked, free] as never[], { ...opts, plans })).toContain(">plan · Décors du niveau 2<");
    expect(tasksBoardHtml([linked] as never[], { ...opts, plans })).toContain(">plan · Décors du niveau 2<");
  });

  it("filtre par plan : un plan, hors plan, tous", () => {
    const other = task("o1", "created", "Autre plan", { roadmap_refs: [{ ...ref, roadmap_id: "r2" }] });
    const rows = [linked, free, other] as never[];
    const ids = (planId: string) => filterTasks(rows, { ...blank, planId }).map((row) => row.id);
    expect(ids("")).toEqual(["l1", "f1", "o1"]);
    expect(ids("r1")).toEqual(["l1"]);
    expect(ids("none")).toEqual(["f1"]);
    expect(isTasksDefaultState({ ...blank, planId: "r1" })).toBe(false);
  });

  it("sélecteur de plan : absent sans plan connu, sinon Tous / plans / Hors plan", () => {
    const plans = { r1: { title: "Version 1.0", steps: {} } };
    expect(tasksPageHtml(pageData(blank))).not.toContain('id="tasks-plan"');
    const html = tasksPageHtml({ ...pageData({ ...blank, planId: "r1" }, [linked] as never[]), plans });
    expect(html).toContain('for="tasks-plan"');
    expect(html).toContain("Tous les plans");
    expect(html).toContain('<option value="r1" selected>Version 1.0</option>');
    expect(html).toContain("Hors plan");
  });
});
