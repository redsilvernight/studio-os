// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncComparison, SyncTarget } from "../platform/generated/local-contracts.generated";
import * as studioStore from "../studioStore";
import { syncAnswers } from "../testSupport/syncFixtures";
import { button, desktop, dialog, flush, press, sent, shiftTabStaysInDialog } from "../testSupport/syncPage";
import { chooseVersion, type ChoiceContext } from "./syncChoice";

const TARGET = { kind: "skill", stable_key: "relire" } as SyncTarget;
const seen = (over: Partial<SyncComparison> = {}): SyncComparison => ({
  state: "modified",
  title: "Relire un texte",
  diff: "-la mienne\n+celle du studio",
  publishable: true,
  preview_hash: "a".repeat(64),
  ...over,
});

function start(comparison: SyncComparison, context: Partial<ChoiceContext> = {}, resolve: unknown = { files: [] }) {
  const { platform, calls } = desktop(syncAnswers({ "sync.compare": comparison, "sync.resolve": resolve }));
  const done = chooseVersion(platform, TARGET, { title: "Relire un texte", ...context });
  return { calls, done };
}
const pick = (value: string): void => dialog().querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click();
const choices = (): string[] => [...dialog().querySelectorAll<HTMLInputElement>("input[name=sync-choice]")].map((input) => input.value);

beforeEach(() => {
  document.body.innerHTML = '<div id="ds-toast-region"></div><main></main>';
  vi.restoreAllMocks();
});

describe("Quelle version garder ?", () => {
  it("ne coche rien d'avance et n'applique que le choix fait", async () => {
    const { calls, done } = start(seen());
    await flush();
    expect(dialog().querySelector("input:checked")).toBeNull();
    expect(button("Valider ce choix").disabled).toBe(true);
    expect(choices()).toEqual(["shared", "mine", "here"]);
    pick("here");
    await press("Valider ce choix");
    expect(await done).toBe(true);
    expect(sent(calls, "sync.resolve")[0]).toMatchObject({ choice: "here", preview_hash: "a".repeat(64) });
  });

  it("réserve la publication aux administrateurs et la confirme à part", async () => {
    vi.spyOn(studioStore, "activeStudioRole").mockReturnValue("member");
    const member = start(seen());
    await flush();
    expect(button("Publier pour tout le studio…")).toBeUndefined();
    await press("Décider plus tard");
    expect(await member.done).toBe(false);

    vi.spyOn(studioStore, "activeStudioRole").mockReturnValue("admin");
    const { calls, done } = start(seen());
    await flush();
    await press("Publier pour tout le studio…");
    expect(sent(calls, "sync.resolve")).toEqual([]);
    expect(dialog().textContent).toContain("Remplace la version de tous les membres.");
    await press("Publier pour tout le studio");
    expect(await done).toBe(true);
    expect(sent(calls, "sync.resolve")[0]).toMatchObject({ choice: "studio" });
  });

  it("propose de garder la sienne quand le fichier du projet est illisible", async () => {
    const { done } = start(seen({ state: "unreadable", diff: "", publishable: false }), { project: "Boutique" });
    await flush();
    expect(dialog().textContent).toContain("réenregistrez-le en texte simple");
    expect(dialog().textContent).not.toContain("UTF-8");
    expect(choices()).toEqual(["shared", "here"]);
    await press("Décider plus tard");
    expect(await done).toBe(false);
  });

  it("garde le focus dans la fenêtre depuis un bouton radio, même sans différence à lire", async () => {
    start(seen({ diff: "" }));
    await flush();
    expect(shiftTabStaysInDialog()).toBe(true);
  });

  it("sur un fichier de projet, « pour moi seul » dit qu'elle remplace celle du projet", async () => {
    start(seen(), { project: "Boutique" });
    await flush();
    expect(dialog().textContent).toContain("à la place de la version de ce projet");
  });

  it("projet en pause : rien n'est appliqué, et la fenêtre mène à la reprise", async () => {
    const workspace_id = "11111111-1111-4111-8111-111111111111";
    const { platform } = desktop(
      syncAnswers({ "sync.compare": seen(), "sync.resolve": { error: "invalid_request", details: { reason: "project_paused" } } as never }),
    );
    const done = chooseVersion(platform, { workspace_id, path: ".claude/rules/x.md" } as SyncTarget, { title: "x", project: "Boutique" });
    await flush();
    pick("here");
    await press("Valider ce choix");
    expect(dialog().textContent).toContain("Les mises à jour de ce projet sont en pause");
    await press("Ouvrir le projet", dialog());
    expect(await done).toBe(false);
    expect(location.hash).toBe(`#/reglages/synchronisation/projets/${workspace_id}`);
  });

  it("les remarques du daemon parlent la langue de l'écran", async () => {
    const { done } = start(seen(), {}, { files: [], notices: ["Le skill du dépôt reste sur ce poste."] });
    await flush();
    pick("here");
    await press("Valider ce choix");
    await done;
    const toast = document.getElementById("ds-toast-region")!.textContent!;
    expect(toast).toContain("savoir-faire du projet");
    expect(toast).not.toMatch(/skill|dépôt|poste/);
  });

  it("redemande si une autre version arrive pendant la lecture", async () => {
    const { calls, done } = start(seen(), {}, { error: "invalid_request", details: { reason: "preview_changed" } });
    await flush();
    pick("shared");
    await press("Valider ce choix");
    expect(dialog().textContent).toContain("Une autre version vient d'arriver");
    expect(dialog().querySelector("input:checked")).toBeNull();
    expect(sent(calls, "sync.compare")).toHaveLength(2);
    await press("Décider plus tard");
    expect(await done).toBe(false);
  });
});
