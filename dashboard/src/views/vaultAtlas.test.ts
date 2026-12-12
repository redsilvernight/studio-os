import { describe, expect, it } from "vitest";
import { applyFilters, buildAtlasGraph, defaultFilters, layoutAtlas } from "../atlas/model";
import type { VaultNoteSummary } from "../vaultApi";
import {
  ATLAS_MODE_STORAGE_KEY,
  ATLAS_STATE_KEY,
  atlasDetailHtml,
  atlasLegendHtml,
  atlasPageHtml,
  atlasPerfText,
  atlasRegionsHtml,
  atlasStatusExpertHtml,
  atlasHeaderDesc,
  atlasStatusLine,
  atlasVisibleListHtml,
  readAtlasMode,
  toggleAtlasMode,
  writeAtlasMode,
} from "./vaultAtlas";

const STAMP = "2026-10-08T10:00:00Z";
const base = { scope: "studio", project_id: null, readable_id: null, summary: "", tags: [], links: [], anchors: [], version: 1, created_at: STAMP, updated_at: STAMP };
const NOTES = [
  { ...base, id: "a", slug: "a", note_type: "decision", readable_id: "DEC-0002", title: "Cache <Redis>", status: "validated", links: [{ target_note_id: "b", kind: "relates_to" }], anchors: ["task:t1"] },
  { ...base, id: "b", slug: "b", note_type: "rule", title: "Pas de secret", status: "validated" },
] as unknown as VaultNoteSummary[];

describe("vault atlas view", () => {
  const graph = buildAtlasGraph(NOTES, false);

  it("renders the mode switch, an accessible canvas and the keyboard list", () => {
    const html = atlasPageHtml(defaultFilters(), [], null);
    expect(html).toContain('href="#/connaissances/carte" aria-current="page"');
    expect(html).toMatch(/<canvas id="atlas-canvas"[^>]*tabindex="0"[^>]*aria-label=/);
    expect(html).toContain('data-atlas-toggle="superseded"');
    expect(html).not.toContain("#/graphs");
  });

  it("annonce la carte et garde une alternative clavier sans jargon", () => {
    const html = atlasPageHtml(defaultFilters(), [], null);
    expect(html).toContain("Carte des notes");
    expect(html).toContain("Cliquez une pastille");
    expect(html).toContain("Notes visibles");
    expect(html).toContain("Regroupements");
    expect(html).toContain("Plus de filtres");
    expect(html).toContain("archivées sont masquées");
  });

  it("aligne la phrase d'en-tête sur la fiche 46", () => {
    const html = atlasPageHtml(defaultFilters(), [], null);
    expect(html).toContain("Notes visibles, reliées entre elles.");
    expect(html).toContain("Cliquez une pastille pour la lire");
  });

  it("adapte la phrase d'en-tête à 0 et 1 note visible", () => {
    const view = applyFilters(graph, defaultFilters());
    const notes = view.nodes.filter((n) => n.kind === "note");
    expect(notes.length).toBeGreaterThan(1);
    const only = { ...view, clusters: [], nodes: notes.slice(0, 1) };
    expect(atlasHeaderDesc(only)).toBe("1 note visible. Cliquez la pastille pour la lire.");
    expect(atlasHeaderDesc({ ...view, clusters: [], nodes: [] })).toBe("Aucune note visible.");
  });

  it("échappe les titres et liste les correspondances d'abord", () => {
    const view = applyFilters(graph, { ...defaultFilters(), query: "secret" });
    const list = atlasVisibleListHtml(view, null);
    expect(list.indexOf("Pas de secret")).toBeLessThan(list.indexOf("Cache &lt;Redis&gt;"));
    expect(list).not.toContain("<Redis>");
  });

  it("réduit la ligne d'état et replie le détail en expert", () => {
    const view = applyFilters(graph, { ...defaultFilters(), query: "secret" });
    expect(atlasStatusLine(view, graph)).toBe("2 notes visibles.");
    expect(atlasHeaderDesc(view)).toBe("2 notes visibles, reliées entre elles. Cliquez une pastille pour la lire.");
    expect(atlasStatusExpertHtml(view, graph)).toContain("1 correspondance");
  });

  it("details a note with neighbors, link kinds and an open link", () => {
    const html = atlasDetailHtml(graph, "a");
    expect(html).toContain("DEC-0002");
    expect(html).toContain('href="#/connaissances/notes/a"');
    expect(html).toContain("Pas de secret");
    expect(html).toContain("en rapport");
    expect(html).toContain('data-atlas-pick="anchor:task:t1"');
    expect(html).toContain("Ouvrir la note");
    expect(html).toContain("Notes reliées");
    expect(html).not.toContain("Ouvrir dans la liste");
  });

  it("nomme les tâches ancrées par leur titre, jamais par un préfixe d'UUID", () => {
    const tasks = new Map([["t1", "Écran titre"]]);
    expect(atlasDetailHtml(graph, "anchor:task:t1", tasks)).toContain("Écran titre");
    expect(atlasDetailHtml(graph, "anchor:task:t1", tasks)).not.toContain("t1</h2>");
    expect(atlasDetailHtml(graph, "anchor:task:t1")).toContain("Tâche sans titre");
    expect(atlasDetailHtml(graph, "a", tasks)).toContain("Écran titre");
    expect(atlasVisibleListHtml(applyFilters(graph, { ...defaultFilters(), showSatellites: true }), null, graph)).not.toContain(
      "Tâche t1",
    );
  });

  it("links task satellites to the task page", () => {
    expect(atlasDetailHtml(graph, "anchor:task:t1")).toContain('href="#/taches/t1"');
    expect(atlasDetailHtml(graph, null)).toContain("sélectionnez");
  });

  it("exposes regroupements and related-note emphasis", () => {
    layoutAtlas(graph);
    const view = applyFilters(graph, { ...defaultFilters(), showSatellites: true });
    expect(view.groups.length).toBeGreaterThan(0);
    expect(view.communities).toHaveLength(1);
    expect(view.communities[0]?.members.sort()).toEqual(["a", "b"]);
    expect(atlasStatusLine(view, graph)).toBe("2 notes visibles.");
    const expert = atlasStatusExpertHtml(view, graph, "a");
    expect(expert).toContain("regroupement");
    expect(expert).toContain("reliée");
    const list = atlasVisibleListHtml(view, "a", graph);
    expect(list).toContain("is-neighbor");
    expect(list).toContain("reliée");
    const regions = atlasRegionsHtml(view);
    expect(regions).toContain("Regroupements (");
    expect(regions).toContain("Regroupements par liens (1)");
    expect(regions).toContain("Studio ·");
    expect(regions).toContain("Regroupement par liens 1");
    expect(regions).toContain("data-zone-color=");
    expect(regions).toContain("data-community-color=");
    expect(regions).toContain('data-atlas-pick="a"');
    expect(regions).not.toContain("Communauté");
    const legend = atlasLegendHtml();
    expect(legend).toContain("Par portée et type");
    expect(legend).toContain("Par liens");
    expect(legend).not.toContain("Zone (portée");
    expect(legend).not.toContain("Communauté de liens");
  });

  it("switches 2D/3D in markup and hint text", () => {
    const flat = atlasPageHtml(defaultFilters(), [], null, "2d");
    expect(flat).toContain('data-atlas-mode="2d"');
    expect(flat).toContain("Vue 2D");
    expect(flat).toContain('aria-pressed="true"');
    expect(flat).not.toContain("pivoter");
    expect(atlasPageHtml(defaultFilters(), [], null, "3d")).toContain("pivoter");
  });
});

