// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { buildRequest } from "../platform/contracts";
import type { BridgeAnswer } from "../platform/contracts";
import type { HarnessState } from "../platform/generated/local-contracts.generated";
import { webPlatform } from "../platform/web";
import { fakeDesktop } from "../testSupport/fakeDesktop";
import {
  VERIFY_MESSAGES,
  applyHarness,
  detectHarnesses,
  harnessErrorMessage,
  latestRollbackId,
  mergeSetupHarnesses,
  previewHarness,
  rollbackHarness,
  verifyHarness,
} from "../harnessApi";
import { launchSettingsErrorMessage } from "../launchSettingsApi";
import { integrationsHtml, launchSettingsHtml, renderIntegrations } from "./integrations";

const WS = "11111111-2222-4333-8444-555555555555";
const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const ok = (payload: unknown): BridgeAnswer => ({ ok: true, response: { payload } }) as unknown as BridgeAnswer;
const refused = (code: string, reason?: string): BridgeAnswer =>
  ({ ok: false, error: { code, component: "harness", message: "x", retryable: false, correlation_id: null, details: reason ? { reason } : {} } }) as unknown as BridgeAnswer;

const status = (adapter_id: string, state: HarnessState, extra: Record<string, unknown> = {}) => ({
  adapter_id,
  harness_id: adapter_id,
  display_name: adapter_id === "claude-code" ? "Claude Code" : "OpenCode",
  state,
  detected_version: state === "not_detected" ? null : "2.1.272",
  managed_files: state === "configured" ? [adapter_id === "claude-code" ? ".mcp.json" : "opencode.json"] : [],
  capabilities: [],
  ...extra,
});
const plan = (adapter_id: string, changes: unknown[] = [{ change_id: "c1", kind: "create", target: ".mcp.json", summary: "Ajoute le serveur studio-os" }]) => ({
  plan_id: "plan-1",
  plan_hash: "a".repeat(64),
  workspace_id: WS,
  adapter_id,
  created_at: "2026-09-22T10:00:00Z",
  expires_at: "2026-09-22T10:10:00Z",
  changes,
  requires_confirmation: true,
});

interface Rig {
  workspaceItems?: unknown[];
  calls: { command: string; payload: Record<string, unknown> }[];
  states: Record<string, HarnessState>;
  onApply: () => BridgeAnswer;
  onRollback: () => BridgeAnswer;
  onPreview?: () => BridgeAnswer;
  onVerify?: () => BridgeAnswer;
}

function rig(): { platform: ReturnType<typeof fakeDesktop>; state: Rig } {
  const state: Rig = {
    calls: [],
    states: { "claude-code": "detected", opencode: "not_detected" },
    onApply: () => {
      state.states["claude-code"] = "configured";
      return ok({ plan_id: "plan-1", state: "configured", applied: ["c1"], rollback_id: "rb-" + "a".repeat(32) });
    },
    onRollback: () => {
      state.states["claude-code"] = "detected";
      return ok({ rollback_id: "rb-" + "a".repeat(32), state: "detected", restored: [".mcp.json"] });
    },
  };
  const platform = fakeDesktop({
    request: (async (command: string, payload: Record<string, unknown> = {}) => {
      if (!["skills.check", "launch.get_settings", "workspace.list", "workspace.get_config", "identity.get_view"].includes(command)) state.calls.push({ command, payload });
      if (command === "workspace.list") return ok({ items: state.workspaceItems ?? [workspace()] });
      if (command === "workspace.get_config") return ok(workspace().config);
      if (command === "identity.get_view") return ok({ machine: { machine_name: "PC Bureau" } });
      if (command === "harness.detect") {
        return ok({ harnesses: Object.entries(state.states).map(([id, s]) => status(id, s)) });
      }
      if (command === "harness.preview") return state.onPreview ? state.onPreview() : ok(plan(String(payload["adapter_id"])));
      if (command === "harness.apply") return state.onApply();
      if (command === "harness.rollback") return state.onRollback();
      if (command === "harness.verify" && state.onVerify) return state.onVerify();
      return refused("not_supported");
    }) as never,
  });
  return { platform, state };
}

function workspace(id = WS, project = "mon-jeu", folder = "Mon jeu") {
  return { workspace_id: id, health: "valid", action: "none", config: { workspace_id: id, project_id: "project-1", project_slug: project, roots: { workspace_root: `C:/Projects/${folder}` } } };
}

