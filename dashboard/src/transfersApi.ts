/**
 * DASH-5 — transfer creation + direct-to-storage upload.
 *
 * Bytes NEVER pass through the API: `POST /transfers` declares metadata and
 * reserves quota, then the dashboard PUTs to the pre-signed URL(s) handed back
 * by `POST /transfers/{id}/upload/initiate`, exactly like the Python
 * `TransferClient` (`packages/studio-client/.../transfers.py`). The browser
 * cannot reuse that module (httpx/Path/SQLite), so the small state machine is
 * mirrored here:
 * - small file (≤ 128 MiB server-side): initiate without a checksum → the
 *   server answers `422 missing_content_md5` → retry with the base64 MD5 →
 *   single PUT with the matching `Content-MD5` header → complete;
 * - large file: initiate → multipart parts (64 MiB) PUT in bounded parallel →
 *   complete with each part's ETag.
 * Multipart progress is persisted through `uploadResume` (transfer id, upload
 * id, file fingerprint, confirmed part ETags; bounded, 24 h TTL, cleared on
 * success). A retry on the same page resumes from `upload/refresh-parts`
 * (storage is the truth); after a reload the view calls
 * `findResumableUpload(client, file)` to recover the declared transfer and
 * resume state, then replays `uploadTransfer`. No signed URL, token or byte is
 * ever persisted — only opaque ids, ETags and the file fingerprint.
 */
import type { StudioClient } from "./api";
import { ApiError, parseErrorBody } from "./api";
import { newIdempotencyKey } from "./claimsApi";
import { md5Base64 } from "./md5";
import type { components } from "./openapi-schema";
import {
  clearUploadResume,
  fileFingerprint,
  findUploadResume,
  saveUploadResume,
  type UploadFileFingerprint,
} from "./uploadResume";

export type Transfer = components["schemas"]["Transfer"];
export type TransferCreate = components["schemas"]["TransferCreate"];
export type TransferCategory = components["schemas"]["TransferCategory"];
export type TransferConsumption = components["schemas"]["TransferConsumption"];
type UploadInitiateResponse = components["schemas"]["UploadInitiateResponse"];
type UploadCompleteRequest = components["schemas"]["UploadCompleteRequest"];

/**
 * Server constants (`services/transfers.py`), mirrored for progress display.
 * @public PC0 à vérifier : miroir de la constante serveur (DEC-0033), sans lecture.
 */
export const MULTIPART_THRESHOLD_BYTES = 128 * 1024 * 1024;
const PART_SIZE_BYTES = 64 * 1024 * 1024;
const PART_CONCURRENCY = 4;

