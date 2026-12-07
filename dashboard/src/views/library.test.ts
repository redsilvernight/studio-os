/**
 * UI-7 — Bibliothèque : trouver, comprendre, lire, gérer.
 *
 * DOM-free (vitest, environnement node) : assertions sur les chaînes
 * produites + lecture statique de library.css pour le responsive.
 * Les routes (#/connaissances/savoir-faire, #/connaissances/savoir-faire/<kind>, #/connaissances/savoir-faire/<kind>/<id>) et les
 * contrats d'API sont inchangés — seuls les rendus sont refondus.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { scopeLabel } from "../libraryFormat";
import {
  createFormFieldsHtml,
  dependenciesTableHtml,
  dependencyUpdatesHtml,
  workProfilePackPreviewHtml,
  filterLibraryResources,
  inspectorLinkHtml,
  kindFr,
  LIBRARY_KIND_FR,
  libraryDetailHtml,
  libraryKindPageHtml,
  libraryRootHtml,
  librarySyncNoticeHtml,
  libraryTabsHtml,
  locksTableHtml,
  resourcesTableHtml,
  shadowNoteHtml,
  statusLabelFr,
  versionContentHtml,
  versionsTableHtml,
  type LibraryListState,
} from "./library";
import type { LibraryProjectLock, LibraryResource, LibraryVersion } from "../libraryApi";
import type { SkillsSyncStatus } from "../skillsApi";

it("explains pinned update previews and escapes definition content", () => {
  const html = dependencyUpdatesHtml({ resource_id: "source", version: 1, mutates: false, offset: 0, additional_available: 1, items: [{ resource_id: "target", scope: "studio", pinned_version: 1, active_version: 2, deprecated: false, update_available: true, suggested_pin: { resource_id: "target", kind: "rule", stable_key: "<script>bad</script>", version: 2 } }] });
  expect(html).toContain("lecture seule");
  expect(html).toContain("épinglée v1, active v2");
  expect(html).toContain('data-dependency-next="1"');
  expect(html).not.toContain("<script>");
});

it("shows a pack preview as non-authoritative and escapes references", () => {
  const html = workProfilePackPreviewHtml({ accepted: false, authoritative: false, mutates: false, format: "studio.work-profile-pack-preview/v1", observed: [{ kind: "agent_definition", resource_id: "id", stable_key: "<script>", version: 1 }], issues: [], profile: { contract_version: 1, stable_key: "sample", authoritative: false, accepted: false, elements: [], permissions: [], effective_permissions: [], refusals: [] } });
  expect(html).toContain("Composition conforme");
  expect(html).toContain("La machine garde la décision finale");
  expect(html).not.toContain("<script>");
});

const resource = (overrides: Partial<LibraryResource>): LibraryResource =>
  ({
    id: "11111111-1111-4111-8111-111111111111",
    kind: "rule",
    stable_key: "coding-standard",
    scope: "studio",
    status: "active",
    active_version: 2,
    owner_user_id: null,
    project_id: null,
    created_by_user_id: null,
    version: 3,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    ...overrides,
  }) as unknown as LibraryResource;

const version = (content: Record<string, unknown>, overrides: Partial<LibraryVersion> = {}): LibraryVersion =>
  ({
    id: "22222222-2222-4222-8222-222222222222",
    resource_id: "11111111-1111-4111-8111-111111111111",
    version: 2,
    title: "Coding standard v2",
    description: null,
    content,
    dependencies: [],
    created_by_user_id: null,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  }) as unknown as LibraryVersion;

const blank: LibraryListState = { query: "", scope: "all", status: "all" };

/* ---------------- Racine : catégories réelles, français, calme ---------------- */

