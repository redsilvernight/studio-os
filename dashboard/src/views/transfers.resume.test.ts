// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { clearToken, setToken } from "../auth";
import { resetIdentityCache, type AuthIdentity } from "../identityApi";

const api = vi.hoisted(() => ({ findResumableUpload: vi.fn(), uploadTransfer: vi.fn() }));
vi.mock("../transfersApi", async (importOriginal) => ({ ...(await importOriginal<object>()), ...api }));

import { renderTransfers } from "./transfers";

const developer: AuthIdentity = { user_id: "dev", display_name: "Dev", email: "dev@example.test", role: "developer", machine_id: "machine" };
const ok = (data: unknown) => ({ response: new Response(null, { status: 200 }), data });

beforeEach(() => {
  resetIdentityCache();
  setToken("test-transfer-resume");
  document.body.innerHTML = '<div id="ds-toast-region"></div><main id="root"></main>';
});
afterEach(() => { clearToken(); resetIdentityCache(); vi.clearAllMocks(); });

describe("reprise après rechargement", () => {
  async function submit(declared: Record<string, unknown>) {
    api.findResumableUpload.mockResolvedValue({ transfer: declared, resume: { uploadId: "u-1" } });
    api.uploadTransfer.mockResolvedValue(declared);
    const GET = vi.fn(async (path: string) => ok(path === "/api/v1/auth/me" ? developer : []));
    const POST = vi.fn(async () => ok({ ...declared, id: "t-new" }));
    const root = document.getElementById("root")!;
    await renderTransfers(root, { client: { GET, POST } as unknown as StudioClient, authed: true });
    const form = root.querySelector<HTMLFormElement>("form[data-upload]")!;
    Object.defineProperty(form.querySelector('input[type="file"]')!, "files", { value: [new File(["abc"], "a.txt")] });
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(api.uploadTransfer).toHaveBeenCalled());
    return POST;
  }

  it("autre destinataire : ne reprend pas l'ancien transfert, en déclare un nouveau", async () => {
    const POST = await submit({ id: "t-1", filename: "a.txt", size_bytes: 3, category: "temporary", recipient_user_id: "someone-else" });
    expect(POST).toHaveBeenCalledTimes(1);
    expect(api.uploadTransfer.mock.calls[0]?.[4]).toEqual({});
  });

  it("même fichier : reprend le transfert déclaré sans en créer un nouveau", async () => {
    const declared = { id: "t-1", filename: "a.txt", size_bytes: 3, category: "temporary" };
    const POST = await submit(declared);
    expect(api.uploadTransfer.mock.calls[0]?.[1]).toBe(declared);
    expect(api.uploadTransfer.mock.calls[0]?.[4]).toEqual({ uploadId: "u-1" });
    expect(POST).not.toHaveBeenCalled();
  });
});
