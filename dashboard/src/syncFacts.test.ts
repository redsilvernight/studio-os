// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as desktopShell from "./desktopShell";
import { forgetSyncFacts, loadSyncFacts, toSettle, verdictOf, type SyncFacts } from "./syncFacts";
import { syncAnswers, syncItem, syncProject, syncState, syncStatus, type SyncAnswers } from "./testSupport/syncFixtures";
import { desktop } from "./testSupport/syncPage";

const facts = (over: Partial<SyncAnswers> = {}): Promise<SyncFacts> => loadSyncFacts(desktop(syncAnswers(over)).platform);
const project = (over: Parameters<typeof syncProject>[0]): Partial<SyncAnswers> => ({ "sync.overview": syncState({ projects: [syncProject(over)] }) });
const DAY = 24 * 60 * 60 * 1000;

beforeEach(forgetSyncFacts);

describe("« Tout est à jour » se mérite", () => {
  it("un ordinateur en ordre est à jour", async () => {
    const known = await facts();
    expect(toSettle(known)).toEqual([]);
    expect(verdictOf(known)).toBe("ok");
  });

  const pending = { sendings: [], waiting: 0, failed: 2 };
  it.each<[string, Partial<SyncAnswers>, string]>([
    ["projet introuvable", project({ missing: true, checkouts: [], items: [], files: [] }), "introuvable"],
    ["projet en erreur", project({ error: "Dossier illisible : boutique." }), "n'a pas pu être vérifié"],
    ["projet en pause", project({ checkouts: [{ name: "boutique", main: true, protected: true, paused: true }] }), "en pause"],
    ["copie sans protection", project({ checkouts: [{ name: "menu", main: false, protected: false }] }), "protections"],
    ["élément illisible", { "sync.overview": syncState({ invalid: ["skill:casse"] }) }, "illisibles"],
    ["protections non lues", { "library_hooks.list": { error: "internal_error" } as never }, "Les protections"],
    ["envois refusés", { "sync.pending": pending as never }, "2 envois ont été refusés"],
    ["envois non lus", { "sync.pending": { error: "internal_error" } as never }, "Les envois"],
  ])("%s : à régler", async (_name, over, title) => {
    const known = await facts(over);
    expect(verdictOf(known)).toBe("settle");
    expect(toSettle(known).map((entry) => entry.title).join(" ")).toContain(title);
  });

  it("un fichier de projet à installer compte comme une nouveauté", async () => {
    const files = (state: "missing" | "retry") => project({ files: [{ path: ".claude/rules/x.md", kind: "rule", state, checkouts: ["menu"] }] });
    expect(verdictOf(await facts(files("missing")))).toBe("running");
    expect(verdictOf(await facts(files("retry")))).toBe("retry");
  });

  it("un contrôle de plus d'un jour ne prouve plus rien", async () => {
    const old = new Date(Date.now() - 87 * DAY).toISOString();
    expect(verdictOf(await facts({ "skills.status": syncStatus({ last_check: old }) }))).toBe("stale");
  });

  it("une décision passe avant ce qui est à régler", async () => {
    const known = await facts({ "sync.overview": syncState({ items: [syncItem("relire", { state: "modified" })], invalid: ["skill:casse"] }) });
    expect(verdictOf(known)).toBe("decide");
  });
});

it("hors ligne, un autre compte ne voit pas ce que le précédent avait lu", async () => {
  const offline = { "sync.overview": { error: "server_unavailable" } as never };
  await facts();
  vi.spyOn(desktopShell, "getDesktopShell").mockReturnValue({ monitor: { snapshot: () => ({ state: "unreachable" }) }, daemon: { state: "running" } } as never);
  expect((await facts(offline)).overview).not.toBeNull();
  forgetSyncFacts();
  expect((await facts(offline)).overview).toBeNull();
});

it("sonde le serveur quand une lecture échoue, et seulement là", async () => {
  const check = vi.fn();
  vi.spyOn(desktopShell, "getDesktopShell").mockReturnValue({ monitor: { snapshot: () => ({ state: "connected" }), check }, daemon: { state: "running" } } as never);
  await facts();
  expect(check).not.toHaveBeenCalled();
  await facts({ "sync.overview": { error: "internal_error" } as never });
  expect(check).toHaveBeenCalledOnce();
  await facts({ "skills.status": syncStatus({ state: "not_synced" }) });
  expect(check).toHaveBeenCalledTimes(2);
});
