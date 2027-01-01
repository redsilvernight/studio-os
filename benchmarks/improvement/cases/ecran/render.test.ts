// @vitest-environment happy-dom
import { mkdirSync, writeFileSync } from "node:fs";
import { it } from "vitest";
import { runtimesPageHtml } from "./views/configuration";

it("render", () => {
  const styles = Object.values(
    import.meta.glob("./**/*.css", { eager: true, query: "?raw", import: "default" }),
  ).join("\n");
  const runtime = {
    id: "00000000-0000-0000-0000-0000000000aa", display_name: "Claude Code", status: "active", version: 1,
    machine_id: null, target: { harness: "claude-code", provider_ref: "anthropic", model_ref: "claude-opus-5-6" },
    capabilities: {}, metadata: {}, created_at: "2026-12-15T10:00:00Z", updated_at: "2026-12-15T10:00:00Z",
  };
  mkdirSync("render", { recursive: true });
  for (const [name, list] of Object.entries({ vide: [], rempli: [runtime] })) {
    const body = runtimesPageHtml(list as never);
    writeFileSync(`render/${name}.html`, `<!doctype html><meta charset="utf-8"><style>${styles}</style><body><main>${body}</main></body>`);
  }
});
