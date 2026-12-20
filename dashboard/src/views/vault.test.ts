/**
 * P14 — Vault : liste par portée + recherche/filtres serveur, détail rendu
 * de façon sûre, décision limitée par le rôle, historique des versions.
 *
 * DOM-free (vitest, environnement node) : assertions sur les chaînes produites
 * + lecture statique de vault.css. Aucune requête n'est émise ici.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useStudioRole } from "../testSupport/studioRole";
import {
  canDecideVaultNote,
  parseVaultAnchor,
  sortVaultNotes,
  VAULT_SORT_LABEL,
  VAULT_STATUS_LABEL,
  VAULT_SUBTITLE,
  VAULT_TREE_LIMIT,
  VAULT_TYPE_LABEL,
  vaultDecideDialogHtml,
  vaultDecisionActionsHtml,
  vaultDetailHtml,
  vaultExcerpt,
  vaultItemHtml,
  vaultListHtml,
  vaultPageHtml,
  vaultScopeLabel,
  vaultVersionsHtml,
  vaultZoneLabel,
  type VaultListState,
} from "./vault";
import type { VaultNote, VaultNoteSummary, VaultNoteVersion } from "../vaultApi";

const NOTE_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

const summary = (overrides: Partial<VaultNoteSummary> = {}): VaultNoteSummary =>
  ({
    id: NOTE_ID,
    scope: "studio",
    project_id: null,
    slug: "cache-strategy",
    readable_id: "DEC-001",
    note_type: "decision",
    title: "Stratégie de cache",
    summary: "Redis avant PostgreSQL.",
    status: "validated",
    tags: ["cache", "redis"],
    links: [],
    anchors: [],
    content_hash: "h1",
    author_type: "user",
    author_id: "a1",
    version: 2,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    ...overrides,
  }) as VaultNoteSummary;

const note = (overrides: Partial<VaultNote> = {}): VaultNote =>
  ({
    ...summary(),
    body: "# Contexte\n\n- Redis **d'abord**.\n- Jamais de cache local.",
    ...overrides,
  }) as VaultNote;

const version = (overrides: Partial<VaultNoteVersion> = {}): VaultNoteVersion =>
  ({
    note_id: NOTE_ID,
    version: 2,
    title: "Stratégie de cache",
    summary: "Redis avant PostgreSQL.",
    body: "## v2\n\nRedis d'abord.",
    status: "validated",
    tags: [],
    links: [],
    anchors: [],
    content_hash: "h2",
    change_summary: "Ajout de Redis",
    author_type: "user",
    author_id: "a1",
    created_at: "2026-01-02T00:00:00Z",
    ...overrides,
  }) as VaultNoteVersion;

const blank: VaultListState = {
  scope: "studio",
  projectId: null,
  query: "",
  noteType: "all",
  status: "all",
};

/* ---------------- Liste : portée, recherche, filtres ---------------- */