describe("libraryRootHtml (page #/connaissances/savoir-faire)", () => {
  const html = libraryRootHtml();

  it("présente les six catégories réelles en français", () => {
    expect(LIBRARY_KIND_FR).toHaveLength(6);
    for (const entry of LIBRARY_KIND_FR) {
      expect(html).toContain(entry.plural);
      expect(html).toContain(entry.description);
    }
    expect(html).toContain("Règles");
    expect(html).toContain("Compétences");
    expect(html).toContain("Profils d'agent");
    expect(html).toContain("Méthodes");
    expect(html).toContain("Profils de modèle");
    expect(html).toContain("Automatismes");
  });

  it("chaque catégorie ouvre sa liste via une route stable", () => {
    expect(html).toContain('href="#/connaissances/savoir-faire/rules"');
    expect(html).toContain('href="#/connaissances/savoir-faire/skills"');
    expect(html).toContain('href="#/connaissances/savoir-faire/agent-definitions"');
    expect(html).toContain('href="#/connaissances/savoir-faire/workflows"');
    expect(html).toContain('href="#/connaissances/savoir-faire/model-profiles"');
    expect(html).toContain('href="#/connaissances/savoir-faire/hooks"');
  });

  it("ne montre aucune information technique au premier plan", () => {
    expect(html).not.toContain("content_schema");
    expect(html).not.toContain("stable_key");
    expect(html).not.toContain("payload");
    expect(html).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
  });

  it("titre la page en français", () => {
    expect(html).toContain("<h1>Savoir-faire</h1>");
  });

  it("garde les onglets Notes / Carte / Savoir-faire (fiche 45)", () => {
    expect(html).toContain('href="#/connaissances/notes"');
    expect(html).toContain('href="#/connaissances/carte"');
    expect(html).toContain('<a class="ds-tab" href="#/connaissances/savoir-faire" aria-current="page">Savoir-faire</a>');
    expect(html).not.toContain('href="#/connaissances/notes" aria-current="page"');
  });
});

describe("libraryTabsHtml", () => {
  it("liste les cinq catégories en français et marque la courante", () => {
    const html = libraryTabsHtml("workflows");
    expect(html).toContain(">Règles<");
    expect(html).toContain(">Compétences<");
    expect(html).toContain(">Profils d'agent<");
    expect(html).toContain(">Méthodes<");
    expect(html).toContain(">Profils de modèle<");
    expect(html).toContain('href="#/connaissances/savoir-faire/workflows"');
    expect(html).toMatch(/class="tab active" href="#\/connaissances\/savoir-faire\/workflows"/);
    expect(html).toContain('aria-current="page"');
  });
});

describe("vocabulaire français (présentation seule)", () => {
  it("ne traduit jamais les valeurs de contrat", () => {
    expect(kindFr("rule").kind).toBe("rule");
    expect(kindFr("agent_definition").slug).toBe("agent-definitions");
    expect(scopeLabel("studio")).toBe("Pour tout le studio");
    expect(scopeLabel("project")).toBe("Pour ce projet");
    expect(scopeLabel("user")).toBe("Pour moi");
    expect(statusLabelFr("draft")).toBe("Brouillon");
    expect(statusLabelFr("active")).toBe("Actif");
    expect(statusLabelFr("deprecated")).toBe("Déprécié");
  });
});

/* ---------------- Liste : nominal, recherche, filtres ---------------- */

describe("filterLibraryResources (local, données déjà chargées)", () => {
  const all = [
    resource({ stable_key: "coding-standard", scope: "studio", status: "active" }),
    resource({ stable_key: "review-helper", scope: "project", status: "draft" }),
    resource({ stable_key: "old-linter", scope: "user", status: "deprecated" }),
  ];

  it("sans filtre retourne tout dans l'ordre serveur", () => {
    expect(filterLibraryResources(all, blank)).toEqual(all);
  });

  it("cherche dans la clé stable, insensible à la casse et aux espaces", () => {
    expect(filterLibraryResources(all, { ...blank, query: "CODING" }).map((r) => r.stable_key)).toEqual([
      "coding-standard",
    ]);
    expect(filterLibraryResources(all, { ...blank, query: "  review  " }).map((r) => r.stable_key)).toEqual([
      "review-helper",
    ]);
    expect(filterLibraryResources(all, { ...blank, query: "zzz" })).toEqual([]);
  });

  it("filtre par portée et par état réellement stockés", () => {
    expect(filterLibraryResources(all, { ...blank, scope: "project" }).map((r) => r.stable_key)).toEqual([
      "review-helper",
    ]);
    expect(filterLibraryResources(all, { ...blank, status: "deprecated" }).map((r) => r.stable_key)).toEqual([
      "old-linter",
    ]);
  });

  it("combine recherche et filtres", () => {
    expect(
      filterLibraryResources(all, { query: "e", scope: "all", status: "active" }).map((r) => r.stable_key),
    ).toEqual(["coding-standard"]);
  });
});

