/**
 * Projet › Résumé — cadre stable, 5 onglets + Expert, blocages actionnables.
 * DOM-free : chaînes pures.
 */
import { describe, expect, it } from "vitest";
import {
  OVERVIEW_PREVIEW_LIMIT,
  PROJECT_TABS,
  PROJECT_TABS_EXPERT,
  PROJECT_TABS_VISIBLE,
  currentRoadmapStep,
  projectAttentionItems,
  projectBlockerItems,
  projectHeroHtml,
  projectOverviewHtml,
  workspaceHeaderHtml,
  workspaceTabsHtml,
} from "./projectDetail";

const ID = "11111111-2222-4333-8444-555555555555";

const project = {
  id: ID,
  slug: "phare",
  name: "Jeu Phare",
  description: "Le jeu principal du studio",
  archived: false,
  created_at: "2026-09-01T10:00:00Z",
  updated_at: "2026-09-10T10:00:00Z",
  version: 7,
} as never;

const task = (id: string, status: string, title = `Tâche ${id}`) =>
  ({
    id,
    project_id: ID,
    title,
    description: null,
    status,
    created_at: "2026-09-10T10:00:00Z",
    updated_at: "2026-09-10T10:00:00Z",
    version: 1,
  }) as never;

const claim = (resource_path: string, expires_at: string) =>
  ({
    id: `claim-${resource_path}`,
    project_id: ID,
    task_id: null,
    resource_path,
    resource_type: "file",
    claimed_by_machine_id: "m1",
    ttl_seconds: 3600,
    status: "active",
    created_at: "2026-09-10T10:00:00Z",
    expires_at,
  }) as never;

const NOW = new Date("2026-09-12T10:00:00Z").getTime();

describe("PROJECT_TABS", () => {
  it("dix onglets adossés aux capacités réelles, jamais décoratifs", () => {
    expect(PROJECT_TABS.map((t) => t.id)).toEqual([
      "overview",
      "mission",
      "roadmap",
      "tasks",
      "claims",
      "activity",
      "history",
      "decisions",
      "members",
      "ai-integration",
    ]);
  });

  it("cinq onglets visibles, cinq sous Expert, tous les deep links conservés", () => {
    expect(PROJECT_TABS_VISIBLE).toEqual(["overview", "roadmap", "tasks", "activity", "members"]);
    expect(PROJECT_TABS_EXPERT).toEqual(["mission", "claims", "history", "decisions", "ai-integration"]);
    expect(PROJECT_TABS.map((t) => t.suffix)).toEqual([
      "",
      "/executions",
      "/plan",
      "/taches",
      "/reservations",
      "/activite",
      "/historique",
      "/decisions",
      "/equipe",
      "/integration-ia",
    ]);
  });
});

describe("workspaceTabsHtml", () => {
  const html = workspaceTabsHtml(ID, "activity");

  it("rend les dix deep links, dont ceux du menu Expert", () => {
    expect(html).toContain(`href="#/projets/${ID}"`);
    expect(html).toContain(`href="#/projets/${ID}/taches"`);
    expect(html).toContain(`href="#/projets/${ID}/executions"`);
    expect(html).toContain(`href="#/projets/${ID}/plan"`);
    expect(html).toContain(`href="#/projets/${ID}/reservations"`);
    expect(html).toContain(`href="#/projets/${ID}/activite"`);
    expect(html).toContain(`href="#/projets/${ID}/historique"`);
    expect(html).toContain(`href="#/projets/${ID}/decisions"`);
    expect(html).toContain(`href="#/projets/${ID}/equipe"`);
    expect(html).toContain(`href="#/projets/${ID}/integration-ia"`);
  });

  it("tablist des 5 onglets du quotidien + menu Expert séparé", () => {
    expect(html).toContain('role="tablist"');
    expect(html.match(/role="tab"/g)).toHaveLength(5);
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html).toContain("Activité");
    expect(html).toContain("data-ws-tabs");
    expect(html).toContain("⋯ Expert");
  });

  it("libellés grand public : Résumé, Plan, Équipe, Fichiers occupés", () => {
    expect(html).toContain("Résumé");
    expect(html).toContain("Plan");
    expect(html).toContain("Équipe");
    expect(html).toContain("Fichiers occupés");
    expect(html).not.toContain("Vue d'ensemble");
  });

  it("détails techniques dans le menu Expert, pas dans les onglets", () => {
    const withProject = workspaceTabsHtml(ID, "overview", project);
    expect(withProject).toContain("Expert · détails techniques");
    expect(withProject).toContain(ID);
  });

  it("CSP : aucun handler inline", () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });
});

