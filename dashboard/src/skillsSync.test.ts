// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeAnswer } from "./platform/contracts";
import type { SkillsSyncStatus, SkillsPreviewResult } from "./skillsApi";
import {
  mountSkillsSync,
  notificationKey,
  resetSkillsSyncForTests,
  skillsDetailHtml,
  skillsIndicatorHtml,
} from "./skillsSync";
import { fakeDesktop } from "./testSupport/fakeDesktop";
import { webPlatform } from "./platform/web";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const status = (over: Partial<SkillsSyncStatus> = {}): SkillsSyncStatus => ({
  state: "up_to_date",
  last_check: "2026-10-05T10:00:00Z",
  last_successful_sync: "2026-10-05T10:00:00Z",
  auto_sync_enabled: true,
  ...over,
});

const answer = (payload: unknown): BridgeAnswer => ({ ok: true, response: { payload } }) as unknown as BridgeAnswer;

const previewResult = (): SkillsPreviewResult => ({
  skills: ["delegate", "graphify"].map((stable_key, index) => ({
    stable_key, version: 3, preview_hash: String(index + 1).repeat(64), diff: "--- local\n+++ library\n@@ -1 +1 @@\n- a\n+ b",
    targets: [{ harness: "agents", state: "locally_modified" }, { harness: "assistant", state: "current" }],
  })), current: 2, missing: 0, outdated: 0, locally_modified: 2, diff: "- a\n+ b", checked_at: "2026-10-05T10:00:00Z",
});

function platformWith(current: () => SkillsSyncStatus | "error", calls: string[] = [], plan = previewResult()) {
  return fakeDesktop({
    request: async (command: string, payload: Record<string, unknown>) => {
      calls.push(`${command}:${JSON.stringify(payload)}`);
      if (command === "skills.status") {
        const value = current();
        return value === "error" ? ({ ok: false, error: { code: "internal" } } as unknown as BridgeAnswer) : answer(value);
      }
      if (command === "skills.preview") return answer(plan);
      if (command === "skills.apply") return answer({});
      return answer({});
    },
  } as never);
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML =
    '<div id="ds-toast-region"></div><div class="app-me"><span id="connection-status"></span></div>';
});
afterEach(() => {
  resetSkillsSyncForTests();
  vi.useRealTimers();
});

describe("skills sync notification key", () => {
  it("ignores last_check so unchanged conflicts are not announced at every launch", () => {
    const first = status({ state: "conflicts", conflicts: ["b", "a"], last_check: "2026-11-15T22:19:55Z" });
    const relaunch = status({ state: "conflicts", conflicts: ["a", "b"], last_check: "2026-11-16T05:16:43Z" });
    expect(notificationKey(relaunch)).toBe(notificationKey(first));
  });

  it("changes when the reported items or a new sync change", () => {
    const base = status({ state: "conflicts", conflicts: ["a"] });
    expect(notificationKey(status({ state: "conflicts", conflicts: ["a", "c"] }))).not.toBe(notificationKey(base));
    const synced = status({ state: "updated", updated: ["x"], last_successful_sync: "2026-11-16T05:00:00Z" });
    const again = status({ state: "updated", updated: ["x"], last_successful_sync: "2026-11-16T09:00:00Z" });
    expect(notificationKey(again)).not.toBe(notificationKey(synced));
  });
});

