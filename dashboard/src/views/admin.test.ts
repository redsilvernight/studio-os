// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { fetchCanonicalMachines } from "../machinesApi";
import { adminIndicators, adminOverviewHtml, loadAdminOverview, renderAdmin, type AdminOverviewData } from "./admin";

vi.mock("../machinesApi", async (original) => ({ ...await original<typeof import("../machinesApi")>(), fetchCanonicalMachines: vi.fn() }));
const shell = vi.hoisted(() => ({ current: null as object | null }));
vi.mock("../desktopShell", () => ({ getDesktopShell: () => shell.current, refreshDaemon: vi.fn() }));

function snapshot(): AdminOverviewData {
  return {
    checkedAt: "2026-10-20T10:00:00Z",
    machines: { data: [{ id: "m1", owner_user_id: "u1", display_name: "Bureau", status: "online", last_seen_at: "2026-10-20T10:00:00Z", created_at: "2026-10-20T10:00:00Z", updated_at: "2026-10-20T10:00:00Z", version: 1 }] },
    runtimes: { data: [{ id: "r1", status: "active", harness_ref: "codex", provider_ref: "openai", model_ref: "configured" } as never] },
    bindings: { data: [{ id: "b1", target: { runtime_id: "r1" } } as never] },
    queue: { data: { items: [], generated_at: "2026-10-20T09:59:00Z" } },
    storage: { data: { consumed_bytes: 1024, quota_bytes: 4096, remaining_bytes: 3072, plan_storage_used_bytes: 0 } },
    daemon: null,
  };
}

afterEach(() => { vi.clearAllMocks(); document.body.innerHTML = ""; });

