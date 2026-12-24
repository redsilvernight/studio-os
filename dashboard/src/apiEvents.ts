/**
 * Connection signals from the API client.
 *
 * The client reports what it observes on every call — the server answered, the
 * network failed, the session was refused — so the Desktop shell can show one
 * honest connection state without polling. With no observer installed (the web
 * build) no signal is emitted. API reads are also merged, briefly cached and
 * capped here, so views reading the same resources share one request.
 */
import { getToken } from "./auth";
import { advisoryLatest, parseUpgradeRequired, type UpgradeInfo } from "./clientCompatibility";
import { getActiveStudioId, setActiveStudioId, setLastStudioId, STUDIO_STALE_EVENT } from "./studioContext";

export interface ApiObserver {
  /**
   * Refuse a request before it leaves (no network call, no `reachable` signal).
   * The Desktop shell uses it so a relative URL never resolves against the
   * Desktop origin (`tauri.localhost`), which is never a server.
   */
  refuse?(url: string): boolean;
  /** The server answered (any HTTP status): it is reachable. */
  reachable?(): void;
  /** The request never got an answer (offline, DNS, refused, blocked). */
  networkError?(): void;
  /** A signed-in session was refused (HTTP 401). */
  unauthorized?(): void;
  /** The server says a newer client build is recommended (C1 grace window). */
  clientUpdate?(latest: string): void;
  /** The server refused this build outright (426 client_upgrade_required). */
  upgradeRequired?(info: UpgradeInfo): void;
}

let observer: ApiObserver | null = null;