async function mount(platform: ReturnType<typeof fakeDesktop>, workspaceId: string | null = WS) {
  const root = document.createElement("main");
  document.body.append(root);
  await renderIntegrations(root, workspaceId ?? undefined, platform);
  return root;
}
const click = async (root: HTMLElement, selector: string): Promise<void> => {
  root.querySelector<HTMLElement>(selector)?.click();
  await flush();
};
const card = (root: HTMLElement, id: string): HTMLElement => root.querySelector<HTMLElement>(`[data-harness="${id}"]`) as HTMLElement;

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("harnessApi", () => {
  it("builds payloads the bundled P1 schemas accept", () => {
    buildRequest("harness.detect", { workspace_id: WS });
    buildRequest("harness.preview", { workspace_id: WS, adapter_id: "claude-code" });
    buildRequest("harness.preview", { workspace_id: WS, adapter_id: "claude-code", renew: true });
    buildRequest("harness.apply", { plan_id: "plan-1", plan_hash: "a".repeat(64), confirmed: true });
    buildRequest("harness.rollback", { rollback_id: latestRollbackId(WS, "claude-code"), confirmed: true });
    buildRequest("harness.verify", { workspace_id: WS, adapter_id: "claude-code" });
  });

  it("verifies with the documented command and payload", async () => {
    const { platform, state } = rig();
    state.onVerify = () => ok({ adapter_id: "claude-code", state: "verified", mcp_url: "https://studio.example/mcp", error: null, details: {} });
    const outcome = await verifyHarness(platform, WS, "claude-code");
    expect(outcome.ok).toBe(true);
    expect(state.calls).toEqual([{ command: "harness.verify", payload: { workspace_id: WS, adapter_id: "claude-code" } }]);
  });

  it("sends the documented commands and nothing else", async () => {
    const { platform, state } = rig();
    await detectHarnesses(platform, WS);
    await previewHarness(platform, WS, "opencode");
    await applyHarness(platform, plan("opencode") as never);
    await rollbackHarness(platform, "rb-" + "b".repeat(32));
    expect(state.calls.map((c) => c.command)).toEqual(["harness.detect", "harness.preview", "harness.apply", "harness.rollback"]);
    expect(state.calls[2]?.payload).toEqual({ plan_id: "plan-1", plan_hash: "a".repeat(64), confirmed: true });
  });

  it("negotiates the local protocol again when the daemon forgot its grants, then retries once", async () => {
    let granted = false;
    const calls: string[] = [];
    const platform = fakeDesktop({
      request: (async (command: string) => {
        calls.push(command);
        if (command === "runtime.handshake") {
          granted = true;
          return ok({ outcome: "compatible", daemon: {}, granted_capabilities: ["harness.read"] });
        }
        return granted ? ok({ harnesses: [] }) : refused("capability_missing");
      }) as never,
    });
    const outcome = await detectHarnesses(platform, WS);
    expect(outcome.ok).toBe(true);
    expect(calls).toEqual(["harness.detect", "runtime.handshake", "harness.detect"]);
  });

  it("does not loop when the capability stays missing", async () => {
    const calls: string[] = [];
    const platform = fakeDesktop({
      request: (async (command: string) => {
        calls.push(command);
        return refused("capability_missing");
      }) as never,
    });
    const outcome = await detectHarnesses(platform, WS);
    expect(outcome.ok).toBe(false);
    expect(calls).toEqual(["harness.detect", "runtime.handshake", "harness.detect"]);
  });

  it("turns harness integrations on for the folder, then previews again once", async () => {
    let harnessOn = false;
    const calls: { command: string; payload: Record<string, unknown> }[] = [];
    const roots = { workspace_root: "C:/jeu", repo_roots: [] };
    const stored = { workspace_id: WS, roots, features: { knowledge: true, harness: false }, updated_at: "2026-09-22T10:00:00Z" };
    const platform = fakeDesktop({
      request: (async (command: string, payload: Record<string, unknown> = {}) => {
        calls.push({ command, payload });
        if (command === "harness.preview") return harnessOn ? ok(plan("claude-code")) : refused("feature_disabled", "feature_disabled");
        if (command === "workspace.get_config") return ok(stored);
        if (command === "workspace.save_config") {
          harnessOn = true;
          return ok(payload["config"]);
        }
        return refused("not_supported");
      }) as never,
    });
    const outcome = await previewHarness(platform, WS, "claude-code");
    expect(outcome.ok).toBe(true);
    expect(calls.map((c) => c.command)).toEqual(["harness.preview", "workspace.get_config", "workspace.save_config", "harness.preview"]);
    const save = calls[2]?.payload as { config: { features: Record<string, unknown> }; current_roots: unknown; expected_updated_at: string };
    expect(save.config.features).toEqual({ knowledge: true, harness: true });
    expect(save.current_roots).toEqual(roots);
    expect(save.expected_updated_at).toBe("2026-09-22T10:00:00Z");
    expect(calls.map((c) => c.command)).not.toContain("harness.apply");
  });

  it("does not loop when the feature stays disabled", async () => {
    const calls: string[] = [];
    const platform = fakeDesktop({
      request: (async (command: string, payload: Record<string, unknown> = {}) => {
        calls.push(command);
        if (command === "workspace.get_config") return ok({ workspace_id: WS, roots: {}, features: {} });
        if (command === "workspace.save_config") return ok(payload["config"]);
        return refused("feature_disabled", "feature_disabled");
      }) as never,
    });
    const outcome = await previewHarness(platform, WS, "claude-code");
    expect(outcome.ok).toBe(false);
    expect(calls).toEqual(["harness.preview", "workspace.get_config", "workspace.save_config", "harness.preview"]);
  });

  it("reports a refused config save without previewing again", async () => {
    const calls: string[] = [];
    const platform = fakeDesktop({
      request: (async (command: string) => {
        calls.push(command);
        if (command === "workspace.get_config") return ok({ workspace_id: WS, roots: {}, features: {} });
        if (command === "workspace.save_config") return refused("invalid_request");
        return refused("feature_disabled", "feature_disabled");
      }) as never,
    });
    const outcome = await previewHarness(platform, WS, "claude-code");
    expect(outcome.ok).toBe(false);
    expect(calls).toEqual(["harness.preview", "workspace.get_config", "workspace.save_config"]);
  });

  it("words refusals in French without echoing raw daemon text", () => {
    expect(harnessErrorMessage({ code: "invalid_request", message: "C:\\Users\\x secret", details: { reason: "rollback_conflict" } } as never)).toContain("modifié");
    expect(harnessErrorMessage({ code: "internal_error", message: "boom C:\\Users\\x", details: {} } as never)).not.toContain("C:");
    expect(harnessErrorMessage(null).length).toBeGreaterThan(5);
    expect(harnessErrorMessage({ code: "internal_error", message: "x", details: { reason: "restore_failed" } } as never)).toContain("Restaurer");
  });
});

