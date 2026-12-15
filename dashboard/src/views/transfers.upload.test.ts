// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { clearToken, setToken } from "../auth";
import { resetIdentityCache, type AuthIdentity } from "../identityApi";
import { renderTransfers, resumeMatch, saveStoredResume } from "./transfers";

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

describe("reprise après rechargement", () => {
  const declared = { id: "t1", filename: "a.txt", size_bytes: 3, status: "created" };

  async function resume(status: string) {
    const file = new File(["abc"], "a.txt", { lastModified: 1 });
    saveStoredResume({ match: resumeMatch(file, ["", "", "", "temporary"]), key: "old" });
    const GET = vi.fn(async (path: string) => {
      if (path === "/api/v1/transfers/{transfer_id}") return ok({ ...declared, status });
      if (path === "/api/v1/transfers/consumption") return ok({ consumed_bytes: 1, quota_bytes: 100, remaining_bytes: 99 });
      return ok(path === "/api/v1/auth/me" ? developer : []);
    });
    // La déclaration répond, la suite de l'envoi est refusée.
    const POST = vi.fn(async (path: string, _init: { params?: { header?: Record<string, string> } }) =>
      path === "/api/v1/transfers" ? ok(declared) : refusal(500, {}));
    const root = document.getElementById("root")!;
    await renderTransfers(root, { client: { GET, POST } as unknown as StudioClient, authed: true });
    const form = root.querySelector<HTMLFormElement>("form[data-upload]")!;
    Object.defineProperty(form.querySelector('input[type="file"]')!, "files", { value: [file] });
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    return POST;
  }

  it("fichier déjà arrivé : succès sans renvoi", async () => {
    const POST = await resume("ready");
    await vi.waitFor(() => expect(sessionStorage.getItem("studio.transfers.upload-resume")).toBeNull());
    expect(POST).toHaveBeenCalledTimes(1);
  });

  it("transfert supprimé entre-temps : nouvelle déclaration sous une nouvelle clé", async () => {
    const POST = await resume("deleted");
    await vi.waitFor(() => expect(POST.mock.calls.filter(([path]) => path === "/api/v1/transfers")).toHaveLength(2));
    const keys = POST.mock.calls.slice(0, 2).map(([, init]) => JSON.stringify(init.params?.header));
    expect(keys[0]).toContain("old");
    expect(keys[1]).not.toContain("old");
  });

  it("champ changé après un échec : nouvelle déclaration avec la nouvelle valeur", async () => {
    const POST = await resume("created");
    const form = document.querySelector<HTMLFormElement>("form[data-upload]")!;
    const retry = form.querySelector<HTMLButtonElement>("[data-upload-retry]")!;
    await vi.waitFor(() => expect(retry.hidden).toBe(false));
    // Page : seul le destinataire est modifiable ; on y met une personne à la place de « Toute l'équipe ».
    const recipient = form.querySelector<HTMLSelectElement>('select[name="recipient_user_id"]')!;
    recipient.innerHTML = `<option value="">Toute l'équipe</option><option value="u2">Sam</option>`;
    recipient.value = "u2";
    POST.mockClear();
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(POST.mock.calls.some(([path]) => path === "/api/v1/transfers")).toBe(true));
    const [, init] = POST.mock.calls.find(([path]) => path === "/api/v1/transfers")!;
    expect(JSON.stringify(init.params?.header)).not.toContain("old");
    expect((init as { body?: { recipient_user_id?: string | null } }).body?.recipient_user_id).toBe("u2");
  });
});

describe("suppression pendant l'envoi", () => {
  it.each([
    ["refus de l'API", refusal(409, { error_code: "transfer_deleted" }), "created"],
    ["échec côté stockage, transfert relu supprimé", refusal(500, {}), "deleted"],
  ])("%s : dit que le fichier a été supprimé", async (_cas, failure, status) => {
    const declared = { id: "t1", filename: "a.txt", size_bytes: 3, status: "created" };
    const GET = vi.fn(async (path: string) => {
      if (path === "/api/v1/transfers/{transfer_id}") return ok({ ...declared, status });
      if (path === "/api/v1/transfers/consumption") return ok({ consumed_bytes: 1, quota_bytes: 100, remaining_bytes: 99 });
      return ok(path === "/api/v1/auth/me" ? developer : []);
    });
    const POST = vi.fn(async (path: string) => (path === "/api/v1/transfers" ? ok(declared) : failure));
    const root = document.getElementById("root")!;
    await renderTransfers(root, { client: { GET, POST } as unknown as StudioClient, authed: true });
    const form = root.querySelector<HTMLFormElement>("form[data-upload]")!;
    Object.defineProperty(form.querySelector('input[type="file"]')!, "files", { value: [new File(["abc"], "a.txt")] });
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(form.querySelector("[data-upload-error]")?.textContent).toContain("supprimé pendant l'envoi"));
    expect(form.querySelector("[data-upload-error]")?.textContent).not.toContain("est conservé");
  });

  it("réseau bloqué à la relecture : l'erreur et la reprise s'affichent sans l'attendre", async () => {
    const declared = { id: "t1", filename: "a.txt", size_bytes: 3, status: "created" };
    const GET = vi.fn((path: string) => {
      if (path === "/api/v1/transfers/{transfer_id}") return new Promise<never>(() => {});
      if (path === "/api/v1/transfers/consumption") return Promise.resolve(ok({ consumed_bytes: 1, quota_bytes: 100, remaining_bytes: 99 }));
      return Promise.resolve(ok(path === "/api/v1/auth/me" ? developer : []));
    });
    const POST = vi.fn(async (path: string) => (path === "/api/v1/transfers" ? ok(declared) : refusal(500, {})));
    const root = document.getElementById("root")!;
    await renderTransfers(root, { client: { GET, POST } as unknown as StudioClient, authed: true });
    const form = root.querySelector<HTMLFormElement>("form[data-upload]")!;
    Object.defineProperty(form.querySelector('input[type="file"]')!, "files", { value: [new File(["abc"], "a.txt")] });
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(form.querySelector("[data-upload-error]")?.textContent).toContain("est conservé"));
    expect(form.querySelector<HTMLButtonElement>("[data-upload-retry]")!.hidden).toBe(false);
  });
});
