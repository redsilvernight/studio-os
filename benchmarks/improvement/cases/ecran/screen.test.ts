// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { renderRuntimes, runtimesPageHtml } from "./views/configuration";

const runtime = {
  id: "00000000-0000-0000-0000-0000000000aa", display_name: "Claude Code", status: "active", version: 1,
  machine_id: null, target: { harness: "claude-code", provider_ref: "anthropic", model_ref: "claude-opus-5-6" },
  capabilities: {}, metadata: {}, created_at: "2026-12-15T10:00:00Z", updated_at: "2026-12-15T10:00:00Z",
};

function page(list: unknown[]): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = runtimesPageHtml(list as never);
  return root;
}

it("no filter on an empty list, filters on a filled one", () => {
  expect(page([]).querySelector(".settings-toolbar, #settings-runtimes-search")).toBeNull();
  expect(page([runtime]).querySelector("#settings-runtimes-search")).not.toBeNull();
});

it("main button before the refresh", () => {
  const buttons = [...page([]).querySelectorAll("button")];
  const add = buttons.findIndex((button) => button.id === "settings-runtimes-add");
  expect(buttons[add]?.textContent?.trim()).toBe("Ajouter un moteur");
  expect(buttons[add]?.classList.contains("ds-btn--primary")).toBe(true);
  expect(add).toBeLessThan(buttons.findIndex((button) => button.id === "settings-runtimes-reload"));
});

it("the button opens the form and moves the focus into it", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const client = { GET: async () => ({ data: [], response: { ok: true, status: 200 } }) };
  await renderRuntimes(root, { client, authed: true } as never);
  root.querySelector<HTMLButtonElement>("#settings-runtimes-add")!.click();
  const form = root.querySelector("[data-runtime-create]")!;
  expect(form.closest("details")?.open ?? true).toBe(true);
  expect((form.closest("details") ?? form).contains(document.activeElement)).toBe(true);
});