describe("vaultPageHtml (page #/connaissances/notes)", () => {
  it("bascule entre les portées studio et projet", () => {
    const studio = vaultPageHtml(blank, [], [], { searching: false });
    expect(studio).toContain('data-vault-scope="studio" checked');
    expect(studio).not.toContain('data-vault-scope="project" checked');
    expect(studio).toContain("Pour tout le studio");
    expect(studio).not.toContain('id="vault-project"');

    const project = vaultPageHtml({ ...blank, scope: "project", projectId: PROJECT_ID }, [{ id: PROJECT_ID, name: "Studi'os" } as never], [], {
      searching: false,
    });
    expect(project).toContain('id="vault-project"');
    expect(project).toContain("Studi'os");
    expect(project).toContain('data-vault-scope="project" checked');
  });

  it("filtre par type et par statut avec les libellés français réels", () => {
    const html = vaultPageHtml(blank, [], [], { searching: false });
    for (const label of Object.values(VAULT_TYPE_LABEL)) expect(html).toContain(label);
    for (const label of Object.values(VAULT_STATUS_LABEL)) expect(html).toContain(label);
    expect(html).toContain('data-vault-type="all" aria-pressed="true"');
    expect(html).toContain('id="vault-status"');
    expect(html).toContain('id="vault-query"');
    expect(html).toContain('id="vault-reset"');
  });

  it("garde les valeurs courantes sélectionnées", () => {
    const html = vaultPageHtml(
      { ...blank, noteType: "rule", status: "proposed" },
      [],
      [],
      { searching: false },
    );
    expect(html).toContain('data-vault-type="rule" aria-pressed="true"');
    expect(html).toContain('<option value="proposed" selected>');
  });

  it("offre un tri explicite et garde le choix courant", () => {
    const html = vaultPageHtml(blank, [], [], { searching: false });
    expect(html).toContain('id="vault-sort"');
    for (const label of Object.values(VAULT_SORT_LABEL)) expect(html).toContain(label);
    expect(vaultPageHtml({ ...blank, sort: "title_asc" }, [], [], { searching: false })).toContain(
      '<option value="title_asc" selected>',
    );
  });

  it("annonce les résultats et la troncature quand une recherche court", () => {
    const html = vaultPageHtml(blank, [], [summary()], { searching: true, truncated: true, total: 12 });
    expect(html).toContain("sur 12");
    expect(html).toContain("liste tronquée");
    expect(html).toContain("recherche serveur");
  });

  it("affiche un sous-titre qui ne prétend pas que tout est validé", () => {
    expect(VAULT_SUBTITLE).not.toMatch(/validée/i);
    expect(vaultPageHtml(blank, [], [], { searching: false })).toContain(VAULT_SUBTITLE);
  });

  it("annonce la suite au lieu de tronquer silencieusement à 50", () => {
    const more = vaultPageHtml(blank, [], [summary()], { searching: false, hasMore: true });
    expect(more).toContain("Afficher la suite");
    expect(more).toContain("suite disponible");
    expect(more).not.toContain("fin de la liste");
    const end = vaultPageHtml(blank, [], [summary()], { searching: false, hasMore: false });
    expect(end).toContain("fin de la liste");
    expect(end).not.toContain("Afficher la suite");
    const searchMore = vaultPageHtml(blank, [], [summary()], {
      searching: true,
      truncated: true,
      total: 112,
      hasMore: true,
    });
    expect(searchMore).toContain("sur 112");
    expect(searchMore).toContain("Afficher la suite");
  });

  it("annonce la troncature même sans total serveur (recherche sans total)", () => {
    const html = vaultListHtml([summary()], { searching: true, truncated: true, hasMore: true });
    expect(html).toContain("liste tronquée");
    expect(html).toContain("Afficher la suite");
    expect(html).not.toContain("fin de la liste");
  });

  it("dit que le filtre de type porte sur les notes chargées (arbre sans filtre serveur)", () => {
    const html = vaultPageHtml({ ...blank, noteType: "decision" }, [], [summary()], {
      searching: false,
      hasMore: false,
    });
    expect(html).toContain("Filtre de type");
  });

  it("distingue « aucun résultat » d'une portée vide", () => {
    expect(vaultPageHtml(blank, [], [], { searching: true })).toContain("Aucun résultat");
    expect(vaultPageHtml(blank, [], [], { searching: false })).toContain("Aucune note");
  });

  it("affiche l'échec de chargement sans laisser une liste vide silencieuse", () => {
    const html = vaultPageHtml(blank, [], [], { searching: false, error: "HTTP 503" });
    expect(html).toContain("Notes indisponibles.");
    expect(html).toContain("HTTP 503");
  });
});

