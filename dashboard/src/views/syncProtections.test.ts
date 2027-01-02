// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LibraryHookDetail, LibraryHookSummary, LibraryHooksListResult } from "../platform/generated/local-contracts.generated";
import { resetSkillsSyncForTests } from "../skillsSync";
import { forgetSyncFacts, joinSyncFacts } from "../syncFacts";
import { PROJECT_ID, syncAnswers, syncHook, syncProject, syncState, type SyncAnswers } from "../testSupport/syncFixtures";
import { button, desktop, dialog, flush, openPage, press, root, screensAtSetupPlan, sent } from "../testSupport/syncPage";
import { lineDiff, renderSyncProtections } from "./syncProtections";

const list = (...hooks: LibraryHookSummary[]): LibraryHooksListResult => ({ hooks, errors: [], checked_at: "2026-10-05T10:00:00Z" });
const fresh = syncHook("secrets", { title: "Repérer les mots de passe", state: "disabled", installed: false, approved_version: null, mode: "blocking", timeout_seconds: 10 });
const detail = (hook: LibraryHookSummary, over: Partial<LibraryHookDetail> = {}): LibraryHookDetail => ({
  hook,
  source: { os: "windows", interpreter: "pwsh", body: "<script>nouveau</script>" },
  ...over,
});
const open = (hooks: LibraryHookSummary[], over: Partial<SyncAnswers> = {}) =>
  openPage(renderSyncProtections, { "library_hooks.list": list(...hooks), "library_hooks.get": detail(hooks[0]!), ...over });

beforeEach(() => {
  document.body.innerHTML = '<div id="ds-toast-region"></div><main></main>';
});
afterEach(() => {
  resetSkillsSyncForTests();
  forgetSyncFacts();
});

