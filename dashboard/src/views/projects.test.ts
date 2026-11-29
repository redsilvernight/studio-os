/**
 * Projets — cartes, santé en mots simples, création guidée en 3 étapes.
 * DOM-free (vitest, environnement node) : assertions sur les chaînes
 * produites + lecture statique de projects.css pour la grille responsive.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  filterProjects,
  projectCreateFormHtml,
  projectSlugFromName,
  slugWithSuffix,
  projectsLoadingHtml,
  projectsPageHtml,
  projectsUnauthenticatedHtml,
  type ProjectsPageState,
} from "./projects";

const ID_A = "11111111-2222-4333-8444-555555555555";
const ID_B = "22222222-3333-4444-9555-666666666666";

const projectA = {
  id: ID_A,
  slug: "phare",
  name: "Jeu Phare",
  description: "Le jeu principal du studio",
  archived: false,
  created_at: "2026-09-01T10:00:00Z",
  updated_at: "2026-09-10T10:00:00Z",
  version: 3,
} as never;

const projectB = {
  id: ID_B,
  slug: "digue",
  name: "Digue",
  description: null,
  archived: true,
  created_at: "2026-08-01T10:00:00Z",
  updated_at: "2026-08-02T10:00:00Z",
  version: 1,
} as never;

const all = [projectA, projectB] as never[];
const blank: ProjectsPageState = { query: "", stateFilter: "all" };

describe("filterProjects (client-side, données déjà chargées)", () => {
  it("sans filtre retourne tous les projets dans l'ordre serveur", () => {
    expect(filterProjects(all, blank)).toEqual(all);
  });

  it("filtre par nom, description ou slug, insensible à la casse", () => {
    expect(filterProjects(all, { query: "PHARE", stateFilter: "all" }).map((p) => p.id)).toEqual([ID_A]);
    expect(filterProjects(all, { query: "principal du studio", stateFilter: "all" }).map((p) => p.id)).toEqual([ID_A]);
    expect(filterProjects(all, { query: "digue", stateFilter: "all" }).map((p) => p.id)).toEqual([ID_B]);
  });

  it("ignore les espaces superflus et ne touche jamais au réseau (pur)", () => {
    expect(filterProjects(all, { query: "  phare  ", stateFilter: "all" }).map((p) => p.id)).toEqual([ID_A]);
    expect(filterProjects(all, { query: "zzz", stateFilter: "all" })).toEqual([]);
  });

  it("filtre d'état : actifs / archivés / tous", () => {
    expect(filterProjects(all, { query: "", stateFilter: "active" }).map((p) => p.id)).toEqual([ID_A]);
    expect(filterProjects(all, { query: "", stateFilter: "archived" }).map((p) => p.id)).toEqual([ID_B]);
  });

  it("combine recherche et état", () => {
    expect(filterProjects(all, { query: "e", stateFilter: "archived" }).map((p) => p.id)).toEqual([ID_B]);
  });
});

describe("santé en mots simples", () => {
  const t = (project_id: string, status: string) => ({ id: `${project_id}-${status}`, project_id, status }) as never;

  it("à débloquer > avance > calme, sans pourcentage ni score", () => {
    const tasks = [t(ID_A, "blocked"), t(ID_A, "in_progress")];
    const html = projectsPageHtml({ projects: [all[0]!], state: blank, authed: true, tasks });
    expect(html).toContain("À débloquer");
    expect(html).toContain("ds-status--warning");
    expect(html).not.toMatch(/%|score|<progress/i);
    const calm = projectsPageHtml({ projects: [all[0]!], state: blank, authed: true, tasks: [] });
    expect(calm).toContain("Calme");
  });

  it("tâches indisponibles ou projet archivé : aucun point, la liste reste utilisable", () => {
    const unknown = projectsPageHtml({ projects: all, state: blank, authed: true, tasks: null });
    expect(unknown).not.toContain("ds-status");
    expect(unknown).toContain("Jeu Phare");
    const archived = projectsPageHtml({ projects: [all[1]!], state: blank, authed: true, tasks: [] });
    expect(archived).not.toContain("ds-status");
  });

  it("carte : agents au travail et avancement indicatif du plan, avec la limite des 100 tâches", () => {
    const tasks = [
      { id: "t1", project_id: ID_A, status: "in_progress", claimed_by_agent_id: "agent-1" } as never,
      { id: "t2", project_id: ID_A, status: "in_progress", claimed_by_agent_id: "agent-2" } as never,
      { id: "t3", project_id: ID_A, status: "completed", claimed_by_agent_id: "agent-2" } as never,
      { id: "t4", project_id: ID_B, status: "in_progress", claimed_by_agent_id: "agent-3" } as never,
    ];
    const html = projectsPageHtml({ projects: [all[0]!], state: blank, authed: true, tasks });
    expect(html).toContain("2 agents au travail");
    expect(html).toContain("Plan : 1 tâche terminée sur 3");
    expect(html).toContain("100 premières tâches");
    const idle = projectsPageHtml({
      projects: [all[0]!],
      state: blank,
      authed: true,
      tasks: [{ id: "t5", project_id: ID_A, status: "completed" } as never],
    });
    expect(idle).toContain("Personne au travail");
  });
});

describe("projectsPageHtml nominal", () => {
  const html = projectsPageHtml({ projects: all, state: blank, authed: true });

  it("affiche l'en-tête, l'action de création et la recherche locale", () => {
    expect(html).toContain("<h1>Projets</h1>");
    expect(html).toContain("Nouveau projet");
    expect(html).toContain('role="search"');
    expect(html).toContain("ce filtre ne porte que sur les projets déjà chargés");
    expect(html).toContain("2 projets affichés sur 2 chargés");
  });

  it("présente des cartes (nom, description, état) sans tableau ni slug visible", () => {
    expect(html).toContain("Jeu Phare");
    expect(html).toContain("Le jeu principal du studio");
    expect(html).toContain("Actif");
    expect(html).toContain("Archivé");
    expect(html).toContain(`href="#/projets/${ID_A}"`);
    expect(html).not.toContain("<table");
    expect(html).not.toContain("<th>");
    const [foreground] = html.split("Mode Expert");
    expect(foreground).not.toContain("<code class=\"mono\">phare</code>");
  });

  it("relègue UUID/version/horodatages dans le Mode Expert", () => {
    expect(html).toContain("Mode Expert");
    expect(html).toContain("Adresse courte");
    const [foreground] = html.split("Mode Expert");
    expect(foreground).not.toContain(`>${ID_A}<`);
    expect(foreground).not.toMatch(/Version<\/|v3/);
  });

  it("inclut la modale de création guidée cachée et accessible", () => {
    expect(html).toContain('id="project-create-dialog"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("Étape 1 sur 3");
    expect(html).toContain("Nom du projet");
    expect(html).toContain("Adresse courte");
    expect(html).toContain('role="alert"');
  });

  it("ne produit aucun style inline ni handler inline (CSP DEC-0061)", () => {
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toContain("javascript:");
  });
});

describe("projectsPageHtml états et droits", () => {
  it("vide : explique et propose la création", () => {
    const html = projectsPageHtml({ projects: [], state: blank, authed: true });
    expect(html).toContain("Aucun projet");
    expect(html).toContain("Nouveau projet");
    expect(html).toContain("Créez votre premier projet");
  });

  it("filtre sans résultat : distingue du vide réel", () => {
    const html = projectsPageHtml({ projects: all, state: { query: "zzz", stateFilter: "all" }, authed: true });
    expect(html).toContain("ne correspond à la recherche");
    expect(html).toContain("0 projet affiché sur 2 chargés");
  });

  it("rôle sans droit : bouton masqué et raison donnée avant tout envoi", () => {
    const html = projectsPageHtml({ projects: all, state: blank, authed: true, canCreate: false });
    expect(html).not.toContain('id="project-new"');
    expect(html).not.toContain('id="project-create-dialog"');
    expect(html).toContain("réservée aux administrateurs et aux développeurs");
  });

  it("chargement : squelette DS en français", () => {
    const html = projectsLoadingHtml();
    expect(html).toContain("ds-skeleton");
    expect(html).toContain("Projets");
    expect(html).not.toContain("Loading");
  });

  it("non authentifié : propose la connexion sans jargon", () => {
    const html = projectsUnauthenticatedHtml();
    expect(html).toContain("Connectez-vous");
    expect(html).toContain("code d'appareil");
    expect(html).not.toContain("jeton machine");
  });
});

describe("projectSlugFromName", () => {
  it("déduit une adresse lisible, sans accent ni espace", () => {
    expect(projectSlugFromName("Jeu Phare")).toBe("jeu-phare");
    expect(projectSlugFromName("  Refonte de l'Atelier !  ")).toBe("refonte-de-l-atelier");
    expect(projectSlugFromName("Été d'été")).toBe("ete-d-ete");
  });

  it("repli explicite si le nom ne donne aucun caractère utile", () => {
    expect(projectSlugFromName("")).toBe("projet");
    expect(projectSlugFromName("★★★")).toBe("projet");
  });

  it("borne la longueur sans finir par un tiret", () => {
    const slug = projectSlugFromName(`${"a".repeat(100)} fin`);
    expect(slug.length).toBeLessThanOrEqual(80);
    expect(slug.endsWith("-")).toBe(false);
  });

  it("conflit : suffixe -2, -3… depuis la base, jamais depuis le suffixe précédent", () => {
    expect(slugWithSuffix("jeu-phare", 2)).toBe("jeu-phare-2");
    expect(slugWithSuffix("jeu-phare", 5)).toBe("jeu-phare-5");
    const long = slugWithSuffix("a".repeat(80), 3);
    expect(long).toBe(`${"a".repeat(78)}-3`);
    expect(long.length).toBe(80);
  });
});

describe("projectCreateFormHtml (assistant en 3 étapes)", () => {
  const html = projectCreateFormHtml();

  it("trois étapes, deux champs utiles, adresse déduite visible", () => {
    expect(html).toContain('data-wizard-pane="1"');
    expect(html).toContain('data-wizard-pane="2"');
    expect(html).toContain('data-wizard-pane="3"');
    expect(html).toContain('data-project-slug-preview');
    expect(html).toContain('for="project-name"');
    expect(html).toContain('for="project-desc"');
    expect(html).not.toContain("name=\"slug\" required");
  });

  it("champs labellisés, aide, erreur alert cachée, actions de navigation", () => {
    expect(html).toContain('for="project-slug"');
    expect(html).toContain('for="project-repository"');
    expect(html).toContain('name="repository"');
    expect(html).toContain('id="project-create-error"');
    expect(html).toContain("hidden");
    expect(html).toContain("Annuler");
    expect(html).toContain("Retour");
    expect(html).toContain("Continuer");
    expect(html).toContain("Créer le projet");
    expect(html).toContain("Un envoi répété ne crée pas de doublon.");
    expect(html).toContain("Mode Expert");
  });

  it("échappe le contenu (jamais de handler inline)", () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });
});

describe("projects.css responsive", () => {
  const css = readFileSync(join(__dirname, "projects.css"), "utf-8");

  it("grille de cartes fluide et colonne unique sur mobile", () => {
    expect(css).toMatch(/\.projects-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit/i);
    expect(css).toMatch(/@media[^{]*max-width:\s*640px/);
  });

  it("aucun style inline attendu : classes seules", () => {
    expect(css).not.toContain("<style");
  });
});
