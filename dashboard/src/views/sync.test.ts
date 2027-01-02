// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../platform";
import { webPlatform } from "../platform/web";
import { resetSkillsSyncForTests } from "../skillsSync";
import { forgetSyncFacts, joinSyncFacts } from "../syncFacts";
import { PROJECT_ID, syncAnswers, syncHook, syncItem, syncProject, syncState, syncStatus, type SyncAnswers } from "../testSupport/syncFixtures";
import { button, desktop, dialog, flush, openPage, press, root, screensAtSetupPlan, shiftTabStaysInDialog, type SyncCall } from "../testSupport/syncPage";
import { renderSyncHome } from "./sync";

const hero = (): string => root().querySelector('[data-testid="sync-hero"]')?.textContent ?? "";
const open = async (over?: Partial<SyncAnswers>, platformOver?: Partial<Platform>): Promise<SyncCall[]> => (await openPage(renderSyncHome, over, platformOver)).calls;

beforeEach(() => {
  document.body.innerHTML = '<div id="ds-toast-region"></div><main></main>';
});
afterEach(() => {
  resetSkillsSyncForTests();
  forgetSyncFacts();
  vi.restoreAllMocks();
});

describe("Réglages › Synchronisation", () => {
  it("montre une seule ligne pour un élément fourni par Studi'OS et repris par le studio", async () => {
    await open({ "sync.overview": syncState({ items: [syncItem("core", { title: "Règles de base", replaces: "platform" })] }) });
    const lines = [...root().querySelectorAll('[data-fold="platform"] .sync-row, [data-fold="studio"] .sync-row')];
    expect(lines).toHaveLength(1);
    expect(lines[0]!.closest("[data-fold]")!.getAttribute("data-fold")).toBe("studio");
    expect(lines[0]!.textContent).toContain("remplace la version de Studi'OS");
    expect(lines[0]!.textContent).not.toContain("Revenir");
  });

  it("dit que tout est à jour et liste ce qui est installé par origine", async () => {
    await open();
    expect(hero()).toContain("Tout est à jour");
    const text = root().textContent!;
    for (const part of ["Fourni par Studi'OS · 1 élément", "Studio · 1 élément", "Personnel · 1 élément", "Projets · 1", "remplace la version du studio", "dossier principal et 1 copie de travail"])
      expect(text).toContain(part);
    expect(text).not.toContain("À décider");
  });

  it("s'affiche avant de chercher les outils IA", async () => {
    const [screen, ...others] = await screensAtSetupPlan(renderSyncHome);
    expect(screen).toContain("Tout est à jour");
    expect(others).toEqual([]);
  });

  it("rejoint la lecture déjà lancée par la pastille", async () => {
    const { platform, calls } = desktop(syncAnswers({}));
    const pill = joinSyncFacts(platform);
    await renderSyncHome(root(), platform);
    await pill;
    expect(calls.filter(([command]) => command === "sync.overview")).toHaveLength(1);
  });

  it("dit une seule fois que des éléments sont illisibles", async () => {
    await open({ "sync.overview": syncState({ invalid: ["skill:casse"] }) });
    expect(root().textContent!.split("Des éléments de la bibliothèque sont illisibles")).toHaveLength(2);
    expect(root().textContent).toContain("skill:casse");
  });

  it("mène à la fusion depuis une version personnelle, et seulement elle", async () => {
    await open();
    const links = [...root().querySelectorAll("a")].filter((link) => link.textContent === "Fusionner dans Connaissances");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["#/connaissances/savoir-faire/skills"]);
    expect(links[0]!.closest("[data-fold]")!.getAttribute("data-fold")).toBe("user");
  });

  it("ouvre les profils d'agent pour fusionner un agent", async () => {
    await open({ "sync.overview": syncState({ items: [syncItem("relecteur", { kind: "agent", origin: "user", replaces: "studio" })] }) });
    const link = [...root().querySelectorAll("a")].find((item) => item.textContent === "Fusionner dans Connaissances");
    expect(link!.getAttribute("href")).toBe("#/connaissances/savoir-faire/agent-definitions");
  });

  it("vérifie à la demande", async () => {
    const calls = await open({ "skills.check": syncStatus() });
    await press("Vérifier maintenant");
    expect(calls.map(([command]) => command)).toContain("skills.check");
    expect(document.getElementById("ds-toast-region")!.textContent).toContain("Tout est à jour");
  });

  it("met les questions en premier, la protection changée en tête", async () => {
    await open({
      "sync.overview": syncState({
        items: [syncItem("relire", { title: "Relire", state: "modified" }), syncItem("a-moi", { state: "unknown" })],
        projects: [syncProject({ files: [{ path: ".claude/rules/x.md", kind: "rule", state: "tracked", checkouts: ["boutique"] }] })],
      }),
      "library_hooks.list": {
        hooks: [syncHook("g", { title: "Gardien", state: "unapproved" }), syncHook("n", { title: "Neuve", state: "disabled", installed: false })],
        errors: [],
        checked_at: "2026-10-05T10:00:00Z",
      },
    });
    expect(hero()).toContain("5 choses à décider");
    const card = root().querySelector('[data-testid="sync-decisions"]')!;
    expect(card.querySelector(".sync-banner")!.textContent).toContain("changée sans votre accord");
    expect(card.textContent).toContain("« Relire » existe en deux versions");
    expect(card.textContent).toContain("occupe la place de « a-moi »");
    expect(card.textContent).toContain("Nouvelle protection : « Neuve »");
    expect(card.querySelector(`a[href="#/reglages/synchronisation/projets/${PROJECT_ID}/rangement"]`)).not.toBeNull();
  });

  it("sépare assistant arrêté et session expirée", async () => {
    await open({ "sync.overview": { error: "secret_revoked" } as never });
    expect(hero()).toContain("en pause");
    expect(root().textContent).toContain("Votre session a expiré");
    expect(root().textContent).not.toContain("assistant de Studi'OS est arrêté");
    root().innerHTML = "";
    await open({ "skills.status": { error: "daemon_unavailable" } as never });
    expect(root().textContent).toContain("assistant de Studi'OS est arrêté");
    expect(root().textContent).not.toContain("Votre session a expiré");
  });

  it("synchro arrêtée : les nouveautés s'installent une fois, projets compris", async () => {
    const calls = await open({
      "sync.overview": syncState({
        auto_sync: false,
        items: [syncItem("relire", { state: "outdated" })],
        projects: [syncProject({ files: [{ path: ".claude/rules/x.md", kind: "rule", state: "missing", checkouts: ["menu"] }] })],
      }),
      "skills.apply": {},
      "project_projections.apply": { workspace_id: PROJECT_ID },
    });
    expect(hero()).toContain("2 nouveautés attendent.");
    await press("Installer une fois les 2 nouveautés");
    expect(calls.find(([command]) => command === "skills.apply")).toBeDefined();
    expect(calls.find(([command]) => command === "project_projections.apply")?.[1]).toMatchObject({ workspace_id: PROJECT_ID });
  });

  it("un projet annulé n'est pas annoncé comme installé", async () => {
    const calls = await open({
      "sync.overview": syncState({
        auto_sync: false,
        projects: [
          syncProject({
            files: [
              { path: ".claude/rules/x.md", kind: "rule", state: "missing", checkouts: ["boutique"] },
              { path: ".claude/settings.local.json", kind: "hook", state: "modified", checkouts: ["boutique"] },
            ],
          }),
        ],
      }),
      "skills.apply": {},
    });
    await press("Installer une fois la nouveauté");
    await press("Annuler", dialog());
    expect(calls.some(([command]) => command === "project_projections.apply")).toBe(false);
    expect(document.getElementById("ds-toast-region")!.textContent).toContain("Rien n'a été installé dans « Boutique »");
    expect(document.getElementById("ds-toast-region")!.textContent).not.toContain("Installation terminée");
  });

  it("plusieurs points à régler sont listés, chacun avec son lien", async () => {
    await open({
      "sync.overview": syncState({ projects: [syncProject({ missing: true, checkouts: [], items: [], files: [] })] }),
      "library_hooks.list": { error: "internal_error" } as never,
    });
    expect(hero()).toContain("2 points à régler");
    const links = [...root().querySelectorAll('[data-testid="sync-settle"] a')].map((link) => link.getAttribute("href"));
    expect(links).toEqual([`#/reglages/synchronisation/projets/${PROJECT_ID}`, "#/reglages/synchronisation/protections"]);
  });

  it("le repli Projets ne dit pas « À jour » pour un projet sans protection", async () => {
    await open({ "sync.overview": syncState({ projects: [syncProject({ checkouts: [{ name: "menu", main: false, protected: false }] })] }) });
    const fold = root().querySelector('[data-fold="projects"]')!;
    expect(fold.textContent).toContain("Sans protection");
    expect(fold.querySelector("summary")!.textContent).toContain("À voir");
  });

  it("dit que les réponses gardées sur l'ordinateur étaient illisibles", async () => {
    await open({ "sync.overview": syncState({ notices: ["Vos choix enregistrés sont illisibles."] }) });
    expect(root().textContent).toContain("Vos choix enregistrés sont illisibles.");
  });

  it("arrêter la synchronisation demande confirmation", async () => {
    const calls = await open({ "skills.configure": syncStatus({ auto_sync_enabled: false }) });
    await press("Arrêter");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Ce qui est installé continue de fonctionner");
    await press("Garder active", dialog);
    expect(calls.some(([command]) => command === "skills.configure")).toBe(false);
    await press("Arrêter");
    await press("Arrêter", document.querySelector<HTMLElement>('[role="dialog"]')!);
    expect(calls.find(([command]) => command === "skills.configure")?.[1]).toMatchObject({ auto_sync: false });
  });

  it("restaure la copie choisie, rien n'étant choisi d'avance", async () => {
    const calls = await open({ "sync.restore": { files: ["skills/relire/SKILL.md"], notices: [] } });
    await press("Restaurer…");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector("input:checked")).toBeNull();
    expect(button("Restaurer", dialog).disabled).toBe(true);
    dialog.querySelector<HTMLInputElement>("input")!.click();
    await press("Restaurer", dialog);
    expect(calls.find(([command]) => command === "sync.restore")?.[1]).toMatchObject({ backup_id: "b1" });
  });

  it("revient à la version du studio pour un remplacement personnel", async () => {
    const calls = await open({ "sync.revert": { files: [] }, "sync.compare": { state: "current", title: "Ton", preview_hash: "c".repeat(64) } });
    await press("Revenir à la version du studio");
    await press("Revenir à la version du studio", document.querySelector<HTMLElement>('[role="dialog"]')!);
    expect(calls.find(([command]) => command === "sync.revert")?.[1]).toMatchObject({ kind: "skill", stable_key: "ton", preview_hash: "c".repeat(64) });
  });

  it("ne revient pas à la version commune si la vôtre a changé pendant la lecture", async () => {
    const calls = await open({
      "sync.revert": { error: "invalid_request", details: { reason: "preview_changed" } } as never,
      "sync.compare": { state: "current", title: "Ton", preview_hash: "c".repeat(64) },
    });
    const read = (): number => calls.filter(([command]) => command === "sync.overview").length;
    const before = read();
    await press("Revenir à la version du studio");
    await press("Revenir à la version du studio", dialog());
    expect(document.getElementById("ds-toast-region")!.textContent).not.toContain("La version commune est de retour");
    expect(read()).toBeGreaterThan(before);
  });

  it("la fenêtre de restauration garde le focus depuis un bouton radio", async () => {
    const backup = (backup_id: string) => ({ backup_id, created_at: "2026-10-05T10:00:00Z", files: ["skills/relire/SKILL.md"] });
    await open({ "sync.overview": syncState({ backups: [backup("b1"), backup("b2")] }) });
    await press("Restaurer…");
    expect(shiftTabStaysInDialog()).toBe(true);
  });

  it("annonce ce que le studio a retiré", async () => {
    await open({
      "sync.overview": syncState({ changes: [{ kind: "hook", stable_key: "vieux", change: "removed", at: "2026-10-05T10:00:00Z" }] }),
    });
    expect(root().textContent).toContain("Protection « vieux » retirée");
    expect(root().textContent).toContain("Rien à faire.");
  });

  it("n'explique « copie » que s'il y en a une", async () => {
    await open();
    expect(root().textContent).not.toContain("Pourquoi « copie »");
    await open({ "sync.overview": syncState({ items: [syncItem("relire", { mode: "copy" })] }) });
    expect(root().textContent).toContain("Pourquoi « copie »");
  });

  it("renvoie à l'application depuis un navigateur", async () => {
    await renderSyncHome(root(), webPlatform);
    expect(hero()).toContain("Ouvrez l'application sur votre ordinateur");
  });
});
