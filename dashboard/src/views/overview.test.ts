/**
 * Aujourd'hui — fiche Atelier 14 (contrat validé, maquette visuelle incluse).
 *
 * DOM-free (suite vitest en environnement node) : assertions sur les chaînes
 * produites + lecture statique de overview.css pour le responsive.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HOME_PROJECT_LIMIT,
  HOME_REVIEW_LIMIT,
  HOME_WORK_LIMIT,
  dayLabel,
  daySentenceHtml,
  firstDayHtml,
  groupReviewItems,
  homeLoadingHtml,
  homePageHtml,
  homeProjectHealth,
  homeProjectsHtml,
  homeReviewHtml,
  homeTasksHtml,
  homeTransferSignalHtml,
  isFirstDay,
  pickHomeProjects,
  pickNowTasks,
  projectActorName,
  projectHealth,
  reviewActionsHtml,
  reviewQueueItemDetail,
  reviewQueueItemExpertDetail,
  sinceLabel,
  taskRowContext,
  taskRowTile,
  taskWorkingSinceHtml,
  workingAgentCount,
  type HomeData,
} from "./overview";

const AGENT_ID = "11111111-2222-4333-8444-555555555555";
const NOW = new Date(2026, 10, 17, 12, 0, 0).getTime();

const project = (id: string, name: string, archived = false, updated_at = "2026-09-10T10:00:00Z") =>
  ({ id, name, slug: `slug-${id}`, description: null, archived, created_at: updated_at, updated_at, version: 3 }) as never;

const task = (
  id: string,
  status: string,
  project_id = "p1",
  title = `Tâche ${id}`,
  claimed_by_agent_id: string | null = null,
  updated_at = "2026-09-10T10:00:00Z",
  claimed_by_machine_id: string | null = null,
) =>
  ({
    id,
    project_id,
    title,
    description: null,
    status,
    created_at: updated_at,
    updated_at,
    version: 1,
    claimed_by_agent_id,
    claimed_by_machine_id,
    readable_id: `T-${id}`,
  }) as never;

const aiItem = (id: string, title = "Relire la sortie agent", requested_at = "2026-09-10T10:00:00Z") =>
  ({
    kind: "ai_work_review",
    id,
    project_id: "p1",
    task_id: "t1",
    title,
    agent_id: AGENT_ID,
    requested_at,
  }) as never;

const decisionItem = (id: string) =>
  ({
    kind: "decision_proposal",
    id,
    project_id: null,
    task_id: null,
    readable_id: "DEC-0049",
    title: "Choisir le moteur de rendu",
    proposed_by_type: "agent",
    requested_at: "2026-09-10T10:00:00Z",
  }) as never;

const roadmapItem = (id: string, roadmap_id: string, requested_at: string, scope: "roadmap" | "revision" = "roadmap") =>
  ({
    kind: "roadmap_proposal",
    id,
    project_id: "p1",
    task_id: null,
    roadmap_id,
    title: "Refonte du plan",
    scope,
    status: "proposed",
    actor_type: "agent",
    agent_id: AGENT_ID,
    requested_at,
  }) as never;

const transfer = (id: string, status: string) =>
  ({
    id,
    transfer_code: `code-${id}`,
    sender_user_id: "u1",
    category: "temporary",
    filename: "f.bin",
    object_key: "k",
    content_type: "application/octet-stream",
    size_bytes: 10,
    status,
    created_at: "2026-09-10T10:00:00Z",
  }) as never;

function fullData(): HomeData {
  return {
    projects: { ok: true, value: [project("p1", "Phare"), project("p2", "Digue")] },
    tasks: { ok: true, value: [task("t1", "in_progress", "p1", "Optimiser les éclairages", AGENT_ID)] },
    reviewQueue: { ok: true, value: { items: [aiItem("a1")], generated_at: "2026-09-10T10:00:00Z" } as never },
    transfers: { ok: true, value: [] },
    authed: true,
    greetingName: "Flo",
  };
}

describe("homeLoadingHtml", () => {
  it("montre un squelette DS en français, jamais un texte brut", () => {
    const html = homeLoadingHtml();
    expect(html).toContain("ds-skeleton");
    expect(html).toContain("Aujourd'hui");
    expect(html).not.toContain("Loading");
  });
});

describe("homePageHtml nominal (maquette fiche 14)", () => {
  it("affiche Bonjour + prénom, les deux boutons de création et les deux colonnes", () => {
    const html = homePageHtml(fullData(), NOW);
    expect(html).toContain("<h1>Bonjour Flo</h1>");
    expect(html).toContain('id="home-new-task"');
    expect(html).toContain("+ Nouvelle tâche");
    expect(html).toContain('id="home-new-project"');
    expect(html).toContain("+ Nouveau projet");
    expect(html).toContain("home-column--left");
    expect(html).toContain("home-column--right");
    expect(html).not.toContain("home-column-title");
    const work = html.indexOf("À reprendre · Phare");
    const review = html.indexOf('À valider <span class="ds-badge ds-badge--ai">1</span>');
    const projects = html.indexOf("Vos projets");
    expect(work).toBeGreaterThan(-1);
    expect(work).toBeLessThan(review);
    expect(review).toBeLessThan(projects);
  });

  it("remplace compteurs et santé par la phrase du jour", () => {
    const html = homePageHtml(fullData(), NOW);
    expect(html).toContain("Mardi 17 novembre · 1 agent au travail, 1 élément attend votre avis.");
    expect(html).not.toContain("home-counts");
    expect(html).not.toContain("ds-metric");
    expect(html).not.toContain("Studio OS est joignable");
  });

  it("ne rend aucun tableau ni handler inline (CSP DEC-0061)", () => {
    const html = homePageHtml(fullData(), NOW);
    expect(html).not.toContain("<table");
    expect(html).not.toMatch(/TODO|IN PROGRESS|BLOCKED/);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toContain("javascript:");
  });

  it("ne fuit aucune référence technique en mode Simple", () => {
    const html = homePageHtml(fullData(), NOW);
    expect(html).not.toContain(AGENT_ID);
    expect(html).not.toMatch(/slug-p1|T-t1|DEC-0049/);
    expect(html).not.toContain("/api/v1/");
    expect(html).not.toContain("Derived");
  });
});

describe("phrase du jour", () => {
  it("capitalise la date sans heure", () => {
    expect(dayLabel(new Date(2026, 10, 17, 12, 0, 0))).toBe("Mardi 17 novembre");
  });

  it("accorde au singulier et au pluriel", () => {
    expect(daySentenceHtml(fullData(), new Date(2026, 10, 17, 12, 0, 0))).toContain(
      "Mardi 17 novembre · 1 agent au travail, 1 élément attend votre avis.",
    );
    const many = fullData();
    many.tasks = {
      ok: true,
      value: [task("t1", "in_progress", "p1", "A", AGENT_ID), task("t2", "in_progress", "p1", "B", AGENT_ID)] as never,
    };
    many.reviewQueue = {
      ok: true,
      value: { items: [aiItem("a1"), aiItem("a2"), decisionItem("d1")], generated_at: "" } as never,
    };
    expect(daySentenceHtml(many, new Date(2026, 10, 17, 12, 0, 0))).toContain(
      "1 agent au travail, 3 éléments attendent votre avis.",
    );
  });

  it("dit « aucun » à zéro, sans compteur de projets ni de tâches", () => {
    const empty: HomeData = { ...fullData(), tasks: { ok: true, value: [] }, reviewQueue: { ok: true, value: null } };
    const text = daySentenceHtml(empty, new Date(2026, 10, 17, 12, 0, 0));
    expect(text).toContain("aucun agent au travail, aucun élément n'attend votre avis.");
    expect(text).not.toMatch(/projet|tâche/);
  });

  it("dégrade seulement la source en échec", () => {
    const broken: HomeData = { ...fullData(), tasks: { ok: false, message: "coupure" } };
    expect(daySentenceHtml(broken, new Date(2026, 10, 17, 12, 0, 0))).toContain(
      "agents au travail indisponibles, 1 élément attend votre avis.",
    );
  });

  it("compte les agents distincts, pas les tâches", () => {
    expect(
      workingAgentCount([task("a", "in_progress", "p1", "A", AGENT_ID), task("b", "in_progress", "p1", "B", AGENT_ID)] as never),
    ).toBe(1);
  });
});

describe("groupement des éléments À valider", () => {
  it("une proposition de plan et sa révision ne font qu'une ligne, la plus récente", () => {
    const items = [
      roadmapItem("r1", "road-1", "2026-09-10T10:00:00Z"),
      roadmapItem("r2", "road-1", "2026-09-11T10:00:00Z", "revision"),
      aiItem("a1"),
    ];
    const grouped = groupReviewItems(items as never);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.id).toBe("r2");
    expect(grouped[1]?.id).toBe("a1");
  });
});

describe("premier jour", () => {
  it("détecte l'absence de projet, de tâche ouverte et d'élément à valider", () => {
    const empty: HomeData = {
      ...fullData(),
      projects: { ok: true, value: [] },
      tasks: { ok: true, value: [task("done", "completed")] as never },
      reviewQueue: { ok: true, value: null },
    };
    expect(isFirstDay(empty)).toBe(true);
    expect(isFirstDay({ ...empty, projects: { ok: false, message: "coupure" } })).toBe(false);
    expect(isFirstDay({ ...empty, authed: false })).toBe(false);
  });

  it("remplace la carte À reprendre par 3 cartes guidées et la découverte", () => {
    const html = firstDayHtml();
    expect(html).not.toContain("À reprendre");
    expect(html.match(/home-guided-card/g)).toHaveLength(3);
    expect(html).toContain("Créer un projet");
    expect(html).toContain("Inviter un agent");
    expect(html).toContain("Découvrir en 2 min");
    expect(html).toContain("data-first-day-discovery");
  });
});

describe("carte À reprendre (maquette)", () => {
  it("carte violette, bouton Reprendre et « agent y travaille depuis … »", () => {
    const html = homeTasksHtml(
      { ok: true, value: [task("t1", "in_progress", "p1", "Optimiser les éclairages", AGENT_ID)] as never },
      [project("p1", "Apotheosis")] as never,
      "simple",
      NOW,
    );
    expect(html).toContain("À reprendre · Apotheosis");
    expect(html).toContain("ds-hero");
    expect(html).toContain('ds-btn ds-btn--primary" href="#/taches/t1">Reprendre</a>');
    expect(html).toContain("Agent sans nom y travaille depuis");
  });

  it("conversion relative sans heure UTC", () => {
    expect(sinceLabel("2026-09-10T10:00:00Z", Date.parse("2026-09-10T10:05:00Z"))).toBe("depuis 5 min");
    expect(sinceLabel("2026-09-10T10:00:00Z", Date.parse("2026-09-10T12:00:00Z"))).toBe("depuis 2 h");
    expect(sinceLabel("", NOW)).toBe("");
    expect(taskWorkingSinceHtml(task("t1", "in_progress", "p1", "A", AGENT_ID), Date.parse("2026-09-10T10:05:00Z"))).toContain(
      "Agent sans nom y travaille depuis 5 min",
    );
  });

  it("pastille carrée arrondie : initiale agent, initiales humain, « ! » bloquée", () => {
    expect(taskRowTile(task("a", "in_progress", "p1", "A", AGENT_ID))).toContain('home-row-tile--agent" role="img" aria-label="Agent Agent sans nom">A');
    expect(taskRowTile(task("m", "created", "p1", "M", null, "2026-09-10T10:00:00Z", "machine-1"))).toContain("AS");
    expect(taskRowTile(task("b", "blocked"))).toContain('home-row-tile--blocked" role="img" aria-label="Tâche bloquée">!');
    expect(taskRowTile(task("c", "created"))).toContain("home-row-tile--idle");
  });

  it("contexte « Projet · qui · où » sans identifiant", () => {
    expect(taskRowContext(task("t", "in_progress", "p1", "T", AGENT_ID), "Phare")).toBe(
      "Phare · Agent sans nom",
    );
    expect(taskRowContext(task("t", "created", "p1", "T", null, "2026-09-10T10:00:00Z", "m1"), "Phare")).toBe(
      "Phare · Appareil sans nom · Appareil sans nom",
    );
  });

  it("Ensuite : 3 tâches max, terminées exclues, lien Toutes les tâches", () => {
    const tasks = [
      task("t1", "in_progress", "p1", "Optimiser les éclairages", AGENT_ID),
      task("t2", "completed", "p1", "Finie"),
      task("t3", "blocked", "p2", "Caméra Android"),
      task("t4", "created", "p1", "T4"),
      task("t5", "created", "p1", "T5"),
      task("t6", "created", "p1", "T6"),
      task("t7", "created", "p1", "T7"),
    ];
    const html = homeTasksHtml(
      { ok: true, value: tasks as never },
      [project("p1", "Apotheosis"), project("p2", "BLFinder")] as never,
      "simple",
      NOW,
    );
    expect(html).toContain("<h3>Ensuite</h3><a href=\"#/taches\">Toutes les tâches</a>");
    expect(html.match(/ds-list-item/g)).toHaveLength(HOME_WORK_LIMIT - 1);
    expect(html).not.toContain("Finie");
    expect(html).not.toContain("T7");
    expect(html).toContain('href="#/taches/t1"');
    expect(html).toContain("home-row-tile--blocked");
    expect(html).not.toContain(AGENT_ID);
  });

  it("le mode Expert ajoute la référence lisible, pas le mode Simple", () => {
    const result = { ok: true, value: [task("t1", "in_progress")] as never } as const;
    expect(homeTasksHtml(result, [project("p1", "Phare")] as never, "simple", NOW)).not.toContain("T-t1");
    expect(homeTasksHtml(result, [project("p1", "Phare")] as never, "expert", NOW)).toContain("T-t1");
  });

  it("pickNowTasks : en cours, puis bloquées, puis à démarrer (récentes en tête)", () => {
    const old = { ...(task("n1", "created", "p1", "N1") as unknown as Record<string, unknown>), updated_at: "2026-09-01T00:00:00Z" };
    const recent = { ...(task("n2", "created", "p1", "N2") as unknown as Record<string, unknown>), updated_at: "2026-09-09T00:00:00Z" };
    const picked = pickNowTasks([
      old,
      recent,
      task("b1", "blocked", "p1", "B1"),
      task("i1", "in_progress", "p1", "I1"),
    ] as never);
    expect(picked.map((t) => t.id)).toEqual(["i1", "b1", "n2"]);
  });

  it("état vide et erreur humaine", () => {
    expect(homeTasksHtml({ ok: true, value: [] }, [])).toContain("Rien à reprendre");
    expect(homeTasksHtml({ ok: false, message: "coupure" }, [])).toContain("Tâches indisponibles");
  });
});

describe("Vos projets (maquette)", () => {
  it("limite à 3 projets, non archivés d'abord", () => {
    const projects = [
      project("old", "Vieux", true, "2026-09-12T10:00:00Z"),
      project("a", "A", false, "2026-09-08T10:00:00Z"),
      project("b", "B", false, "2026-09-11T10:00:00Z"),
      project("c", "C", false, "2026-09-09T10:00:00Z"),
    ];
    const html = homeProjectsHtml({ ok: true, value: projects as never });
    expect(html).toContain("Vos projets");
    expect(html).toContain("#/projets");
    expect(html).toContain("B");
    expect(html).toContain("C");
    expect(html).toContain("A");
    expect(html).not.toContain(">Vieux<");
    expect(html.match(/ds-list-item/g)).toHaveLength(HOME_PROJECT_LIMIT);
  });

  it("tuile dossier, sous-ligne lisible, pilule Avance / À débloquer / Calme", () => {
    const html = homeProjectsHtml(
      { ok: true, value: [project("p1", "Bloquée"), project("p2", "Avance"), project("p4", "Rien")] as never },
      [task("b", "blocked", "p1"), task("a", "in_progress", "p2", "A", AGENT_ID)] as never,
    );
    expect(html.match(/home-project-tile/g)).toHaveLength(3);
    expect(html).toContain('<svg class="app-icon"');
    expect(html).toContain("1 tâche bloquée");
    expect(html).toContain("ds-badge ds-badge--warning\">À débloquer");
    expect(html).toContain("1 agent au travail");
    expect(html).toContain('ds-badge ds-badge--success">Avance');
    expect(html).toContain("Rien en cours");
    expect(html).toContain('ds-badge">Calme');
    expect(html).not.toContain(AGENT_ID);
  });

  it("trois états cohérents, projectHealth conservée, acteur lisible", () => {
    const blocked = [task("b", "blocked", "p1")] as never;
    expect(projectHealth("p1", blocked).state).toBe("warning");
    expect(homeProjectHealth("p1", blocked)).toEqual({ state: "warning", label: "À débloquer", detail: "1 tâche bloquée" });
    expect(homeProjectHealth("p1", [task("a", "in_progress", "p1")] as never)).toEqual({
      state: "success",
      label: "Avance",
      detail: "1 machine au travail",
    });
    expect(homeProjectHealth("p1", [task("c", "created", "p1")] as never).label).toBe("Calme");
    expect(homeProjectHealth("p1", []).detail).toBe("Rien en cours");
    expect(projectActorName("p1", [task("a", "in_progress", "p1", "A", AGENT_ID)] as never)).toBe("Agent sans nom");
    expect(projectActorName("p1", [])).toBe("personne");
    expect(pickHomeProjects([project("z", "Z", true), project("a", "A")] as never).map((p) => p.id)).toEqual(["a", "z"]);
  });

  it("slug visible seulement en Expert ; erreur et vide restent humains", () => {
    const result = { ok: true, value: [project("p1", "Phare")] as never } as const;
    expect(homeProjectsHtml(result)).not.toContain("slug-p1");
    expect(homeProjectsHtml(result, [], "expert")).toContain("slug-p1");
    expect(homeProjectsHtml({ ok: true, value: [] })).toContain("Aucun projet");
    const err = homeProjectsHtml({ ok: false, message: "HTTP 500 · boom" });
    expect(err).toContain("Projets indisponibles");
    expect(err).not.toContain("Error 500");
  });
});

describe("À valider (maquette)", () => {
  it("sous-titres humains en Simple, références techniques en Expert", () => {
    expect(reviewQueueItemDetail(aiItem("a1"))).toContain("Travail de Agent sans nom à relire");
    expect(reviewQueueItemDetail(decisionItem("d1"))).toBe("Décision proposée");
    expect(reviewQueueItemDetail({ kind: "resource_conflict", resource_path: "scenes/level.tscn" } as never)).toBe(
      "Un fichier est occupé par deux travaux",
    );
    expect(reviewQueueItemDetail({ kind: "build_failure", workflow_name: "ci", branch: "main" } as never)).toBe(
      "La compilation a échoué",
    );
    expect(reviewQueueItemDetail({ kind: "pr_ready", pr_number: 7 } as never)).toBe("Une demande de fusion attend");
    expect(reviewQueueItemDetail(roadmapItem("r1", "road", "2026-09-10T10:00:00Z") as never)).toBe("Un plan attend votre validation");
    expect(reviewQueueItemExpertDetail(decisionItem("d1"))).toBe("DEC-0049");
    expect(reviewQueueItemExpertDetail({ kind: "resource_conflict", resource_path: "scenes/level.tscn" } as never)).toBe(
      "scenes/level.tscn",
    );
  });

  it("Approuver primaire + Demander une retouche ; Lire et décider sinon", () => {
    const html = reviewActionsHtml(aiItem("a1"), true);
    expect(html).toContain('ds-btn ds-btn--primary ds-btn--sm" type="button" data-review-approve');
    expect(html).toContain("data-review-changes");
    expect(html).toContain("Demander une retouche");
    expect(html).not.toContain("disabled");
    expect(reviewActionsHtml(aiItem("a1"), false)).toContain("disabled");
    expect(reviewActionsHtml(decisionItem("d1"), true)).toContain("Lire et décider");
  });

  it("badge nombre dans le titre, 3 éléments max et reliquat", () => {
    const recent = new Date(NOW - 2 * 3_600_000).toISOString();
    const items = [aiItem("a1", "Relire la sortie agent", recent), decisionItem("d1"), aiItem("a2"), decisionItem("d2")];
    const html = homeReviewHtml({ ok: true, value: { items, generated_at: "" } as never }, true, "simple", NOW);
    expect(html).toContain('À valider <span class="ds-badge ds-badge--ai">4</span>');
    expect(html.match(/ds-list-item/g)).toHaveLength(HOME_REVIEW_LIMIT);
    expect(html).toContain("+ 1 autre");
    expect(html).toContain("Voir la file complète");
    expect(html).toContain("Travail de Agent sans nom à relire");
    expect(html).toContain("il y a 2 h");
  });

  it("file vide : carte absente ; erreur : avis lisible", () => {
    expect(homeReviewHtml({ ok: true, value: { items: [], generated_at: "" } as never }, true)).toBe("");
    expect(homeReviewHtml({ ok: true, value: null }, true)).toBe("");
    expect(homeReviewHtml({ ok: false, message: "coupure" }, true)).toContain("File À valider indisponible");
  });
});

describe("homeTransferSignalHtml", () => {
  it("signale uniquement les envois réellement en cours", () => {
    const html = homeTransferSignalHtml({
      ok: true,
      value: [transfer("a", "created"), transfer("b", "ready")] as never,
    });
    expect(html).toContain("Transfert en cours");
    expect(html).toContain('href="#/fichiers"');
    expect(html).not.toContain("code-a");
    expect(html).not.toContain("<table");
  });

  it("silencieux quand rien n'est en cours ou en erreur", () => {
    expect(homeTransferSignalHtml({ ok: true, value: [transfer("b", "ready")] as never })).toBe("");
    expect(homeTransferSignalHtml({ ok: true, value: [] })).toBe("");
    expect(homeTransferSignalHtml({ ok: false, message: "coupure" })).toBe("");
  });
});

describe("homePageHtml non authentifié", () => {
  it("garde l'en-tête, sans boutons ni phrase, et propose la connexion", () => {
    const html = homePageHtml({ ...fullData(), authed: false }, NOW);
    expect(html).toContain("<h1>Aujourd'hui</h1>");
    expect(html).not.toContain("home-new-project");
    expect(html).not.toContain("home-day");
    expect(html).toContain("Connectez-vous");
    expect(html).not.toContain("machine token");
  });
});

describe("overview.css", () => {
  const css = readFileSync(join(__dirname, "overview.css"), "utf-8");

  it("deux colonnes sur grand écran, une seule sur mobile", () => {
    expect(css).toContain("home-column--left");
    expect(css).toContain("home-column--right");
    expect(css).toMatch(/@media[^{]*max-width:\s*640px/);
    expect(css).not.toMatch(/repeat\s*\(\s*2/);
  });

  it("carte À reprendre sur aplat d'action, aucun style inline", () => {
    expect(css).toMatch(/\.home\s+\.ds-hero\s*\{[^}]*background:\s*var\(--ds-action\)/s);
    expect(css).not.toContain("<style");
  });

  it("pastilles carrées arrondies et tuile dossier avec les tokens DS", () => {
    expect(css).toMatch(/\.home-row-tile\s*\{[^}]*border-radius:\s*var\(--ds-radius-md\)/s);
    expect(css).toMatch(/\.home-project-tile\s*\{[^}]*background:\s*var\(--ds-action-soft\)/s);
    expect(css).toContain("home-next-header");
  });
});

describe("Aujourd'hui : écarts de la maquette 14", () => {
  it("tâche sans preneur : aucune durée accolée à « Personne pour l'instant »", () => {
    const free = taskWorkingSinceHtml(task("t", "created"), Date.parse("2026-09-10T10:00:10Z"));
    expect(free).toContain(">Personne pour l'instant</span>");
    expect(taskWorkingSinceHtml(task("b", "blocked"), NOW)).toContain("instant · bloquée</span>");
  });

  it("« Nouvelle tâche » est le bouton principal, « Nouveau projet » le secondaire", () => {
    const html = homePageHtml(fullData(), NOW);
    expect(html).toMatch(/ds-btn--primary[^>]*id="home-new-task"|id="home-new-task"[^>]*ds-btn--primary/);
    expect(html).not.toMatch(/ds-btn--primary[^>]*id="home-new-project"|id="home-new-project"[^>]*ds-btn--primary/);
  });
});