describe("Settings › Intégrations IA (web)", () => {
  it("states this is a Desktop feature and calls nothing", async () => {
    const root = document.createElement("main");
    await renderIntegrations(root, WS, webPlatform);
    expect(root.textContent).toContain("La connexion des outils IA se fait depuis l'application");
    expect(root.querySelector("[data-harness]")).toBeNull();
    expect(root.querySelector("form, [data-action], [role=alert]")).toBeNull();
    // Issue utile : le lien de téléchargement au lieu d'un écran vide.
    const link = root.querySelector<HTMLAnchorElement>("a[href='https://github.com/redsilvernight/studio-os/releases/tag/desktop-prod']");
    expect(link?.textContent).toBe("Télécharger l'application");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(root.textContent).toContain("Déjà installée ? Ouvrez-la");
    expect(root.textContent).not.toMatch(/bridge|pont|Tauri|introuvable|erreur/i);
  });
});

describe("Settings › Intégrations IA (Desktop)", () => {
  it("selects a real registered folder and explains the project, PC and detected tools", async () => {
    const { platform, state } = rig();
    globalThis.localStorage.setItem(
      "studio-os.onboarding.v1",
      JSON.stringify({ schema: 1, status: "in_progress", current: "assistant", workspaceId: WS, folderName: "Mon jeu" }),
    );
    try {
      const root = await mount(platform, null);
      expect(state.calls.map((call) => call.command)).toEqual(["harness.detect"]);
      expect(root.querySelector("#workspace-id-input")).toBeNull();
      expect(root.querySelector("[data-testid=workspace-form]")).toBeNull();
      expect(root.textContent).toContain("Mon jeu");
      expect(root.textContent).toContain("mon-jeu");
      expect(root.textContent).toContain("PC Bureau");
      expect(root.textContent).toContain("Claude Code");
      expect(root.querySelector<HTMLAnchorElement>("[data-testid=workspace-continue]")?.getAttribute("href")).toBe(
        `#/reglages/connexions-ia/${WS}`,
      );
    } finally {
      globalThis.localStorage.removeItem("studio-os.onboarding.v1");
    }
  });

  it("points to the setup assistant when no folder is remembered", async () => {
    const { platform, state } = rig();
    state.workspaceItems = [];
    globalThis.localStorage.removeItem("studio-os.onboarding.v1");
    const root = await mount(platform, null);
    expect(state.calls).toEqual([]);
    expect(root.querySelector("#workspace-id-input")).toBeNull();
    expect(root.textContent).toContain("Lancer l'assistant");
  });

  it("lets the user choose another real project and folder before continuing", async () => {
    const { platform, state } = rig();
    const other = "22222222-2222-4333-8444-555555555555";
    state.workspaceItems = [workspace(), workspace(other, "autre-projet", "Second dossier")];
    const root = await mount(platform, null);
    const select = root.querySelector<HTMLSelectElement>("[data-integration-workspace]")!;
    select.value = other;
    select.dispatchEvent(new Event("change"));
    await flush();
    expect(root.querySelector<HTMLAnchorElement>('[data-testid="workspace-continue"]')!.getAttribute("href")).toBe(`#/reglages/connexions-ia/${other}`);
    expect(state.calls.filter((call) => call.command === "harness.detect").map((call) => call.payload["workspace_id"])).toEqual([WS, other]);
  });

  it("does not continue to a missing folder from remembered state", async () => {
    const { platform, state } = rig();
    state.workspaceItems = [{ ...workspace(), health: "inaccessible", action: "grant_access" }];
    const root = await mount(platform, null);
    expect(root.querySelector('[data-testid="workspace-continue"]')).toBeNull();
    expect(root.querySelector('a[href="#/reglages/dossiers"]')).not.toBeNull();
    expect(state.calls).toEqual([]);
  });

  it("shows state, version and MCP state per harness, with the right actions", async () => {
    const { platform, state } = rig();
    state.states = { "claude-code": "configured", opencode: "detected" };
    const root = await mount(platform);
    const claude = card(root, "claude-code");
    expect(claude.textContent).toContain("Connecté");
    expect(claude.textContent).toContain("2.1.272");
    expect(claude.textContent).toContain(".mcp.json");
    expect(claude.querySelector("[data-action=preview]")?.textContent).toBe("Reconnecter");
    expect(claude.querySelector("[data-action=restore]")).not.toBeNull();
    const opencode = card(root, "opencode");
    expect(opencode.querySelector("[data-action=preview]")?.textContent).toBe("Connecter");
    expect(opencode.querySelector("[data-action=restore]")).toBeNull();
  });

  it("offers no action for a harness that is absent or unsupported", async () => {
    const { platform, state } = rig();
    state.states = { "claude-code": "incompatible", opencode: "not_detected" };
    const root = await mount(platform);
    expect(root.querySelector(".integrations-list [data-action]")).toBeNull();
    expect(card(root, "claude-code").textContent).toContain("Version non prise en charge");
    expect(card(root, "opencode").textContent).toContain("Non installé");
  });

  it("previews before anything is applied, and applies only after confirmation", async () => {
    const { platform, state } = rig();
    const root = await mount(platform);
    await click(root, "[data-harness=claude-code] [data-action=preview]");
    expect(root.querySelector("[data-testid=plan]")?.textContent).toContain("Création");
    expect(root.querySelector("[data-testid=plan]")?.textContent).not.toContain("Ajoute le serveur");
    expect(root.querySelector("[data-testid=plan]")?.textContent).toContain(".mcp.json");
    expect(state.calls.map((c) => c.command)).not.toContain("harness.apply");
    expect(root.querySelector("[data-testid=notice]")).toBeNull();
    await click(root, "[data-action=apply-plan]");
    expect(state.calls.map((c) => c.command)).toEqual(["harness.detect", "harness.preview", "harness.detect", "harness.apply", "harness.detect"]);
    expect(root.querySelector("[data-testid=notice]")?.textContent).toContain("Configuration appliquée");
    expect(card(root, "claude-code").dataset["state"]).toBe("configured");
  });

  it("cancelling a preview applies nothing", async () => {
    const { platform, state } = rig();
    const root = await mount(platform);
    await click(root, "[data-action=preview]");
    await click(root, "[data-action=cancel-plan]");
    expect(root.querySelector("[data-testid=plan]")).toBeNull();
    expect(state.calls.map((c) => c.command)).not.toContain("harness.apply");
  });

  it("reports an already up-to-date harness without offering to apply", async () => {
    const { platform, state } = rig();
    state.onPreview = () => ok(plan("claude-code", []));
    const root = await mount(platform);
    await click(root, "[data-action=preview]");
    expect(root.querySelector("[data-testid=plan]")?.textContent).toContain("Déjà à jour");
    expect(root.querySelector("[data-action=apply-plan]")).toBeNull();
  });

  it("never shows a change as applied when the apply is refused", async () => {
    const { platform, state } = rig();
    state.onApply = () => refused("invalid_request", "changed_since_preview");
    const root = await mount(platform);
    await click(root, "[data-action=preview]");
    await click(root, "[data-action=apply-plan]");
    expect(root.querySelector("[data-testid=notice]")).toBeNull();
    expect(root.querySelector("[data-testid=error]")?.textContent).toContain("changé depuis l'aperçu");
    expect(card(root, "claude-code").dataset["state"]).toBe("detected");
  });

  it("never shows a change as applied when the daemon answers with an error result", async () => {
    const { platform, state } = rig();
    state.onApply = () => ok({ plan_id: "plan-1", state: "error", applied: [], error: { code: "internal_error", message: "x", details: { reason: "verify_failed" } } });
    const root = await mount(platform);
    await click(root, "[data-action=preview]");
    await click(root, "[data-action=apply-plan]");
    expect(root.querySelector("[data-testid=notice]")).toBeNull();
    expect(root.querySelector("[data-testid=error]")?.textContent).toContain("rétabli");
  });

  it("restores through the newest-backup alias, after a confirmation", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    const root = await mount(platform);
    await click(root, "[data-action=restore]");
    expect(root.querySelector("[data-testid=restore-confirm]")).not.toBeNull();
    expect(state.calls.map((c) => c.command)).not.toContain("harness.rollback");
    await click(root, "[data-action=confirm-restore]");
    const rollback = state.calls.find((c) => c.command === "harness.rollback");
    expect(rollback?.payload).toEqual({ rollback_id: `latest:${WS}:claude-code`, confirmed: true });
    expect(root.querySelector("[data-testid=notice]")?.textContent).toContain("restaurée");
    expect(card(root, "claude-code").dataset["state"]).toBe("detected");
  });

  it("surfaces a rollback conflict and claims no restoration", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    state.onRollback = () => refused("invalid_request", "rollback_conflict");
    const root = await mount(platform);
    await click(root, "[data-action=restore]");
    await click(root, "[data-action=confirm-restore]");
    expect(root.querySelector("[data-testid=notice]")).toBeNull();
    expect(root.querySelector("[data-testid=error]")?.textContent).toContain("restauration est refusée");
    expect(card(root, "claude-code").dataset["state"]).toBe("configured");
  });

  it("renews the credential through a preview that asks for it, and nothing is written before apply", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    const root = await mount(platform);
    expect(card(root, "opencode").querySelector("[data-action=renew]")).toBeNull();
    await click(root, "[data-action=renew]");
    const preview = state.calls.find((c) => c.command === "harness.preview");
    expect(preview?.payload).toEqual({ workspace_id: WS, adapter_id: "claude-code", renew: true });
    expect(root.querySelector("[data-testid=plan]")).not.toBeNull();
    expect(state.calls.map((c) => c.command)).not.toContain("harness.apply");
  });

  it("previews without asking for a renewal by default", async () => {
    const { platform, state } = rig();
    await previewHarness(platform, WS, "claude-code");
    expect(state.calls[0]?.payload).toEqual({ workspace_id: WS, adapter_id: "claude-code" });
  });

  it("shows a user-scope change under the home directory, with no credential", async () => {
    const { platform, state } = rig();
    state.onPreview = () =>
      ok(plan("claude-code", [
        { change_id: "c1", kind: "modify", target: ".claude.json", scope: "user", summary: "Ajoute studio-os" },
        { change_id: "c2", kind: "modify", target: ".mcp.json", scope: "workspace", summary: "Retire l'ancienne entrée" },
      ]));
    const root = await mount(platform);
    await click(root, "[data-action=preview]");
    const rows = [...root.querySelectorAll<HTMLElement>("[data-testid=plan] li")];
    expect(rows.map((row) => row.querySelector("code")?.textContent)).toEqual(["~/.claude.json", ".mcp.json"]);
    expect(rows[0]?.textContent).toContain("identifiant Studi'OS");
    expect(root.textContent).not.toContain("Bearer");
  });

  it("warns that a restore revokes the tool credential", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    const root = await mount(platform);
    await click(root, "[data-action=restore]");
    expect(root.querySelector("[data-testid=restore-confirm]")?.textContent).toContain("révoqué");
  });

  it("offers a connection check only on a configured harness", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    const root = await mount(platform);
    expect(card(root, "claude-code").querySelector("[data-action=verify]")).not.toBeNull();
    expect(card(root, "opencode").querySelector("[data-action=verify]")).toBeNull();
  });

  it("reports a missing machine token as an actionable warning, never as a success", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    state.onVerify = () =>
      ok({ adapter_id: "claude-code", state: "token_missing", mcp_url: "https://studio.example/mcp", error: null, details: { reason: "token_missing" } });
    const root = await mount(platform);
    await click(root, "[data-action=verify]");
    const verify = card(root, "claude-code").querySelector<HTMLElement>("[data-testid=verify]");
    expect(verify?.dataset["verify"]).toBe("token_missing");
    expect(verify?.textContent).toContain("Jeton manquant");
    expect(verify?.textContent).toContain(VERIFY_MESSAGES.token_missing);
    expect(verify?.textContent).toContain("Reconfigurez");
    expect(verify?.textContent).not.toContain("Connexion vérifiée");
    expect(verify?.querySelector(".ds-badge--warning")).not.toBeNull();
    expect(verify?.querySelector(".ds-badge--success")).toBeNull();
  });

  it("confirms a verified connection", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    state.onVerify = () => ok({ adapter_id: "claude-code", state: "verified", mcp_url: "https://studio.example/mcp", error: null, details: {} });
    const root = await mount(platform);
    await click(root, "[data-action=verify]");
    expect(card(root, "claude-code").querySelector<HTMLElement>("[data-testid=verify]")?.textContent).toContain("Connexion vérifiée");
  });

  it("words a failed verification in French without the daemon's text", async () => {
    const { platform, state } = rig();
    state.states["claude-code"] = "configured";
    state.onVerify = () =>
      ok({
        adapter_id: "claude-code",
        state: "failed",
        mcp_url: "https://studio.example/mcp",
        error: { code: "internal_error", component: "harness", message: "MCP verification failed: unauthenticated SECRET", retryable: true, correlation_id: null, details: {} },
        details: { reason: "mcp_call_failed" },
      });
    const root = await mount(platform);
    await click(root, "[data-action=verify]");
    const text = card(root, "claude-code").querySelector("[data-testid=verify]")?.textContent ?? "";
    expect(text).toContain(VERIFY_MESSAGES.failed);
    expect(text).not.toContain("SECRET");
  });

  it("shows a clean error when the local assistant is unavailable", async () => {
    const platform = fakeDesktop({ request: (async () => refused("daemon_unavailable")) as never });
    const root = await mount(platform);
    expect(root.querySelector("[data-testid=error]")?.textContent).toContain("assistant local");
    expect(root.querySelector("[data-harness]")).toBeNull();
  });

  it("asks for no provider credential and names none", async () => {
    const html = integrationsHtml([status("claude-code", "detected") as never]);
    expect(html).not.toMatch(/<input/i);
    expect(html).not.toMatch(/ANTHROPIC|OPENAI|api_key|apikey/i);
  });

  it("escapes hostile text coming from the daemon", () => {
    const html = integrationsHtml([status("claude-code", "detected", { display_name: "<img src=x onerror=alert(1)>" }) as never]);
    expect(html).not.toContain("<img src=x");
  });
});

