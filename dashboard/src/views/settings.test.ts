// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { resetStudioStoreForTests, setStudios } from "../studioStore";
import type { AuthIdentity } from "../identityApi";
import type { Studio } from "../studiosApi";
import { myAccountHtml } from "./myAccount";
import { settingsTabs, settingsTabsHtml } from "./settings";
import { accessJournalHtml } from "./studioData";

const identity: AuthIdentity = {
  user_id: "u1",
  machine_id: "m1",
  email: "flo@exemple.fr",
  display_name: "Flo",
  role: "developer",
};

const studio: Studio = {
  id: "s1",
  name: "Atelier Phare",
  slug: "phare",
  plan: "Gratuit",
  status: "active",
  role: "owner",
};

afterEach(() => resetStudioStoreForTests());

describe("Réglages · navigation commune", () => {
  it("expose les sections de la maquette et marque les sections réservées par un mot", () => {
    const tabs = settingsTabs("member", "expert");
    expect(tabs.map((tab) => tab.label)).toEqual([
      "Mon compte",
      "Équipe et accès",
      "Appareils",
      "Moteurs IA",
      "Synchronisation",
      "Application",
      "Abonnement",
      "Usage",
      "Confidentialité",
      "Avancé",
    ]);
    expect(tabs.find((tab) => tab.id === "team")?.restricted).toBe("Administrateurs");
    expect(tabs.find((tab) => tab.id === "subscription")?.restricted).toBe("Propriétaire");
    expect(tabs.find((tab) => tab.id === "account")?.restricted).toBeUndefined();
    const html = settingsTabsHtml("team");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Administrateurs");
    expect(html).toContain("#/reglages/usage");
  });

  it("« Avancé » est réservé au mode Expert et l'en-tête commun précède les onglets", () => {
    expect(settingsTabs("owner", "simple").map((tab) => tab.label)).not.toContain("Avancé");
    expect(settingsTabs("owner", "simple", "advanced").map((tab) => tab.label)).toContain("Avancé");
    const html = settingsTabsHtml("team");
    expect(html.indexOf("Votre compte, votre équipe et vos outils.")).toBeGreaterThan(-1);
    expect(html.indexOf("Réglages")).toBeLessThan(html.indexOf("<nav"));
    expect(html).not.toContain("Avancé");
  });

  it("un gestionnaire de studio ne voit aucune mention de restriction", () => {
    const tabs = settingsTabs("admin");
    expect(tabs.find((tab) => tab.id === "team")?.restricted).toBeUndefined();
    expect(tabs.find((tab) => tab.id === "subscription")?.restricted).toBe("Propriétaire");
  });
});

describe("Mon compte", () => {
  it("affiche l'identité réelle et le rôle du studio, sans valeur inventée", () => {
    setStudios([studio]);
    const html = myAccountHtml(identity, studio);
    expect(html).toContain("Flo");
    expect(html).toContain("flo@exemple.fr");
    expect(html).toContain("Développeur");
    expect(html).toContain("Propriétaire");
    expect(myAccountHtml(identity, { ...studio, plan: "free" })).toContain("Formule Gratuit");
    expect(myAccountHtml(identity, { ...studio, plan: "free" })).not.toContain("Formule free");
    expect(html).toContain("Se déconnecter de cet appareil");
  });

  it("sans studio actif, le dit et ne prétend aucun rôle", () => {
    const html = myAccountHtml(identity, null);
    expect(html).toContain("Aucun studio n'est sélectionné");
    expect(html).not.toContain("Votre rôle :");
  });
});

describe("Confidentialité · journal d'accès", () => {
  it("réserve la lecture et nomme chaque événement", () => {
    expect(accessJournalHtml({ canRead: false, events: [] })).toContain("propriétaire et les administrateurs");
    const html = accessJournalHtml({
      canRead: true,
      events: [
        { id: "a1", event: "requested", request_id: "r1", studio_id: "s1", actor: "operator:op-1", at: "2026-11-17T09:12:00Z" },
        { id: "a2", event: "approved", request_id: "r1", studio_id: "s1", actor: "owner:u1", at: "2026-11-17T09:30:00Z" },
      ],
    });
    expect(html).toContain("Demande d'accès");
    expect(html).toContain("Accès accordé");
    expect(html).toContain("operator:op-1");
    expect(html).not.toContain("Aucun accès exceptionnel enregistré");
  });

  it("un journal vide le dit explicitement", () => {
    expect(accessJournalHtml({ canRead: true, events: [] })).toContain("Aucun accès exceptionnel enregistré");
  });
});
