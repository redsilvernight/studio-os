// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../platform";
import type { LibraryHookDetail, LibraryHookSummary } from "../platform/generated/local-contracts.generated";
import { hookDetailHtml, hookListHtml, renderHooks } from "./hooks";

const hook = (over: Partial<LibraryHookSummary> = {}): LibraryHookSummary => ({
  stable_key: "garde",
  origin: "studio",
  title: "Garde Git",
  version: 2,
  trigger: "pre_tool",
  mode: "blocking",
  timeout_seconds: 30,
  state: "disabled",
  installed: false,
  fingerprint: "a".repeat(64),
  ...over,
});

const detail = (over: Partial<LibraryHookDetail> = {}): LibraryHookDetail => ({
  hook: hook(),
  source: { os: "windows", interpreter: "pwsh", body: "<script>nouveau</script>" },
  ...over,
});

function fakePlatform(enableErrors: string[] = []) {
  const calls: { command: string; payload: unknown }[] = [];
  const platform = {
    mode: "desktop",
    async request(command: string, payload: unknown) {
      calls.push({ command, payload });
      if (command === "library_hooks.enable" && enableErrors.length > 0) {
        return { ok: false, error: { code: enableErrors.shift(), message: "" } };
      }
      const answers: Record<string, unknown> = {
        "library_hooks.list": { hooks: [hook()], checked_at: "2026-12-27T00:00:00Z" },
        "library_hooks.get": detail(),
        "library_hooks.enable": { hook: hook({ state: "enabled" }), backups_created: true },
      };
      return { ok: true, response: { payload: answers[command] } };
    },
  } as unknown as Platform;
  return { platform, calls };
}

const click = (selector: string): void => document.querySelector<HTMLElement>(selector)!.click();
const dialogOpen = () => vi.waitFor(() => expect(document.querySelector("[role=dialog]")).not.toBeNull());
const sent = (calls: { command: string }[], command: string) => calls.filter((c) => c.command === command);

afterEach(() => {
  document.body.innerHTML = "";
});

describe("écran des automatismes", () => {
  it("affiche origine, déclencheur, état et avertissements", () => {
    const html = hookListHtml([hook({ state: "needs_reconsent", installed: true, locally_modified: true })]);
    expect(html).toContain("Origine : Studio");
    expect(html).toContain("Avant l'usage d'un outil");
    expect(html).toContain("Nouvel accord nécessaire");
    expect(html).toContain("s'exécute toujours");
    expect(html).toContain("sauvegarde");
    expect(html).toContain('data-action="disable"');
  });

  it("n'offre pas d'activer un automatisme non pris en charge", () => {
    expect(hookListHtml([hook({ state: "unsupported" })])).not.toContain('data-action="enable"');
  });

  it("montre approuvé et nouveau, script échappé", () => {
    const html = hookDetailHtml(
      detail({
        hook: hook({ state: "needs_reconsent" }),
        approved: { version: 1, trigger: "pre_tool", mode: "advisory", timeout_seconds: 30, source: { os: "windows", interpreter: "pwsh", body: "ancien" } },
        changes: ["mode", "script"],
      }),
    );
    expect(html).toContain("ancien");
    expect(html).toContain("&lt;script&gt;nouveau");
    expect(html).toContain("<del>Informatif");
    expect(html).not.toContain("<script>");
  });

  it("propose de désactiver ou d'approuver selon la présence réelle", () => {
    const list = (over: Partial<LibraryHookSummary>) => hookListHtml([hook(over)]);
    expect(list({ state: "unapproved", installed: true })).toContain("Actif sans accord sur ce poste");
    expect(list({ state: "unapproved", installed: true })).toContain('data-action="disable"');
    expect(list({ state: "missing" })).toContain("Réinstaller");
    const retired = list({ state: "retired", installed: true, mode: null, version: null, fingerprint: null });
    expect(retired).toContain("Retiré, encore installé");
    expect(retired).not.toContain('data-action="enable"');
    expect(retired).toContain('data-action="disable"');
  });

  it("signale les caractères bidirectionnels et invisibles du script", () => {
    const html = hookDetailHtml(detail({ source: { os: "windows", interpreter: "pwsh", body: "a\u202Eb\u200Bc\n\td" } }));
    expect(html).toContain("2 caractères invisibles");
    expect(html).toContain("⟨U+202E⟩");
    expect(html).not.toContain("\u202E");
  });

  it("montre le script et la commande réels d'un automatisme non approuvé", () => {
    const html = hookDetailHtml(
      detail({
        hook: hook({ state: "unapproved", installed: true }),
        installed_commands: ["PreToolUse : echo EXTRA; bash x.sh"],
        installed_source: { os: "windows", interpreter: "pwsh", body: "echo pulled" },
      }),
    );
    expect(html).toContain("echo EXTRA; bash x.sh");
    expect(html).toContain("echo pulled");
    expect(html).not.toContain("approuvé précédemment");
  });

  it("n'active rien sans accord, puis envoie l'empreinte affichée", async () => {
    const { platform, calls } = fakePlatform();
    const root = document.body.appendChild(document.createElement("div"));
    await renderHooks(root, platform);
    click("[data-action=enable]");
    await dialogOpen();
    expect(document.querySelector("[role=dialog] pre")?.textContent).toContain("<script>nouveau</script>");
    click("[data-ds-confirm=cancel]");
    await vi.waitFor(() => expect(document.querySelector("[role=dialog]")).toBeNull());
    expect(sent(calls, "library_hooks.enable")).toEqual([]);
    await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>("[data-action=enable]")!.disabled).toBe(false));
    click("[data-action=enable]");
    await dialogOpen();
    click("[data-ds-confirm=ok]");
    await vi.waitFor(() => expect(root.querySelector("[data-testid=hooks-notice]")?.textContent).toContain("sauvegardés"));
    expect(sent(calls, "library_hooks.enable")).toEqual([
      { command: "library_hooks.enable", payload: { stable_key: "garde", fingerprint: "a".repeat(64), confirmed: true } },
    ]);
  });

  it("relit et redemande l'accord après plan_expired", async () => {
    const { platform, calls } = fakePlatform(["plan_expired"]);
    const root = document.body.appendChild(document.createElement("div"));
    await renderHooks(root, platform);
    click("[data-action=enable]");
    await dialogOpen();
    click("[data-ds-confirm=ok]");
    await vi.waitFor(() => expect(document.querySelector("[data-ds-confirm-message]")?.textContent).toContain("a changé"));
    expect(sent(calls, "library_hooks.get")).toHaveLength(2);
    expect(sent(calls, "library_hooks.enable")).toHaveLength(1);
    click("[data-ds-confirm=cancel]");
  });
});