describe("libraryKindPageHtml (liste #/connaissances/savoir-faire/<kind>)", () => {
  const all = [
    resource({ stable_key: "coding-standard", scope: "studio", status: "active", active_version: 2 }),
    resource({ stable_key: "review-helper", scope: "project", status: "draft", active_version: 0 }),
  ];

  it("affiche l'en-tête FR, la création et la barre de recherche locale", () => {
    const html = libraryKindPageHtml("rule", all, blank);
    expect(html).toContain("<h1>Règles</h1>");
    expect(html).toContain("Créer un élément");
    expect(html).toContain("Connaissances / Savoir-faire");
    expect(html).toContain('role="search"');
    expect(html).toContain("Rechercher par clé stable");
    expect(html).toContain("2 éléments affichés sur 2 chargés");
    expect(html).toContain("recherche et filtres locaux");
  });

  it("garde les onglets Notes / Carte / Savoir-faire sur une liste de catégorie", () => {
    const html = libraryKindPageHtml("rule", [], blank);
    expect(html).toContain('<a class="ds-tab" href="#/connaissances/notes">Notes</a>');
    expect(html).toContain('<a class="ds-tab" href="#/connaissances/carte">Carte</a>');
    expect(html).toContain('href="#/connaissances/savoir-faire" aria-current="page"');
  });

  it("présente une liste documentaire : clé stable, portée, état, version active", () => {
    const html = libraryKindPageHtml("rule", all, blank);
    expect(html).toContain("coding-standard");
    expect(html).toContain("Pour tout le studio");
    expect(html).toContain("Actif");
    expect(html).toContain("Version active : v2");
    expect(html).toContain("Brouillon");
    expect(html).toContain("Aucune version activée");
    expect(html).toContain("#/connaissances/savoir-faire/rules/11111111-1111-4111-8111-111111111111");
    expect(html).not.toContain("<table");
  });

  it("ne montre aucune information technique au premier plan", () => {
    const html = libraryKindPageHtml("rule", all, blank);
    const [foreground] = html.split("Informations techniques");
    expect(foreground ?? html).not.toContain("content_schema");
    expect(foreground ?? html).not.toContain("payload");
    expect(html).not.toContain("11111111-1111-4111-8111-111111111111".slice(0, 36).replace(/-/g, "") + "x");
    // L'UUID complet n'est présent que dans le href de navigation, jamais en texte.
    expect(html).not.toContain(">11111111-1111-4111-8111-111111111111<");
  });

  it("distingue vide réel et aucun résultat de recherche", () => {
    expect(libraryKindPageHtml("rule", [], blank)).toContain("Aucune règle");
    expect(libraryKindPageHtml("rule", [], blank)).not.toContain("Aucun résultat");
    const noResult = libraryKindPageHtml("rule", all, { ...blank, query: "zzz" });
    expect(noResult).toContain("Aucun résultat pour cette recherche");
    expect(noResult).not.toContain("coding-standard");
  });

  it("propose portée, état et réinitialisation", () => {
    const html = libraryKindPageHtml("rule", all, blank);
    expect(html).toContain('id="library-scope"');
    expect(html).toContain('id="library-status"');
    expect(html).toContain('id="library-reset"');
    expect(html).toContain("Réinitialiser");
  });
});