describe("vaultItemHtml / vaultListHtml", () => {
  it("relie la note et montre portée, type, statut et version", () => {
    const html = vaultItemHtml(summary(), undefined, true);
    expect(html).toContain(`href="#/connaissances/notes/${NOTE_ID}"`);
    expect(html).toContain("Stratégie de cache");
    expect(html).toContain("cache-strategy");
    expect(html).toContain("DEC-001");
    expect(html).toContain("Studio");
    expect(html).toContain("v2");
    expect(html).toContain("Validée");
    expect(html).toContain("Décision");
  });

  it("retombe sur le slug quand le titre est vide", () => {
    expect(vaultItemHtml(summary({ title: "   " }))).toContain("cache-strategy");
  });

  it("range slug et version en détails techniques (Expert), titre et résumé d'abord", () => {
    expect(vaultItemHtml(summary())).not.toContain("Détails techniques");
    const html = vaultItemHtml(summary(), undefined, true);
    expect(html.indexOf("Stratégie de cache")).toBeLessThan(html.indexOf("Détails techniques"));
    expect(html).toContain("Détails techniques");
    expect(html).toContain("cache-strategy");
  });

  it("étiquette une note de projet « Projet »", () => {
    expect(vaultScopeLabel("project")).toBe("Projet");
    expect(vaultItemHtml(summary({ scope: "project", project_id: PROJECT_ID }))).toContain("Projet");
  });

  it("échappe les contenus venus du serveur", () => {
    const html = vaultItemHtml(summary({ title: '<img src=x onerror="alert(1)">' }));
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  it("donne un état vide explicite sans ligne factice", () => {
    const html = vaultListHtml([], { searching: false });
    expect(html).toContain("Aucune note");
    expect(html).not.toContain("<li");
  });

  it("affiche un extrait lisible et la zone projet nommée", () => {
    const html = vaultItemHtml(
      summary({ scope: "project", project_id: PROJECT_ID }),
      new Map([[PROJECT_ID, "Studi'os"]]),
    );
    expect(html).toContain("Redis avant PostgreSQL.");
    expect(html).toContain("Projet · Studi'os");
    expect(html).toContain("vault-item-excerpt");
    expect(html).toContain("vault-zone");
  });

  it("tronque proprement un résumé trop long", () => {
    const text = vaultExcerpt("a ".repeat(200));
    expect(text.length).toBeLessThanOrEqual(220);
    expect(text.endsWith("…")).toBe(true);
    expect(vaultExcerpt("  Redis   avant  PostgreSQL.  ")).toBe("Redis avant PostgreSQL.");
    expect(vaultZoneLabel(summary())).toBe("Studio");
  });
});

describe("sortVaultNotes", () => {
  const notes = [
    summary({ id: "b", title: "Bravo", updated_at: "2026-01-03T00:00:00Z" }),
    summary({ id: "a", title: "Alpha", updated_at: "2026-01-01T00:00:00Z" }),
    summary({ id: "c", title: "Charlie", updated_at: "2026-01-02T00:00:00Z" }),
  ];

  it("trie par titre sans muter l'entrée", () => {
    expect(sortVaultNotes(notes, "title_asc").map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(sortVaultNotes(notes, "title_desc").map((n) => n.id)).toEqual(["c", "b", "a"]);
    expect(notes.map((n) => n.id)).toEqual(["b", "a", "c"]);
  });

  it("trie par fraîcheur et conserve l'ordre serveur par défaut", () => {
    expect(sortVaultNotes(notes, "recent").map((n) => n.id)).toEqual(["b", "c", "a"]);
    expect(sortVaultNotes(notes, "oldest").map((n) => n.id)).toEqual(["a", "c", "b"]);
    expect(sortVaultNotes(notes).map((n) => n.id)).toEqual(["b", "a", "c"]);
  });
});

/* ---------------- Détail : rendu sûr, liens, ancres ---------------- */

describe("vaultDetailHtml", () => {
  const html = vaultDetailHtml(
    note({
      links: [{ target_note_id: "33333333-3333-4333-8333-333333333333", kind: "links_to" }],
      anchors: ["src/cache.ts"],
    }),
    "admin",
  );

  it("rend le corps Markdown échappé, jamais du HTML brut", () => {
    const hostile = vaultDetailHtml(note({ body: "# Titre\n<script>alert(1)</script>" }), null);
    expect(hostile).toContain("<h2>Titre</h2>");
    expect(hostile).not.toContain("<script>");
    expect(hostile).toContain("&lt;script&gt;");
  });

  it("rend listes et gras comme le reste du dashboard", () => {
    expect(html).toContain("<li>Redis <strong>d'abord</strong>.</li>");
    expect(html).toContain("Jamais de cache local.");
  });

  it("montre liens et ancres", () => {
    expect(html).toContain('href="#/connaissances/notes/33333333-3333-4333-8333-333333333333"');
    expect(html).toContain("src/cache.ts");
    expect(html).toContain("Renvoie vers");
  });

  it("affiche les liens par leur titre, jamais par leur UUID", () => {
    expect(html).not.toContain("<code class=\"mono\">33333333-3333-4333-8333-333333333333</code>");
    expect(html).toContain("Note liée");
  });

  it("rend les ancres cliquables sans préfixe brut", () => {
    const tasks = vaultDetailHtml(
      note({ links: [], anchors: ["task:44444444-4444-4444-4444-444444444444", "path:docs/guide.md", "  "] }),
      null,
    );
    expect(tasks).toContain('href="#/taches/44444444-4444-4444-4444-444444444444"');
    expect(tasks).toContain("Fichier lié");
    expect(tasks).toContain("docs/guide.md");
    expect(tasks).not.toContain("task:4444");
    expect(tasks).not.toContain("path:docs");
  });

  it("annonce l'absence de liens et d'ancres", () => {
    const bare = vaultDetailHtml(note({ links: [], anchors: [] }), null);
    expect(bare).toContain("Aucun lien déclaré.");
    expect(bare).toContain("Aucune ancre.");
  });

  it("replie les informations techniques", () => {
    expect(html).toContain("<details class=\"vault-tech\"");
    expect(html).toContain(NOTE_ID);
    expect(html).toContain("cache, redis");
  });

  it("dit « Notes » sur la fiche pleine page, jamais « Vault »", () => {
    expect(html).toContain("Notes / Studio");
    expect(html).toContain("← Retour aux notes");
    expect(html).not.toContain("Vault /");
    expect(html).not.toContain("Retour au vault");
  });

  it("gère une note sans tags sans casser", () => {
    expect(vaultDetailHtml(note({ tags: undefined }), null)).toContain("Mots-clés");
  });
});

/* ---------------- Décision : proposed seulement, selon le rôle ---------------- */

describe("parseVaultAnchor", () => {
  it("retire les préfixes task: et path:", () => {
    expect(parseVaultAnchor("task:abc")).toEqual({ kind: "task", taskId: "abc" });
    expect(parseVaultAnchor("path:docs/guide.md")).toEqual({ kind: "path", path: "docs/guide.md" });
    expect(parseVaultAnchor("docs/guide.md")).toEqual({ kind: "path", path: "docs/guide.md" });
    expect(parseVaultAnchor("  ")).toBeNull();
    expect(parseVaultAnchor("task:")).toBeNull();
  });
});

describe("vaultDecideDialogHtml", () => {
  const dialogs = vaultDecideDialogHtml(note({ status: "proposed" }));

  it("n'utilise jamais de popup native (ni alert ni confirm)", () => {
    for (const name of ["vault.ts", "vaultAtlas.ts"]) {
      const source = readFileSync(join(process.cwd(), "src/views", name), "utf8");
      expect(source).not.toContain("window.confirm");
      expect(source).not.toContain("window.alert");
      expect(source.match(/[^_-]confirm\(/g) ?? []).toEqual([]);
      expect(source.match(/[^_-]alert\(/g) ?? []).toEqual([]);
    }
    expect(dialogs).not.toContain("confirm(");
  });

  it("annonce que Refuser archive avant de le faire, sans popup native", () => {
    expect(dialogs).toContain("Refuser archive la note");
    expect(dialogs).toContain("notes archivées");
    expect(dialogs).toContain('role="dialog"');
    expect(dialogs).toContain("Motif (facultatif)");
    expect(dialogs).toContain('id="vault-reject-motif"');
  });

  it("demande aussi une confirmation pour Valider", () => {
    expect(dialogs).toContain("Valider cette note ?");
    expect(dialogs).toContain('data-vault-confirm="accept"');
    expect(dialogs).toContain('data-vault-confirm="reject"');
  });
});

beforeEach(() => useStudioRole("owner"));

describe("canDecideVaultNote", () => {
  it("ne tranche qu'une note proposée", () => {
    expect(canDecideVaultNote("studio", "proposed", "admin")).toBe(true);
    for (const status of ["draft", "validated", "superseded", "archived"] as const) {
      expect(canDecideVaultNote("studio", status, "admin")).toBe(false);
    }
  });

  it("réserve les notes studio aux gestionnaires du studio", () => {
    useStudioRole("member");
    expect(canDecideVaultNote("studio", "proposed", "admin")).toBe(false);
    expect(canDecideVaultNote("studio", "proposed", "developer")).toBe(false);
    expect(canDecideVaultNote("studio", "proposed", "agent")).toBe(false);
    expect(canDecideVaultNote("studio", "proposed", "readonly")).toBe(false);
    expect(canDecideVaultNote("studio", "proposed", null)).toBe(false);
  });

  it("ouvre les notes de projet à tout rôle écrivant", () => {
    useStudioRole("member");
    for (const role of ["admin", "developer", "agent"] as const) {
      expect(canDecideVaultNote("project", "proposed", role)).toBe(true);
    }
    expect(canDecideVaultNote("project", "proposed", "readonly")).toBe(false);
    expect(canDecideVaultNote("project", "proposed", null)).toBe(false);
  });
});

describe("vaultDecisionActionsHtml", () => {
  it("propose Valider et Refuser à l'admin sur une note studio proposée", () => {
    const html = vaultDecisionActionsHtml(note({ status: "proposed" }), "admin");
    expect(html).toContain(`data-vault-accept="${NOTE_ID}"`);
    expect(html).toContain(`data-vault-reject="${NOTE_ID}"`);
    expect(html).toContain("Valider");
    expect(html).toContain("Refuser");
  });

  it("n'affiche aucun bouton pour un rôle qui ne peut pas trancher", () => {
    useStudioRole("member");
    expect(vaultDecisionActionsHtml(note({ status: "proposed", scope: "studio" }), "developer")).toBe("");
    expect(vaultDecisionActionsHtml(note({ status: "proposed", scope: "project" }), "readonly")).toBe("");
    expect(vaultDecisionActionsHtml(note({ status: "proposed" }), null)).toBe("");
    expect(vaultDecisionActionsHtml(note({ status: "validated" }), "admin")).toBe("");
  });

  it("prévoit un message d'erreur après une écriture refusée", () => {
    const html = vaultDecisionActionsHtml(note({ status: "proposed" }), "admin");
    expect(html).toContain("data-vault-msg");
    expect(html).toContain('role="alert"');
    expect(html).toContain("<div data-vault-msg class=\"ds-field-error\" role=\"alert\"></div>");
  });

  it("réaffiche le message d'écriture dans le HTML rendu (409 → rechargement)", () => {
    const html = vaultDetailHtml(note({ status: "proposed" }), "admin", {
      message: "Cet élément a été modifié ailleurs. Rechargement de la dernière version…",
    });
    expect(html).toContain("modifié ailleurs");
  });

  it("échappe un message d'erreur venu du serveur", () => {
    const html = vaultDetailHtml(note({ status: "proposed" }), "admin", { message: "<script>x</script>" });
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&lt;script&gt;");
  });
});

/* ---------------- Historique des versions ---------------- */

describe("vaultVersionsHtml", () => {
  const versions = [version({ version: 1, status: "draft", body: "## v1\n\nPremier jet." }), version()];

  it("liste les versions de la plus récente à la plus ancienne", () => {
    const html = vaultVersionsHtml(versions, null);
    expect(html.indexOf("v2")).toBeLessThan(html.indexOf("v1"));
    expect(html).toContain("Brouillon");
    expect(html).toContain("Validée");
    expect(html).toContain("Ajout de Redis");
  });

  it("n'affiche le corps que de la version demandée", () => {
    const html = vaultVersionsHtml(versions, 1);
    expect(html).toContain("Premier jet.");
    expect(html).not.toContain("Redis d'abord.");
    expect(html).toContain('data-vault-show-version="1" aria-expanded="true"');
    expect(html).toContain('data-vault-show-version="2" aria-expanded="false"');
    expect(html).toContain('id="vault-version-2" hidden');
  });

  it("garde un bouton de bascule par version (clavier, aria-expanded)", () => {
    const html = vaultVersionsHtml(versions, null);
    expect(html.match(/data-vault-show-version="\d"/g) ?? []).toHaveLength(2);
    expect(html.match(/aria-controls="vault-version-\d"/g) ?? []).toHaveLength(2);
  });

  it("donne un état vide explicite", () => {
    expect(vaultVersionsHtml([], null)).toContain("Aucune version");
  });

  it("n'injecte pas le HTML d'une version historique", () => {
    const html = vaultVersionsHtml([version({ body: "<script>x</script>" })], 1);
    expect(html).not.toContain("<script>x");
  });
});

/* ---------------- Contrat de présentation ---------------- */

describe("vault.css", () => {
  const css = readFileSync(join(process.cwd(), "src/views/vault.css"), "utf8");

  it("n'utilise ni style ni script inline", () => {
    expect(css).not.toMatch(/style\s*=/);
    expect(css).not.toContain("<script");
  });

  it("passe en colonne sur petit écran", () => {
    expect(css).toContain("@media (max-width: 640px)");
  });

  it("garde des cibles cliquables d'au moins 36px", () => {
    expect(css).toContain("--ds-target-sm");
  });
});

describe("VAULT_TREE_LIMIT", () => {
  it("reste dans la plage serveur (1..200)", () => {
    expect(VAULT_TREE_LIMIT).toBeGreaterThanOrEqual(1);
    expect(VAULT_TREE_LIMIT).toBeLessThanOrEqual(200);
  });
});