describe("workspaceHeaderHtml", () => {
  const html = workspaceHeaderHtml(project);

  it("identifie le projet et propose une action de création de tâche", () => {
    expect(html).toContain("<h1>Jeu Phare</h1>");
    expect(html).toContain("Le jeu principal du studio");
    expect(html).toContain("Actif");
    expect(html).toContain('href="#/projets"');
    expect(html).toContain("Nouvelle tâche");
    expect(html).toContain(`href="#/projets/${ID}/taches"`);
    expect(html).not.toContain("phare</code>");
  });

  it("les détails techniques ne sont plus dans l'en-tête (l'ID ne sert que de route)", () => {
    expect(html).not.toContain("Détails techniques");
    expect(html).not.toContain("<code");
    expect(html).not.toContain("Version");
  });
});

describe("projectAttentionItems", () => {
  it("remonte les blocages et transforme l'expiration proche en avertissement", () => {
    const state = {
      active_tasks: [task("t1", "blocked"), task("t2", "in_progress")],
      active_claims: [
        claim("bientôt.tscn", "2026-09-12T20:00:00Z"),
        claim("loin.tscn", "2026-10-12T10:00:00Z"),
      ],
    } as never;
    const items = projectAttentionItems(state, NOW);
    expect(items).toHaveLength(2);
    expect(items[0]).toContain("bloquée");
    expect(items[1]).toContain("Avertissement");
    expect(items[1]).toContain("bientôt.tscn");
  });

  it("vide quand rien ne demande d'attention", () => {
    const state = {
      active_tasks: [task("t2", "in_progress")],
      active_claims: [claim("loin.tscn", "2026-10-12T10:00:00Z")],
    } as never;
    expect(projectAttentionItems(state, NOW)).toEqual([]);
  });
});

describe("projectBlockerItems", () => {
  it("chaque blocage porte sa propre action par lien", () => {
    const state = {
      active_tasks: [task("t1", "blocked", "Caméra")],
      active_claims: [claim("accueil.psd", "2026-09-12T20:00:00Z")],
    } as never;
    const items = projectBlockerItems(ID, state, NOW);
    expect(items[0]).toMatchObject({ actionLabel: "Lire et décider", href: `#/taches/t1`, tone: "warning" });
    expect(items[1]).toMatchObject({ actionLabel: "Voir le fichier", href: `#/projets/${ID}/reservations`, tone: "info" });
  });

  it("une question ouverte devient un blocage actionnable « Répondre »", () => {
    const state = { active_tasks: [], active_claims: [] } as never;
    const coordination = [
      { eventId: "e1", intent: "question", text: "Quelle charte ?", taskId: "t9", inReplyTo: null, at: "2026-09-12T09:00:00Z" },
    ] as never[];
    const items = projectBlockerItems(ID, state, NOW, coordination);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ actionLabel: "Répondre", href: "#/taches/t9", tone: "info" });
  });
});