describe("resourcesTableHtml", () => {
  it("rend une liste documentaire liée au détail, avec état vide contextualisé", () => {
    const html = resourcesTableHtml([resource({})]);
    expect(html).toContain("coding-standard");
    expect(html).toContain("#/connaissances/savoir-faire/rules/11111111-1111-4111-8111-111111111111");
    expect(html).toContain("Actif");
    expect(resourcesTableHtml([])).toContain("Aucune ressource");
  });

  it("alerte le propriétaire d'un override dont la base commune a changé, sans appliquer rien", () => {
    const html = resourcesTableHtml([
      resource({ scope: "user", base_update_available: true, base_active_version: 3 }),
    ]);
    expect(html).toContain("Base commune mise à jour");
    expect(html).toContain("commun actif v3");
    expect(html).toContain("Rien n'est appliqué automatiquement");
    expect(html).toContain("data-library-base-update");
  });

  it("reste silencieux quand la base de l'override est à jour", () => {
    const html = resourcesTableHtml([resource({ scope: "user", base_update_available: false })]);
    expect(html).not.toContain("Base commune mise à jour");
  });
});

/* ---------------- Shadowing : signalé, jamais décidé ---------------- */

describe("shadowNoteHtml", () => {
  it("reste silencieux quand chaque clé vit dans une seule portée", () => {
    expect(shadowNoteHtml([resource({ stable_key: "a" }), resource({ stable_key: "b" })])).toBe("");
  });

  it("signale en français sans désigner de gagnant, avec lien Inspecteur", () => {
    const html = shadowNoteHtml([
      resource({ stable_key: "a", scope: "user" }),
      resource({ stable_key: "a", scope: "studio" }),
    ]);
    expect(html).toContain("Plusieurs portées");
    expect(html).toContain("ne choisit pas");
    expect(html).toContain("#/reglages/avance/inspecteur");
    expect(html).toContain('role="note"');
  });
});

/* ---------------- Création : contrat préservé, champs par kind ---------------- */

describe("portée Studio réservée aux admins (P70a)", () => {
  it("masque la portée Studio du formulaire de création pour un non-admin", () => {
    expect(createFormFieldsHtml("rule", false)).not.toContain('<option value="studio">');
    expect(createFormFieldsHtml("rule", false)).toContain('<option value="project">');
    expect(createFormFieldsHtml("rule", true)).toContain('<option value="studio">');
  });

  it("retire activation, dépréciation et nouvelle version d'une ressource Studio pour un non-admin", () => {
    const studio = resource({ scope: "studio" });
    const locked = libraryDetailHtml(studio, [], [], [], false);
    expect(locked).toContain("data-library-studio-locked");
    expect(locked).not.toContain("data-activate");
    expect(locked).not.toContain("data-deprecate");
    expect(locked).not.toContain('id="library-version-new"');
    const admin = libraryDetailHtml(studio, [], [], [], true);
    expect(admin).not.toContain("data-library-studio-locked");
    expect(admin).toContain("data-activate");
    expect(admin).toContain('id="library-version-new"');
  });

  it("garde les actions d'une ressource de projet pour un non-admin", () => {
    const html = libraryDetailHtml(resource({ scope: "project" }), [], [], [], false);
    expect(html).toContain("data-activate");
    expect(html).toContain('id="library-version-new"');
  });
});

