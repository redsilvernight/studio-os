/**
 * Reprise d'un envoi de fichier après rechargement de page.
 *
 * `transfersApi.uploadTransfer` persiste ici, à chaque étape utile, l'état
 * minimal d'un envoi multipart : identifiant de transfert, identifiant
 * d'upload, empreinte du fichier (nom + taille + lastModified) et ETags des
 * parties déjà confirmées. Au rechargement, la vue appelle
 * `transfersApi.findResumableUpload(client, file)` puis rejoue
 * `uploadTransfer` avec l'état rendu : `refresh-parts` reste la source de
 * vérité côté stockage, les parties confirmées ne sont pas renvoyées.
 *
 * API (petite surface, toutes les lectures sont sûres quand le stockage est
 * absent ou bloqué) :
 * - `fileFingerprint(file)` → empreinte stable d'un fichier ;
 * - `matchesUploadFile(fingerprint, file)` → même nom, taille et lastModified ;
 * - `saveUploadResume(input, options?)` → upsert borné d'un état ;
 * - `findUploadResume(file, options?)` → état du fichier, ou `null` (état
 *   absent, différent, expiré ou illisible) ;
 * - `loadUploadResume(transferId, options?)` → état d'un transfert précis ;
 * - `clearUploadResume(transferId, options?)` → purge après un envoi réussi.
 *
 * Bornes : au plus `UPLOAD_RESUME_MAX_ENTRIES` transferts, au plus 4096
 * parties par transfert, expiration après `UPLOAD_RESUME_TTL_MS`. Les entrées
 * expirées ou illisibles sont supprimées à la lecture ; un état corrompu
 * n'empêche jamais un envoi de repartir de zéro.
 *
 * Aucun secret n'est stocké : ni jeton, ni URL pré-signée, ni contenu de
 * fichier — seulement des identifiants opaques, des ETags et l'empreinte.
 */

export const UPLOAD_RESUME_STORAGE_KEY = "studio-os.transfer-resume.v1";
/** Un envoi interrompu depuis plus de 24 h n'est plus repris : on repart de zéro. */
export const UPLOAD_RESUME_TTL_MS = 24 * 60 * 60 * 1000;
/** Nombre d'envois interrompus conservés simultanément. */
export const UPLOAD_RESUME_MAX_ENTRIES = 4;

const SCHEMA_VERSION = 1;
const MAX_PARTS = 4096;
const MAX_NAME_LENGTH = 512;
const MAX_TRANSFER_ID_LENGTH = 200;
const MAX_UPLOAD_ID_LENGTH = 1024;
const MAX_ETAG_LENGTH = 200;

type ResumeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface UploadResumeOptions {
  /** Horloge injectable (tests, expiration) ; `Date.now()` par défaut. */
  now?: number;
  /** `undefined` → `globalThis.localStorage` ; `null` → pas de stockage. */
  store?: ResumeStorage | null;
}

/** Empreinte stable d'un fichier local : ni son contenu, ni un chemin. */
export interface UploadFileFingerprint {
  name: string;
  size: number;
  lastModified: number;
}

export interface FileFingerprintSource {
  name: string;
  size: number;
  lastModified: number;
}

export interface UploadResumeInput {
  transferId: string;
  uploadId: string;
  fingerprint: UploadFileFingerprint;
  /** ETags des parties déjà confirmées, indexés par numéro de partie. */
  parts?: Record<number, string>;
}

export interface UploadResumeRecord extends UploadResumeInput {
  parts: Record<number, string>;
  /** Epoch ms du dernier enregistrement (borne l'expiration). */
  savedAt: number;
}

interface Envelope {
  schema: number;
  entries: UploadResumeRecord[];
}

function resolveStore(options: UploadResumeOptions): ResumeStorage | null {
  if (options.store !== undefined) return options.store;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function normalizeEtag(value: string): string {
  return value.replace(/^"|"$/g, "");
}

function sanitizeFingerprint(value: unknown): UploadFileFingerprint | null {
  if (!isRecord(value)) return null;
  const { name, size, lastModified } = value;
  if (!isBoundedString(name, MAX_NAME_LENGTH)) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  if (typeof lastModified !== "number" || !Number.isFinite(lastModified) || lastModified < 0) return null;
  return { name, size, lastModified };
}

function sanitizeParts(value: unknown): Record<number, string> {
  const parts: Record<number, string> = {};
  if (!isRecord(value)) return parts;
  let kept = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (kept >= MAX_PARTS) break;
    const partNumber = Number.parseInt(key, 10);
    if (!Number.isInteger(partNumber) || partNumber <= 0 || String(partNumber) !== key) continue;
    if (!isBoundedString(raw, MAX_ETAG_LENGTH)) continue;
    parts[partNumber] = normalizeEtag(raw);
    kept += 1;
  }
  return parts;
}

