import { describe, expect, it } from "vitest";
import {
  UPLOAD_RESUME_MAX_ENTRIES,
  UPLOAD_RESUME_STORAGE_KEY,
  UPLOAD_RESUME_TTL_MS,
  clearUploadResume,
  fileFingerprint,
  findUploadResume,
  loadUploadResume,
  matchesUploadFile,
  saveUploadResume,
} from "./uploadResume";

function memoryStore() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string): string | null => items.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      items.set(key, value);
    },
    removeItem: (key: string): void => {
      items.delete(key);
    },
  };
}

const NOW = 1_700_000_000_000;
const localFile = (name = "a.bin", size = 6, lastModified = 1_690_000_000_000) => ({ name, size, lastModified });

function state(overrides: Partial<Parameters<typeof saveUploadResume>[0]> = {}) {
  return {
    transferId: "tr1",
    uploadId: "up-1",
    fingerprint: fileFingerprint(localFile()),
    parts: { 1: '"etag-1"' },
    ...overrides,
  };
}

describe("uploadResume", () => {
  it("persiste puis retrouve l'état du même fichier, ETags normalisés", () => {
    const store = memoryStore();
    saveUploadResume(state(), { store, now: NOW });

    const found = findUploadResume(localFile(), { store, now: NOW + 1000 });
    expect(found).toMatchObject({
      transferId: "tr1",
      uploadId: "up-1",
      fingerprint: localFile(),
      parts: { 1: "etag-1" },
      savedAt: NOW,
    });
    expect(loadUploadResume("tr1", { store, now: NOW + 1000 })).toEqual(found);
  });

  it("ne confond jamais deux fichiers différents (nom, taille, lastModified)", () => {
    const store = memoryStore();
    saveUploadResume(state(), { store, now: NOW });

    expect(findUploadResume(localFile("b.bin"), { store, now: NOW + 1 })).toBeNull();
    expect(findUploadResume(localFile("a.bin", 7), { store, now: NOW + 1 })).toBeNull();
    expect(findUploadResume(localFile("a.bin", 6, 42), { store, now: NOW + 1 })).toBeNull();
    expect(matchesUploadFile(fileFingerprint(localFile()), localFile())).toBe(true);
  });

  it("expire et purge l'état au-delà de la TTL", () => {
    const store = memoryStore();
    saveUploadResume(state(), { store, now: NOW });

    expect(findUploadResume(localFile(), { store, now: NOW + UPLOAD_RESUME_TTL_MS })).toBeNull();
    const envelope = JSON.parse(store.getItem(UPLOAD_RESUME_STORAGE_KEY) ?? "{}") as { entries?: unknown[] };
    expect(envelope.entries).toEqual([]);
  });

  it("repart de zéro sur un stockage corrompu, sans lever d'exception", () => {
    const store = memoryStore();
    store.setItem(UPLOAD_RESUME_STORAGE_KEY, "{not json");

    expect(findUploadResume(localFile(), { store })).toBeNull();
    expect(store.getItem(UPLOAD_RESUME_STORAGE_KEY)).toBeNull();
  });

  it("ignore les entrées corrompues et conserve les valides", () => {
    const store = memoryStore();
    saveUploadResume(state(), { store, now: NOW });
    const envelope = JSON.parse(store.getItem(UPLOAD_RESUME_STORAGE_KEY) ?? "{}") as { entries: unknown[] };
    envelope.entries.push({ transferId: 42 }, null, "junk");
    store.setItem(UPLOAD_RESUME_STORAGE_KEY, JSON.stringify(envelope));

    const found = findUploadResume(localFile(), { store, now: NOW + 1 });
    expect(found).toMatchObject({ transferId: "tr1" });
    const cleaned = JSON.parse(store.getItem(UPLOAD_RESUME_STORAGE_KEY) ?? "{}") as { entries: unknown[] };
    expect(cleaned.entries).toHaveLength(1);
  });

  it("borne le nombre d'états conservés (les plus récents gagnent)", () => {
    const store = memoryStore();
    for (let index = 0; index <= UPLOAD_RESUME_MAX_ENTRIES; index += 1) {
      saveUploadResume(
        state({ transferId: `tr${index}`, uploadId: `up${index}` }),
        { store, now: NOW + index },
      );
    }

    const envelope = JSON.parse(store.getItem(UPLOAD_RESUME_STORAGE_KEY) ?? "{}") as {
      entries: Array<{ transferId: string }>;
    };
    expect(envelope.entries).toHaveLength(UPLOAD_RESUME_MAX_ENTRIES);
    expect(envelope.entries.map((entry) => entry.transferId)).not.toContain("tr0");
    expect(loadUploadResume("tr0", { store, now: NOW + 1 })).toBeNull();
    expect(loadUploadResume(`tr${UPLOAD_RESUME_MAX_ENTRIES}`, { store, now: NOW + 1 })).not.toBeNull();
  });

  it("purge un transfert précis", () => {
    const store = memoryStore();
    saveUploadResume(state(), { store, now: NOW });
    clearUploadResume("tr1", { store, now: NOW + 1 });

    expect(loadUploadResume("tr1", { store, now: NOW + 1 })).toBeNull();
  });

  it("ne stocke ni URL signée, ni jeton, ni contenu de fichier", () => {
    const store = memoryStore();
    saveUploadResume(state(), { store, now: NOW });

    const raw = store.getItem(UPLOAD_RESUME_STORAGE_KEY) ?? "";
    expect(raw).not.toMatch(/https?:|token|bearer|X-Amz|signature/i);
    expect(Object.keys(JSON.parse(raw).entries[0] as object).sort()).toEqual([
      "fingerprint",
      "parts",
      "savedAt",
      "transferId",
      "uploadId",
    ]);
  });

  it("reste silencieux quand le stockage est absent ou bloqué", () => {
    const broken = {
      getItem: (): string | null => {
        throw new Error("blocked");
      },
      setItem: (): void => {
        throw new Error("quota exceeded");
      },
      removeItem: (): void => {
        throw new Error("blocked");
      },
    };

    expect(findUploadResume(localFile(), { store: broken, now: NOW })).toBeNull();
    expect(loadUploadResume("tr1", { store: broken, now: NOW })).toBeNull();
    expect(() => saveUploadResume(state(), { store: broken, now: NOW })).not.toThrow();
    expect(() => clearUploadResume("tr1", { store: broken, now: NOW })).not.toThrow();
    expect(findUploadResume(localFile(), { store: null, now: NOW })).toBeNull();
  });
});