describe("createFormFieldsHtml (POST /library, Idempotency-Key par tentative)", () => {
  it("conserve les noms de champs du contrat pour les règles", () => {
    const html = createFormFieldsHtml("rule");
    expect(html).toContain('name="stable_key"');
    expect(html).toContain('name="scope"');
    expect(html).toContain('name="project_id"');
    expect(html).toContain('name="title"');
    expect(html).toContain('name="description"');
    expect(html).toContain('name="text"');
    expect(html).toContain("Informations principales");
    expect(html).toContain("Paramètres avancés");
  });

  it("adapte les champs au kind sans masquer le contrat", () => {
    expect(createFormFieldsHtml("agent_definition")).toContain('name="summary"');
    expect(createFormFieldsHtml("model_profile")).toContain('name="reasoning"');
    expect(createFormFieldsHtml("workflow")).toContain('name="summary"');
    const workflow = createFormFieldsHtml("workflow");
    expect(workflow).toContain("Participants");
    expect(workflow).toContain("Entrées du flux");
  });

  it("garde les erreurs accessibles et la mention de non-duplication", () => {
    const html = createFormFieldsHtml("rule");
    expect(html).toContain('data-msg');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Un envoi répété ne crée pas de doublon.");
  });
});

/* ---------------- Détail : lecture d'abord, technique repliée ---------------- */

describe("libraryDetailHtml (#/connaissances/savoir-faire/<kind>/<id>)", () => {
  const versions = [
    version({ content_schema: "studio.library.rule/v1", text: "Always verify." }, { version: 1, title: "Coding standard v1" }),
    version({ content_schema: "studio.library.rule/v1", text: "Always verify twice." }, { version: 2, title: "Coding standard v2" }),
  ];

  it("titre avec le contenu courant, UUID relégué aux détails repliés", () => {
    const html = libraryDetailHtml(resource({}), versions, [], []);
    expect(html).toContain("Coding standard v2");
    expect(html).toContain("Always verify twice.");
    expect(html).toContain("Contenu actuel — v2");
    // L'UUID complet n'apparaît qu'après le repli « Informations techniques ».
    const [reading, tech] = html.split("Informations techniques");
    expect(reading ?? "").not.toContain("11111111-1111-4111-8111-111111111111");
    expect(tech ?? "").toContain("11111111-1111-4111-8111-111111111111");
  });

  it("affiche portée, état et version active en badges avec libellés", () => {
    const html = libraryDetailHtml(resource({}), versions, [], []);
    expect(html).toContain("Pour tout le studio");
    expect(html).toContain("Actif");
    expect(html).toContain("Version active : v2");
    expect(html).toContain("← Retour aux règles");
  });

  it("signale la base commune périmée en lecture seule sur le détail de l'override", () => {
    const html = libraryDetailHtml(
      resource({ scope: "user", base_update_available: true, base_active_version: 4 }),
      versions,
      [],
      [],
    );
    expect(html).toContain("Base commune mise à jour");
    expect(html).toContain("commun actif v4");
    expect(html).toContain("Rien n'est appliqué automatiquement");
    expect(html).toContain("data-library-base-update");
  });

  it("replie les détails techniques par défaut", () => {
    const html = libraryDetailHtml(resource({}), versions, [], []);
    expect(html).toContain("<details");
    expect(html).toContain("Informations techniques");
    expect(html).toContain("content_schema");
    expect(html).toContain("studio.library.rule/v1");
    // Technique après le contenu de lecture.
    expect(html.indexOf("Contenu actuel")).toBeLessThan(html.indexOf("Informations techniques"));
  });

  it("garde l'historique accessible sans dominer : versions repliables, active ouverte", () => {
    const html = libraryDetailHtml(resource({}), versions, [], []);
    expect(html).toContain("Historique des versions");
    expect(html).toContain("2 versions");
    expect(html).toContain("Coding standard v1");
    expect(html).toContain("Always verify.");
    expect(html).toMatch(/<details class="library-version" open>/);
  });

  it("préserve Activate / Deprecate / nouvelle version / verrous avec leurs contrats", () => {
    const html = libraryDetailHtml(resource({}), versions, [], []);
    expect(html).toContain("Activer une version");
    expect(html).toContain('name="version"');
    expect(html).toContain("Déprécier");
    expect(html).toContain("+ Nouvelle version");
    expect(html).toContain('name="version_title"');
    expect(html).toContain("Versions figées du projet");
    expect(html).toContain("n'empêche jamais d'enregistrer votre travail");
    expect(html).toContain('name="lock_project_id"');
    expect(html).toContain('name="lock_version"');
  });

  it("signale le shadowing de la ressource quand il existe, silencieux sinon", () => {
    const shadowed = libraryDetailHtml(
      resource({}),
      versions,
      [],
      [resource({}), resource({ id: "99999999-9999-4999-8999-999999999999", scope: "project" })],
    );
    expect(shadowed).toContain("plusieurs portées");
    expect(shadowed).toContain("Diagnostic");
    expect(libraryDetailHtml(resource({}), versions, [], [resource({})])).not.toContain("plusieurs portées");
  });

  it("affiche les verrous filtrés à la ressource avec action de libération", () => {
    const lock = {
      id: "33333333-3333-4333-8333-333333333333",
      project_id: "44444444-4444-4444-8444-444444444444",
      resource_id: "11111111-1111-4111-8111-111111111111",
      locked_version: 2,
      created_by_user_id: null,
      created_at: "2026-01-01T00:00:00Z",
    } as unknown as LibraryProjectLock;
    const html = libraryDetailHtml(resource({}), versions, [lock], []);
    expect(html).toContain("v2");
    expect(html).toContain('data-release-lock="33333333-3333-4333-8333-333333333333"');
    expect(html).toContain("Libérer");
  });

  it("gère l'absence de version active sans inventer de contenu", () => {
    const html = libraryDetailHtml(resource({ active_version: 0 }), [], [], []);
    expect(html).toContain("Aucune version activée");
    expect(html).toContain("Aucune version enregistrée.");
  });
});

