// @vitest-environment happy-dom
/**
 * Parcours GATE fiche 21 : créer un projet en deux champs, sans identifiant,
 * et le retrouver dans la grille. Le client est simulé : aucun endpoint ajouté.
 */
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { StudioClient } from "../api";
import { setToken, clearToken } from "../auth";
import { resetIdentityCache } from "../identityApi";
import * as platformModule from "../platform";
import { renderProjects } from "./projects";

const PROJECT = {
  id: "11111111-2222-4333-8444-555555555555",
  slug: "jeu-phare",
  name: "Jeu Phare",
  description: "Plateforme",
  archived: false,
  created_at: "2026-09-01T10:00:00Z",
  updated_at: "2026-09-10T10:00:00Z",
  version: 1,
};

type PostResult = { response: Response; data: unknown; error: unknown };
type PostFn = (path: string, options: { body: unknown; params?: unknown }) => Promise<PostResult>;
type PostMock = Mock<PostFn>;

function okPost(): PostMock {
  return vi.fn<PostFn>(async () => ({ response: new Response(null, { status: 201 }), data: PROJECT, error: undefined }));
}

function conflictPost(): PostMock {
  return vi.fn<PostFn>(async () => ({
    response: new Response(null, { status: 409 }),
    data: undefined,
    error: { detail: { error_code: "conflict", message: "Adresse déjà utilisée" } },
  }));
}

function fakeClient(post: PostMock = okPost(), studioRole: string = "owner") {
  const get = vi.fn(async (path: string) => {
    const data =
      path === "/api/v1/auth/me"
        ? { role: "developer", user_id: "u1" }
        : path === "/api/v1/tasks"
          ? []
          : path === "/api/v1/studios"
            ? [{ id: "s1", name: "Studio", role: studioRole }]
            : [PROJECT];
    return { response: new Response(null, { status: 200 }), data, error: undefined };
  });
  return { client: { GET: get, POST: post } as unknown as StudioClient, get, post };
}

function mount(): HTMLElement {
  const root = document.createElement("div");
  document.body.append(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  clearToken();
  resetIdentityCache();
});