describe("skills.check section", () => {
  const skillsResult = {
    checked_at: "2026-09-30T10:00:00Z",
    current: 1,
    missing: 1,
    outdated: 0,
    locally_modified: 0,
    in_sync: false,
    skills: [
      {
        stable_key: "studio-git-flow",
        version: 5,
        targets: [
          { harness: "agents", state: "current" },
          { harness: "assistant", state: "missing" },
        ],
      },
    ],
  };

  it("shows the read-only skills state next to the harnesses", async () => {
    const { platform } = rig();
    const base = platform.request;
    (platform as { request: unknown }).request = async (command: string, payload: Record<string, unknown> = {}) =>
      command === "skills.check" ? ok(skillsResult) : (base as (c: string, p: Record<string, unknown>) => Promise<BridgeAnswer>)(command, payload);
    const root = await mount(platform);
    const section = root.querySelector('[data-testid="skills"]');
    expect(section?.getAttribute("data-in-sync")).toBe("false");
    expect(section?.textContent).toContain("studio-git-flow");
    expect(section?.textContent).toContain("Absent");
    expect(root.querySelector("[data-harness]")).not.toBeNull();
    expect(root.textContent).not.toMatch(/[A-Za-z]:[\/]|SKILL\.md/);
  });

  it("keeps the harness list when the skills check is unavailable", async () => {
    const { platform } = rig();
    const root = await mount(platform);
    expect(root.querySelector('[data-testid="skills"]')).toBeNull();
    expect(root.querySelector("[data-harness]")).not.toBeNull();
  });
});