describe("inspectorLinkHtml (deep link, agent-definitions uniquement)", () => {
  it("propose « Inspecter la résolution » pour les définitions d'agents", () => {
    const html = inspectorLinkHtml(resource({ kind: "agent_definition", stable_key: "review-agent" }));
    expect(html).toContain("Inspecter la résolution");
    expect(html).toContain("#/reglages/avance/inspecteur/review-agent");
    expect(html).not.toContain("Open stableKey");
  });

  it("ne propose rien pour les autres kinds", () => {
    expect(inspectorLinkHtml(resource({ kind: "rule" }))).toBe("");
    expect(inspectorLinkHtml(resource({ kind: "workflow" }))).toBe("");
  });
});

/* ---------------- Contenus par kind : cohérents, jamais uniformisés ---------------- */

describe("versionContentHtml", () => {
  it("rend le texte règle / compétence lisible et échappé, sans schéma au premier plan", () => {
    const html = versionContentHtml("rule", version({ content_schema: "studio.library.rule/v1", text: "<b>be safe</b>" }));
    expect(html).toContain("&lt;b&gt;be safe&lt;/b&gt;");
    expect(html).not.toContain("<b>be safe</b>");
    expect(html).not.toContain("content_schema");
  });

  it("rend l'identité d'une profil d'agent de façon structurée", () => {
    const html = versionContentHtml(
      "agent_definition",
      version({ content_schema: "studio.library.agent_definition/v1", summary: "Reviews", intended_use: "Relire" }),
    );
    expect(html).toContain("Reviews");
    expect(html).toContain("Relire");
    expect(html).toContain("Usage prévu");
  });

  it("affiche les exigences d'un profil sans jamais statuer sur la compatibilité", () => {
    const html = versionContentHtml(
      "model_profile",
      version({ content_schema: "studio.library.model_profile/v1", requirements: { coding: true } }),
    );
    expect(html).toContain("Code");
    expect(html).toContain("Inspecteur");
    expect(html).not.toContain("Compatible");
    expect(html).not.toContain("compatible");
    expect(html).not.toMatch(/score/i);
  });

  it("rend participants et enchaînement déclaré d'un flux, sans graphique inventé", () => {
    const html = versionContentHtml(
      "workflow",
      version({
        content_schema: "studio.library.workflow/v1",
        participants: [
          { participant_id: "implementer", agent_stable_key: "impl", depends_on: [], inputs: [], outputs: [] },
          { participant_id: "tester", agent_stable_key: "test", depends_on: ["implementer"], inputs: [], outputs: [] },
        ],
        inputs: [],
        outputs: [],
      }),
    );
    expect(html).toContain("implementer");
    expect(html).toContain("tester");
    expect(html).toContain("implementer → tester");
    expect(html).toContain("n'exécute jamais");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<canvas");
  });

  it("dégrade proprement un contenu de flux non canonique", () => {
    expect(versionContentHtml("workflow", version({}))).toContain("non canonique");
  });
});