describe("skills sync indicator", () => {
  it("renders a fixed label per state and never the daemon text", () => {
    const html = skillsDetailHtml(status({ state: "not_synced", error_message: "C:\\Users\\me\\secret" }), false);
    expect(html).not.toContain("secret");
    expect(html).toContain("hors ligne");
    expect(skillsIndicatorHtml(status({ state: "conflicts", conflicts: ["a", "b"] }))).toContain("choix à faire (2 conflits)");
    expect(skillsIndicatorHtml(null, true)).toContain("Savoir-faire : état indisponible");
  });

  it("distinguishes conflicts from pending updates in the indicator", () => {
    const html = skillsIndicatorHtml(status({ state: "update_pending", updated: ["a", "b"], added: ["c"], conflicts: ["d"] }));
    expect(html).toContain("mise à jour disponible (1 conflit, 3 mises à jour)");
    expect(html).toContain('data-state="update_pending"');
    expect(skillsIndicatorHtml(status({ state: "update_pending", updated: ["a"] }))).toContain("(1 mise à jour)");
  });

  it("asks for a confirmation only when the automatic sync is off", async () => {
    let auto = false;
    mountSkillsSync(platformWith(() => status({ state: "update_pending", updated: ["a"], auto_sync_enabled: auto })));
    await flush();
    expect(document.getElementById("skills-sync-alert")?.textContent).toContain("à confirmer");
    auto = true;
    resetSkillsSyncForTests();
    mountSkillsSync(platformWith(() => status({ state: "update_pending", updated: ["a"], auto_sync_enabled: auto })));
    await flush();
    expect(document.getElementById("skills-sync-alert")).toBeNull();
    const detail = skillsDetailHtml(status({ state: "update_pending", error_message: "raw" }), false);
    expect(detail).toContain("Elle se terminera toute seule");
    expect(detail).not.toContain("confirmation");
    expect(detail).not.toContain("raw");
    expect(detail).not.toContain("utilisés par un autre programme");
    const inUse = status({ state: "update_pending", error_message: "Some files are in use; the synchronization will finish later" });
    expect(skillsDetailHtml(inUse, false)).toContain("utilisés par un autre programme");
  });

  it("explains faulty items and a missing approved hook without the daemon text", () => {
    const html = skillsDetailHtml(status({
      state: "updated",
      error_message: "Some Library items are invalid and were left out; Some approved hooks are missing from the Library answer and were left as they are",
    }), false);
    expect(html).toContain("mal formés");
    expect(html).toContain("reste actif sur cet appareil");
    expect(html).not.toContain("Some ");
  });

  it("names a file edited here then withdrawn by the studio, which has no version to choose", async () => {
    const conflicts = [".claude/rules/<gone>.md", ".agents/skills/delegate/SKILL.md"];
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts })));
    await flush();
    document.querySelector<HTMLElement>("#skills-sync-alert button, [data-skills-open]")?.click();
    await flush();
    const text = document.body.textContent ?? "";
    expect(text).toContain("Le studio a retiré ces éléments");
    expect(text).toContain("~/.claude/rules/<gone>.md");
    expect(text).not.toContain("~/.agents/skills/delegate/SKILL.md");
  });

  it("exposes the full pill label in the tooltip (no truncated « Skil… »)", () => {
    for (const html of [
      skillsIndicatorHtml(status({ state: "up_to_date" })),
      skillsIndicatorHtml(status({ state: "conflicts", conflicts: ["a"] })),
      skillsIndicatorHtml(null, true),
    ]) {
      const label = html.match(/<span class="app-connection-label">(.*?)<\/span>/)?.[1] ?? "";
      expect(label.length).toBeGreaterThan(0);
      expect(html).toContain(`title="${label}"`);
    }
  });

  it("sans compte : ni indicateur, ni alerte « non synchronisé »", async () => {
    let signedIn = true;
    const platform = platformWith(() => status({ state: "not_synced" }));
    mountSkillsSync(platform, () => signedIn);
    await flush();
    expect(document.getElementById("skills-sync-alert")).not.toBeNull();
    signedIn = false;
    mountSkillsSync(platform, () => signedIn);
    expect(document.getElementById("skills-sync-alert")).toBeNull();
    document.getElementById("skills-sync")?.remove();
    mountSkillsSync(platform, () => signedIn);
    expect(document.getElementById("skills-sync")).toBeNull();
  });

  it("does nothing on the web", async () => {
    mountSkillsSync(webPlatform);
    await flush();
    expect(document.getElementById("skills-sync")).toBeNull();
  });

  it("lists each added item once and opens its library page", async () => {
    const resolve = vi.fn(async () => "#/connaissances/savoir-faire/skills/r1");
    const added = [".agents/skills/itch/SKILL.md", ".claude/skills/itch/SKILL.md", ".claude/skills/itch/references/rules/api.md"];
    mountSkillsSync(platformWith(() => status({ state: "updated", added })), () => true, resolve);
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const buttons = document.querySelectorAll<HTMLButtonElement>("[data-skills-view]");
    expect(buttons).toHaveLength(1);
    buttons[0]!.click();
    await flush();
    expect(resolve).toHaveBeenCalledWith("skill", "itch");
    expect(location.hash).toBe("#/connaissances/savoir-faire/skills/r1");
    expect(document.getElementById("skills-sync-dialog")?.hasAttribute("hidden")).toBe(true);
  });

  it("ignores a late answer once the dialog was closed, even if reopened", async () => {
    let settle: (href: string) => void = () => undefined;
    const resolve = vi.fn(() => new Promise<string>((done) => { settle = done; }));
    location.hash = "#/reglages";
    mountSkillsSync(platformWith(() => status({ state: "updated", added: [".agents/skills/itch/SKILL.md"] })), () => true, resolve);
    await flush();
    const open = async (): Promise<void> => { document.getElementById("skills-sync")?.click(); await flush(); };
    const view = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>("[data-skills-view]")!;
    await open();
    view().focus();
    view().click();
    view().click();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(view().textContent).toBe("Ouverture…");
    expect(document.activeElement).toBe(view());
    document.querySelector<HTMLElement>("#skills-sync-dialog [data-ds-close]")?.click();
    settle("#/ailleurs");
    await flush();
    expect(location.hash).toBe("#/reglages");
    await open();
    view().click();
    document.querySelector<HTMLElement>("#skills-sync-dialog [data-ds-close]")?.click();
    await open();
    settle("#/ailleurs");
    await flush();
    expect(location.hash).toBe("#/reglages");
    expect(document.getElementById("skills-sync-dialog")?.hidden).toBe(false);
  });

  it("explains a failed opening and restores the button", async () => {
    mountSkillsSync(platformWith(() => status({ state: "updated", added: [".claude/agents/worker.md"] })), () => true, async () => null);
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const button = document.querySelector<HTMLButtonElement>("[data-skills-view]")!;
    expect(button.dataset["skillsView"]).toBe("agent");
    button.click();
    await flush();
    expect(document.getElementById("ds-toast-region")?.textContent).toContain("puis réessayez");
    expect(button.textContent).toBe("Voir le contenu");
    expect(button.getAttribute("aria-disabled")).toBeNull();
  });

  it("shows the state, notifies once for an update and opens the detail", async () => {
    const platform = platformWith(() => status({ state: "updated", added: ["x"], updated: ["y"] }));
    mountSkillsSync(platform);
    await flush();
    const button = document.getElementById("skills-sync");
    expect(button?.dataset["state"]).toBe("updated");
    expect(document.querySelectorAll(".ds-toast")).toHaveLength(1);
    button?.click();
    expect(document.getElementById("skills-sync-dialog")?.hasAttribute("hidden")).toBe(false);
    expect(document.querySelectorAll(".ds-toast")).toHaveLength(0);
    expect(document.getElementById("skills-sync-dialog-body")?.textContent).toContain("Ajoutés");
    resetSkillsSyncForTests();
    document.getElementById("skills-sync")?.remove();
    mountSkillsSync(platform);
    await flush();
    expect(document.querySelectorAll(".ds-toast")).toHaveLength(0);
  });

  it("stays silent when everything is up to date", async () => {
    mountSkillsSync(platformWith(() => status()));
    await flush();
    expect(document.getElementById("skills-sync")?.dataset["state"]).toBe("up_to_date");
    expect(document.querySelectorAll(".ds-toast")).toHaveLength(0);
  });

  it("falls back to an unavailable indicator when skills.status fails", async () => {
    mountSkillsSync(platformWith(() => "error"));
    await flush();
    expect(document.getElementById("skills-sync")?.dataset["state"]).toBe("unavailable");
  });

  it("identifies skills and keeps comparisons collapsed until requested", async () => {
    const calls: string[] = [];
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] }), calls));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const row = document.querySelector<HTMLElement>('[data-skill="skill:delegate"]');
    expect(row?.textContent).toContain(".agents/skills/delegate/SKILL.md");
    expect(row?.querySelector("details")?.open).toBe(false);
    row?.querySelector<HTMLElement>("summary")?.click();
    expect(document.querySelector(".skills-sync-diff")?.textContent).toContain("+ b");
    expect(calls.some((call) => call.startsWith("skills.apply"))).toBe(false);
  });

  it("applies only explicit per-skill choices after reviewing the replacements", async () => {
    const calls: string[] = [];
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] }), calls));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const apply = document.querySelector<HTMLButtonElement>('[data-skills-action="apply"]');
    expect(apply?.disabled).toBe(true);
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="skill:delegate"]')!;
    choice.value = "library";
    choice.dispatchEvent(new Event("change"));
    expect(apply?.textContent).toBe("Appliquer 1 choix");
    apply?.click();
    expect(calls.some((call) => call.startsWith("skills.apply"))).toBe(false);
    expect(document.querySelector(".skills-sync-confirmation")?.textContent).toContain("delegate");
    expect(document.querySelector(".skills-sync-confirmation")?.textContent).not.toContain("graphify");
    document.querySelector<HTMLElement>('[data-skills-action="confirm"]')?.click();
    await flush();
    expect(calls).toContain('skills.apply:{"confirm":true,"resolutions":[{"stable_key":"delegate","choice":"library","preview_hash":"' + "1".repeat(64) + '"}]}');
    expect(calls.filter((call) => call.startsWith("skills.apply"))).toHaveLength(1);
    expect(document.getElementById("skills-sync-dialog-body")?.textContent).not.toContain("Les autres éléments restent en attente");
  });

  it("offers rules and agents with their own paths and sends their kind", async () => {
    const calls: string[] = [];
    const plan = previewResult();
    plan.skills = [
      { ...plan.skills![0]!, kind: "rule", stable_key: "delegate", preview_hash: "a".repeat(64) },
      { ...plan.skills![1]!, kind: "agent", stable_key: "reviewer", preview_hash: "b".repeat(64),
        targets: [{ harness: "agents", state: "current" }, { harness: "assistant", state: "locally_modified" }] },
    ];
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] }), calls, plan));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const rule = document.querySelector<HTMLElement>('[data-skill="rule:delegate"]');
    expect(rule?.textContent).toContain("Règle");
    expect(rule?.querySelector("details.ds-tech")?.textContent).toContain(".agents/rules/delegate.md");
    expect(rule?.querySelector(".skills-sync-identity")?.textContent).not.toContain(".agents/");
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="agent:reviewer"]')!;
    choice.value = "library";
    choice.dispatchEvent(new Event("change"));
    document.querySelector<HTMLElement>('[data-skills-action="apply"]')?.click();
    const confirmation = document.querySelector(".skills-sync-confirmation")?.textContent ?? "";
    expect(confirmation).toContain(".claude/agents/reviewer.md");
    expect(confirmation).not.toContain(".agents/definitions/reviewer.md");
    document.querySelector<HTMLElement>('[data-skills-action="confirm"]')?.click();
    await flush();
    expect(calls).toContain('skills.apply:{"confirm":true,"resolutions":[{"kind":"agent","stable_key":"reviewer","choice":"library","preview_hash":"' + "b".repeat(64) + '"}]}');
  });

  it("offers publishing a locally modified file as the user's own override", async () => {
    const calls: string[] = [];
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] }), calls));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="skill:delegate"]')!;
    expect([...choice.options].map((option) => option.value)).toContain("publish");
    choice.value = "publish";
    choice.dispatchEvent(new Event("change"));
    document.querySelector<HTMLElement>('[data-skills-action="apply"]')?.click();
    const confirmation = document.querySelector(".skills-sync-confirmation")?.textContent ?? "";
    expect(confirmation).toContain("version personnalisée");
    expect(confirmation).toContain("delegate");
    document.querySelector<HTMLElement>('[data-skills-action="confirm"]')?.click();
    await flush();
    expect(calls).toContain('skills.apply:{"confirm":true,"resolutions":[{"stable_key":"delegate","choice":"publish","preview_hash":"' + "1".repeat(64) + '"}]}');
  });

  it("hides publishing when nothing was modified locally", async () => {
    const calls: string[] = [];
    const plan = previewResult();
    plan.skills![0]!.targets = [{ harness: "agents", state: "outdated" }];
    mountSkillsSync(platformWith(() => status({ state: "update_pending" }), calls, plan));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="skill:delegate"]')!;
    expect([...choice.options].map((option) => option.value)).not.toContain("publish");
  });

  it("keeps local choices without authorizing a global overwrite", async () => {
    const calls: string[] = [];
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] }), calls));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="skill:delegate"]')!;
    choice.value = "local";
    choice.dispatchEvent(new Event("change"));
    document.querySelector<HTMLElement>('[data-skills-action="apply"]')?.click();
    expect(document.querySelector('[data-skills-action="confirm"]')?.textContent).toBe("Confirmer les choix");
    document.querySelector<HTMLElement>('[data-skills-action="confirm"]')?.click();
    await flush();
    expect(calls.find((call) => call.startsWith("skills.apply"))).toContain('"choice":"local"');
    expect(calls.find((call) => call.startsWith("skills.apply"))).not.toContain('"overwrite"');
    expect(document.querySelector("#skills-sync-dialog-body")?.textContent).toContain("restent personnalisées");
  });

  it.each(["internal_error", "invalid_request", "secret_revoked"])("reports a failed preview reload (%s) without denying the applied choices and retries only the preview", async (code) => {
    let previews = 0;
    let applies = 0;
    const platform = fakeDesktop({
      request: async (command: string) => {
        if (command === "skills.status") return answer(status({ state: "conflicts", conflicts: ["k"] }));
        if (command === "skills.preview") {
          previews += 1;
          if (previews === 2) return { ok: false, error: { code, retryable: true, message: "private" } } as unknown as BridgeAnswer;
          return answer(previewResult());
        }
        if (command === "skills.apply") applies += 1;
        return answer({});
      },
    } as never);
    mountSkillsSync(platform);
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="skill:delegate"]')!;
    choice.value = "local";
    choice.dispatchEvent(new Event("change"));
    document.querySelector<HTMLElement>('[data-skills-action="apply"]')?.click();
    document.querySelector<HTMLElement>('[data-skills-action="confirm"]')?.click();
    await flush();
    const body = document.getElementById("skills-sync-dialog-body")!;
    expect(body.textContent).toContain("Choix appliqués");
    expect(body.querySelector('[role="alert"]')?.textContent).toContain("Impossible de charger les versions");
    expect(body.textContent).not.toContain("Aucune modification n'a été confirmée");
    expect(body.textContent).not.toContain("private");
    body.querySelector<HTMLElement>('.skills-sync-actions [data-skills-action="refresh"]')?.click();
    await flush();
    expect(previews).toBe(3);
    expect(applies).toBe(1);
    expect(body.querySelector('[role="alert"]')).toBeNull();
    expect(body.querySelector('[data-skill="skill:delegate"]')).not.toBeNull();
  });

  it("preserves the selection and keyboard focus through an idle status poll", async () => {
    vi.useFakeTimers();
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] })));
    await vi.advanceTimersByTimeAsync(0);
    document.getElementById("skills-sync")?.click();
    await vi.advanceTimersByTimeAsync(0);
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="skill:delegate"]')!;
    choice.value = "library";
    choice.dispatchEvent(new Event("change"));
    choice.focus();
    await vi.advanceTimersByTimeAsync(60000);
    expect(document.querySelector('[data-skills-choice="skill:delegate"]')).toBe(choice);
    expect(choice.value).toBe("library");
    expect(document.activeElement).toBe(choice);
  });

  it("stops waiting for a preview that never answers and offers a retry", async () => {
    vi.useFakeTimers();
    let previews = 0;
    const platform = fakeDesktop({
      request: async (command: string) => {
        if (command === "skills.status") return answer(status({ state: "conflicts", conflicts: ["k"] }));
        if (command === "skills.preview") {
          previews += 1;
          if (previews === 1) return new Promise<BridgeAnswer>(() => undefined);
          return answer(previewResult());
        }
        return answer({});
      },
    } as never);
    mountSkillsSync(platform);
    await vi.advanceTimersByTimeAsync(0);
    document.getElementById("skills-sync")?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector("#skills-sync-dialog-body")?.textContent).toContain("Chargement des versions");
    await vi.advanceTimersByTimeAsync(30000);
    const body = document.querySelector("#skills-sync-dialog-body");
    expect(body?.textContent).not.toContain("Chargement des versions");
    expect(body?.querySelector('[role="alert"]')?.textContent).toContain("n'a pas répondu à temps");
    document.querySelector<HTMLElement>('.skills-sync-actions [data-skills-action="refresh"]')?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(previews).toBe(2);
    expect(document.querySelector('[data-skill="skill:delegate"]')).not.toBeNull();
  });

  it("does not enable targeted writes against an older daemon preview", async () => {
    const plan = previewResult();
    for (const entry of plan.skills ?? []) delete entry.preview_hash;
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] }), [], plan));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    expect(document.querySelector('[data-skills-action="apply"]')).toBeNull();
    expect(document.querySelector<HTMLSelectElement>("[data-skills-choice]")?.disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Mettez à jour");
  });

  it("toggles the automatic synchronization", async () => {
    const calls: string[] = [];
    mountSkillsSync(platformWith(() => status({ auto_sync_enabled: true }), calls));
    await flush();
    document.getElementById("skills-sync")?.click();
    document.querySelector<HTMLElement>('[data-skills-action="toggle"]')?.click();
    await flush();
    expect(calls).toContain('skills.configure:{"auto_sync":false}');
  });
});

