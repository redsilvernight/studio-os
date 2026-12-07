import { afterEach, describe, expect, it } from "vitest";
import type { StudioClient } from "../api";
import type { TransferConsumption } from "../transfersApi";
import { resetStudioStoreForTests, setStudios } from "../studioStore";
import { SINGLE_STUDIO_FALLBACK } from "../studiosApi";
import { isQuotaFull, loadStudioDirectory, storageCardHtml, storageFigures, storageLimitHtml } from "./transfers";

const GIB = 1024 ** 3;
const BUCKET: TransferConsumption = {
  project_id: null,
  consumed_bytes: GIB,
  quota_bytes: 100 * GIB,
  remaining_bytes: 99 * GIB,
  plan_storage_limit_bytes: 2 * GIB,
  plan_storage_used_bytes: GIB,
};

describe("plafond de stockage du plan", () => {
  it("la limite la plus proche est celle du plan", () => {
    expect(storageFigures(BUCKET)).toEqual({ used: GIB, total: 2 * GIB, remaining: GIB, plan: true });
    expect(storageCardHtml(BUCKET)).toContain("1 Gio sur 2 Gio");
  });

  it("plan illimité : le quota du compartiment reste la référence", () => {
    expect(storageFigures({ ...BUCKET, plan_storage_limit_bytes: null }).plan).toBe(false);
  });

  it("plan atteint : envoi refusé même si le compartiment a de la place", () => {
    const full = { ...BUCKET, plan_storage_used_bytes: 2 * GIB };
    expect(isQuotaFull(full)).toBe(true);
    expect(storageLimitHtml(full)).toContain("Stockage plein : 2 Gio sur 2 Gio");
  });

  it("compartiment sans quota : le plafond du plan s'applique", () => {
    const unbounded = { ...BUCKET, quota_bytes: 0, remaining_bytes: 0, plan_storage_used_bytes: 2 * GIB };
    expect(isQuotaFull(unbounded)).toBe(true);
  });

  it("un projet limité par le plan affiche le stockage du studio", () => {
    expect(storageCardHtml({ ...BUCKET, project_id: "p1" })).toContain("Stockage du studio");
  });
});

describe("annuaire sans liste de studios chargée", () => {
  afterEach(() => resetStudioStoreForTests());

  function client(studio: { status: number; id?: string }, calls: string[]): StudioClient {
    return {
      GET: async (path: string) => {
        calls.push(path);
        if (path === "/api/v1/studio") {
          return studio.status === 200
            ? { response: new Response(null, { status: 200 }), data: { id: studio.id } }
            : { response: new Response(null, { status: studio.status }), error: { detail: "x" } };
        }
        return {
          response: new Response(null, { status: 200 }),
          data: [
            { user_id: "u2", display_name: "Zoé", email: "z@x" },
            { user_id: "u1", display_name: "Alix", email: "a@x" },
          ],
        };
      },
    } as unknown as StudioClient;
  }

  it("repli sur le studio actif renvoyé par l'API", async () => {
    const calls: string[] = [];
    const directory = await loadStudioDirectory(client({ status: 200, id: "s1" }, calls));
    expect(calls).toEqual(["/api/v1/studio", "/api/v1/studios/{studio_id}/members"]);
    expect(directory.unavailable).toBeNull();
    expect(directory.members.map((m) => m.display_name)).toEqual(["Alix", "Zoé"]);
  });

  it("studio de repli local : l'identifiant vient de l'API, jamais de « unique »", async () => {
    setStudios([{ ...SINGLE_STUDIO_FALLBACK }]);
    const calls: string[] = [];
    await loadStudioDirectory(client({ status: 200, id: "s1" }, calls));
    expect(calls[0]).toBe("/api/v1/studio");
  });

  it("aucun studio : liste vide et motif, sans exception", async () => {
    const directory = await loadStudioDirectory(client({ status: 404 }, []));
    expect(directory.members).toEqual([]);
    expect(directory.unavailable).toContain("Aucun studio actif");
  });
});
