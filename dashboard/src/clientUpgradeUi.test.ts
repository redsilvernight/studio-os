// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { showClientUpdateAdvisory, showClientUpgradeRequired } from "./clientUpgradeUi";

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
