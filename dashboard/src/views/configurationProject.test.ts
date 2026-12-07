import { afterEach, describe, expect, it } from "vitest";
import { resetActorNames, setActorNames } from "../actorNames";
import type { RuntimeBinding } from "../bindingsApi";
import type { LibraryProjectLock, LibraryResource } from "../libraryApi";
import type { RuntimeCapabilities, RuntimeTarget } from "../libraryFormat";
import {
  PROJECT_LOCK_HELP,
  PROJECT_OVERRIDE_SECTIONS,
  lockableResources,
  projectBindingSectionHtml,
  projectConfigHeading,
  projectLockFormHtml,
  projectLocksListHtml,
  projectResourcesTableHtml,
  projectSelectorHtml,
  projectTabsHtml,
} from "./configuration";

const caps = (overrides: Partial<RuntimeCapabilities> = {}): RuntimeCapabilities => ({
  coding: false,
  tools: [],
  local: false,
  ...overrides,
});

const target = (overrides: Partial<RuntimeTarget>): RuntimeTarget =>
  ({ capabilities: caps(), ...overrides }) as RuntimeTarget;

const resource = (overrides: Partial<LibraryResource> = {}): LibraryResource => ({
  id: "resource-1",
  kind: "skill",
  stable_key: "review-helper",
  scope: "project",
  status: "active",
  active_version: 2,
  owner_user_id: "owner-1",
  project_id: "project-1",
  created_by_user_id: "owner-1",
  base_update_available: false,
  base_active_version: null,
  created_at: "2026-10-11T10:00:00Z",
  updated_at: "2026-10-11T10:00:00Z",
  version: 1,
  ...overrides,
});

const lock = (overrides: Partial<LibraryProjectLock> = {}): LibraryProjectLock => ({
  id: "lock-1",
  project_id: "project-1",
  resource_id: "resource-1",
  locked_version: 2,
  created_by_user_id: "user-1",
  created_at: "2026-10-11T10:00:00Z",
  ...overrides,
});

const binding = (overrides: Partial<RuntimeBinding> = {}): RuntimeBinding => ({
  id: "binding-1",
  level: "project_override",
  owner_user_id: "owner-1",
  project_id: "project-1",
  target_kind: "agent_definition",
  target_stable_key: "review-helper",
  target: target({ runtime_id: "runtime-1", harness_ref: "claude-code" }),
  created_at: "2026-10-11T10:00:00Z",
  ...overrides,
});

afterEach(() => {
  resetActorNames();
});

describe("projectConfigHeading", () => {
  it("affiche le nom du projet, jamais son UUID", () => {
    setActorNames(null, null, [{ id: "project-1", name: "Studio Alpha" }]);
    expect(projectConfigHeading("project-1")).toBe("Studio Alpha");
    expect(projectConfigHeading("project-inconnu")).toBe("Projet sans nom");
    expect(projectConfigHeading("project-inconnu")).not.toContain("project-inconnu");
  });

  it("sans projet, garde un titre générique", () => {
    expect(projectConfigHeading(null)).toBe("Réglages du projet");
  });
});

describe("projectTabsHtml", () => {
  it("nomme les trois onglets attendus, une seule barre", () => {
    const html = projectTabsHtml("locks");
    expect(html.match(/class="tab[ "]/g)).toHaveLength(3);
    expect(html).toContain("Ressources du projet");
    expect(html).toContain("Versions figées");
    expect(html).toContain("Moteurs affectés");
    expect(html).toContain('href="#/reglages/avance/projet/resources"');
    expect(html).toContain('class="tab active" href="#/reglages/avance/projet/locks"');
    expect(html.replace(/<[^>]+>/g, "")).not.toMatch(/verrou|override/i);
  });
});

describe("projectSelectorHtml", () => {
  const choices = [
    { id: "project-1", name: "Studio Alpha" },
    { id: "project-2", name: "Atelier" },
  ];

  it("choisit un projet par son nom, sans champ UUID", () => {
    const html = projectSelectorHtml("project-1", choices);
    expect(html).toContain('<select class="ds-select" id="settings-project-select" name="project_id">');
    expect(html).toContain('<option value="project-1" selected>Studio Alpha</option>');
    expect(html).toContain('<option value="project-2">Atelier</option>');
    expect(html).toContain("Choisissez un projet…");
    expect(html).not.toContain('placeholder="uuid"');
    expect(html).not.toContain('type="text"');
  });

  it("sans projet, invite à en choisir un avec le sélecteur", () => {
    const html = projectSelectorHtml(null, choices);
    expect(html).toContain("Choisissez un projet pour voir ses ressources");
    expect(html).not.toContain('selected>Studio Alpha');
  });

  it("conserve un projet actif absent de la liste chargée", () => {
    const html = projectSelectorHtml("project-3", choices);
    expect(html).toContain('value="project-3" selected');
    expect(html).toContain("Projet sans nom");
  });
});

