/** Reprise d'envoi après rechargement : persistance sessionStorage (clé d'idempotence + upload_id). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadStoredResume, resumeMatch, saveStoredResume } from "./transfers";

const file = (name: string, size: number, lastModified = 1): File => ({ name, size, lastModified }) as File;

function stubStorage(): Map<string, string> {
  const data = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  });
  return data;
}

describe("reprise d'envoi après rechargement", () => {
  beforeEach(() => void stubStorage());
  afterEach(() => vi.unstubAllGlobals());

  it("retrouve la clé et l'upload_id pour le même fichier et les mêmes champs", () => {
    const match = resumeMatch(file("a.bin", 10), ["p1", "", "", "temporary"]);
    saveStoredResume({ match, key: "k1", uploadId: "up-1" });
    expect(loadStoredResume(match)).toEqual({ match, key: "k1", uploadId: "up-1" });
  });

  it("ne reprend pas si le fichier ou un champ du formulaire change", () => {
    const match = resumeMatch(file("a.bin", 10), ["p1"]);
    saveStoredResume({ match, key: "k1" });
    expect(loadStoredResume(resumeMatch(file("a.bin", 11), ["p1"]))).toBeNull();
    // Même nom et même taille, mais fichier reconstruit.
    expect(loadStoredResume(resumeMatch(file("a.bin", 10, 2), ["p1"]))).toBeNull();
    expect(loadStoredResume(resumeMatch(file("a.bin", 10), ["p2"]))).toBeNull();
  });

  it("efface la reprise et tolère un stockage corrompu ou absent", () => {
    const match = resumeMatch(file("a.bin", 10), []);
    saveStoredResume({ match, key: "k1" });
    saveStoredResume(null);
    expect(loadStoredResume(match)).toBeNull();
    sessionStorage.setItem("studio.transfers.upload-resume", "{pas du json");
    expect(loadStoredResume(match)).toBeNull();
    vi.stubGlobal("sessionStorage", undefined);
    expect(loadStoredResume(match)).toBeNull();
    expect(() => saveStoredResume({ match, key: "k" })).not.toThrow();
  });
});
