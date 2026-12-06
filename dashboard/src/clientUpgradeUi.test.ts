// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { showClientUpdateAdvisory, showClientUpgradeRequired } from "./clientUpgradeUi";
import type { Platform } from "./platform";

const INFO = {
  client: "dashboard",
  clientVersion: "0.9.0",
  minimumSupported: "1.0.0",
  latest: "1.2.0",
  message: "Cette version du client n'est plus prise en charge.",
};

beforeEach(() => {
  document.body.innerHTML = `<div id="client-update-banner" hidden></div>`;
});

describe("mise à jour requise (fiche 16)", () => {
  it("rend un écran bloquant avec un titre et une issue, jamais une impasse", () => {
    showClientUpgradeRequired(INFO);
    const overlay = document.getElementById("client-upgrade-required");
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("role")).toBe("alertdialog");
    expect(overlay?.textContent).toContain("Mise à jour nécessaire");
    expect(overlay?.textContent).toContain("Cette version de Studi'OS n'est plus acceptée par le serveur.");
    // Web : recharger la page ; le libellé Desktop n'apparaît pas ici.
    expect(overlay?.textContent).toContain("Recharger la page");
    expect(overlay?.textContent).toContain("Voir ce qui change");
    expect(overlay?.querySelector(".ds-statecard-dot")).not.toBeNull();
  });

  it("garde le texte précis du serveur dans les détails techniques", () => {
    showClientUpgradeRequired(INFO);
    const details = document.querySelector("#client-upgrade-required details");
    expect(details?.textContent).toContain("Version minimale prise en charge : 1.0.0");
  });

  it("ne se ferme pas et se remplace sans dupliquer l'écran", () => {
    showClientUpgradeRequired(INFO);
    showClientUpgradeRequired({ ...INFO, message: "Autre message." });
    expect(document.querySelectorAll("#client-upgrade-required")).toHaveLength(1);
    expect(document.querySelectorAll("#client-upgrade-required-title")).toHaveLength(1);
    expect(document.querySelector("#client-upgrade-required")?.hasAttribute("hidden")).toBe(false);
  });

  it("affiche le bandeau d'information quand le serveur recommande une version", () => {
    showClientUpdateAdvisory("1.3.0");
    const banner = document.getElementById("client-update-banner");
    expect(banner?.hidden).toBe(false);
    expect(banner?.textContent).toContain("1.3.0");
  });
});

describe("rechargement web", () => {
  it("recharge la page depuis le bouton primaire", () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, reload } });
    try {
      showClientUpgradeRequired(INFO);
      document.querySelector<HTMLButtonElement>("#client-upgrade-action")?.click();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });
});

describe("mise à jour requise sur Desktop", () => {
  const desktop = (overrides: Partial<Pick<Platform, "checkForUpdate" | "installUpdate">> = {}) =>
    ({
      mode: "desktop",
      checkForUpdate: async () => ({
        ok: true as const,
        status: { state: "available", current: "1.0.0", version: "1.2.0", notes: null },
      }),
      installUpdate: async () => ({ ok: true as const }),
      ...overrides,
    }) as unknown as Platform;

  const action = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>("#client-upgrade-action")!;
  const status = (): string => document.querySelector("#client-upgrade-required-status")?.textContent ?? "";

  it("propose toujours l'action Mettre à jour, jamais une impasse", () => {
    showClientUpgradeRequired(INFO, desktop());
    expect(action().textContent).toBe("Mettre à jour");
    expect(document.querySelector("#client-upgrade-whats-new")?.textContent).toBe("Voir ce qui change");
    expect(action().disabled).toBe(false);
  });

  it("recherche puis installe la mise à jour depuis l'écran bloquant", async () => {
    const installUpdate = vi.fn(async () => ({ ok: true as const }));
    showClientUpgradeRequired(INFO, desktop({ installUpdate }));
    action().click();
    expect(action().disabled).toBe(true);
    await vi.waitFor(() => expect(status()).toContain("installée"));
    expect(installUpdate).toHaveBeenCalledTimes(1);
    expect(action().disabled).toBe(true);
  });

  it("une vérification impossible rend la main avec un message, bouton intact", async () => {
    showClientUpgradeRequired(
      INFO,
      desktop({ checkForUpdate: async () => ({ ok: false as const, code: "network" as const }) }),
    );
    action().click();
    await vi.waitFor(() => expect(status()).toContain("injoignable"));
    expect(action().disabled).toBe(false);
    expect(action().textContent).toBe("Mettre à jour");
  });

  it("aucune mise à jour proposée : explication et nouvelle tentative possible", async () => {
    showClientUpgradeRequired(
      INFO,
      desktop({
        checkForUpdate: async () => ({ ok: true as const, status: { state: "up_to_date", current: "1.2.0" } }),
      }),
    );
    action().click();
    await vi.waitFor(() => expect(status()).toContain("Aucune mise à jour"));
    expect(action().disabled).toBe(false);
  });

  it("un échec d'installation garde l'écran et son action", async () => {
    showClientUpgradeRequired(
      INFO,
      desktop({ installUpdate: async () => ({ ok: false as const, code: "invalid_signature" as const }) }),
    );
    action().click();
    await vi.waitFor(() => expect(status()).toContain("signature"));
    expect(action().disabled).toBe(false);
    expect(action().textContent).toBe("Mettre à jour");
    // L'écran reste affiché : une seule issue, toujours actionnable.
    expect(document.querySelectorAll("#client-upgrade-required")).toHaveLength(1);
  });
});
