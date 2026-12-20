/**
 * Connection signals from the API client.
 *
 * The client reports what it observes on every call — the server answered, the
 * network failed, the session was refused — so the Desktop shell can show one
 * honest connection state without polling. With no observer installed (the web
 * build) this is a transparent `fetch`.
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

function isWrite(input: RequestInfo | URL, init?: RequestInit): boolean {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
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
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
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

/** 429 retries per call; the server's `Retry-After` is honored up to the cap. */
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_MAX_WAIT_MS = 10_000;

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers?.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, RATE_LIMIT_MAX_WAIT_MS) : 1000;
}

/** Waits `ms`, rejecting at once with the abort reason if `signal` fires. */
function abortableDelay(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A 429 is refused before any handler runs, so the call is replayed as is
 * after `Retry-After` instead of surfacing a transient burst as an error.
 * Login keeps its own 429 message (`/api/v1/auth/`). `spare` is an unread copy
 * of a Request input, whose body the first fetch consumed.
 */
async function retryRateLimited(
  response: Response,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  spare: Request | null,
): Promise<Response> {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  // Only the rate limiter sends Retry-After: a handler's own 429 (e.g.
  // coordination_rate_limited) would not clear within the wait.
  for (let attempt = 0; attempt < RATE_LIMIT_RETRIES && response.status === 429 && response.headers?.has("retry-after"); attempt++) {
    await abortableDelay(retryAfterMs(response), signal);
    const replay = spare ?? input;
    spare = spare?.clone() ?? null;
    response = await globalThis.fetch(replay, init);
  }
  return response;
}

export const observedFetch: typeof fetch = async (input, requestInit) => {
  const { init, sent } = withStudio(input, requestInit);
  if (observer?.refuse?.(urlOf(input))) {
    observer.networkError?.();
    throw new TypeError("no server address configured");
  }
  let response: Response;
  try {
    const retryable = !urlOf(input).includes("/api/v1/auth/");
    const spare = retryable && input instanceof Request ? input.clone() : null;
    response = await globalThis.fetch(input, init);
    if (response.status === 429 && retryable) response = await retryRateLimited(response, input, init, spare);
  } catch (error) {
    observer?.networkError?.();
    throw error;
  }
  observer?.reachable?.();
  if (response.ok && isWrite(input, requestInit)) globalThis.dispatchEvent?.(new CustomEvent(API_WRITE_EVENT));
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
};
