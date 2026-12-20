/**
 * Projet › Résumé — cadre stable, 5 onglets + menu « ··· », carte « Où on en est ».
 * DOM-free : chaînes pures.
 */
import { describe, expect, it } from "vitest";
import {
  OVERVIEW_PREVIEW_LIMIT,
  PROJECT_TABS,
  PROJECT_TABS_EXPERT,
  PROJECT_TABS_VISIBLE,
  currentRoadmapStep,
  overviewSteps,
  projectAttentionItems,
  projectBlockerItems,
  projectOverviewHtml,
  projectPlansHtml,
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

  it("rend les cinq onglets du quotidien, sans menu Expert dans les onglets", () => {
    expect(html).toContain(`href="#/projets/${ID}"`);
    expect(html).toContain(`href="#/projets/${ID}/taches"`);
    expect(html).toContain(`href="#/projets/${ID}/plan"`);
    expect(html).toContain(`href="#/projets/${ID}/activite"`);
    expect(html).toContain(`href="#/projets/${ID}/equipe"`);
    expect(html).not.toContain(`href="#/projets/${ID}/executions"`);
    expect(html).not.toContain(`href="#/projets/${ID}/reservations"`);
    expect(html).not.toContain(`href="#/projets/${ID}/historique"`);
    expect(html).not.toContain(`href="#/projets/${ID}/decisions"`);
    expect(html).not.toContain(`href="#/projets/${ID}/integration-ia"`);
    expect(html).not.toContain("<details");
  });

  it("tablist des 5 onglets : rôles, sélection unique, navigation au clavier", () => {
    expect(html).toContain('role="tablist"');
    expect(html.match(/role="tab"/g)).toHaveLength(5);
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html).toContain("Activité");
    expect(html).toContain("data-ws-tabs");
    expect(html).not.toContain("⋯ Expert");
  });

  it("libellés grand public : Résumé, Plan, Équipe, sans ancien vocabulaire", () => {
    expect(html).toContain("Résumé");
    expect(html).toContain("Plan");
    expect(html).toContain("Équipe");
    expect(html).not.toContain("Vue d'ensemble");
    expect(html).not.toContain("Exécutions");
    expect(html).not.toContain("Réservations");
    expect(html).not.toContain("Roadmap");
  });

  it("CSP : aucun handler inline", () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });
});