/* ---------------- Versions, dépendances, verrous ---------------- */

describe("versionsTableHtml", () => {
  it("liste la plus récente d'abord avec la version active marquée", () => {
    const html = versionsTableHtml(
      [version({}, { version: 1, title: "v1" }), version({}, { version: 2, title: "Coding standard v2" })],
      2,
    );
    expect(html).toContain("Active");
    expect(html.indexOf("Coding standard v2")).toBeLessThan(html.indexOf("v1"));
  });
});

describe("locksTableHtml", () => {
  it("explique le sens utilisateur et rend version figée + libération", () => {
    const lock = {
      id: "33333333-3333-4333-8333-333333333333",
      project_id: "44444444-4444-4444-8444-444444444444",
      resource_id: "11111111-1111-4111-8111-111111111111",
      locked_version: 2,
      created_by_user_id: null,
      created_at: "2026-01-01T00:00:00Z",
    } as unknown as LibraryProjectLock;
    const html = locksTableHtml([lock]);
    expect(html).toContain("v2");
    expect(html).toContain("figée");
    expect(html).toContain('data-release-lock="33333333-3333-4333-8333-333333333333"');
    expect(locksTableHtml([])).toContain("Aucune version figée");
  });
});

describe("dependenciesTableHtml", () => {
  it("nomme le type épinglé, la version et la relation en français", () => {
    const html = dependenciesTableHtml([{ kind: "skill", stable_key: "code-review", version: 5, relation: "uses_skill" }]);
    expect(html).toContain("Compétence");
    expect(html).toContain("code-review");
    expect(html).toContain("v5");
    expect(html).toContain("utilise la compétence");
    expect(dependenciesTableHtml([])).toContain("Aucune dépendance");
  });
});

/* ---------------- Synchronisation locale : conflits visibles ---------------- */

describe("librarySyncNoticeHtml", () => {
  const conflict: SkillsSyncStatus = {
    state: "conflicts",
    auto_sync_enabled: true,
    last_check: "2026-01-01T00:00:00Z",
    conflicts: [".agents/rules/coding-standard.md", ".claude/agents/reviewer.md"],
  };

  it("affiche les copies modifiées à la main sans les masquer", () => {
    const html = librarySyncNoticeHtml(conflict);
    expect(html).toContain("Conflit local");
    expect(html).toContain(".agents/rules/coding-standard.md");
    expect(html).toContain(".claude/agents/reviewer.md");
    expect(html).toContain("n'ont pas été écrasées");
    expect(html).toContain('role="alert"');
  });

  it("nomme les trois familles synchronisées quand la mise à jour a réussi", () => {
    const html = librarySyncNoticeHtml({ ...conflict, state: "updated", conflicts: [] });
    expect(html).toContain("skills, règles et agents");
  });

  it("ne rend rien sans état connu", () => {
    expect(librarySyncNoticeHtml(null)).toBe("");
    expect(librarySyncNoticeHtml(undefined)).toBe("");
  });

  it("la page de liste porte l'avertissement de conflit", () => {
    const html = libraryKindPageHtml("rule", [resource({})], blank, undefined, conflict);
    expect(html).toContain("Conflit local");
  });

  it("signale une lecture de statut impossible", () => {
    expect(libraryRootHtml(null, true)).toContain('data-library-sync="unavailable"');
    expect(
      libraryKindPageHtml("rule", [resource({})], blank, undefined, null, true),
    ).toContain('data-library-sync="unavailable"');
  });
});