describe("launch settings section", () => {
  const view = { opt_in: false, max_concurrent: 2, allowed_harnesses: [] as string[], detected_harnesses: ["harness-a", "harness-b"] };

  function withLaunch(onSave?: (payload: Record<string, unknown>) => BridgeAnswer, options: { workspaceListError?: boolean; detectError?: boolean } = {}) {
    const { platform, state } = rig();
    const base = platform.request;
    const saved: Record<string, unknown>[] = [];
    (platform as { request: unknown }).request = async (command: string, payload: Record<string, unknown> = {}) => {
      if (command === "workspace.list" && options.workspaceListError) return refused("internal_error");
      if (command === "harness.detect" && options.detectError) return refused("internal_error");
      if (command === "launch.get_settings") return ok(view);
      if (command === "launch.save_settings") {
        saved.push(payload);
        return onSave ? onSave(payload) : ok({ ...view, opt_in: payload["opt_in"], max_concurrent: payload["max_concurrent"], allowed_harnesses: payload["allowed_harnesses"] });
      }
      return (base as (c: string, p: Record<string, unknown>) => Promise<BridgeAnswer>)(command, payload);
    };
    return { platform, state, saved };
  }
  const setField = (root: HTMLElement, name: string, value: string | boolean): void => {
    const input = root.querySelector<HTMLInputElement>(`[data-launch-field="${name}"]`) as HTMLInputElement;
    if (typeof value === "boolean") input.checked = value;
    else input.value = value;
  };

  it("builds payloads the bundled schemas accept", () => {
    buildRequest("launch.get_settings", {});
    buildRequest("launch.save_settings", { opt_in: true, max_concurrent: 3, allowed_harnesses: ["harness-a"], confirmed: true });
  });

  it("starts closed and offers only detected harnesses", async () => {
    const { platform } = withLaunch();
    const root = await mount(platform);
    const section = root.querySelector('[data-testid="launch-settings"]');
    expect(section?.getAttribute("data-opt-in")).toBe("false");
    expect(root.querySelectorAll("[data-launch-harness]").length).toBe(2);
    expect(root.querySelector<HTMLInputElement>("[data-launch-harness]")?.checked).toBe(false);
    expect(root.querySelectorAll('[data-testid="launch-settings"]')).toHaveLength(1);
  });

  it.each([false, true])("confirms and saves machine settings without a workspace (list error: %s)", async (workspaceListError) => {
    const { platform, state, saved } = withLaunch(undefined, { workspaceListError });
    state.workspaceItems = [];
    const root = await mount(platform, null);
    expect(root.querySelectorAll('[data-testid="launch-settings"]')).toHaveLength(1);
    setField(root, "opt_in", true);
    setField(root, "max_concurrent", "3");
    (root.querySelector('[data-launch-harness="harness-a"]') as HTMLInputElement).checked = true;
    await click(root, "[data-action=save-launch]");
    expect(saved).toHaveLength(0);
    expect(root.querySelector('[data-testid="launch-confirm"]')).not.toBeNull();
    await click(root, "[data-action=confirm-launch]");
    expect(saved).toEqual([{ opt_in: true, max_concurrent: 3, allowed_harnesses: ["harness-a"], confirmed: true }]);
    expect(root.querySelector('[data-testid="launch-notice"]')).not.toBeNull();
    expect(root.querySelectorAll('[data-testid="launch-settings"]')).toHaveLength(1);
  });

  it.each([null, WS])("keeps machine settings when harness detection fails (workspace: %s)", async (workspaceId) => {
    const { platform, saved } = withLaunch(undefined, { detectError: true });
    const root = await mount(platform, workspaceId);
    expect(root.querySelectorAll('[data-testid="launch-settings"]')).toHaveLength(1);
    setField(root, "opt_in", true);
    await click(root, "[data-action=save-launch]");
    expect(saved).toHaveLength(0);
    await click(root, "[data-action=confirm-launch]");
    expect(saved).toEqual([{ opt_in: true, max_concurrent: 2, allowed_harnesses: [], confirmed: true }]);
  });

  it("saves nothing before the explicit confirmation, then sends confirmed=true", async () => {
    const { platform, saved } = withLaunch();
    const root = await mount(platform);
    setField(root, "opt_in", true);
    setField(root, "max_concurrent", "4");
    (root.querySelector('[data-launch-harness="harness-b"]') as HTMLInputElement).checked = true;
    await click(root, "[data-action=save-launch]");
    expect(saved).toHaveLength(0);
    expect(root.querySelector('[data-testid="launch-confirm"]')).not.toBeNull();
    await click(root, "[data-action=confirm-launch]");
    expect(saved).toEqual([{ opt_in: true, max_concurrent: 4, allowed_harnesses: ["harness-b"], confirmed: true }]);
    expect(root.querySelector('[data-testid="launch-notice"]')).not.toBeNull();
  });

  it("cancelling the confirmation saves nothing", async () => {
    const { platform, saved } = withLaunch();
    const root = await mount(platform);
    setField(root, "opt_in", true);
    await click(root, "[data-action=save-launch]");
    await click(root, "[data-action=cancel-launch]");
    expect(saved).toHaveLength(0);
    expect(root.querySelector('[data-testid="launch-confirm"]')).toBeNull();
  });

  it("clamps the concurrency to 1-8", async () => {
    const { platform, saved } = withLaunch();
    const root = await mount(platform);
    setField(root, "max_concurrent", "99");
    await click(root, "[data-action=save-launch]");
    await click(root, "[data-action=confirm-launch]");
    expect(saved[0]?.["max_concurrent"]).toBe(8);
  });

  it("shows a fixed French message for invalid_request and internal_error, keeping the draft", async () => {
    for (const code of ["invalid_request", "internal_error"]) {
      document.body.innerHTML = "";
      const { platform } = withLaunch(() => refused(code));
      const root = await mount(platform);
      setField(root, "opt_in", true);
      await click(root, "[data-action=save-launch]");
      await click(root, "[data-action=confirm-launch]");
      const error = root.querySelector('[data-testid="launch-error"]')?.textContent ?? "";
      expect(error).toBe(launchSettingsErrorMessage({ code } as never));
      expect(error).not.toBe("");
      expect(root.querySelector('[data-testid="launch-confirm"]')).not.toBeNull();
    }
  });

  it("hides the section when the settings are unavailable", async () => {
    const { platform } = rig();
    const root = await mount(platform);
    expect(root.querySelector('[data-testid="launch-settings"]')).toBeNull();
  });

  it("escapes harness ids", () => {
    const html = launchSettingsHtml({ opt_in: true, max_concurrent: 1, detected_harnesses: ["<img src=x onerror=alert(1)>"] });
    expect(html).not.toContain("<img src=x");
  });
});