describe("adminOverviewHtml (P05-admin)", () => {
  it("Desktop non connecté : serveur et mises à jour restent accessibles", async () => {
    shell.current = {};
    const root = document.createElement("div");
    await renderAdmin(root);
    shell.current = null;
    expect(root.querySelector('a.ds-btn[href="#/reglages/application"]')?.textContent).toBe("Serveur et mises à jour");
  });

  it("page d'entrée Réglages : navigation des sections, sans identifiant visible", () => {
    const html = adminOverviewHtml();
    expect(html).toContain("<h1>Réglages</h1>");
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html).toContain("Voir les appareils");
    for (const [label, href] of [
      ["Mon compte", "#/reglages/mon-compte"],
      ["Équipe et accès", "#/reglages/equipe-acces"],
      ["Appareils", "#/reglages/appareils"],
      ["Moteurs IA", "#/reglages/moteurs"],
      ["Application", "#/reglages/application"],
      ["Abonnement", "#/abonnement"],
      ["Usage", "#/reglages/usage"],
      ["Confidentialité", "#/reglages/confidentialite"],
    ] as const) {
      expect(html).toContain(`href="${href}"`);
      expect(html).toContain(label);
    }
    expect(html).not.toContain("#/reglages/avance/inspecteur"); // « Avancé » : mode Expert seulement
    expect(html).not.toContain("Familles");
    expect(html).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
    expect(html).not.toContain("Connecté");
  });

  it("le chargement ne prétend pas que le système est sain", () => {
    const html = adminOverviewHtml();
    expect(html).toContain("Chargement des indicateurs");
    expect(html).not.toContain("Aucun problème détecté");
    expect(html).not.toContain("#/connaissances/carte");
  });

  it("état sain borné aux données consultées, portée et fraîcheur explicites", () => {
    const data = snapshot();
    expect(adminIndicators(data).filter((card) => card.attention)).toHaveLength(0);
    const html = adminOverviewHtml(data);
    expect(html).toContain("Aucun problème détecté dans les données consultées");
    expect(html).toContain("Consulté le");
    expect(html).toContain("Actualisation manuelle");
    expect(html).toContain("La synchronisation des autres appareils n'est pas observable");
    expect(html).toContain('href="#/fichiers"');
    expect(html).toContain("1 Kio utilisés");
  });

  it("appareil sans signe de vie : compte serveur, nom et page de résolution", () => {
    const data = snapshot();
    data.machines = { data: [
      { ...data.machines.data![0]!, status: "offline" },
      { ...data.machines.data![0]!, id: "dashboard", display_name: "Dashboard", status: "offline" },
    ] };
    const card = adminIndicators(data)[0]!;
    expect(card).toMatchObject({ value: "0 en ligne sur 1", href: "#/reglages/appareils", attention: true });
    expect(card.detail).toContain("Bureau");
    expect(card.detail).not.toContain("Dashboard");
    expect(card.detail).not.toContain("hors ligne");
  });

  it("moteurs absents et liaison vers moteur révoqué sont actionnables", () => {
    const data = snapshot();
    data.runtimes = { data: [] };
    const card = adminIndicators(data).find((item) => item.title === "Moteurs IA")!;
    expect(card).toMatchObject({ value: "Aucun moteur actif", href: "#/reglages/moteurs/affectations", attention: true });
    expect(card.detail).toContain("1 affectation vers un moteur IA absent ou révoqué");
  });

  it("les erreurs et restrictions ne deviennent jamais des zéros sains", () => {
    const data = snapshot();
    data.machines = { error: "Accès refusé" };
    data.queue = { error: "Serveur indisponible" };
    data.storage = { error: "Quota indisponible" };
    const cards = adminIndicators(data);
    for (const title of ["Appareils", "À valider", "Stockage"]) {
      expect(cards.find((item) => item.title === title)).toMatchObject({ value: "État inconnu", attention: true });
    }
    expect(adminOverviewHtml(data)).not.toContain("Aucun problème détecté");
    expect(adminOverviewHtml(data)).toContain("Accès refusé");
  });

  it("synchronisation locale en erreur : état observé et action diagnostic", () => {
    const data = snapshot();
    data.daemon = { data: { kind: "state", state: "running", health: { heartbeat: "healthy", outboxReplay: "auth_error", gitWatchers: { healthy: 0, total: 0 }, observedAt: "2026-10-20T09:59:00Z" } } };
    expect(adminIndicators(data).find((card) => card.title === "Synchronisation")).toMatchObject({ value: "Cet appareil : Authentification refusée", href: "#/reglages/application", attention: true });
    expect(adminOverviewHtml(data)).toContain("Observation locale");
  });

  it("quota épuisé : signale la consommation réelle", () => {
    const data = snapshot();
    data.storage = { data: { consumed_bytes: 4096, quota_bytes: 4096, remaining_bytes: 0, plan_storage_used_bytes: 0 } };
    expect(adminIndicators(data).find((card) => card.title === "Stockage")).toMatchObject({ value: "4 Kio utilisés sur 4 Kio", href: "#/fichiers", attention: true });
  });
});

describe("chargement Réglages", () => {
  it("conserve une panne partielle sans perdre les autres sources", async () => {
    vi.mocked(fetchCanonicalMachines).mockRejectedValue(new Error("machine indisponible"));
    const GET = vi.fn(async (path: string) => ({
      data: path.endsWith("review-queue") ? { items: [], generated_at: "2026-10-20T09:59:00Z" } : path.endsWith("consumption") ? { consumed_bytes: 42, quota_bytes: 100, remaining_bytes: 58 } : [],
      response: new Response(null, { status: 200 }),
    }));
    const data = await loadAdminOverview({ client: { GET } as unknown as StudioClient, authed: true, now: () => new Date("2026-10-20T10:00:00Z") });
    expect(data.machines.error).toContain("machine indisponible");
    expect(data.storage.data?.consumed_bytes).toBe(42);
    expect(data.checkedAt).toBe("2026-10-20T10:00:00.000Z");
    expect(data.daemon).toBeNull();
    expect(GET).toHaveBeenCalledTimes(4);
  });

  it("aucune lecture sans connexion", async () => {
    const GET = vi.fn();
    const root = document.createElement("div");
    await renderAdmin(root, { client: { GET } as unknown as StudioClient, authed: false });
    expect(GET).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Connectez-vous");
  });
});