async function unwrap<T>(promise: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const result = await promise;
  if (result.response.ok) {
    if (result.data !== undefined) return result.data;
    throw new ApiError(parseErrorBody(result.response.status, result.error));
  }
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export function createTransfer(
  client: StudioClient,
  input: TransferCreate,
  key: string = newIdempotencyKey(),
): Promise<Transfer> {
  return unwrap(
    client.POST("/api/v1/transfers", {
      params: { header: { "Idempotency-Key": key } },
      body: input,
    }),
  );
}

export function listTransfers(client: StudioClient, projectId?: string): Promise<Transfer[]> {
  return unwrap(
    client.GET("/api/v1/transfers", {
      params: { query: projectId !== undefined ? { project_id: projectId } : {} },
    }),
  );
}

export function getTransfer(client: StudioClient, transferId: string): Promise<Transfer> {
  return unwrap(client.GET("/api/v1/transfers/{transfer_id}", { params: { path: { transfer_id: transferId } } }));
}

export async function deleteTransfer(client: StudioClient, transferId: string): Promise<void> {
  const result = await client.DELETE("/api/v1/transfers/{transfer_id}", { params: { path: { transfer_id: transferId } } });
  if (!result.response.ok) throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export function getConsumption(client: StudioClient, projectId?: string): Promise<TransferConsumption> {
  return unwrap(
    client.GET("/api/v1/transfers/consumption", {
      params: { query: projectId !== undefined ? { project_id: projectId } : {} },
    }),
  );
}

function initiateUpload(
  client: StudioClient,
  transferId: string,
  contentMd5?: string,
): Promise<UploadInitiateResponse> {
  return unwrap(
    client.POST("/api/v1/transfers/{transfer_id}/upload/initiate", {
      params: { path: { transfer_id: transferId } },
      body: contentMd5 === undefined ? {} : { content_md5: contentMd5 },
    }),
  );
}

function completeUpload(
  client: StudioClient,
  transferId: string,
  body: UploadCompleteRequest,
): Promise<Transfer> {
  return unwrap(
    client.POST("/api/v1/transfers/{transfer_id}/upload/complete", {
      params: { path: { transfer_id: transferId } },
      body,
    }),
  );
}

export function downloadUrl(client: StudioClient, transferId: string): Promise<{ download_url: string }> {
  return unwrap(
    client.POST("/api/v1/transfers/{transfer_id}/download-url", {
      params: { path: { transfer_id: transferId } },
    }),
  );
}

/**
 * Totale réception d'un transfert (`POST .../downloaded`) : le serveur
 * renseigne `downloaded_at` (inchangé en cas de rejeu). Idempotent côté
 * serveur. Le dashboard ne l'appelle pas après `window.open` — le
 * navigateur télécharge sans vérification d'empreinte, il n'y a donc pas
 * de « téléchargement vérifié » à accuser ici ; seul le client Python
 * (`TransferClient`), qui contrôle les octets et le hash, accuse
 * réception. Exposé pour les surfaces qui vérifieraient un jour les
 * octets elles-mêmes.
 */
export function acknowledgeDownload(client: StudioClient, transferId: string): Promise<Transfer> {
  return unwrap(
    client.POST("/api/v1/transfers/{transfer_id}/downloaded", {
      params: { path: { transfer_id: transferId } },
    }),
  );
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Half-open byte range of a multipart part, clamped to the payload. */
export function partRange(partNumber: number, partSize: number, totalBytes: number): [number, number] {
  const start = (partNumber - 1) * partSize;
  const end = Math.min(start + partSize, totalBytes);
  return [start, end];
}

async function putToSignedUrl(url: string, body: BodyInit, headers?: Record<string, string>): Promise<Response> {
  const response = await fetch(url, { method: "PUT", body, headers });
  if (!response.ok) throw new Error(`storage PUT failed: HTTP ${response.status}`);
  return response;
}

async function runBounded<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runner = async (): Promise<void> => {
    while (cursor < items.length) {
      const item = items[cursor];
      cursor += 1;
      if (item !== undefined) await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
}

export interface UploadProgress {
  phase: "hashing" | "uploading" | "completing" | "done";
  uploadedBytes: number;
  totalBytes: number;
}

/**
 * Reprise d'un envoi multipart : état de page rempli par `uploadTransfer`.
 * L'état durable (rechargement) est lu via `findResumableUpload` et tenu à
 * jour automatiquement par `uploadTransfer`.
 */
export interface ResumeState {
  uploadId?: string;
}

/** `null` si le stockage ne connaît plus cet envoi : il faut repartir de `initiate`. */
async function refreshParts(
  client: StudioClient,
  transferId: string,
  uploadId: string,
): Promise<components["schemas"]["UploadPartsRefreshResponse"] | null> {
  try {
    return await unwrap(
      client.POST("/api/v1/transfers/{transfer_id}/upload/refresh-parts", {
        params: { path: { transfer_id: transferId } },
        body: { upload_id: uploadId },
      }),
    );
  } catch (error) {
    if (error instanceof ApiError && error.errorCode === "unknown_upload_id") return null;
    throw error;
  }
}

/**
 * Declares the bytes and uploads them straight to storage. `transfer` must be
 * `created` (not `ready`) and `file.size` must equal `transfer.size_bytes`
 * (server-enforced on completion anyway). Never sends bytes through the API.
 */
export async function uploadTransfer(
  client: StudioClient,
  transfer: Transfer,
  file: File,
  onProgress: (progress: UploadProgress) => void = () => {},
  resume: ResumeState = {},
): Promise<Transfer> {
  if (file.size !== transfer.size_bytes) {
    throw new Error(
      `local file is ${file.size} bytes but transfer ${transfer.id} expects ${transfer.size_bytes}`,
    );
  }
  const fingerprint = fileFingerprint(file);
  const persistedParts: Record<number, string> = {};
  const persist = (uploadId: string): void => {
    saveUploadResume({
      transferId: transfer.id,
      uploadId,
      fingerprint,
      parts: { ...persistedParts },
    });
  };
  const bytes = new Uint8Array(await file.arrayBuffer());
  onProgress({ phase: "hashing", uploadedBytes: 0, totalBytes: file.size });

  const md5 = md5Base64(bytes);
  const resumed = resume.uploadId === undefined ? null : await refreshParts(client, transfer.id, resume.uploadId);
  let init: UploadInitiateResponse;
  if (resumed !== null) {
    init = { ...resumed, multipart: true };
  } else {
    try {
      init = await initiateUpload(client, transfer.id);
    } catch (error) {
      if (error instanceof ApiError && error.errorCode === "missing_content_md5") {
        init = await initiateUpload(client, transfer.id, md5);
      } else {
        throw error;
      }
    }
  }

  const sha256 = await sha256Hex(bytes);

  if (!init.multipart) {
    if (!init.upload_url) throw new Error("initiate did not return a single upload URL");
    onProgress({ phase: "uploading", uploadedBytes: 0, totalBytes: file.size });
    await putToSignedUrl(init.upload_url, bytes, {
      "Content-Type": transfer.content_type,
      "Content-MD5": md5,
    });
    onProgress({ phase: "completing", uploadedBytes: file.size, totalBytes: file.size });
    const done = await completeUpload(client, transfer.id, { size_bytes: file.size, sha256 });
    clearUploadResume(transfer.id);
    onProgress({ phase: "done", uploadedBytes: file.size, totalBytes: file.size });
    return done;
  }

  const uploadId = init.upload_id;
  if (!uploadId) throw new Error("initiate returned multipart without an upload_id");
  const partSize = init.part_size_bytes ?? PART_SIZE_BYTES;
  const partUrls = init.part_urls ?? {};
  const partNumbers = Object.keys(partUrls)
    .map((key) => Number.parseInt(key, 10))
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => a - b);

  resume.uploadId = uploadId;
  const parts: Record<number, string> = {};
  let uploaded = 0;
  for (const [key, etag] of Object.entries(resumed?.uploaded_parts ?? {})) {
    const [start, end] = partRange(Number(key), partSize, file.size);
    const normalized = etag.replace(/^"|"$/g, "");
    parts[Number(key)] = normalized;
    persistedParts[Number(key)] = normalized;
    uploaded += end - start;
  }
  // État enregistré avant le premier PUT : un rechargement retrouve le
  // transfert et l'upload même si aucune partie n'est encore confirmée.
  persist(uploadId);
  onProgress({ phase: "uploading", uploadedBytes: uploaded, totalBytes: file.size });

  await runBounded(partNumbers, PART_CONCURRENCY, async (partNumber) => {
    const url = partUrls[String(partNumber)];
    if (url === undefined) return;
    const [start, end] = partRange(partNumber, partSize, file.size);
    const chunk = bytes.subarray(start, end);
    const response = await putToSignedUrl(url, chunk);
    const etag = response.headers.get("ETag");
    if (etag === null || etag === "") {
      throw new Error(
        `storage did not expose the ETag for part ${partNumber} (CORS must expose it); cannot complete multipart`,
      );
    }
    const normalized = etag.replace(/^"|"$/g, "");
    parts[partNumber] = normalized;
    persistedParts[partNumber] = normalized;
    persist(uploadId);
    uploaded += chunk.byteLength;
    onProgress({ phase: "uploading", uploadedBytes: uploaded, totalBytes: file.size });
  });

  onProgress({ phase: "completing", uploadedBytes: file.size, totalBytes: file.size });
  const done = await completeUpload(client, transfer.id, {
    size_bytes: file.size,
    sha256,
    upload_id: uploadId,
    parts,
  });
  clearUploadResume(transfer.id);
  onProgress({ phase: "done", uploadedBytes: file.size, totalBytes: file.size });
  return done;
}

/** Envoi interrompu retrouvé pour un fichier, prêt à rejouer avec `uploadTransfer`. */
export interface ResumableUpload {
  transfer: Transfer;
  resume: ResumeState;
  file: UploadFileFingerprint;
}

/**
 * Retrouve l'envoi interrompu du fichier re-sélectionné (même nom, même
 * taille, même `lastModified`) : renvoie le transfert déjà déclaré et l'état
 * à repasser à `uploadTransfer`. `null` — sans exception — si rien ne
 * correspond, si l'état est expiré/illisible ou si le transfert n'est plus
 * reprenable (déjà prêt, expiré, autre fichier) ; l'état local correspondant
 * est alors purgé.
 *
 * La vue peut donc, au choix du fichier, faire :
 * `const found = await findResumableUpload(client, file)` puis réutiliser
 * `found.transfer` (au lieu de `createTransfer`) et `found.resume`.
 */
export async function findResumableUpload(
  client: StudioClient,
  file: File,
): Promise<ResumableUpload | null> {
  const record = findUploadResume(file);
  if (record === null) return null;
  let transfer: Transfer;
  try {
    transfer = await getTransfer(client, record.transferId);
  } catch {
    // Réseau ou transfert supprimé : on repart de zéro, l'état expirera seul.
    return null;
  }
  const resumable =
    (transfer.status === "created" || transfer.status === "uploading") &&
    transfer.size_bytes === file.size &&
    transfer.filename === file.name;
  if (!resumable) {
    clearUploadResume(record.transferId);
    return null;
  }
  return { transfer, resume: { uploadId: record.uploadId }, file: record.fingerprint };
}

export function uploadPhaseLabel(progress: UploadProgress): string {
  const percent = progress.totalBytes === 0 ? 0 : Math.round((progress.uploadedBytes / progress.totalBytes) * 100);
  switch (progress.phase) {
    case "hashing":
      return "Hashing…";
    case "uploading":
      return `Uploading… ${percent}%`;
    case "completing":
      return "Finalising…";
    case "done":
      return "Done";
  }
}
