// @vitest-environment happy-dom
/** Câblage du shell (`main.ts`) sur le temps réel : un seul flux par onglet. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RealtimeCallbacks } from "./realtime";

const PROJECTS = ["a", "b", "c"].map((c) => `${c.repeat(8)}-1111-4111-8111-111111111111`);
const opened: string[] = [];
const active = new Set<string>();
let maxActive = 0;
let callbacks: RealtimeCallbacks | null = null;

vi.mock("./realtime", async (original) => ({
  ...(await original<typeof import("./realtime")>()),
  startRealtimeConnection: (_url: string, _token: string, projectId: string, cbs: RealtimeCallbacks) => {
    opened.push(projectId);
    active.add(projectId);
    maxActive = Math.max(maxActive, active.size);
    callbacks = cbs;
    return { close: () => active.delete(projectId) };
  },
}));

// Seul le shell est testé : la vraie page planterait sur les réponses vides ci-dessous.
vi.mock("./views/projectDetail", () => ({ renderProjectDetail: async () => {}, holdProjectTabs: () => false }));

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } })));
});

afterEach(() => {
  setHidden(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("changer de projet ferme l'ancien flux ; la bannière de conflit survit à l'onglet masqué", async () => {
  document.body.innerHTML = `<div id="app"></div>`;
  const { setToken } = await import("./auth");
  setToken("tok");
  location.hash = `#/projets/${PROJECTS[0]}`;
  await import("./main");
  await vi.waitFor(() => expect(opened).toEqual([PROJECTS[0]]));
  for (const id of PROJECTS.slice(1)) {
    location.hash = `#/projets/${id}`;
    await vi.waitFor(() => expect(opened.at(-1)).toBe(id));
  }
  expect(opened).toEqual(PROJECTS);
  expect(maxActive).toBe(1);
  expect([...active]).toEqual([PROJECTS[2]]);

  vi.useFakeTimers();
  const banner = document.getElementById("conflict-banner") as HTMLElement;
  setHidden(true);
  callbacks?.onConflict?.({ event_type: "resource.conflict", payload: { resource_path: "a.tscn" } } as never);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("a.tscn");
  setHidden(false);
  await vi.advanceTimersByTimeAsync(7_999);
  expect(banner.hidden).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(banner.hidden).toBe(true);
  vi.useRealTimers();
  // Fil d’Ariane et bandeaux arrivent en import différé : les laisser finir avant la fermeture du DOM.
  await vi.dynamicImportSettled();
}, 20_000);