export function setApiObserver(next: ApiObserver | null): void {
  observer = next;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function authorizationOf(input: RequestInfo | URL, init?: RequestInit): string | null {
  if (init?.headers !== undefined) return new Headers(init.headers).get("Authorization");
  return input instanceof Request ? input.headers.get("Authorization") : null;
}

/**
 * A 401 ends the session only if the refused request carried the current
 * token: a late answer to a call made with a previous token never signs out
 * the session that replaced it, and a login attempt (no bearer) never does.
 */
function refusedCurrentSession(input: RequestInfo | URL, init?: RequestInit): boolean {
  const token = getToken();
  return token !== null && authorizationOf(input, init) === `Bearer ${token}`;
}

/** Une écriture a réussi : les compteurs globaux (badge « À valider ») sont à relire. */
export const API_WRITE_EVENT = "studio:api-write";

function methodOf(input: RequestInfo | URL, init?: RequestInit): string {
  return (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
}

function headersOf(input: RequestInfo | URL, init?: RequestInit): Headers {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
}

function isWrite(input: RequestInfo | URL, init?: RequestInit): boolean {
  const method = methodOf(input, init);
  return method !== "GET" && method !== "HEAD" && !urlOf(input).includes("/api/v1/auth/");
}

const STUDIO_HEADER = "X-Studio-Id";

/** Routes non liées au studio actif : session, liste des studios, invitations. */
const UNSCOPED_PATH = /\/api\/v1\/(auth|studios|invitations)(\/|$)/;

/** Ajoute le studio affiché à tout appel API authentifié et lié à un studio. */
function withStudio(input: RequestInfo | URL, init?: RequestInit): { init?: RequestInit; sent: string | null } {
  const studioId = getActiveStudioId();
  const path = urlOf(input).split("?")[0] ?? "";
  if (studioId === null || authorizationOf(input, init) === null) return { init, sent: null };
  if (!path.includes("/api/v1/") || UNSCOPED_PATH.test(path)) return { init, sent: null };
  const headers = headersOf(input, init);
  if (headers.has(STUDIO_HEADER)) return { init, sent: null };
  headers.set(STUDIO_HEADER, studioId);
  return { init: { ...init, headers }, sent: studioId };
}

/** 403 `studio/read` sur le studio envoyé : identifiant périmé, on l'oublie. */
async function forgetStaleStudio(response: Response, sent: string): Promise<void> {
  try {
    const body = (await response.clone().json()) as {
      detail?: { error_code?: unknown; resource?: unknown; action?: unknown };
    } | null;
    const detail = body?.detail;
    if (detail?.error_code !== "forbidden" || detail.resource !== "studio" || detail.action !== "read") return;
  } catch {
    return;
  }
  if (getActiveStudioId() !== sent) return;
  setActiveStudioId(null);
  setLastStudioId(null);
  globalThis.dispatchEvent?.(new CustomEvent(STUDIO_STALE_EVENT));
}

/** Plus court que tout polling (3 à 5 s) : un poll relit toujours le serveur. */
const CACHE_TTL_MS = 2000;
const MAX_CONCURRENT_READS = 6;
/** Une lecture sans réponse au-delà rend sa place et n'est plus rejointe. */
const READ_HOLD_MS = 5000;

/** Connexion longue : ni cache, ni fusion, ni place du plafond. */
const STREAM_PATH = "/api/v1/events/stream";
/** Session et exports (volumineux ou liens à durée courte) : jamais partagés. */
const UNSHARED_PATH = /\/api\/v1\/auth\/|\/exports?(\/|\?|$)/;

interface SharedRead {
  /** Heure d'envoi après une réponse 2xx ; Infinity en file, repoussée en vol, 0 si non réutilisable. */
  sentAt: number;
  response: Promise<Response>;
}

const reads = new Map<string, SharedRead>();

/**
 * Oublie toutes les lectures, celles en vol comprises : retirées de la table,
 * elles ne sont plus rejointes et leur réponse n'est plus resservie.
 */
export function invalidateApiCache(): void {
  reads.clear();
}

let activeReads = 0;
const waitingReads: (() => void)[] = [];

/** Une place est cédée directement au premier en attente (FIFO strict). */
async function withReadSlot(run: () => Promise<Response>): Promise<Response> {
  if (activeReads < MAX_CONCURRENT_READS) activeReads++;
  else await new Promise<void>((resolve) => waitingReads.push(resolve));
  let held = true;
  const release = (): void => {
    if (!held) return;
    held = false;
    const next = waitingReads.shift();
    if (next) next();
    else activeReads--;
  };
  const timer = setTimeout(release, READ_HOLD_MS);
  try {
    const response = await run();
    // La place couvre aussi le corps ; il est gardé en mémoire pour les clones.
    await response.clone().arrayBuffer();
    return response;
  } finally {
    clearTimeout(timer);
    release();
  }
}

/** Rejette dès l'abandon de cet appelant, sans toucher au travail partagé. */
function abortable(work: Promise<Response>, signal: AbortSignal | null | undefined): Promise<Response> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export const observedFetch: typeof fetch = async (input, requestInit) => {
  const { init, sent } = withStudio(input, requestInit);
  const url = urlOf(input);
  if (observer?.refuse?.(url)) {
    observer.networkError?.();
    throw new TypeError("no server address configured");
  }
  if (methodOf(input, init) !== "GET" || !url.includes("/api/v1/") || url.includes(STREAM_PATH)) {
    return send(input, init, sent);
  }
  const request = input instanceof Request ? input : null;
  const signal = init?.signal ?? request?.signal;
  signal?.throwIfAborted();
  if (UNSHARED_PATH.test(url) || (init?.cache ?? request?.cache) === "no-store") {
    return abortable(
      withReadSlot(() => {
        signal?.throwIfAborted(); // abandonné en file : aucun envoi
        return send(input, init, sent);
      }),
      signal,
    );
  }
  // Tous les en-têtes : session, studio et format séparent les réponses.
  const key = JSON.stringify([url, [...headersOf(input, init)]]);
  const now = Date.now();
  for (const [k, read] of reads) if (now - read.sentAt >= CACHE_TTL_MS) reads.delete(k);
  let read = reads.get(key);
  if (read === undefined) {
    let sentAt = 0;
    const created = { sentAt: Infinity } as SharedRead;
    // Affectée après coup : l'envoi, immédiat si une place est libre, date déjà la lecture.
    created.response = withReadSlot(() => {
      sentAt = Date.now();
      created.sentAt = sentAt + READ_HOLD_MS - CACHE_TTL_MS;
      // Sans signal : l'abandon d'un appelant n'annule pas la lecture des autres.
      return send(input, { ...init, signal: null }, sent);
    }).then(
      (response) => {
        created.sentAt = response.ok ? sentAt : 0;
        return response;
      },
      (error: unknown) => {
        created.sentAt = 0;
        throw error;
      },
    );
    read = created;
    reads.set(key, read);
  }
  return (await abortable(read.response, signal)).clone();
};

async function send(input: RequestInfo | URL, init: RequestInit | undefined, sent: string | null): Promise<Response> {
  const write = isWrite(input, init);
  if (write) invalidateApiCache();
  let response: Response;
  try {
    const spare = input instanceof Request ? input.clone() : null;
    response = await globalThis.fetch(input, init);
    // Lazy: keeps the replay logic out of the initial bundle (budget).
    if (response.status === 429) response = await (await import("./rateLimitRetry")).default(response, input, init, spare);
  } catch (error) {
    observer?.networkError?.();
    throw error;
  } finally {
    // Avant API_WRITE_EVENT, dont les écouteurs relisent aussitôt.
    if (write) invalidateApiCache();
  }
  observer?.reachable?.();
  if (response.ok && write) globalThis.dispatchEvent?.(new CustomEvent(API_WRITE_EVENT));
  if (response.status === 403 && sent !== null) await forgetStaleStudio(response, sent);
  if (response.status === 401 && refusedCurrentSession(input, init)) observer?.unauthorized?.();
  const headers = response.headers;
  const latest = headers ? advisoryLatest(headers) : null;
  if (latest !== null) observer?.clientUpdate?.(latest);
  if (response.status === 426 && typeof response.clone === "function") {
    // The structured detail lives in the body; a clone avoids consuming the
    // caller's stream. A malformed body simply yields no blocking screen.
    try {
      const body: unknown = await response.clone().json();
      const detail = (body as { detail?: { error_code?: unknown } } | null)?.detail;
      const code = typeof detail?.error_code === "string" ? detail.error_code : null;
      const info = parseUpgradeRequired(code, detail);
      if (info !== null) observer?.upgradeRequired?.(info);
    } catch {
      // Non-JSON body: nothing to display.
    }
  }
  return response;
}
