// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkUpdateAtStart,
  dismissUpdateBanner,
  paintUpdateBanner,
  PERIODIC_UPDATE_CHECK_MS,
  resetUpdateAtStartForTests,
  startPeriodicUpdateChecks,
  stopPeriodicUpdateChecks,
} from "./updateAtStart";
import { installUpdateOnce } from "./updateInstaller";
import type { UpdateCheckResult } from "./platform/types";

const banner = (): HTMLElement => document.getElementById("desktop-update-banner")!;
const platform = (result: UpdateCheckResult | Error) => ({
  checkForUpdate: async () => {
    if (result instanceof Error) throw result;
    return result;
  },
  installUpdate: vi.fn(async () => ({ ok: true as const })),
  restartDesktop: vi.fn(async () => true),
});

beforeEach(() => {
  document.body.innerHTML = '<div id="desktop-update-banner" hidden></div>';
  vi.useRealTimers();
});
afterEach(() => resetUpdateAtStartForTests());

describe("update check at start", () => {
  it("installe sur un clic explicite, indique la progression et ignore les clics répétés", async () => {
    const target = platform({ ok: true, status: { state: "available", current: "0.1.0-dev.25", version: "0.1.0-dev.30", notes: null } });
    let finish!: (result: { ok: true }) => void;
    target.installUpdate = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    await checkUpdateAtStart(target);
    expect(banner().hidden).toBe(false);
    expect(banner().textContent).toContain("0.1.0-dev.30");
    expect(target.installUpdate).not.toHaveBeenCalled();
    const button = banner().querySelector("button")!;
    button.click();
    button.click();
    expect(banner().getAttribute("aria-busy")).toBe("true");
    expect(banner().querySelector("progress")).not.toBeNull();
    expect(banner().querySelector("button")?.disabled).toBe(true);
    await vi.waitFor(() => expect(target.installUpdate).toHaveBeenCalledTimes(1));
    finish({ ok: true });
    await vi.waitFor(() => expect(banner().textContent).toContain("Redémarrage"));
    banner().querySelector("button")!.click();
    await vi.waitFor(() => expect(target.restartDesktop).toHaveBeenCalledTimes(1));
    expect(banner().querySelector("a")).toBeNull();
  });

  it("up to date, not configured, error or offline: silence", async () => {
    await checkUpdateAtStart(platform({ ok: true, status: { state: "up_to_date", current: "1" } }));
    await checkUpdateAtStart(platform({ ok: true, status: { state: "not_configured" } }));
    await checkUpdateAtStart(platform({ ok: false, code: "network" } as UpdateCheckResult));
    await checkUpdateAtStart(platform(new Error("offline")));
    expect(banner().hidden).toBe(true);
  });

  it("the banner is repainted in a shell mounted after the check", async () => {
    document.body.innerHTML = "";
    await checkUpdateAtStart(platform({ ok: true, status: { state: "available", current: "1", version: "2", notes: null } }));
    document.body.innerHTML = '<div id="desktop-update-banner" hidden></div>';
    paintUpdateBanner(document);
    expect(banner().hidden).toBe(false);
    expect(banner().textContent).toContain("(2)");
  });

  it("annonce une erreur, retrouve la version puis permet une nouvelle tentative", async () => {
    const target = {
      ...platform({ ok: true, status: { state: "available", current: "1", version: "2", notes: null } }),
      installUpdate: vi.fn().mockResolvedValueOnce({ ok: false, code: "network" }).mockResolvedValueOnce({ ok: true }),
    };
    await checkUpdateAtStart(target);
    banner().querySelector("button")!.click();
    await vi.waitFor(() => expect(banner().querySelector('[role="alert"]')?.textContent).toContain("injoignable"));
    banner().querySelector("button")!.click();
    await vi.waitFor(() => expect(target.installUpdate).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(banner().textContent).toContain("Redémarrage"));
  });

  it("un appel depuis une autre vue partage la même installation et les exceptions sont affichables", async () => {
    const target = { installUpdate: vi.fn(async () => { throw new Error("bridge disconnected"); }) };
    const first = installUpdateOnce(target);
    expect(installUpdateOnce(target)).toBe(first);
    await expect(first).resolves.toEqual({ ok: false, code: "failed" });
    expect(target.installUpdate).toHaveBeenCalledTimes(1);
  });

  it("le bandeau de compatibilité serveur ne masque pas l'installation détectée", async () => {
    document.body.insertAdjacentHTML("beforeend", '<div id="client-update-banner">Autre version conseillée</div>');
    await checkUpdateAtStart(platform({ ok: true, status: { state: "available", current: "1", version: "2", notes: null } }));
    expect(document.getElementById("client-update-banner")?.textContent).toBe("Autre version conseillée");
    expect(banner().querySelector("button")?.textContent).toBe("Installer");
  });
});