describe("workspaceHeaderHtml", () => {
  const health = { state: "warning" as const, label: "À débloquer" };
  const html = workspaceHeaderHtml(project, health);

  it("fil Projets, nom + pastille de santé, actions Nouvelle tâche et ···", () => {
    expect(html).toContain("<h1>Jeu Phare</h1>");
    expect(html).toContain("Le jeu principal du studio");
    expect(html).toContain("À débloquer");
    expect(html).toContain('href="#/projets"');
    expect(html).toContain("›");
    expect(html).toContain("Nouvelle tâche");
    expect(html).toContain(`href="#/projets/${ID}/taches"`);
    expect(html).toContain('aria-label="Plus d\'actions"');
    expect(html).toContain("···");
    expect(html).not.toContain("phare</code>");
  });

  it("bouton Nouvelle tâche secondaire, pas primaire", () => {
    expect(html).not.toContain("ds-btn--primary");
    expect(html).toContain('<a class="ds-btn" href="#/projets/');
  });

  it("un seul renvoi vers Projets : le fil, pas de lien en double", () => {
    expect(html.match(/href="#\/projets"/g)).toHaveLength(1);
    expect(html).not.toContain("Tous les projets");
    expect(html).not.toContain("←");
  });

  it("menu ··· : deep links experts et détails techniques, jamais dans les onglets", () => {
    for (const suffix of ["/executions", "/reservations", "/historique", "/decisions", "/integration-ia"]) {
      expect(html).toContain(`href="#/projets/${ID}${suffix}"`);
    }
    expect(html).toContain("Expert · détails techniques");
    expect(html).toContain(ID);
  });

  it("projet archivé : badge Archivé ; sans santé : repli Actif", () => {
    const archivedProject = { ...(project as unknown as Record<string, unknown>), archived: true } as never;
    const archived = workspaceHeaderHtml(archivedProject, health);
    expect(archived).toContain("Archivé");
    expect(workspaceHeaderHtml(project)).toContain("Actif");
  });

  it("les détails techniques ne sont plus dans les onglets", () => {
    expect(workspaceTabsHtml(ID, "overview")).not.toContain("Expert · détails techniques");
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
    expect(items[1]).toMatchObject({ actionLabel: "Voir", ariaLabel: "Voir le fichier accueil.psd", href: `#/projets/${ID}/reservations`, tone: "info" });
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
  it("deux colonnes : Où en sont les plans, À débloquer, Tâches en cours + slots async", () => {
    const state = {
      active_tasks: [task("t1", "in_progress", "Optimiser les éclairages")],
      active_claims: [claim("scenes/niveau.tscn", "2026-09-12T20:00:00Z")],
    } as never;
    const html = projectOverviewHtml(project, state, NOW);
    expect(html).toContain("Où en sont les plans");
    expect(html).toContain("Voir les plans");
    expect(html).toContain("À débloquer");
    expect(html).toContain("Tâches en cours");
    expect(html).toContain("Optimiser les éclairages");
    expect(html).toContain(`href="#/projets/${ID}/taches"`);
    expect(html).toContain("workspace-col-main");
    expect(html).toContain("workspace-col-side");
    expect(html).not.toContain("<table");
    expect(html).not.toContain("kanban");
    expect(html).not.toContain(`>${ID}<`);
  });

  it("fichiers occupés et historique hors du Résumé (menu ···), sans perte de route", () => {
    const state = {
      active_tasks: [task("t1", "in_progress", "Optimiser les éclairages")],
      active_claims: [claim("scenes/niveau.tscn", "2026-09-12T20:00:00Z")],
    } as never;
    const html = projectOverviewHtml(project, state, NOW);
    expect(html).not.toContain("Fichiers occupés en ce moment");
    // Le fichier qui expire reste visible comme avertissement dans « À débloquer ».
    expect(html).toContain("occupé");
    expect(html).toContain('aria-label="Voir le fichier scenes/niveau.tscn">Voir</a>');
    expect(html).not.toContain("/decisions");
    expect(workspaceHeaderHtml(project)).toContain(`/reservations`);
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
    expect(html).toContain("Aucune tâche en cours");
    expect(html).toContain("Aucun blocage");
    expect(html).not.toMatch(/GET \//);
  });
});

describe("bloc « Où en sont les plans » (une ligne par plan actif)", () => {
  const calm = { active_tasks: [], active_claims: [] } as never;
  const roadmap = (id: string, assignee: string | null = null) => ({
    id,
    title: `Plan ${id}`,
    status: "active",
    assignee_user_id: assignee,
    progress: { done: 1, total: 4, skipped: 0, ratio: 0.45 },
    current_step_key: id,
    phases: [{ title: "P05", steps: [{ key: id, title: `Étape ${id}`, acceptance_criteria: ["a"], criteria_checked: [] }] }],
  });
  const sourceOf = (ids: string[], assignees: Record<string, string> = {}) =>
    ({
      listRoadmaps: async () => ids.map((id) => ({ id, title: `Plan ${id}`, status: "active", assignee_user_id: assignees[id] ?? null })),
      load: async (_project: string, id?: string) => roadmap(id ?? "none", assignees[id ?? ""] ?? null),
    }) as never;

  it("une ligne par plan : titre, étape actuelle, attribution, pourcentage, lien vers le plan", async () => {
    const people = { currentUserId: "me", members: [{ id: "lea", name: "Léa" }] };
    const html = projectOverviewHtml(project, calm, NOW, await overviewSteps(sourceOf(["a", "b"], { a: "lea", b: "me" }), ID, people));
    expect(html).toContain("Où en sont les plans");
    expect(html.indexOf("Où en sont les plans")).toBeLessThan(html.indexOf("Tâches en cours"));
    expect(html).toContain("Étape actuelle : Étape b · attribué à vous");
    expect(html).toContain("Étape actuelle : Étape a · attribué à Léa");
    expect(html.indexOf("Plan b")).toBeLessThan(html.indexOf("Plan a"));
    expect(html).toContain("45 %");
    expect(html).toContain(`href="#/projets/${ID}/plan/b"`);
  });

  it("plan non attribué : pas de mention d'attribution", async () => {
    const html = projectPlansHtml(project, await overviewSteps(sourceOf(["a"]), ID));
    expect(html).toContain("Étape actuelle : Étape a</div>");
    expect(html).not.toContain("attribué");
  });

  it("aucun plan actif : état vide avec renvoi vers les plans", () => {
    const html = projectPlansHtml(project, []);
    expect(html).toContain("Aucun plan actif");
    expect(html).toContain(`href="#/projets/${ID}/plan"`);
  });

  it("chargement impossible : message dédié, le reste du résumé reste affiché", () => {
    const html = projectOverviewHtml(project, calm, NOW, "error");
    expect(html).toContain("Les plans n'ont pas pu être chargés");
    expect(html).toContain("Tâches en cours");
  });

  it("plus de 3 plans actifs : 3 lignes et le reste annoncé", async () => {
    const html = projectPlansHtml(project, await overviewSteps(sourceOf(["a", "b", "c", "d", "e"]), ID));
    expect(html).toContain("Plan c");
    expect(html).not.toContain("Plan d");
    expect(html).toContain("Voir les 2 autres plans");
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });

  it("blocage visible et actionnable depuis « À débloquer »", () => {
    const state = { active_tasks: [task("t1", "blocked", "Caméra")], active_claims: [] } as never;
    const html = projectOverviewHtml(project, state, NOW);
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
    expect(currentRoadmapStep(roadmap)).toEqual({ title: "Étape 1", phaseTitle: "P05", progress: "1/2 critères", done: 1, total: 2 });
    expect(currentRoadmapStep({ ...(roadmap as object), status: "archived" } as never)).toBeNull();
    expect(currentRoadmapStep(null)).toBeNull();
  });
});

describe("menu ··· : les cinq sections avancées restent atteignables", () => {
  it("··· regroupe mission, fichiers occupés, historique, décisions et intégration IA", () => {
    const html = workspaceHeaderHtml(project);
    const cut = html.indexOf("<details");
    expect(cut).toBeGreaterThan(-1);
    const expert = html.slice(cut);
    for (const suffix of ["/executions", "/reservations", "/historique", "/decisions", "/integration-ia"]) {
      expect(expert).toContain(`href="#/projets/${ID}${suffix}"`);
    }
    expect(workspaceTabsHtml(ID, "overview")).not.toContain("/decisions");
  });
});