function sanitizeRecord(value: unknown): UploadResumeRecord | null {
  if (!isRecord(value)) return null;
  if (!isBoundedString(value.transferId, MAX_TRANSFER_ID_LENGTH)) return null;
  if (!isBoundedString(value.uploadId, MAX_UPLOAD_ID_LENGTH)) return null;
  const fingerprint = sanitizeFingerprint(value.fingerprint);
  if (fingerprint === null) return null;
  const savedAt = value.savedAt;
  if (typeof savedAt !== "number" || !Number.isFinite(savedAt) || savedAt <= 0) return null;
  return {
    transferId: value.transferId,
    uploadId: value.uploadId,
    fingerprint,
    parts: sanitizeParts(value.parts),
    savedAt,
  };
}

function writeEntries(store: ResumeStorage, entries: UploadResumeRecord[]): void {
  const envelope: Envelope = { schema: SCHEMA_VERSION, entries };
  try {
    store.setItem(UPLOAD_RESUME_STORAGE_KEY, JSON.stringify(envelope));
  } catch {
    // Stockage plein ou refusé : l'envoi continue, seule la reprise est perdue.
  }
}

function removeQuietly(store: ResumeStorage): void {
  try {
    store.removeItem(UPLOAD_RESUME_STORAGE_KEY);
  } catch {
    // Rien à réparer : l'état est local et régénérable.
  }
}

/**
 * Lit les états valides, les trie du plus récent au plus ancien et supprime
 * du stockage tout ce qui est expiré, corrompu ou au-delà de la borne.
 */
function readEntries(store: ResumeStorage, now: number): UploadResumeRecord[] {
  let raw: string | null;
  try {
    raw = store.getItem(UPLOAD_RESUME_STORAGE_KEY);
  } catch {
    return [];
  }
  if (raw === null || raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    removeQuietly(store);
    return [];
  }
  if (!isRecord(parsed) || parsed.schema !== SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
    removeQuietly(store);
    return [];
  }
  const entries: UploadResumeRecord[] = [];
  let dropped = false;
  for (const item of parsed.entries) {
    const record = sanitizeRecord(item);
    if (record === null || record.savedAt + UPLOAD_RESUME_TTL_MS <= now) {
      dropped = true;
      continue;
    }
    entries.push(record);
  }
  entries.sort((a, b) => b.savedAt - a.savedAt);
  if (entries.length > UPLOAD_RESUME_MAX_ENTRIES) {
    entries.length = UPLOAD_RESUME_MAX_ENTRIES;
    dropped = true;
  }
  if (dropped) writeEntries(store, entries);
  return entries;
}

/** Empreinte d'un fichier local : nom, taille et lastModified, rien d'autre. */
export function fileFingerprint(file: FileFingerprintSource): UploadFileFingerprint {
  return { name: file.name, size: file.size, lastModified: file.lastModified };
}

/** Même fichier au sens de la reprise : nom, taille et lastModified identiques. */
export function matchesUploadFile(fingerprint: UploadFileFingerprint, file: FileFingerprintSource): boolean {
  return (
    fingerprint.name === file.name &&
    fingerprint.size === file.size &&
    fingerprint.lastModified === file.lastModified
  );
}

/** Upsert borné de l'état d'un envoi ; sans stockage disponible, ne fait rien. */
export function saveUploadResume(input: UploadResumeInput, options: UploadResumeOptions = {}): void {
  const store = resolveStore(options);
  if (store === null) return;
  const now = options.now ?? Date.now();
  const record = sanitizeRecord({ ...input, parts: input.parts ?? {}, savedAt: now });
  if (record === null) return;
  const entries = readEntries(store, now).filter((entry) => entry.transferId !== record.transferId);
  entries.unshift(record);
  entries.sort((a, b) => b.savedAt - a.savedAt);
  writeEntries(store, entries.slice(0, UPLOAD_RESUME_MAX_ENTRIES));
}

/** État du dernier envoi interrompu pour ce fichier, ou `null`. */
export function findUploadResume(
  file: FileFingerprintSource,
  options: UploadResumeOptions = {},
): UploadResumeRecord | null {
  const store = resolveStore(options);
  if (store === null) return null;
  const now = options.now ?? Date.now();
  return readEntries(store, now).find((entry) => matchesUploadFile(entry.fingerprint, file)) ?? null;
}

/** État persisté pour un transfert précis, ou `null`. */
export function loadUploadResume(
  transferId: string,
  options: UploadResumeOptions = {},
): UploadResumeRecord | null {
  const store = resolveStore(options);
  if (store === null) return null;
  return readEntries(store, options.now ?? Date.now()).find((entry) => entry.transferId === transferId) ?? null;
}

/** Purge l'état d'un transfert (envoi réussi, fichier remplacé, transfert périmé). */
export function clearUploadResume(transferId: string, options: UploadResumeOptions = {}): void {
  const store = resolveStore(options);
  if (store === null) return;
  const entries = readEntries(store, options.now ?? Date.now());
  const remaining = entries.filter((entry) => entry.transferId !== transferId);
  if (remaining.length !== entries.length) writeEntries(store, remaining);
}