describe("projectOverviewHtml", () => {
  it("résume sans dupliquer les onglets : pas de Kanban, table, timeline ou décisions", () => {
    const state = {
      active_tasks: [task("t1", "in_progress", "Optimiser les éclairages")],
      active_claims: [claim("scenes/niveau.tscn", "2026-09-12T20:00:00Z")],
    } as never;
    const html = projectOverviewHtml(project, state, NOW);
    expect(html).toContain("Tâches actives (1)");
    expect(html).toContain("Fichiers occupés en ce moment (1)");
    expect(html).toContain("Optimiser les éclairages");
    expect(html).toContain("scenes/niveau.tscn");
    expect(html).toContain(`href="#/projets/${ID}/taches"`);
    expect(html).toContain(`href="#/projets/${ID}/reservations"`);
    expect(html).toContain(`href="#/projets/${ID}/activite"`);
    expect(html).toContain(`href="#/projets/${ID}/decisions"`);
    expect(html).not.toContain("<table");
    expect(html).not.toContain("kanban");
    expect(html).not.toContain(`>${ID}<`);
  });

  it("limite les résumés à 5 avec reliquat et signale l'attention", () => {
    const state = {
      active_tasks: Array.from({ length: 7 }, (_, i) => task(`t${i}`, i === 0 ? "blocked" : "created")),
      active_claims: [],
    } as never;
    const html = projectOverviewHtml(project, state, NOW);
    expect(html.match(/ds-list-title/g)?.length).toBeLessThanOrEqual(OVERVIEW_PREVIEW_LIMIT + 1);
    expect(html).toContain("+ 2 autres");
    expect(html).toContain("À débloquer");
    expect(html).toContain("Lire et décider");
    expect(OVERVIEW_PREVIEW_LIMIT).toBe(5);
  });

  it("réserve la place des blocs asynchrones pour éviter tout décalage", () => {
    const html = projectOverviewHtml(project, { active_tasks: [], active_claims: [] } as never, NOW);
    expect(html).toContain('data-slot="coordination"');
    expect(html).toContain('data-slot="agents"');
    expect(html).toContain('data-slot="usage"');
    expect(html).toContain("workspace-summary-slot");
    expect(html).toContain('aria-busy="true"');
  });

  it("états vides contextualisés, jamais de jargon endpoint", () => {
    const html = projectOverviewHtml(project, { active_tasks: [], active_claims: [] } as never, NOW);
    expect(html).toContain("Aucune tâche active");
    expect(html).toContain("Aucun fichier occupé en ce moment");
    expect(html).toContain("Aucun blocage");
    expect(html).not.toMatch(/GET \//);
  });
});

describe("héros du projet (objectif, santé, étape, blocages)", () => {
  const calm = { active_tasks: [], active_claims: [] } as never;

  it("objectif, santé et étape courante en tête du Résumé", () => {
    const step = { title: "Simplifier Accueil", phaseTitle: "P05", progress: "1/3 critères" };
    const html = projectOverviewHtml(project, calm, NOW, step);
    expect(html.indexOf("workspace-hero")).toBeLessThan(html.indexOf("Tâches actives"));
    expect(html).toContain("Objectif");
    expect(html).toContain("Le jeu principal du studio");
    expect(html).toContain("En bonne voie");
    expect(html).toContain("Simplifier Accueil");
    expect(html).toContain("1/3 critères");
  });

  it("sans étape : renvoie vers le plan ; blocage visible et actionnable", () => {
    const state = { active_tasks: [task("t1", "blocked", "Caméra")], active_claims: [] } as never;
    const html = projectHeroHtml(project, state, null, NOW);
    expect(html).toContain(`href="#/projets/${ID}/plan"`);
    expect(html).toContain("À débloquer");
    expect(html).toContain("Tâche bloquée : Caméra");
    expect(html).toContain(`href="#/taches/t1"`);
    expect(html).toContain("Lire et décider");
  });

  it("currentRoadmapStep : seulement pour une roadmap active avec étape courante", () => {
    const roadmap = {
      status: "active",
      current_step_key: "s1",
      phases: [{ title: "P05", steps: [{ key: "s1", title: "Étape 1", acceptance_criteria: ["a", "b"], criteria_checked: [0] }] }],
    } as never;
    expect(currentRoadmapStep(roadmap)).toEqual({ title: "Étape 1", phaseTitle: "P05", progress: "1/2 critères" });
    expect(currentRoadmapStep({ ...(roadmap as object), status: "archived" } as never)).toBeNull();
    expect(currentRoadmapStep(null)).toBeNull();
  });
});

describe("onglets : 5 visibles + Expert", () => {
  it("Expert regroupe les cinq sections avancées et s'ouvre si l'une est active", () => {
    const html = workspaceTabsHtml(ID, "overview");
    const cut = html.indexOf("<details");
    const visible = html.slice(0, cut);
    const expert = html.slice(cut);
    expect(visible).toContain('data-ws-tab="members"');
    expect(visible).not.toContain('data-ws-tab="decisions"');
    for (const id of ["mission", "claims", "history", "decisions", "ai-integration"]) {
      expect(expert).toContain(`data-ws-tab="${id}"`);
    }
    expect(html).not.toMatch(/<details class="workspace-more workspace-expert" open/);
    expect(workspaceTabsHtml(ID, "decisions")).toMatch(/<details class="workspace-more workspace-expert" open/);
  });
});
