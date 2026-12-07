import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "./api";
import {
  acknowledgeDownload,
  createTransfer,
  deleteTransfer,
  findResumableUpload,
  partRange,
  sha256Hex,
  uploadPhaseLabel,
  uploadTransfer,
} from "./transfersApi";
import {
  UPLOAD_RESUME_STORAGE_KEY,
  UPLOAD_RESUME_TTL_MS,
  fileFingerprint,
  findUploadResume,
  saveUploadResume,
} from "./uploadResume";

type Fake = Record<"POST", ReturnType<typeof vi.fn>>;
const fakeClient = (impl: Fake): StudioClient => impl as unknown as StudioClient;

const ok = <T>(data: T): { data: T; error?: undefined; response: Response } => ({
  data,
  response: { ok: true, status: 200 } as Response,
});

const created = <T>(data: T): { data: T; error?: undefined; response: Response } => ({
  data,
  response: { ok: true, status: 201 } as Response,
});

const fail = (status: number, error: unknown): { data?: undefined; error: unknown; response: Response } => ({
  error,
  response: { ok: false, status } as Response,
});

describe("createTransfer", () => {
  it("sends the Idempotency-Key and metadata, never bytes", async () => {
    const POST = vi.fn().mockResolvedValue(created({ id: "tr1" }));
    await createTransfer(
      fakeClient({ POST }),
      {
        recipient_user_id: null,
        project_id: "p1",
        task_id: null,
        category: "temporary",
        filename: "a.bin",
        content_type: "application/octet-stream",
        size_bytes: 10,
      },
      "key-1",
    );
    expect(POST).toHaveBeenCalledWith("/api/v1/transfers", {
      params: { header: { "Idempotency-Key": "key-1" } },
      body: expect.objectContaining({ filename: "a.bin", size_bytes: 10 }),
    });
  });
});

describe("acknowledgeDownload", () => {
  it("accuse réception sur l'endpoint dédié et renvoie le transfert horodaté", async () => {
    const POST = vi.fn().mockResolvedValue(ok({ id: "tr1", status: "downloaded", downloaded_at: "2026-09-15T12:00:00.000Z" }));
    const result = await acknowledgeDownload(fakeClient({ POST }), "tr1");
    expect(POST).toHaveBeenCalledWith("/api/v1/transfers/{transfer_id}/downloaded", {
      params: { path: { transfer_id: "tr1" } },
    });
    expect(result).toMatchObject({ status: "downloaded", downloaded_at: "2026-09-15T12:00:00.000Z" });
  });
});

describe("deleteTransfer", () => {
  it("accepte le 204 sans contenu et utilise DELETE", async () => {
    const DELETE = vi.fn().mockResolvedValue({ response: new Response(null, { status: 204 }) });
    await expect(deleteTransfer({ DELETE } as unknown as StudioClient, "transfer-1")).resolves.toBeUndefined();
    expect(DELETE).toHaveBeenCalledWith("/api/v1/transfers/{transfer_id}", { params: { path: { transfer_id: "transfer-1" } } });
  });

  it.each([403, 503])("rend explicite une erreur %s", async (status) => {
    const DELETE = vi.fn().mockResolvedValue(fail(status, { detail: { error_code: status === 403 ? "forbidden" : "storage_unavailable" } }));
    await expect(deleteTransfer({ DELETE } as unknown as StudioClient, "transfer-1")).rejects.toMatchObject({ status });
  });
});

describe("partRange", () => {
  it("clamps the last part to the payload size", () => {
    expect(partRange(1, 10, 25)).toEqual([0, 10]);
    expect(partRange(3, 10, 25)).toEqual([20, 25]);
  });
});