describe("Réglages › Synchronisation › Protections", () => {
  it("dit que tout va bien, et ce que Codex et le garde Git en font", async () => {
    await open([syncHook("gardien")], {
      "setup.plan": { harnesses: [{ harness: "codex", detected: true }], hooks: [{ item_id: "guard", kind: "guard", state: "current" }] },
    });
    const text = root().textContent!;
    for (const part of ["1 protection active", "Garde des branches Git", "Non disponible pour Codex", "studio, tous vos projets"]) expect(text).toContain(part);
    expect(text).not.toContain("À décider");
  });

  it("s'affiche avant de chercher Codex et le garde Git", async () => {
    const screens = await screensAtSetupPlan(renderSyncProtections);
    expect(screens).toHaveLength(1);
    expect(screens[0]).toContain("1 protection active");
  });

  it("rejoint la lecture déjà lancée par la pastille", async () => {
    const { platform, calls } = desktop(syncAnswers({}));
    const pill = joinSyncFacts(platform);
    await renderSyncProtections(root(), platform);
    await pill;
    expect(sent(calls, "library_hooks.list")).toHaveLength(1);
  });

  it("une action en cours n'est pas rejointe par la lecture d'avant", async () => {
    const { platform } = desktop(syncAnswers({}));
    await renderSyncProtections(root(), platform);
    const beforeClick = joinSyncFacts(platform);
    button("Désactiver").click();
    expect(joinSyncFacts(platform)).not.toBe(beforeClick);
    await flush();
    const beforeAnswer = joinSyncFacts(platform);
    button("Désactiver la protection", dialog()).click();
    await Promise.resolve();
    expect(joinSyncFacts(platform)).not.toBe(beforeAnswer);
    await flush();
  });

  it("n'installe rien sans un accord donné devant le script, échappé", async () => {
    const { calls } = await open([fresh], { "library_hooks.enable": { hook: { ...fresh, state: "enabled" } } });
    expect(sent(calls, "library_hooks.enable")).toEqual([]);
    await press("Examiner");
    expect(dialog().querySelector("script")).toBeNull();
    expect(dialog().textContent).toContain("<script>nouveau</script>");
    expect(dialog().textContent).toContain("oui, elle arrête l'action de l'IA. Elle dispose de 10 secondes au plus");
    expect(dialog().querySelector('[data-testid="hidden-chars"]')).toBeNull();
    await press("Autoriser", dialog());
    expect(sent(calls, "library_hooks.enable")).toEqual([{ stable_key: "secrets", fingerprint: fresh.fingerprint, confirmed: true }]);
  });

  it("montre les caractères invisibles, et seulement eux", async () => {
    await open([fresh], {
      "library_hooks.get": detail(fresh, { source: { os: "linux", interpreter: "bash", body: "a\u202Eb\u200Bc\n\td" } }),
    });
    await press("Examiner");
    expect(dialog().querySelector('[data-testid="hidden-chars"]')!.textContent).toContain("2 caractères invisibles");
    expect(dialog().querySelector("pre")!.textContent).toContain("⟨U+202E⟩b⟨U+200B⟩c\n\td");
  });

  it("retient un refus, et « Décider plus tard » ne change rien", async () => {
    const { calls } = await open([fresh], { "sync.hook_decision": { files: [] } });
    await press("Examiner");
    await press("Décider plus tard", dialog());
    expect(sent(calls, "sync.hook_decision")).toEqual([]);
    await press("Examiner");
    await press("Refuser", dialog());
    expect(sent(calls, "sync.hook_decision")).toEqual([{ action: "refuse", stable_key: "secrets", fingerprint: fresh.fingerprint }]);
  });

  it("range une protection refusée à part et permet d'y revenir", async () => {
    const { calls } = await open([fresh], {
      "sync.overview": syncState({ hook_refusals: [{ stable_key: "secrets", fingerprint: fresh.fingerprint! }] }),
      "sync.hook_decision": { files: [] },
    });
    expect(root().textContent).toContain("Refusées ou désactivées · 1");
    expect(root().textContent).not.toContain("Accord demandé");
    await press("Revoir ma décision");
    await press("Décider plus tard", dialog());
    expect(sent(calls, "sync.hook_decision")).toEqual([{ action: "reopen", stable_key: "secrets" }]);
  });

  it("redemande l'accord quand le script a changé depuis son affichage", async () => {
    const { calls } = await open([fresh], { "library_hooks.enable": { error: "plan_expired" } });
    await press("Examiner");
    await press("Autoriser", dialog());
    expect(dialog().textContent).toContain("Le script a changé depuis son affichage");
    expect(sent(calls, "library_hooks.get")).toHaveLength(2);
    expect(sent(calls, "library_hooks.enable")).toHaveLength(1);
  });

  it("compare la nouvelle version à celle approuvée, qui reste active", async () => {
    const update = syncHook("gardien", { state: "needs_reconsent", timeout_seconds: 20, mode: "blocking" });
    await open([update], {
      "library_hooks.get": detail(update, {
        approved: { version: 1, trigger: "pre_tool", mode: "blocking", timeout_seconds: 10, source: { os: "windows", interpreter: "pwsh", body: "un\ndeux" } },
        source: { os: "windows", interpreter: "pwsh", body: "un\ntrois" },
        changes: ["timeout", "script"],
      }),
    });
    expect(root().textContent).toContain("Celle que vous avez approuvée reste active.");
    await press("Voir ce qui change");
    expect(dialog().querySelector("del")!.textContent).toBe("10 secondes");
    expect(dialog().querySelector("ins")!.textContent).toBe("20 secondes");
    expect(dialog().textContent).toContain("Garder l'ancienne");
  });

  it("signale en rouge un script modifié, montre la différence et rétablit sur demande", async () => {
    const changed = syncHook("gardien", { title: "Gardien", state: "unapproved" });
    const { calls, answers } = await open([changed], {
      "library_hooks.get": detail(changed, {
        approved: { version: 2, trigger: "pre_tool", mode: "blocking", timeout_seconds: 10, source: { os: "windows", interpreter: "pwsh", body: "exit 2" } },
        installed_source: { os: "windows", interpreter: "pwsh", body: "exit 0" },
      }),
      "sync.hook_decision": { files: [] },
    });
    const alert = root().querySelector(".sync-banner--danger")!;
    expect(alert.textContent).toContain("Une protection a été changée sans votre accord");
    expect(alert.querySelector(".sync-diff")!.textContent).toContain("exit 0");
    await press("Rétablir la version approuvée…");
    answers["library_hooks.list"] = list(syncHook("gardien", { title: "Gardien" }));
    await press("Rétablir la version approuvée", dialog());
    expect(sent(calls, "sync.hook_decision")).toEqual([{ action: "restore", stable_key: "gardien" }]);
    expect(root().textContent).toContain("1 protection active");
  });

  it("ne propose pas de rétablir ce qui n'a jamais été approuvé", async () => {
    await open([syncHook("gardien", { state: "unapproved", approved_version: null })]);
    expect(root().textContent).toContain("Une protection s'exécute sans votre accord");
    expect(root().textContent).not.toContain("Rétablir");
  });

  it("dit quand la réinstallation d'une protection absente échoue", async () => {
    await open([syncHook("gardien", { state: "missing", installed: false })], { "sync.hook_decision": { files: [] } });
    expect(root().textContent).toContain("Une protection approuvée a disparu");
    await press("Réinstaller");
    expect(document.getElementById("ds-toast-region")!.textContent).toContain("n'a pas pu être réinstallée");
  });

  it("désactive après confirmation, puis retient le refus de cette version", async () => {
    const { calls } = await open([syncHook("gardien")], { "library_hooks.disable": { hook: syncHook("gardien") }, "sync.hook_decision": { files: [] } });
    await press("Désactiver");
    await press("Garder active", dialog());
    expect(sent(calls, "library_hooks.disable")).toEqual([]);
    await press("Désactiver");
    await press("Désactiver la protection", dialog());
    expect(sent(calls, "library_hooks.disable")).toEqual([{ stable_key: "gardien" }]);
    expect(sent(calls, "sync.hook_decision")[0]).toMatchObject({ action: "refuse" });
  });

  it("explique une protection de projet sans effet, ou bloquée par des réglages partagés", async () => {
    await open(
      [
        syncHook("double", { title: "Double", origin: "project", workspace_id: PROJECT_ID, state: "unsupported" }),
        { ...fresh, origin: "project", workspace_id: PROJECT_ID },
      ],
      {
        "sync.overview": syncState({
          projects: [syncProject({ files: [{ path: ".claude/settings.json", kind: "hook", state: "tracked", checkouts: ["boutique"] }] })],
        }),
      },
    );
    expect(root().textContent).toContain("attend le rangement des fichiers");
    expect(root().textContent).toContain("projet Boutique");
  });

  it("nomme le projet dont les protections sont illisibles, sans message technique", async () => {
    await open([syncHook("gardien")], {
      "library_hooks.list": { ...list(syncHook("gardien")), errors: [{ workspace_id: PROJECT_ID, message: "settings.json: unexpected token" }] },
    });
    expect(root().textContent).toContain("Celles de « Boutique »");
    expect(root().textContent).not.toContain("unexpected token");
    expect(root().querySelector('[data-testid="sync-hero"]')).toBeNull();
  });

  it("dit que rien n'est proposé, ou que la lecture a échoué", async () => {
    await open([], { "library_hooks.get": undefined });
    expect(root().textContent).toContain("Aucune protection proposée");
    await openPage(renderSyncProtections, { "library_hooks.list": { error: "daemon_unavailable" } as never });
    expect(root().textContent).toContain("Les protections n'ont pas pu être lues");
  });
});

it("la différence ne garde que le passage changé et son contexte", () => {
  expect(lineDiff("a\nb\nc\nd\ne\nf", "a\nb\nc\nX\ne\nf")).toBe(" b\n c\n-d\n+X\n e\n f");
});
