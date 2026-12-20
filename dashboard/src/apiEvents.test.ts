// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToken, setToken } from "./auth";
import { API_WRITE_EVENT, observedFetch, setApiObserver } from "./apiEvents";
import { getActiveStudioId, setActiveStudioId } from "./studioContext";

const realFetch = globalThis.fetch;

function stubFetch(impl: () => Promise<Response>): void {
  globalThis.fetch = vi.fn(impl) as unknown as typeof fetch;
}

beforeEach(() => clearToken());
afterEach(() => {
  globalThis.fetch = realFetch;
  setApiObserver(null);
  clearToken();
});

describe("observedFetch", () => {
  it("is a transparent fetch with no observer (web build)", async () => {
    stubFetch(async () => new Response("ok", { status: 200 }));
    const res = await observedFetch("https://x.example/a");
    expect(res.status).toBe(200);
    stubFetch(async () => {
      throw new TypeError("offline");
    });
    await expect(observedFetch("https://x.example/a")).rejects.toThrow("offline");
  });

  it("reports reachable on any HTTP answer, even an error status", async () => {
    const seen: string[] = [];
    setApiObserver({ reachable: () => seen.push("reachable"), networkError: () => seen.push("net") });
    stubFetch(async () => new Response("", { status: 500 }));
    expect((await observedFetch("https://x.example/a")).status).toBe(500);
    expect(seen).toEqual(["reachable"]);
  });

  it("reports a network error and still rejects", async () => {
    const seen: string[] = [];
    setApiObserver({ reachable: () => seen.push("reachable"), networkError: () => seen.push("net") });
    stubFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(observedFetch("https://x.example/a")).rejects.toThrow("Failed to fetch");
    expect(seen).toEqual(["net"]);
  });

  it("reports an expired session only for a 401 on the current token", async () => {
    const seen: string[] = [];
    const bearer = (token: string): RequestInit => ({ headers: { Authorization: `Bearer ${token}` } });
    setApiObserver({ unauthorized: () => seen.push("401") });
    stubFetch(async () => new Response("", { status: 401 }));
    await observedFetch("https://x.example/a", bearer("t"));
    expect(seen).toEqual([]);
    setToken("t");
    await observedFetch("https://x.example/login");
    expect(seen).toEqual([]);
    await observedFetch("https://x.example/a", bearer("old"));
    expect(seen).toEqual([]);
    await observedFetch("https://x.example/a", bearer("t"));
    await observedFetch(new Request("https://x.example/b", bearer("t")));
    expect(seen).toEqual(["401", "401"]);
  });

  it("refuses a request the observer rejects: no network call, no reachable signal", async () => {
    const seen: string[] = [];
    setApiObserver({
      refuse: (url) => !/^https?:\/\//.test(url),
      reachable: () => seen.push("reachable"),
      networkError: () => seen.push("net"),
    });
    stubFetch(async () => new Response("ok", { status: 200 }));
    await expect(observedFetch("/api/v1/projects")).rejects.toBeInstanceOf(TypeError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(seen).toEqual(["net"]);
    expect((await observedFetch("https://x.example/a")).status).toBe(200);
    expect(seen).toEqual(["net", "reachable"]);
  });

  it("surfaces the C1 advisory header on a successful answer", async () => {
    const seen: string[] = [];
    setApiObserver({ clientUpdate: (latest) => seen.push(latest) });
    stubFetch(
      async () =>
        new Response("", {
          status: 200,
          headers: { "x-studio-client-update": "recommended", "x-studio-client-latest": "0.2.0" },
        }),
    );
    await observedFetch("https://x.example/api/v1/projects");
    expect(seen).toEqual(["0.2.0"]);
  });

  it("parses a 426 into an upgrade-required signal without consuming the body", async () => {
    const seen: unknown[] = [];
    setApiObserver({ upgradeRequired: (info) => seen.push(info) });
    stubFetch(
      async () =>
        new Response(
          JSON.stringify({
            detail: {
              error_code: "client_upgrade_required",
              client: "dashboard",
              client_version: "0.0.9",
              minimum_supported: "0.1.0",
              latest: "0.2.0",
              message: "Trop ancien.",
            },
          }),
          { status: 426, headers: { "content-type": "application/json" } },
        ),
    );
    const response = await observedFetch("https://x.example/api/v1/projects");
    expect(response.status).toBe(426);
    expect(seen).toHaveLength(1);
    expect((seen[0] as { client: string }).client).toBe("dashboard");
    // The caller can still read the body: the signal used a clone.
    expect((await response.json()).detail.error_code).toBe("client_upgrade_required");
  });
});

describe("X-Studio-Id", () => {
  const bearer: RequestInit = { headers: { Authorization: "Bearer t" } };
  const stale = { detail: { error_code: "forbidden", resource: "studio", action: "read" } };
  let sent: (string | null)[];

  function answer(status: number, body: unknown = {}): void {
    sent = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      sent.push(headers.get("X-Studio-Id"));
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  }

  beforeEach(() => setActiveStudioId("s2"));
  afterEach(() => setActiveStudioId(null));

  it("is carried by authenticated studio-scoped reads, writes and streams", async () => {
    answer(200);
    await observedFetch("https://x.example/api/v1/projects", bearer);
    await observedFetch(new Request("https://x.example/api/v1/projects", { method: "POST", ...bearer }));
    await observedFetch("https://x.example/api/v1/events/stream?project=p", bearer);
    await observedFetch("https://x.example/api/v1/studio", bearer);
    expect(sent).toEqual(["s2", "s2", "s2", "s2"]);
  });

  it("is left off session, studio list, invitation and anonymous calls", async () => {
    answer(200);
    for (const path of ["auth/me", "studios", "studios/s1/members", "invitations/x"]) {
      await observedFetch(`https://x.example/api/v1/${path}`, bearer);
    }
    await observedFetch("https://x.example/api/v1/projects");
    expect(sent).toEqual([null, null, null, null, null]);
  });

  it("forgets a studio the server refuses, and only then", async () => {
    const seen = vi.fn();
    const target = new EventTarget();
    vi.stubGlobal("dispatchEvent", (event: Event) => target.dispatchEvent(event));
    target.addEventListener("studio-stale", seen);
    answer(403, { detail: { error_code: "forbidden", resource: "project", action: "read" } });
    await observedFetch("https://x.example/api/v1/projects", bearer);
    expect(getActiveStudioId()).toBe("s2");
    answer(403, stale);
    const response = await observedFetch("https://x.example/api/v1/projects", bearer);
    expect(await response.json()).toEqual(stale);
    expect(getActiveStudioId()).toBeNull();
    expect(seen).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});

describe("signal d'écriture réussie", () => {
  it("émis pour une écriture aboutie, jamais pour une lecture, un refus ou l'authentification", async () => {
    const seen = vi.fn();
    window.addEventListener(API_WRITE_EVENT, seen);
    stubFetch(async () => new Response("{}", { status: 200 }));
    await observedFetch("https://x.example/api/v1/review-queue");
    await observedFetch("https://x.example/api/v1/auth/refresh", { method: "POST" });
    expect(seen).not.toHaveBeenCalled();
    await observedFetch(new Request("https://x.example/api/v1/ai-work/1/resolve", { method: "POST" }));
    expect(seen).toHaveBeenCalledTimes(1);
    stubFetch(async () => new Response("{}", { status: 409 }));
    await observedFetch("https://x.example/api/v1/decisions/1/accept", { method: "POST" });
    expect(seen).toHaveBeenCalledTimes(1);
    window.removeEventListener(API_WRITE_EVENT, seen);
  });
});

describe("observedFetch sur 429", () => {
  // The replay module is lazy: load it once so fake timers see a resolved import.
  beforeAll(() => import("./rateLimitRetry"));
  afterEach(() => vi.useRealTimers());

  it("rejoue après Retry-After et rend la réponse suivante", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const pending = observedFetch(new Request("https://x.example/a", { method: "POST", body: "{}" }));
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await (fetch.mock.calls[1]![0] as Request).text()).toBe("{}");
  });

  it("s'arrête après deux nouveaux essais et borne l'attente à 10 s", async () => {
    vi.useFakeTimers();
    stubFetch(async () => new Response("", { status: 429, headers: { "retry-after": "600" } }));
    const pending = observedFetch("https://x.example/a");
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await pending).status).toBe(429);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it("ne rejoue pas la connexion, qui garde son propre message", async () => {
    stubFetch(async () => new Response("", { status: 429, headers: { "retry-after": "1" } }));
    expect((await observedFetch("https://x.example/api/v1/auth/login")).status).toBe(429);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("ne rejoue pas un 429 métier sans Retry-After", async () => {
    stubFetch(async () => new Response("", { status: 429 }));
    expect((await observedFetch("https://x.example/a")).status).toBe(429);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejette tout de suite un appel annulé pendant l'attente", async () => {
    stubFetch(async () => new Response("", { status: 429, headers: { "retry-after": "5" } }));
    const controller = new AbortController();
    const pending = observedFetch("https://x.example/a", { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error("annulé"));
    await expect(pending).rejects.toThrow("annulé");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});
