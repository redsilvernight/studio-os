// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "./platform";
import type { BridgeAnswer } from "./platform/contracts";
import { webPlatform } from "./platform/web";
import { mountSkillsSync, notificationKey, resetSkillsSyncForTests } from "./skillsSync";
import { forgetSyncFacts, loadSyncFacts } from "./syncFacts";
import { fakeDesktop } from "./testSupport/fakeDesktop";
import { syncAnswers, syncItem, syncState, syncStatus, type SyncAnswers } from "./testSupport/syncFixtures";

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
const indicator = (): HTMLElement => document.getElementById("skills-sync")!;
const toasts = (): string => document.getElementById("ds-toast-region")!.textContent ?? "";

function desktop(current: () => SyncAnswers, slow: Promise<void> | null = null): { platform: Platform; calls: string[] } {
  const calls: string[] = [];
  const platform = fakeDesktop({
    request: async (command: string) => {
      calls.push(command);
      if (command === "sync.overview" && slow) await slow;
      const payload = current()[command] as { error?: string } | undefined;
      return (
        payload === undefined || payload.error
          ? { ok: false, error: { code: payload?.error ?? "not_supported" } }
          : { ok: true, response: { payload } }
      ) as unknown as BridgeAnswer;
    },
  } as never);
  return { platform, calls };
}

beforeEach(() => {
  localStorage.clear();
  location.hash = "#/";
  document.body.innerHTML = '<div id="ds-toast-region"></div><div class="app-me"><span id="connection-status"></span></div>';
});
afterEach(() => {
  resetSkillsSyncForTests();
  forgetSyncFacts();
  vi.useRealTimers();
});

describe("indicateur de synchronisation", () => {
  it("est un lien vers l'écran, avec le verdict en toutes lettres", async () => {
    mountSkillsSync(desktop(() => syncAnswers()).platform);
    await flush();
    expect(indicator().getAttribute("href")).toBe("#/reglages/synchronisation");
    expect(indicator().textContent).toBe("Tout est synchronisé");
    expect(indicator().title).toBe("Tout est synchronisé");
    expect(toasts()).toBe("");
  });

  it("compte ce qui est à décider", async () => {
    const overview = syncState({ items: [syncItem("relire", { state: "modified" })] });
    mountSkillsSync(desktop(() => syncAnswers({ "sync.overview": overview })).platform);
    await flush();
    expect(indicator().textContent).toBe("À décider (1)");
  });

  it("signale un envoi refusé même quand tout le reste est à jour", async () => {
    const pending = { waiting: 0, failed: 2, sendings: [], other_accounts: 0, legacy: 0 };
    mountSkillsSync(desktop(() => syncAnswers({ "sync.pending": pending })).platform);
    await flush();
    expect(indicator().textContent).toBe("À régler");
  });

  it("à une nouvelle connexion, n'affiche pas l'état lu par le compte précédent", async () => {
    mountSkillsSync(desktop(() => syncAnswers()).platform);
    await flush();
    document.body.innerHTML = '<div id="ds-toast-region"></div><div class="app-me"><span id="connection-status"></span></div>';
    const { platform } = desktop(() => syncAnswers());
    platform.request = (() => new Promise(() => undefined)) as never;
    mountSkillsSync(platform);
    await flush();
    expect(indicator().textContent).not.toBe("Tout est synchronisé");
  });

  it("montre une réponse refusée au lieu de garder l'ancien état", async () => {
    vi.useFakeTimers();
    let answers = syncAnswers();
    mountSkillsSync(desktop(() => answers).platform);
    await vi.advanceTimersByTimeAsync(10);
    expect(indicator().textContent).toBe("Tout est synchronisé");
    answers = syncAnswers({ "skills.status": { error: "internal_error" } as never, "sync.overview": { error: "internal_error" } as never });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(indicator().textContent).toBe("Synchronisation en erreur");
  });

  it("dit que le démon ne répond plus, puis se rétablit", async () => {
    vi.useFakeTimers();
    let stuck = true;
    const { platform } = desktop(() => syncAnswers());
    const request = platform.request.bind(platform);
    platform.request = ((...args: Parameters<typeof request>) => (stuck ? new Promise(() => undefined) : request(...args))) as typeof request;
    mountSkillsSync(platform);
    await vi.advanceTimersByTimeAsync(30_010);
    expect(indicator().textContent).toBe("Synchronisation : pas de réponse");
    stuck = false;
    await vi.advanceTimersByTimeAsync(60_010);
    expect(indicator().textContent).toBe("Tout est synchronisé");
  });

  it("ne relit tout que si une vérification a eu lieu", async () => {
    vi.useFakeTimers();
    const { platform, calls } = desktop(() => syncAnswers());
    mountSkillsSync(platform);
    await vi.advanceTimersByTimeAsync(60_100);
    expect(calls.filter((command) => command === "sync.overview")).toHaveLength(1);
  });

  it("rejoint la lecture de l'écran ; l'écran, lui, relit toujours", async () => {
    let answer = (): void => undefined;
    const { platform, calls } = desktop(() => syncAnswers(), new Promise((resolve) => (answer = resolve)));
    const reads = (): number => calls.filter((command) => command === "sync.overview").length;
    mountSkillsSync(platform);
    const screen = loadSyncFacts(platform);
    await flush();
    expect(reads()).toBe(1);
    const again = loadSyncFacts(platform);
    expect(reads()).toBe(2);
    answer();
    await Promise.all([screen, again]);
    await flush();
    expect(indicator().textContent).toBe("Tout est synchronisé");
  });

  it("annonce une mise à jour une seule fois, même après un redémarrage", async () => {
    const answers = syncAnswers({ "skills.status": syncStatus({ state: "updated", updated: ["a"], added: ["b"] }) });
    mountSkillsSync(desktop(() => answers).platform);
    await flush();
    expect(toasts()).toContain("2 fichiers ajoutés ou mis à jour");
    document.getElementById("ds-toast-region")!.textContent = "";
    indicator().remove();
    resetSkillsSyncForTests();
    mountSkillsSync(desktop(() => answers).platform);
    await flush();
    expect(toasts()).toBe("");
  });

  it("n'existe ni sur le web, ni sans compte", async () => {
    mountSkillsSync(webPlatform);
    mountSkillsSync(desktop(() => syncAnswers()).platform, () => false);
    await flush();
    expect(document.getElementById("skills-sync")).toBeNull();
  });

  it("identifie une mise à jour par son contenu, pas par la date de vérification", () => {
    const one = syncStatus({ state: "updated", updated: ["a"] });
    expect(notificationKey(one)).toBe(notificationKey({ ...one, last_check: "2026-10-06T10:00:00Z" }));
    expect(notificationKey(one)).not.toBe(notificationKey({ ...one, updated: ["a", "b"] }));
  });
});
