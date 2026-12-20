// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { renderMachines } from "./machines";
import { renderProjectDetail } from "./projectDetail";
import { renderTasksInto } from "./tasks";

const offline = vi.fn(async () => {
  throw new TypeError("Failed to fetch");
});
const client = { GET: offline } as unknown as StudioClient;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("serveur injoignable", () => {
  it("Tâches (tous les projets) : affiche l'erreur et permet de réessayer", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    await renderTasksInto(root, { client, authed: true, scopeLabel: "Studio" });
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain("Tâches indisponibles"));
    expect(root.querySelector("[role=alert]")?.textContent).toContain("Impossible de joindre le serveur");
    expect(root.querySelector("[role=alert]")?.textContent).not.toContain("Failed to fetch");
    expect(root.querySelector("[data-reload]")).not.toBeNull();
  });

  it("Appareils : la cause commune n'est dite qu'une fois", async () => {
    vi.stubGlobal("fetch", offline);
    const root = document.createElement("div");
    document.body.append(root);
    await renderMachines(root, { client, authed: true, baseUrl: "https://studio.example" });
    const alert = root.querySelector("[role=alert]")?.textContent ?? "";
    expect(alert.split("Impossible de joindre le serveur")).toHaveLength(2);
  });

  it("Projet : titre, cause lisible et « Réessayer » qui relance", async () => {
    offline.mockClear();
    const root = document.createElement("div");
    document.body.append(root);
    await renderProjectDetail(root, { client, authed: true, baseUrl: "https://studio.example" } as never, "p1", "tasks");
    expect(root.querySelector("h1")).not.toBeNull();
    expect(root.querySelector("[role=alert]")?.textContent).toContain("Impossible de joindre le serveur");
    const before = offline.mock.calls.length;
    root.querySelector<HTMLButtonElement>("[data-project-retry]")!.click();
    expect(offline.mock.calls.length).toBeGreaterThan(before);
  });

  it("Appareils avec des lignes : la cause d'une panne partielle n'est dite qu'une fois", async () => {
    vi.stubGlobal("fetch", offline);
    const agent = { id: "a1", machine_id: "m1", display_name: "Claude" };
    const partial = {
      GET: vi.fn(async (path: string) => {
        if (path !== "/api/v1/agents") throw new TypeError("Failed to fetch");
        return { data: [agent], response: new Response(null, { status: 200 }) };
      }),
    } as unknown as StudioClient;
    const root = document.createElement("div");
    document.body.append(root);
    await renderMachines(root, { client: partial, authed: true, baseUrl: "https://studio.example" });
    const banner = [...root.querySelectorAll(".machines-notice--warning")].map((node) => node.textContent ?? "").find((text) => text.startsWith("Données partielles")) ?? "";
    expect(banner).toContain("sessions, événements");
    expect(banner.split("Impossible de joindre le serveur")).toHaveLength(2);
  });
});