describe("setup/harness coherence (Codex)", () => {
  it("adds a harness the setup preview detected but harness.detect omits", () => {
    const merged = mergeSetupHarnesses([status("claude-code", "detected") as never], [{ harness: "codex", detected: true }]);
    const codex = merged.find((h) => h.adapter_id === "codex");
    expect(codex?.state).toBe("detected");
    expect(codex?.display_name).toBe("Codex");
  });

  it("upgrades a not_detected entry the setup preview reports as detected", () => {
    const merged = mergeSetupHarnesses([status("codex", "not_detected") as never], [{ harness: "codex", detected: true }]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.state).toBe("detected");
  });

  it("never downgrades a configured/incompatible state and ignores undetected setup rows", () => {
    const merged = mergeSetupHarnesses(
      [status("codex", "configured") as never, status("claude-code", "incompatible") as never],
      [
        { harness: "codex", detected: true },
        { harness: "opencode", detected: false },
      ],
    );
    expect(merged.find((h) => h.adapter_id === "codex")?.state).toBe("configured");
    expect(merged.find((h) => h.adapter_id === "claude-code")?.state).toBe("incompatible");
    expect(merged.some((h) => h.adapter_id === "opencode")).toBe(false);
  });

  it("shows the same Codex state in the MCP step and in the cards", () => {
    const plan = {
      plan_id: "setup-1",
      plan_hash: "b".repeat(64),
      created_at: "2026-10-04T10:00:00Z",
      expires_at: "2026-10-04T10:10:00Z",
      requires_confirmation: true,
      harnesses: [{ harness: "codex", detected: true }],
      hooks: [],
      skills: { state: "checked", current: 1, missing: 0, outdated: 0, locally_modified: 0 },
      adapters: { state: "checked", workspaces: 0, checked: 0, drifted: 0 },
    };
    const html = integrationsHtml([status("claude-code", "detected") as never], { setup: { plan } as never });
    expect(html).toContain('data-harness="codex"');
    expect(html).toContain("Codex");
    expect(html).toContain("Pas encore connecté");
    expect(html).not.toContain("Non installé");
    const codexCard = html.split('data-harness="codex"')[1] ?? "";
    expect(codexCard).toContain("Connecter");
  });
});