describe("R7 fiche 18 : alertes de synchronisation persistantes", () => {
  it("keeps the alert through relaunches and dialog openings until the choices are applied", async () => {
    let state: SkillsSyncStatus = status({ state: "conflicts", conflicts: ["k"] });
    const platform = platformWith(() => state);
    mountSkillsSync(platform);
    await flush();
    const alert = document.getElementById("skills-sync-alert");
    expect(alert?.textContent).toContain("choix à faire");
    expect(document.querySelectorAll(".ds-toast")).toHaveLength(0);
    document.querySelector<HTMLButtonElement>("[data-skills-alert-open]")!.click();
    await flush();
    expect(document.getElementById("skills-sync-dialog")?.hasAttribute("hidden")).toBe(false);
    expect(document.getElementById("skills-sync-alert")).not.toBeNull();
    resetSkillsSyncForTests();
    document.getElementById("skills-sync")?.remove();
    mountSkillsSync(platform);
    await flush();
    expect(document.getElementById("skills-sync-alert")).not.toBeNull();
    state = status({ state: "up_to_date" });
    document.querySelector<HTMLElement>('[data-skills-action="refresh"]')?.click();
    await flush();
    expect(document.getElementById("skills-sync-alert")).toBeNull();
  });

  it("offers the three plain choices for a locally modified element", async () => {
    mountSkillsSync(platformWith(() => status({ state: "conflicts", conflicts: ["k"] })));
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
    const choice = document.querySelector<HTMLSelectElement>('[data-skills-choice="skill:delegate"]')!;
    expect([...choice.options].slice(1).map((option) => option.textContent)).toEqual([
      "Garder ma version",
      "Prendre celle du studio",
      "Garder la mienne, rien que pour moi",
    ]);
  });
});