describe("plus tard (report de session)", () => {
  const available = (version = "2") =>
    platform({ ok: true, status: { state: "available", current: "1", version, notes: null } });

  it("masque le bandeau sans installer, et survit au remontage de la coque", async () => {
    await checkUpdateAtStart(available());
    const later = banner().querySelector<HTMLButtonElement>('[data-testid="update-later"]');
    expect(later?.textContent).toBe("Plus tard");
    later!.click();
    expect(banner().hidden).toBe(true);
    // Remontage de la coque (mountShell repeint) : toujours masqué.
    paintUpdateBanner(document);
    expect(banner().hidden).toBe(true);
  });

  it("une vérification fructueuse suivante réaffiche le bandeau", async () => {
    await checkUpdateAtStart(available());
    banner().querySelector<HTMLButtonElement>('[data-testid="update-later"]')!.click();
    expect(banner().hidden).toBe(true);
    await checkUpdateAtStart(available());
    expect(banner().hidden).toBe(false);
    expect(banner().textContent).toContain("(2)");
  });

  it("masque aussi le bandeau d'erreur, sans perdre la reprise périodique", async () => {
    const target = {
      ...available(),
      installUpdate: vi.fn().mockResolvedValueOnce({ ok: false, code: "network" }),
    };
    await checkUpdateAtStart(target);
    banner().querySelector("button")!.click();
    await vi.waitFor(() => expect(banner().querySelector('[role="alert"]')).not.toBeNull());
    banner().querySelector<HTMLButtonElement>('[data-testid="update-later"]')!.click();
    expect(banner().hidden).toBe(true);
    // La prochaine réponse positive repart d'un état propre.
    await checkUpdateAtStart(available("3"));
    expect(banner().hidden).toBe(false);
    expect(banner().querySelector("button")?.textContent).toBe("Installer");
  });

  it("dismissUpdateBanner sur une page sans bandeau ne fait rien", () => {
    document.body.innerHTML = "";
    expect(() => dismissUpdateBanner(document)).not.toThrow();
  });
});

describe("vérification périodique", () => {
  it("revérifie en arrière-plan et réaffiche après un Plus tard", async () => {
    vi.useFakeTimers();
    const checkForUpdate = vi
      .fn()
      .mockResolvedValue({ ok: true, status: { state: "available", current: "1", version: "2", notes: null } });
    const target = { ...platform({ ok: true, status: { state: "up_to_date", current: "1" } }), checkForUpdate };
    await checkUpdateAtStart(target);
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    const stop = startPeriodicUpdateChecks(target, 1000);
    banner().querySelector<HTMLButtonElement>('[data-testid="update-later"]')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(checkForUpdate).toHaveBeenCalledTimes(2);
    expect(banner().hidden).toBe(false);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(checkForUpdate).toHaveBeenCalledTimes(2);
  });

  it("reste silencieuse quand il n'y a rien à signaler", async () => {
    vi.useFakeTimers();
    const checkForUpdate = vi.fn().mockResolvedValue({ ok: true, status: { state: "up_to_date", current: "1" } });
    const target = { ...platform({ ok: true, status: { state: "up_to_date", current: "1" } }), checkForUpdate };
    startPeriodicUpdateChecks(target, 1000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(checkForUpdate).toHaveBeenCalledTimes(3);
    expect(banner().hidden).toBe(true);
  });

  it("ne chevauche jamais une installation en cours", async () => {
    vi.useFakeTimers();
    let finish!: (result: { ok: true }) => void;
    const checkForUpdate = vi
      .fn()
      .mockResolvedValue({ ok: true, status: { state: "available", current: "1", version: "2", notes: null } });
    const target = {
      checkForUpdate,
      installUpdate: vi.fn(() => new Promise<{ ok: true }>((resolve) => { finish = resolve; })),
      restartDesktop: vi.fn(async () => true),
    };
    await checkUpdateAtStart(target);
    startPeriodicUpdateChecks(target, 1000);
    banner().querySelector("button")!.click();
    await vi.advanceTimersByTimeAsync(5000);
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    finish({ ok: true });
    await vi.waitFor(() => expect(banner().textContent).toContain("Redémarrage"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
  });

  it("un seul minuteur tourne à la fois et l'intervalle est validé", async () => {
    vi.useFakeTimers();
    const checkForUpdate = vi.fn().mockResolvedValue({ ok: true, status: { state: "up_to_date", current: "1" } });
    const target = { ...platform({ ok: true, status: { state: "up_to_date", current: "1" } }), checkForUpdate };
    startPeriodicUpdateChecks(target, 1000);
    startPeriodicUpdateChecks(target, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    stopPeriodicUpdateChecks();
    expect(() => startPeriodicUpdateChecks(target, 0)).toThrow(RangeError);
    expect(() => startPeriodicUpdateChecks(target, Number.NaN)).toThrow(RangeError);
  });

  it("l'intervalle par défaut est de quatre heures", () => {
    expect(PERIODIC_UPDATE_CHECK_MS).toBe(4 * 60 * 60 * 1000);
  });
});