/* ---------------- Transverse : CSP, responsive, clavier ---------------- */

describe("transverse UI-7", () => {
  it("aucun style inline ni handler inline dans les gabarits", () => {
    const samples = [
      libraryRootHtml(),
      libraryKindPageHtml("rule", [resource({})], blank),
      libraryDetailHtml(resource({}), [version({ text: "x" })], [], []),
      createFormFieldsHtml("workflow"),
      versionContentHtml("model_profile", version({ requirements: { coding: true } })),
    ].join("\n");
    expect(samples).not.toMatch(/\sstyle\s*=/i);
    expect(samples).not.toMatch(/\son[a-z]+\s*=/i);
    expect(samples).not.toContain("javascript:");
  });

  it("hiérarchie de titres, live regions et clavier (details natifs, labels, focus)", () => {
    const detail = libraryDetailHtml(resource({}), [version({ text: "x" })], [], []);
    expect(detail).toContain("<h1>");
    expect(detail).toContain("<h2>Contenu actuel");
    expect(detail).toContain("<h2>Historique des versions");
    expect(detail).toContain('role="alert"');
    expect(detail).toContain("<details");
    expect(detail).toContain("<summary>");
    // La live region du compteur vit sur la liste (recherche locale).
    expect(libraryKindPageHtml("rule", [resource({})], blank)).toContain('aria-live="polite"');
    expect(createFormFieldsHtml("rule")).toContain("<label");
  });

  it("statuts jamais couleur seule (libellé explicite systématique)", () => {
    const list = libraryKindPageHtml(
      "rule",
      [resource({ status: "active" }), resource({ status: "deprecated" })],
      blank,
    );
    expect(list).toContain("Actif");
    expect(list).toContain("Déprécié");
  });

  it("library.css : responsive sans scroll global, modale contenue", () => {
    const css = readFileSync(join(__dirname, "library.css"), "utf-8");
    expect(css).toContain("@media (max-width: 640px)");
    expect(css).toContain("grid-template-columns: 1fr");
    expect(css).not.toContain("overflow-x: auto");
    expect(css).toContain("min-width: 200px");
  });
});

describe("Savoir-faire : création en deux temps, titres lisibles, sans UUID", () => {
  it("le bouton Créer de la page d'accueil ouvre d'abord le choix de la famille (6 familles)", () => {
    const html = libraryRootHtml();
    expect(html).toContain('id="library-new"');
    expect(html).toContain("Que voulez-vous créer ?");
    expect(html.match(/data-create-family="/g)).toHaveLength(6);
    expect(html).toContain('data-create-family="hooks"');
  });

  it("affiche le titre lisible, la clé stable en second plan, et le retrouve par la recherche", () => {
    const contents = new Map([["11111111-1111-4111-8111-111111111111", { title: "Style de code", summary: null }]]);
    const html = resourcesTableHtml([resource({})], contents);
    expect(html).toContain("Style de code");
    expect(html).toContain("Identifiant : <code");
    const state: LibraryListState = { query: "style de", scope: "all", status: "all" };
    expect(filterLibraryResources([resource({})], state, contents)).toHaveLength(1);
    expect(filterLibraryResources([resource({})], state)).toHaveLength(0);
  });

  it("choisit le projet par son nom, sans champ d'identifiant", () => {
    const html = createFormFieldsHtml("rule", true, [{ id: "22222222-2222-4222-8222-222222222222", name: "Atelier" }]);
    expect(html).toContain('<select name="project_id">');
    expect(html).toContain(">Atelier</option>");
    expect(html).not.toContain('placeholder="uuid"');
    expect(libraryDetailHtml(resource({}), [], [], [], true, null, [{ id: "p", name: "Atelier" }])).toContain('name="lock_project_id"');
    expect(libraryDetailHtml(resource({}), [], [], [])).not.toContain('placeholder="uuid"');
  });
});
