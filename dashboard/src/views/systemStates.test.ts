// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import {
  OFFLINE_BANNER_ID,
  OFFLINE_MESSAGE,
  addPlanOwnerContact,
  capacityLimitHtml,
  noAccessHtml,
  offlineBannerHtml,
  paintOfflineBanner,
  planLimitFromError,
  planLimitHtml,
  planLimitMessage,
  planLimitTitle,
  planLimitUpgradeHref,
} from "./systemStates";

function planLimitError(details: unknown): ApiError {
  return new ApiError({
    status: 402,
    errorCode: "plan_limit_reached",
    message: "Payment Required",
    serverVersion: null,
    details,
  });
}

describe("sans droit (fiche 16)", () => {
  it("nomme le refus, échappe le message et propose deux issues", () => {
    const html = noAccessHtml("Accès <refusé> à ce projet.");
    expect(html).toContain('data-testid="no-access"');
    expect(html).toContain("&lt;refusé&gt;");
    expect(html).toContain('href="#/projets"');
    expect(html).toContain('href="#/"');
  });
});

describe("hors ligne (fiche 16)", () => {
  it("annonce la sauvegarde locale et propose de réessayer", () => {
    const html = offlineBannerHtml();
    expect(html).toContain(OFFLINE_MESSAGE);
    expect(html).toContain("Réessayer");
    expect(html).toContain('role="status"');
    expect(html).toContain("ds-banner--warning");
  });

  it("peint un seul bandeau persistant dans la coque et le masque au retour", () => {
    document.body.innerHTML = `<div class="app-col"><div id="conflict-banner"></div><main id="view"></main></div>`;
    const retry = vi.fn();
    paintOfflineBanner(document, true, retry);
    const banner = document.getElementById(OFFLINE_BANNER_ID);
    expect(banner).not.toBeNull();
    expect(banner?.hidden).toBe(false);
    expect(document.querySelectorAll(`#${OFFLINE_BANNER_ID}`)).toHaveLength(1);
    document.querySelector<HTMLButtonElement>("[data-offline-retry]")?.click();
    expect(retry).toHaveBeenCalledTimes(1);
    paintOfflineBanner(document, false, retry);
    expect(document.getElementById(OFFLINE_BANNER_ID)?.hidden).toBe(true);
  });
});

describe("limite du plan (N4)", () => {
  it("lit l'erreur canonique 402, jamais un statut seul", () => {
    const info = planLimitFromError(
      planLimitError({ limit: "storage_bytes", current: 2147483648, max_value: 2147483648, upgrade_url: "#/abonnement" }),
    );
    expect(info).toEqual({ limit: "storage_bytes", used: 2147483648, max: 2147483648, upgradeUrl: "#/abonnement" });
    expect(planLimitFromError(new ApiError({ status: 402, errorCode: "other", message: "", serverVersion: null }))).toBeNull();
    expect(planLimitFromError(new Error("réseau"))).toBeNull();
  });

  it("dit ce qui est bloqué, ce qui reste possible et propose l'abonnement", () => {
    const info = { limit: "storage_bytes", used: 2147483648, max: 2147483648, upgradeUrl: "#/abonnement" };
    expect(planLimitTitle(info)).toBe("Stockage plein");
    expect(planLimitMessage(info)).toContain("Cet envoi est refusé ; vos fichiers restent consultables et exportables.");
    const html = planLimitHtml(info);
    expect(html).toContain("Stockage plein");
    expect(html).toContain("Voir l'abonnement");
    expect(html).toContain('href="#/abonnement"');
    expect(html).toContain("Fermer");
  });

  it("nomme chaque limite et retombe sur la page Abonnement si l'URL serveur est externe", () => {
    expect(planLimitTitle({ limit: "members", used: 5, max: 5, upgradeUrl: null })).toBe("Limite atteinte : Places 5 sur 5");
    expect(planLimitTitle({ limit: "machines", used: 3, max: 3, upgradeUrl: null })).toBe("Limite atteinte : Appareils 3 sur 3");
    expect(planLimitUpgradeHref({ limit: "projects", used: null, max: null, upgradeUrl: "https://x" })).toBe("#/abonnement");
  });
});

describe("N4 · non-propriétaire", () => {
  async function paint(role: string): Promise<HTMLElement> {
    const host = document.createElement("div");
    host.innerHTML = planLimitHtml({ limit: "storage_bytes", used: 2, max: 2, upgradeUrl: null });
    const GET = vi.fn(async (path: string) =>
      path === "/api/v1/studios"
        ? { data: [{ id: "s1", role }] }
        : { data: [{ role: "owner", display_name: "Flo", email: "flo@example.test" }] },
    );
    await addPlanOwnerContact(host, { GET } as never);
    return host;
  }

  it("remplace l'abonnement par un e-mail au propriétaire, sans prétendre l'avoir prévenu", async () => {
    const host = await paint("member");
    const action = host.querySelector<HTMLAnchorElement>("#plan-limit-subscribe");
    expect(action?.textContent).toBe("Prévenir Flo");
    expect(action?.getAttribute("href")).toContain("mailto:flo@example.test");
    expect(host.textContent).toContain("Seul Flo, propriétaire du studio, peut changer de plan.");
    expect(host.textContent).not.toContain("notifié");
  });

  it("garde « Voir l'abonnement » pour le propriétaire", async () => {
    const host = await paint("owner");
    expect(host.querySelector("#plan-limit-subscribe")?.textContent).toBe("Voir l'abonnement");
  });
});

describe("N4 · plafonds en ligne", () => {
  it("annonce les places puis les appareils avec le lien d'abonnement", () => {
    const seats = capacityLimitHtml("members", 5, 5);
    expect(seats).toContain("Toutes les places sont prises : 5 sur 5");
    expect(seats).toContain('href="#/abonnement"');
    expect(capacityLimitHtml("machines", 3, 3)).toContain("Plafond atteint : 3 appareils sur 3");
  });
});
