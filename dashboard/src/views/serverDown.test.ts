// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { renderMachines } from "./machines";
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
});