describe("messages de la fenêtre de synchronisation", () => {
  const dialog = (): HTMLElement => document.getElementById("skills-sync-dialog-body")!;
  const row = (key = "delegate"): HTMLElement => document.querySelector<HTMLElement>(`[data-skill="skill:${key}"]`)!;
  const choose = (key: string, value: string): void => {
    const select = document.querySelector<HTMLSelectElement>(`[data-skills-choice="skill:${key}"]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change"));
  };
  const act = (action: string): void => document.querySelector<HTMLElement>(`[data-skills-action="${action}"]`)!.click();
  const open = async (platform: ReturnType<typeof platformWith>): Promise<void> => {
    mountSkillsSync(platform);
    await flush();
    document.getElementById("skills-sync")?.click();
    await flush();
  };
  const conflicts = (): SkillsSyncStatus => status({ state: "conflicts", conflicts: ["k"] });
  const refusing = (error: Record<string, unknown>) => fakeDesktop({
    request: async (command: string) =>
      command === "skills.status" ? answer(conflicts())
        : command === "skills.preview" ? answer(previewResult())
          : ({ ok: false, error: { code: "invalid_request", retryable: false, message: "private", ...error } } as unknown as BridgeAnswer),
  } as never);

  it("montre les fichiers réellement différents, annexes comprises", async () => {
    const plan = previewResult();
    const aux = ".claude/skills/delegate/refs/a.md";
    plan.skills![0]!.targets = [{ harness: "agents", state: "locally_modified" }, { harness: "assistant", state: "locally_modified" }];
    plan.skills![0]!.diff = `--- ${aux}\n+++ ${aux}\n@@ -1 +1 @@\n-local\n+A\nSame change in .agents/skills/delegate/refs/a.md\n`;
    await open(platformWith(conflicts, [], plan));
    const details = row().querySelector(".ds-tech")!.textContent;
    expect(details).toContain(aux);
    expect(details).toContain(".agents/skills/delegate/refs/a.md");
    expect(details).not.toContain("SKILL.md");
    choose("delegate", "library");
    act("apply");
    expect(document.querySelector(".skills-sync-confirmation")!.textContent).toContain(aux);
  });

  it("nomme un fichier illisible, explique quoi faire et retire la publication", async () => {
    const plan = previewResult();
    const file = ".claude/skills/delegate/refs/a.md";
    plan.skills![0]!.diff = `Binary files ${file} and ${file} differ\n`;
    await open(platformWith(conflicts, [], plan));
    const note = row().querySelector(".ds-error")!;
    expect(note.textContent).toContain(`~/${file}`);
    expect(note.textContent).toContain("UTF-8");
    expect(row().querySelector("select")!.getAttribute("aria-describedby")).toBe(note.id);
    const recheck = document.querySelectorAll('[data-skills-action="refresh"]');
    expect(recheck).toHaveLength(1);
    expect(recheck[0]!.closest("details")).toBeNull();
    const values = (key: string): string[] => [...row(key).querySelectorAll("option")].map((option) => option.value);
    expect(values("delegate")).toEqual(["", "local", "library"]);
    expect(values("graphify")).toContain("publish");
  });

  it("sépare les éléments remplacés de ceux gardés pour soi", async () => {
    await open(platformWith(conflicts));
    choose("delegate", "library");
    choose("graphify", "publish");
    act("apply");
    const replaced = document.querySelector('[data-skills-group="replaced"]')!.textContent!;
    const kept = document.querySelector('[data-skills-group="kept"]')!.textContent!;
    expect(replaced).toContain("delegate");
    expect(replaced).not.toContain("graphify");
    expect(kept).toContain("graphify");
    expect(kept).not.toContain("delegate");
    expect(kept).toContain("vos propres appareils");
    expect(kept).toContain("administrateurs du studio");
    expect(document.querySelector(".skills-sync-confirmation")!.textContent).not.toContain("vous seul");
  });

  it.each([
    [{ reason: "preview_changed" }, ["comparez de nouveau", "refaites vos choix"]],
    [{}, ["comparez de nouveau", "refaites vos choix"]],
    [{ reason: "content_too_long", stable_key: "delegate", file: "refs/a.md", limit: 65536 }, ["delegate", "refs/a.md", "65\u202f536"]],
    [{ reason: "content_too_long", stable_key: "delegate", limit: 524288 }, ["delegate", "524\u202f288"]],
    [{ reason: "copies_differ", stable_key: "delegate", file: ".agents/x.md", other_file: ".claude/x.md" }, ["delegate", "~/.agents/x.md", "~/.claude/x.md", "identiques"]],
    [{ reason: "file_not_utf8", stable_key: "delegate", file: ".claude/x.md" }, ["delegate", "~/.claude/x.md", "UTF-8"]],
  ])("signale le refus %o dans une alerte visible qui dit quoi faire", async (details, expected) => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    await open(refusing({ details }));
    choose("delegate", "publish");
    act("apply");
    act("confirm");
    await flush();
    const alert = dialog().querySelector<HTMLElement>('[role="alert"]')!;
    for (const text of expected) expect(alert.textContent).toContain(text);
    expect(alert.textContent).not.toContain("private");
    expect(alert.compareDocumentPosition(document.querySelector(".skills-sync-list")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(scrolled.mock.contexts).toContain(alert);
    scrolled.mockRestore();
  });

  it("dit qu'un choix est à refaire quand le fichier a changé entre-temps", async () => {
    let plan = previewResult();
    await open(fakeDesktop({
      request: async (command: string) => command === "skills.status" ? answer(conflicts()) : answer(plan),
    } as never));
    choose("delegate", "library");
    choose("graphify", "library");
    plan = previewResult();
    plan.skills![0]!.preview_hash = "9".repeat(64);
    act("refresh");
    await flush();
    const alert = dialog().querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("delegate");
    expect(alert.textContent).not.toContain("graphify");
    expect(alert.textContent).toContain("choisissez");
  });
});