describe("atlas projection persistence and performance", () => {
  const makeStorage = (): Storage => {
    const data = new Map<string, string>();
    return {
      get length() {
        return data.size;
      },
      clear: () => data.clear(),
      getItem: (key: string) => data.get(key) ?? null,
      key: (index: number) => [...data.keys()][index] ?? null,
      removeItem: (key: string) => void data.delete(key),
      setItem: (key: string, value: string) => void data.set(key, value),
    };
  };

  it("persists the mode across renders and defaults to 2D", () => {
    const storage = makeStorage();
    expect(readAtlasMode(storage)).toBe("2d");
    writeAtlasMode("3d", storage);
    expect(storage.getItem(ATLAS_MODE_STORAGE_KEY)).toBe("3d");
    expect(readAtlasMode(storage)).toBe("3d");
    expect(toggleAtlasMode("2d")).toBe("3d");
    expect(toggleAtlasMode("3d")).toBe("2d");
  });

  it("exposes a session key to keep filters when opening a note", () => {
    expect(ATLAS_STATE_KEY).toContain("vault.atlas");
  });

  it("tolerates a throwing storage", () => {
    const hostile = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    expect(readAtlasMode(hostile)).toBe("2d");
    expect(() => writeAtlasMode("2d", hostile)).not.toThrow();
  });

  it("formats the render timing for the dev status line", () => {
    const text = atlasPerfText(2000, 3200, { buildMs: 12.3, layoutMs: 45.6, filterMs: 1.2, drawMs: 8.9 });
    expect(text).toContain("2000 notes");
    expect(text).toContain("construction 12.3 ms");
    expect(text).toContain("disposition 45.6 ms");
    expect(text).toContain("dessin 8.9 ms");
  });
});
