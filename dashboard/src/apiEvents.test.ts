// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToken, setToken } from "./auth";
import { API_WRITE_EVENT, invalidateApiCache, observedFetch, setApiObserver } from "./apiEvents";
import { getActiveStudioId, setActiveStudioId } from "./studioContext";

const realFetch = globalThis.fetch;

function stubFetch(impl: () => Promise<Response>): void {
  globalThis.fetch = vi.fn(impl) as unknown as typeof fetch;
}

beforeEach(() => {
  clearToken();
  invalidateApiCache();
});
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

describe("lectures partagées", () => {
  const url = (path: string): string => `https://x.example/api/v1/${path}`;
  const as = (token: string, extra: Record<string, string> = {}): RequestInit => ({
    headers: { Authorization: `Bearer ${token}`, ...extra },
  });
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  /** Réseau piloté : chaque appel attend `answer(i)` ou `fail(i)`. */
  let calls: { input: RequestInfo | URL; init?: RequestInit; resolve: (r: Response) => void; reject: (e: unknown) => void }[];
  const answer = (i: number, body: unknown = i, status = 200): void => calls[i]!.resolve(Response.json(body, { status }));

  beforeEach(() => {
    calls = [];
    globalThis.fetch = vi.fn(
      (input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          calls.push({ input, init, resolve, reject });
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    ) as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.useRealTimers();
    setActiveStudioId(null);
  });

  it("fusionne deux GET identiques, chacun avec sa réponse lisible", async () => {
    const both = [observedFetch(new Request(url("projects"), as("t"))), observedFetch(new Request(url("projects"), as("t")))];
    await settle();
    expect(calls).toHaveLength(1);
    answer(0, { id: "p" });
    const [a, b] = await Promise.all(both);
    expect(await a!.json()).toEqual({ id: "p" });
    expect(await b!.json()).toEqual({ id: "p" });
  });

  it("sert les relectures pendant 2 s comptées depuis l'envoi", async () => {
    vi.useFakeTimers();
    const first = observedFetch(url("projects"));
    await vi.advanceTimersByTimeAsync(1500);
    answer(0);
    await first;
    await vi.advanceTimersByTimeAsync(499);
    expect(await (await observedFetch(url("projects"))).json()).toBe(0);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    void observedFetch(url("projects"));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    answer(1);
  });

  it("sépare sessions, studios et formats", async () => {
    setActiveStudioId("s1");
    const all = [observedFetch(url("projects"), as("a")), observedFetch(url("projects"), as("b"))];
    all.push(observedFetch(url("projects"), as("a", { Accept: "text/plain" })));
    setActiveStudioId("s2");
    all.push(observedFetch(url("projects"), as("a")));
    await settle();
    expect(calls).toHaveLength(4);
    calls.forEach((_, i) => answer(i));
    expect(await Promise.all((await Promise.all(all)).map((r) => r.json()))).toEqual([0, 1, 2, 3]);
  });

  it("une écriture écarte les lectures parties avant ou pendant elle, même si elle échoue", async () => {
    const before = observedFetch(url("tasks"));
    await settle();
    const write = observedFetch(url("tasks"), { method: "POST" });
    const during = observedFetch(url("tasks"));
    await settle();
    expect(calls).toHaveLength(3); // `during` n'a pas rejoint `before`
    calls[1]!.reject(new TypeError("offline"));
    await expect(write).rejects.toThrow("offline");
    const after = observedFetch(url("tasks"));
    await settle();
    expect(calls).toHaveLength(4);
    [0, 2, 3].forEach((i) => answer(i));
    await Promise.all([before, during, after]);
    expect(await (await observedFetch(url("tasks"))).json()).toBe(3);
    expect(calls).toHaveLength(4);
  });

  it("le signal d'écriture trouve un cache déjà vide", async () => {
    const first = observedFetch(url("review-queue"));
    await settle();
    answer(0);
    await first;
    let reread: Promise<Response> | undefined;
    const onWrite = (): void => void (reread = observedFetch(url("review-queue")));
    window.addEventListener(API_WRITE_EVENT, onWrite, { once: true });
    const write = observedFetch(url("decisions/1/accept"), { method: "POST" });
    await settle();
    answer(1);
    await write;
    await settle();
    expect(calls).toHaveLength(3);
    answer(2);
    expect(await (await reread!).json()).toBe(2);
  });

  it("ne partage ni l'authentification, ni no-store, ni les exports, et ne garde pas une erreur", async () => {
    stubFetch(async () => new Response("{}", { status: 200 }));
    for (const path of ["auth/me", "studios/s/exports/e", "roadmaps/r/export"]) {
      await Promise.all([observedFetch(url(path)), observedFetch(url(path))]);
    }
    await Promise.all([1, 2].map(() => observedFetch(url("projects"), { cache: "no-store" })));
    expect(globalThis.fetch).toHaveBeenCalledTimes(8);
    stubFetch(async () => new Response("{}", { status: 500 }));
    await observedFetch(url("projects"));
    await observedFetch(url("projects"));
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it("limite à 6 lectures, dans l'ordre, sans compter le flux direct ni les écritures", async () => {
    const stream = observedFetch(url("events/stream?project=p"));
    const pending = Array.from({ length: 8 }, (_, i) => observedFetch(url(`tasks/${i}`)));
    await settle();
    expect(calls).toHaveLength(7);
    const write = observedFetch(url("tasks"), { method: "POST" });
    await settle();
    expect(calls).toHaveLength(8);
    calls[3]!.reject(new TypeError("offline")); // une erreur rend la place
    await expect(pending[2]).rejects.toThrow("offline");
    await settle();
    expect(calls.slice(8).map((c) => c.input)).toEqual([url("tasks/6")]);
    answer(1);
    await settle();
    expect(calls.slice(8).map((c) => c.input)).toEqual([url("tasks/6"), url("tasks/7")]);
    calls.forEach((_, i) => answer(i));
    await Promise.all([stream, write, ...pending.filter((_, i) => i !== 2)]);
  });

  it("un appelant abandonné est rejeté tout de suite, en vol ou en file, sans gêner les autres", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const kept = observedFetch(url("tasks/0"));
    const dropped = [observedFetch(url("tasks/0"), { signal })];
    const others = [1, 2, 3, 4, 5].map((i) => observedFetch(url(`tasks/${i}`)));
    dropped.push(observedFetch(url("tasks/queued"), { signal }), observedFetch(url("auth/me"), { signal }));
    await settle();
    expect(calls).toHaveLength(6);
    controller.abort(new Error("annulé"));
    for (const call of dropped) await expect(call).rejects.toThrow("annulé");
    calls.forEach((_, i) => answer(i));
    expect((await kept).status).toBe(200);
    await Promise.all(others);
    await settle();
    expect(calls.map((c) => c.input)).not.toContain(url("auth/me"));
    calls.forEach((_, i) => answer(i));
    await settle();
    // Toutes les places sont rendues : six nouvelles lectures partent ensemble.
    const from = calls.length;
    const last = [0, 1, 2, 3, 4, 5].map((i) => observedFetch(url(`agents/${i}`)));
    await settle();
    expect(calls).toHaveLength(from + 6);
    calls.forEach((_, i) => answer(i));
    await Promise.all(last);
  });

  it("l'abandon du premier appelant pendant l'attente d'un 429 ne fait pas échouer les autres", async () => {
    await import("./rateLimitRetry");
    let sent = 0;
    stubFetch(async () =>
      sent++ === 0 ? new Response("", { status: 429, headers: { "Retry-After": "1" } }) : new Response("ok"),
    );
    const controller = new AbortController();
    const first = observedFetch(new Request(url("tasks/429"), { signal: controller.signal }));
    const second = observedFetch(new Request(url("tasks/429")));
    const refused = expect(first).rejects.toThrow("annulé");
    await settle();
    controller.abort(new Error("annulé"));
    await refused;
    expect(await (await second).text()).toBe("ok");
    expect(sent).toBe(2);
  });

  it("des lectures sans réponse rendent leur place après 5 s, une seule fois, et ne sont plus rejointes", async () => {
    vi.useFakeTimers();
    const stuck = Array.from({ length: 6 }, (_, i) => observedFetch(url(`tasks/${i}`)));
    const queued = Array.from({ length: 7 }, (_, i) => observedFetch(url(`projects/${i}`)));
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(12);
    // Réponse tardive : l'appelant la reçoit, sans rendre une seconde place.
    answer(0);
    expect(await (await stuck[0]!).json()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(12);
    const again = observedFetch(url("tasks/1"));
    answer(6);
    answer(7);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.slice(12).map((c) => c.input)).toEqual([url("projects/6"), url("tasks/1")]);
    calls.forEach((_, i) => answer(i));
    await Promise.all([...stuck, ...queued, again]);
  });

  it("six 429 en attente n'interbloquent pas la file", async () => {
    await import("./rateLimitRetry");
    vi.useFakeTimers();
    const seen = new Set<string>();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (seen.has(String(input))) return Response.json("ok");
      seen.add(String(input));
      return new Response("", { status: 429, headers: { "retry-after": "1" } });
    }) as unknown as typeof fetch;
    const all = Promise.all(Array.from({ length: 13 }, (_, i) => observedFetch(url(`tasks/${i}`))));
    await vi.advanceTimersByTimeAsync(3000);
    expect((await all).every((r) => r.ok)).toBe(true);
  });
});
