// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncComparison, SyncTarget } from "../platform/generated/local-contracts.generated";
import * as studioStore from "../studioStore";
import { syncAnswers } from "../testSupport/syncFixtures";
import { button, desktop, dialog, flush, press, sent } from "../testSupport/syncPage";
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
    expect(dialog().textContent).toContain("UTF-8");
    expect(choices()).toEqual(["shared", "here"]);
    await press("Décider plus tard");
    expect(await done).toBe(false);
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