describe("création guidée (DOM réel)", () => {
  it("dérive l'adresse du nom, traverse les 3 étapes et envoie un seul POST", async () => {
    setToken("session-test");
    resetIdentityCache();
    const { client, get, post } = fakeClient();
    const root = mount();
    await renderProjects(root, { client, authed: true });

    const openButton = root.querySelector<HTMLButtonElement>("#project-new");
    expect(openButton).not.toBeNull();
    openButton?.click();
    expect(root.querySelector("#project-create-dialog")?.hasAttribute("hidden")).toBe(false);

    const name = root.querySelector<HTMLInputElement>("#project-name")!;
    name.value = "Jeu Phare";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelector("[data-project-slug-preview]")?.textContent).toBe("jeu-phare");
    expect(root.querySelector<HTMLInputElement>("#project-slug")?.value).toBe("jeu-phare");

    root.querySelector<HTMLButtonElement>('[data-wizard-pane="1"] [data-wizard-next]')?.click();
    expect(root.querySelector('[data-wizard-pane="2"]')?.hasAttribute("hidden")).toBe(false);
    expect(root.querySelector('[data-wizard-pane="1"]')?.hasAttribute("hidden")).toBe(true);

    const desc = root.querySelector<HTMLTextAreaElement>("#project-desc")!;
    desc.value = "Le jeu principal";
    root.querySelector<HTMLButtonElement>('[data-wizard-pane="2"] [data-wizard-next]')?.click();
    expect(root.querySelector('[data-wizard-pane="3"]')?.hasAttribute("hidden")).toBe(false);
    expect(root.querySelector("[data-wizard-caption]")?.textContent).toContain("Étape 3 sur 3");

    root.querySelector<HTMLFormElement>("#project-create-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      body: { name: "Jeu Phare", slug: "jeu-phare", description: "Le jeu principal", repository: null },
    });
    expect(root.querySelector("#project-create-dialog")?.hasAttribute("hidden")).toBe(true);
    expect(get.mock.calls.filter(([path]) => path === "/api/v1/projects").length).toBeGreaterThanOrEqual(2);
  });

  it("conflit d'adresse : retry automatique avec -2, puis création et notification", async () => {
    setToken("session-test");
    resetIdentityCache();
    const post = vi
      .fn<PostFn>()
      .mockResolvedValueOnce({
        response: new Response(null, { status: 409 }),
        data: undefined,
        error: { detail: { error_code: "conflict", message: "Adresse déjà utilisée" } },
      })
      .mockResolvedValueOnce({ response: new Response(null, { status: 201 }), data: PROJECT, error: undefined });
    const { client } = fakeClient(post);
    const root = mount();
    await renderProjects(root, { client, authed: true });
    root.querySelector<HTMLButtonElement>("#project-new")?.click();

    const name = root.querySelector<HTMLInputElement>("#project-name")!;
    name.value = "Digue";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>('[data-wizard-pane="1"] [data-wizard-next]')?.click();
    root.querySelector<HTMLButtonElement>('[data-wizard-pane="2"] [data-wizard-next]')?.click();
    root.querySelector<HTMLFormElement>("#project-create-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls.map(([, options]) => (options.body as { slug: string }).slug)).toEqual(["digue", "digue-2"]);
    expect(root.querySelector("#project-create-dialog")?.hasAttribute("hidden")).toBe(true);
  });

  it("conflit persistant : erreur serveur affichée, bouton réactivé, champs conservés", async () => {
    setToken("session-test");
    resetIdentityCache();
    const post = conflictPost();
    const { client } = fakeClient(post);
    const root = mount();
    await renderProjects(root, { client, authed: true });
    root.querySelector<HTMLButtonElement>("#project-new")?.click();

    const name = root.querySelector<HTMLInputElement>("#project-name")!;
    name.value = "Digue";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>('[data-wizard-pane="1"] [data-wizard-next]')?.click();
    root.querySelector<HTMLButtonElement>('[data-wizard-pane="2"] [data-wizard-next]')?.click();
    root.querySelector<HTMLFormElement>("#project-create-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(post).toHaveBeenCalledTimes(5);
    expect(post.mock.calls.map(([, options]) => (options.body as { slug: string }).slug)).toEqual([
      "digue",
      "digue-2",
      "digue-3",
      "digue-4",
      "digue-5",
    ]);
    const error = root.querySelector<HTMLElement>("#project-create-error");
    expect(error?.hasAttribute("hidden")).toBe(false);
    expect(error?.textContent).toContain("Adresse déjà utilisée");
    expect(error?.textContent).toContain("Mode Expert");
    expect(root.querySelector<HTMLButtonElement>("#project-create-submit")?.disabled).toBe(false);
    expect(root.querySelector<HTMLInputElement>("#project-name")?.value).toBe("Digue");
  });

  it("rôle sans droit (fetchIdentity) : bouton et modale absents avant tout envoi", async () => {
    setToken("session-test");
    resetIdentityCache();
    const post = okPost();
    const { client } = fakeClient(post, "viewer");
    const root = mount();
    await renderProjects(root, { client, authed: true });

    expect(root.querySelector("#project-new")).toBeNull();
    expect(root.querySelector("#project-create-dialog")).toBeNull();
    expect(root.textContent).toContain("réservée aux propriétaires et administrateurs du studio");
    expect(post).not.toHaveBeenCalled();
  });

  it("Desktop : le dossier choisi est lié au projet dès sa création", async () => {
    setToken("session-test");
    resetIdentityCache();
    const request = vi.fn(async (command: string, _payload?: Record<string, unknown>) => ({
      ok: true,
      response: {
        payload:
          command === "identity.get_view"
            ? { profile: { profile_id: "default", server_origin: "https://studio.example.test" } }
            : command === "workspace.confirm_roots"
              ? { root_confirmation_id: "rc" }
              : { items: [] },
      },
    }));
    vi.spyOn(platformModule, "getPlatform").mockReturnValue({
      mode: "desktop",
      request,
      chooseFolder: async () => ({ status: "selected", path: "C:/Work/jeu-phare", display_name: "jeu-phare" }),
    } as unknown as platformModule.Platform);
    const { client } = fakeClient();
    const root = mount();
    await renderProjects(root, { client, authed: true });
    root.querySelector<HTMLButtonElement>("#project-new")?.click();
    const name = root.querySelector<HTMLInputElement>("#project-name")!;
    name.value = "Jeu Phare";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("[data-project-folder]")?.click();
    // Rien n'avance tant que le dossier n'est pas vérifié.
    const next = root.querySelector<HTMLButtonElement>('[data-wizard-pane="1"] [data-wizard-next]');
    expect(next?.disabled).toBe(true);
    await vi.waitFor(() => expect(root.querySelector("#project-folder-status")?.textContent).toContain("Dossier choisi : jeu-phare"));
    await vi.waitFor(() => expect(next?.disabled).toBe(false));
    root.querySelector<HTMLButtonElement>('[data-wizard-pane="1"] [data-wizard-next]')?.click();
    root.querySelector<HTMLButtonElement>('[data-wizard-pane="2"] [data-wizard-next]')?.click();
    root.querySelector<HTMLFormElement>("#project-create-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(request.mock.calls.map(([command]) => command)).toContain("workspace.save_config"));
    const saved = request.mock.calls.find(([command]) => command === "workspace.save_config")?.[1];
    expect(saved).toMatchObject({ config: { project_id: PROJECT.id, roots: { workspace_root: "C:/Work/jeu-phare" }, features: { watchers: true } } });
  });

  it("Desktop : un dossier choisi avant une réouverture n'est pas repris", async () => {
    setToken("session-test");
    resetIdentityCache();
    let pick: (value: unknown) => void = () => undefined;
    vi.spyOn(platformModule, "getPlatform").mockReturnValue({
      mode: "desktop",
      request: async () => ({ ok: true, response: { payload: { items: [] } } }),
      chooseFolder: () => new Promise((resolve) => { pick = resolve; }),
    } as unknown as platformModule.Platform);
    const root = mount();
    await renderProjects(root, { client: fakeClient().client, authed: true });
    const open = root.querySelector<HTMLButtonElement>("#project-new")!;
    const choose = root.querySelector<HTMLButtonElement>("[data-project-folder]")!;
    open.click();
    choose.click();
    const before = pick;
    await vi.waitFor(() => expect(pick).not.toBe(before));
    open.click();
    pick({ status: "selected", path: "C:/Work/ancien", display_name: "ancien" });
    await vi.waitFor(() => expect(choose.disabled).toBe(false));
    expect(root.querySelector("#project-folder-status")?.textContent).not.toContain("ancien");
  });
});