describe("sha256Hex", () => {
  it("matches the known SHA-256 vector", async () => {
    const bytes = new TextEncoder().encode("abc");
    await expect(sha256Hex(bytes)).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("uploadPhaseLabel", () => {
  it("renders progress and terminal phases", () => {
    expect(uploadPhaseLabel({ phase: "hashing", uploadedBytes: 0, totalBytes: 10 })).toBe("Hashing…");
    expect(uploadPhaseLabel({ phase: "uploading", uploadedBytes: 5, totalBytes: 10 })).toBe("Uploading… 50%");
    expect(uploadPhaseLabel({ phase: "done", uploadedBytes: 10, totalBytes: 10 })).toBe("Done");
  });
});

function transfer(size: number) {
  return { id: "tr1", size_bytes: size, content_type: "application/octet-stream" } as never;
}

function declaredTransfer(size: number, status: "created" | "ready" = "created") {
  return {
    id: "tr1",
    transfer_code: "T-1",
    sender_user_id: "u1",
    category: "temporary",
    filename: "a.bin",
    object_key: "k",
    content_type: "application/octet-stream",
    size_bytes: size,
    status,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

const LAST_MODIFIED = 1_690_000_000_000;

async function fileOf(size: number, name = "a.bin", lastModified = LAST_MODIFIED): Promise<File> {
  return new File([new Uint8Array(size).fill(7)], name, { type: "application/octet-stream", lastModified });
}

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

describe("uploadTransfer", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("falls back to content_md5 and PUTs the bytes straight to storage", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers() });
    vi.stubGlobal("fetch", fetchMock);
    const POST = vi
      .fn()
      .mockResolvedValueOnce(fail(422, { detail: { error_code: "missing_content_md5" } }))
      .mockResolvedValueOnce(ok({ transfer_id: "tr1", multipart: false, upload_url: "https://storage/put" }))
      .mockResolvedValueOnce(ok({ id: "tr1", status: "ready" }));
    const file = await fileOf(3);
    const states: string[] = [];
    const result = await uploadTransfer(fakeClient({ POST }), transfer(3), file, (state) => states.push(state.phase));

    expect(result).toMatchObject({ status: "ready" });
    const put = fetchMock.mock.calls[0] ?? [];
    expect(put[0]).toBe("https://storage/put");
    expect((put[1] as RequestInit).method).toBe("PUT");
    expect((put[1] as { headers: Record<string, string> }).headers["Content-MD5"]).toBeTruthy();
    expect(states).toContain("completing");
    expect(POST).toHaveBeenCalledTimes(3);
  });

  it("uploads each multipart part and completes with its ETag", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      headers: new Headers({ ETag: url.endsWith("/1") ? '"etag-1"' : '"etag-2"' }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const POST = vi
      .fn()
      .mockResolvedValueOnce(
        ok({
          transfer_id: "tr1",
          multipart: true,
          upload_id: "up-1",
          part_urls: { "1": "https://storage/part/1", "2": "https://storage/part/2" },
          part_size_bytes: 4,
        }),
      )
      .mockResolvedValueOnce(ok({ id: "tr1", status: "ready" }));
    const file = await fileOf(6);
    await uploadTransfer(fakeClient({ POST }), transfer(6), file);

    const completeCall = POST.mock.calls[1] ?? [];
    expect(completeCall[0]).toBe("/api/v1/transfers/{transfer_id}/upload/complete");
    expect((completeCall[1] as { body: unknown }).body).toMatchObject({
      size_bytes: 6,
      upload_id: "up-1",
      parts: { 1: "etag-1", 2: "etag-2" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("resumes an interrupted multipart upload without re-sending stored parts", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers({ ETag: '"etag-2"' }) });
    vi.stubGlobal("fetch", fetchMock);
    const POST = vi
      .fn()
      .mockResolvedValueOnce(
        ok({ transfer_id: "tr1", upload_id: "up-1", part_size_bytes: 4, part_urls: { "2": "https://storage/part/2" }, uploaded_parts: { "1": '"etag-1"' } }),
      )
      .mockResolvedValueOnce(ok({ id: "tr1", status: "ready" }));
    await uploadTransfer(fakeClient({ POST }), transfer(6), await fileOf(6), () => {}, { uploadId: "up-1" });

    expect(POST.mock.calls[0]?.[0]).toBe("/api/v1/transfers/{transfer_id}/upload/refresh-parts");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((POST.mock.calls[1]?.[1] as { body: unknown }).body).toMatchObject({ parts: { 1: "etag-1", 2: "etag-2" } });
  });

  it("restarts from initiate when storage no longer knows the upload", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers({ ETag: '"e"' }) }));
    const POST = vi
      .fn()
      .mockResolvedValueOnce(fail(409, { detail: { error_code: "unknown_upload_id" } }))
      .mockResolvedValueOnce(ok({ transfer_id: "tr1", multipart: true, upload_id: "up-2", part_urls: { "1": "https://storage/part/1" }, part_size_bytes: 8 }))
      .mockResolvedValueOnce(ok({ id: "tr1", status: "ready" }));
    const resume = { uploadId: "up-1" };
    await uploadTransfer(fakeClient({ POST }), transfer(6), await fileOf(6), () => {}, resume);

    expect(resume.uploadId).toBe("up-2");
    expect(POST).toHaveBeenCalledTimes(3);
  });

  it("refuses a local file whose size disagrees with the declared transfer", async () => {
    const file = await fileOf(3);
    await expect(uploadTransfer(fakeClient({ POST: vi.fn() }), transfer(5), file)).rejects.toThrow(/expects 5/);
  });

  it("persiste l'envoi interrompu et le reprend après rechargement sans renvoyer les parties confirmées", async () => {
    const store = memoryStore();
    vi.stubGlobal("localStorage", store);
    const firstFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith("/2")) throw new Error("network down");
      return { ok: true, status: 200, headers: new Headers({ ETag: '"etag-1"' }) };
    });
    vi.stubGlobal("fetch", firstFetch);
    const POST = vi.fn().mockResolvedValueOnce(
      ok({
        transfer_id: "tr1",
        multipart: true,
        upload_id: "up-1",
        part_urls: { "1": "https://storage/part/1", "2": "https://storage/part/2" },
        part_size_bytes: 4,
      }),
    );

    await expect(uploadTransfer(fakeClient({ POST }), transfer(6), await fileOf(6))).rejects.toThrow(/network down/);

    // L'état survit à la page : ids, empreinte et partie confirmée, sans URL signée.
    expect(findUploadResume(await fileOf(6))).toMatchObject({
      transferId: "tr1",
      uploadId: "up-1",
      fingerprint: fileFingerprint(await fileOf(6)),
      parts: { 1: "etag-1" },
    });
    expect(store.getItem(UPLOAD_RESUME_STORAGE_KEY)).not.toContain("https://storage");

    // « Rechargement » : le transfert est retrouvé côté serveur puis repris.
    const GET = vi.fn().mockResolvedValue(ok(declaredTransfer(6)));
    const recovered = await findResumableUpload(fakeClient({ GET } as unknown as Fake), await fileOf(6));
    expect(recovered).toMatchObject({ transfer: { id: "tr1" }, resume: { uploadId: "up-1" } });
    if (recovered === null) throw new Error("reprise attendue");

    const secondFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ ETag: '"etag-2"' }),
    });
    vi.stubGlobal("fetch", secondFetch);
    const POST2 = vi
      .fn()
      .mockResolvedValueOnce(
        ok({
          transfer_id: "tr1",
          upload_id: "up-1",
          part_size_bytes: 4,
          part_urls: { "2": "https://storage/part/2" },
          uploaded_parts: { "1": '"etag-1"' },
        }),
      )
      .mockResolvedValueOnce(ok(declaredTransfer(6, "ready")));

    await uploadTransfer(fakeClient({ POST: POST2 }), recovered.transfer, await fileOf(6), () => {}, recovered.resume);

    expect(POST2.mock.calls[0]?.[0]).toBe("/api/v1/transfers/{transfer_id}/upload/refresh-parts");
    expect((POST2.mock.calls[0]?.[1] as { body: unknown }).body).toEqual({ upload_id: "up-1" });
    expect(secondFetch).toHaveBeenCalledTimes(1);
    expect((POST2.mock.calls[1]?.[1] as { body: unknown }).body).toMatchObject({
      upload_id: "up-1",
      parts: { 1: "etag-1", 2: "etag-2" },
    });
    // Envoi terminé : l'état de reprise est purgé.
    expect(findUploadResume(await fileOf(6))).toBeNull();
  });

  it("repart de zéro pour un fichier différent, sans consulter le serveur", async () => {
    const store = memoryStore();
    vi.stubGlobal("localStorage", store);
    saveUploadResume({
      transferId: "tr1",
      uploadId: "up-1",
      fingerprint: fileFingerprint(await fileOf(6)),
    });
    const GET = vi.fn();

    await expect(findResumableUpload(fakeClient({ GET } as unknown as Fake), await fileOf(7))).resolves.toBeNull();
    expect(GET).not.toHaveBeenCalled();
  });

  it("repart de zéro sans planter sur un état corrompu", async () => {
    const store = memoryStore();
    vi.stubGlobal("localStorage", store);
    store.setItem(UPLOAD_RESUME_STORAGE_KEY, "{not json");
    const GET = vi.fn();

    await expect(findResumableUpload(fakeClient({ GET } as unknown as Fake), await fileOf(6))).resolves.toBeNull();
    expect(GET).not.toHaveBeenCalled();
    expect(store.getItem(UPLOAD_RESUME_STORAGE_KEY)).toBeNull();
  });

  it("repart de zéro quand l'état persisté a expiré", async () => {
    const store = memoryStore();
    vi.stubGlobal("localStorage", store);
    saveUploadResume(
      { transferId: "tr1", uploadId: "up-1", fingerprint: fileFingerprint(await fileOf(6)) },
      { store, now: Date.now() - UPLOAD_RESUME_TTL_MS - 1000 },
    );
    const GET = vi.fn();

    await expect(findResumableUpload(fakeClient({ GET } as unknown as Fake), await fileOf(6))).resolves.toBeNull();
    expect(GET).not.toHaveBeenCalled();
    expect(findUploadResume(await fileOf(6))).toBeNull();
  });

  it("purge l'état et repart de zéro quand le transfert n'est plus reprenable", async () => {
    const store = memoryStore();
    vi.stubGlobal("localStorage", store);
    saveUploadResume({
      transferId: "tr1",
      uploadId: "up-1",
      fingerprint: fileFingerprint(await fileOf(6)),
    });
    const GET = vi.fn().mockResolvedValue(ok(declaredTransfer(6, "ready")));

    await expect(findResumableUpload(fakeClient({ GET } as unknown as Fake), await fileOf(6))).resolves.toBeNull();
    expect(findUploadResume(await fileOf(6))).toBeNull();
  });
});
