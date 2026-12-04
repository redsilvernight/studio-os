// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { clearToken, setToken } from "../auth";
import { resetIdentityCache, type AuthIdentity } from "../identityApi";
import { renderTransfers } from "./transfers";

const developer: AuthIdentity = { user_id: "dev", display_name: "Dev", email: "dev@example.test", role: "developer", machine_id: "machine" };

beforeEach(() => {
  resetIdentityCache();
  setToken("test-transfer-upload");
  document.body.innerHTML = '<div id="ds-toast-region"></div><main id="root"></main>';
});
afterEach(() => { clearToken(); resetIdentityCache(); vi.restoreAllMocks(); });

const ok = (data: unknown) => ({ response: new Response(null, { status: 200 }), data });
const refusal = (status: number, detail: Record<string, unknown>) => ({ response: new Response(null, { status }), error: { detail } });

async function send(consumption: unknown, creation: unknown) {
  const GET = vi.fn(async (path: string) => {
    if (path === "/api/v1/transfers/consumption") return consumption;
    return ok(path === "/api/v1/auth/me" ? developer : []);
  });
  const POST = vi.fn(async () => creation);
  const root = document.getElementById("root")!;
  await renderTransfers(root, { client: { GET, POST } as unknown as StudioClient, authed: true });
  const form = root.querySelector<HTMLFormElement>("form[data-upload]")!;
  Object.defineProperty(form.querySelector('input[type="file"]')!, "files", { value: [new File(["abc"], "a.txt")] });
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  return { form, POST };
}

describe("envoi par un developer", () => {
  it("sans aucun projet (403 conforme DEC-0103) : dit quoi demander, ne lance rien", async () => {
    const { form, POST } = await send(refusal(403, { error_code: "forbidden", resource: "project", action: "read" }), ok({}));
    await vi.waitFor(() => expect(form.querySelector("[data-upload-error]")?.textContent).toContain("aucun projet"));
    expect(form.querySelector("[data-upload-error]")?.textContent).toContain("administrateur");
    expect(POST).not.toHaveBeenCalled();
  });

  it("avec accès : la déclaration part et le refus de limite du plan reste affiché", async () => {
    const { form, POST } = await send(
      ok({ consumed_bytes: 1, quota_bytes: 100, remaining_bytes: 99 }),
      refusal(402, { error_code: "plan_limit_reached", limit: "storage_bytes", upgrade_url: "/billing" }),
    );
    await vi.waitFor(() => expect(form.querySelector("[data-upload-limit]")?.innerHTML).not.toBe(""));
    expect(POST).toHaveBeenCalledTimes(1);
  });
});
