// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../platform";
import type { BridgeAnswer } from "../platform/contracts";
import { webPlatform } from "../platform/web";
import { resetSkillsSyncForTests } from "../skillsSync";
import { resetSyncFactsForTests } from "../syncFacts";
import { fakeDesktop } from "../testSupport/fakeDesktop";
import { PROJECT_ID, syncAnswers, syncHook, syncItem, syncProject, syncState, syncStatus, type SyncAnswers } from "../testSupport/syncFixtures";
import { renderSyncHome } from "./sync";

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
type Call = [string, Record<string, unknown>];

function desktop(answers: SyncAnswers, over: Partial<Platform> = {}): { platform: Platform; calls: Call[] } {
  const calls: Call[] = [];
  const platform = fakeDesktop({
    request: async (command: string, payload: Record<string, unknown>) => {
      calls.push([command, payload]);
      const answer = answers[command] as { error?: string; details?: unknown } | undefined;
      return (
        answer === undefined || answer.error
          ? { ok: false, error: { code: answer?.error ?? "not_supported", details: answer?.details } }
          : { ok: true, response: { payload: answer } }
      ) as unknown as BridgeAnswer;
    },
    ...over,
  } as never);
  return { platform, calls };
}

const root = (): HTMLElement => document.querySelector("main")!;
const hero = (): string => root().querySelector('[data-testid="sync-hero"]')?.textContent ?? "";
const button = (label: string, scope: ParentNode = document): HTMLButtonElement =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label)!;
const press = async (label: string, scope?: ParentNode): Promise<void> => {
  button(label, scope).click();
  await flush();
};
async function open(over: Partial<SyncAnswers> = {}, platformOver: Partial<Platform> = {}): Promise<Call[]> {
  const { platform, calls } = desktop(syncAnswers(over), platformOver);
  await renderSyncHome(root(), platform);
  await flush();
  return calls;
}

beforeEach(() => {
  document.body.innerHTML = '<div id="ds-toast-region"></div><main></main>';
});
afterEach(() => {
  resetSkillsSyncForTests();
  resetSyncFactsForTests();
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
    expect(hero()).toContain("1 nouveauté attend.");
    await press("Installer une fois la nouveauté");
    expect(calls.find(([command]) => command === "skills.apply")).toBeDefined();
    expect(calls.find(([command]) => command === "project_projections.apply")?.[1]).toMatchObject({ workspace_id: PROJECT_ID });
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
    const calls = await open({ "sync.revert": { files: [] } });
    await press("Revenir à la version du studio");
    await press("Revenir à la version du studio", document.querySelector<HTMLElement>('[role="dialog"]')!);
    expect(calls.find(([command]) => command === "sync.revert")?.[1]).toMatchObject({ kind: "skill", stable_key: "ton" });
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
