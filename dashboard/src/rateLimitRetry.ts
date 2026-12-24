// Replay of a rate-limited call, loaded only when a 429 arrives.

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
export default async function retryRateLimited(
  response: Response,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  spare: Request | null,
): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (url.includes("/api/v1/auth/")) return response;
  // An explicit null detaches a shared read from its first caller's signal.
  const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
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