describe("projectLocksListHtml", () => {
  it("affiche Nom · figée en vN · par X · date, avec « Libérer… »", () => {
    const html = projectLocksListHtml([lock()], [resource()]);
    expect(html).toContain("review-helper");
    expect(html).toContain("figée en v2");
    expect(html).toContain("par Un membre de l'équipe");
    expect(html).toContain("Libérer…");
    expect(html).toContain("2026");
  });

  it("garde les identifiants dans « Détails techniques »", () => {
    const html = projectLocksListHtml([lock()], [resource()]);
    const visible = html.slice(0, html.indexOf("<details"));
    expect(visible).not.toContain("resource-1");
    expect(visible).not.toContain("lock-1");
    const details = html.slice(html.indexOf("<details"));
    expect(details).toContain("Détails techniques");
    expect(details).toContain("resource-1");
    expect(details).toContain("lock-1");
    expect(details).toContain("project-1");
  });

  it("nomme honnêtement une ressource absente de la liste", () => {
    const html = projectLocksListHtml([lock({ resource_id: "resource-inconnu" })], []);
    expect(html).toContain("Ressource sans nom");
  });

  it("a un état vide explicite", () => {
    expect(projectLocksListHtml([], [])).toContain("Aucune version figée pour ce projet.");
  });
});

describe("lockableResources", () => {
  it("keeps studio, user and own-project resources, drops other projects' ones", () => {
    const studio = resource({ id: "r-studio", scope: "studio", project_id: null });
    const user = resource({ id: "r-user", scope: "user", project_id: null });
    const own = resource({ id: "r-own" });
    const other = resource({ id: "r-other", project_id: "project-2" });
    expect(lockableResources([studio, user, own, other], "project-1").map((r) => r.id)).toEqual(["r-studio", "r-user", "r-own"]);
  });

  it("names a lock on a studio resource and offers it in the form", () => {
    const studio = resource({ id: "r-studio", stable_key: "studio-rule", scope: "studio", project_id: null });
    const lockable = lockableResources([studio], "project-1");
    expect(projectLocksListHtml([lock({ resource_id: "r-studio" })], lockable)).toContain("studio-rule");
    expect(projectLockFormHtml(lockable)).toContain('value="r-studio">studio-rule');
  });
});

describe("projectLockFormHtml", () => {
  it("fige une ressource choisie par son nom, à une version ≥ 1", () => {
    const html = projectLockFormHtml([resource(), resource({ id: "resource-2", stable_key: "build-helper" })]);
    expect(html).toContain('<select class="ds-select" name="resource_id" required>');
    expect(html).toContain(">review-helper</option>");
    expect(html).toContain(">build-helper</option>");
    expect(html).toMatch(/name="lock_version" type="number" min="1"/);
    expect(html).toContain(">Figer</button>");
    expect(html).not.toContain('placeholder="uuid"');
  });

  it("n'affiche pas de formulaire sans ressource à figer", () => {
    const html = projectLockFormHtml([]);
    expect(html).toContain("Aucune ressource à figer");
    expect(html).not.toContain("<form");
  });
});

describe("projectResourcesTableHtml", () => {
  it("emploie le vocabulaire de portée attendu", () => {
    const html = projectResourcesTableHtml([
      resource(),
      resource({ id: "resource-2", stable_key: "studio-rule", scope: "studio" }),
      resource({ id: "resource-3", stable_key: "my-rule", scope: "user" }),
    ]);
    expect(html).toContain(">Ressource</th>");
    expect(html).toContain("Pour tout le studio");
    expect(html).toContain("Pour ce projet");
    expect(html).toContain("Pour moi");
  });
});

describe("projectBindingSectionHtml", () => {
  it("affiche les trois portées avec leur état vide", () => {
    for (const section of PROJECT_OVERRIDE_SECTIONS) {
      const html = projectBindingSectionHtml(section, [], null);
      expect(html).toContain(section.title);
      expect(html).toContain(section.empty);
      expect(html).toContain("Aucune entrée");
    }
    expect(PROJECT_OVERRIDE_SECTIONS.map((section) => section.title)).toEqual([
      "Pour ce projet",
      "Par défaut du projet",
      "Par défaut du studio",
    ]);
  });

  it("signale une section indisponible sans masquer l'erreur", () => {
    const html = projectBindingSectionHtml(PROJECT_OVERRIDE_SECTIONS[0]!, null, "Réseau indisponible");
    expect(html).toContain("Section indisponible.");
    expect(html).toContain("Réseau indisponible");
  });

  it("liste un moteur affecté avec ses détails techniques", () => {
    const html = projectBindingSectionHtml(PROJECT_OVERRIDE_SECTIONS[0]!, [binding()], null);
    expect(html).toContain("review-helper");
    expect(html).toContain("claude-code");
    expect(html).toContain("<details");
    expect(html.slice(html.indexOf("<details"))).toContain("binding-1");
  });
});

describe("texte d'aide", () => {
  it("explique qu'une version figée ne décide pas la version utilisée", () => {
    expect(PROJECT_LOCK_HELP).toBe(
      "Une version figée garde une ressource à une version précise pour ce projet. La version réellement utilisée reste décidée par le serveur.",
    );
  });
});
