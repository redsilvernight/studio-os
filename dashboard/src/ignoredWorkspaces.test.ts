// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "./api";
import { paintIgnoredAlert } from "./ignoredWorkspaces";
import type { Platform } from "./platform";
import { renderWorkspaces } from "./views/workspacesPage";
import { isFolderLinked, linkProjectFolder, sameFolder } from "./workspaces/api";

const PROFILE = { profile_id: "default", server_origin: "https://studio.example.test" };
const PROJECT = { id: "22222222-2222-4222-8222-222222222222", name: "Jeu Phare", slug: "jeu-phare", archived: false };
const IGNORED = { workspace_id: "w1", project_id: PROJECT.id, project_slug: "jeu-phare", root: "C:/Work/jeu", server_origin: "https://former.example.test" };

afterEach(() => { document.body.innerHTML = ""; });

function harness(projects: unknown[]) {
  let ignored = [IGNORED];
  const sent: Array<{ command: string; payload: Record<string, unknown> }> = [];
  const platform = {
    mode: "desktop",
    request: vi.fn(async (command: string, payload: Record<string, unknown> = {}) => {
      sent.push({ command, payload });
      const answer = (value: unknown): unknown => ({ ok: true, response: { payload: value } });
      if (command === "workspace.list_ignored") return answer({ items: ignored });
      if (command === "workspace.adopt") { ignored = []; return answer({}); }
      if (command === "workspace.confirm_roots") return answer({ root_confirmation_id: "rc" });
      if (command === "identity.get_view") return answer({ profile: PROFILE });
      return answer({ items: [] });
    }),
  } as unknown as Platform;
  const client = {
    GET: vi.fn(async (path: string) => ({
      data: path === "/api/v1/projects" ? projects : { role: "developer", user_id: "u1" },
      response: { ok: true, status: 200 },
    })),
    POST: vi.fn(),
  } as unknown as StudioClient;
  return { platform, client, sent };
}

describe("dossiers liés à une ancienne adresse", () => {
  it("les signale, puis reprend le suivi en un geste", async () => {
    const h = harness([PROJECT]);
    const root = document.createElement("div");
    await renderWorkspaces(root, h.platform, { client: h.client, authed: true });
    expect(document.getElementById("ignored-workspaces-alert")?.textContent).toContain("1 dossier non suivi");
    root.querySelector<HTMLButtonElement>("[data-workspace-adopt]")?.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Suivi repris"));
    expect(h.sent).toContainEqual({ command: "workspace.adopt", payload: { workspace_id: "w1" } });
    expect(root.querySelector('[data-testid="ignored-workspaces"]')).toBeNull();
    expect(document.getElementById("ignored-workspaces-alert")).toBeNull();
  });

  it.each([["internal_error", true], ["invalid_request", false]])("garde l'alerte quand la liste répond %s", async (code, explained) => {
    paintIgnoredAlert(1);
    const h = harness([PROJECT]);
    const request = h.platform.request.bind(h.platform);
    h.platform.request = (async (command: Parameters<Platform["request"]>[0], payload: Record<string, unknown>) =>
      command === "workspace.list_ignored" ? { ok: false, error: { code } } : request(command, payload)) as Platform["request"];
    const root = document.createElement("div");
    await renderWorkspaces(root, h.platform, { client: h.client, authed: true });
    expect(document.getElementById("ignored-workspaces-alert")).not.toBeNull();
    expect(root.textContent?.includes("n'a pas pu être lue")).toBe(explained);
  });

  it("ne propose pas la reprise d'un projet absent du serveur actuel", async () => {
    const h = harness([]);
    const root = document.createElement("div");
    await renderWorkspaces(root, h.platform, { client: h.client, authed: true });
    expect(root.querySelector("[data-workspace-adopt]")).toBeNull();
    expect(root.textContent).toContain("introuvable sur le serveur actuel");
  });

  it("remplace l'alerte au lieu de l'empiler", () => {
    paintIgnoredAlert(1);
    paintIgnoredAlert(2);
    expect(document.querySelectorAll("#ignored-workspaces-alert")).toHaveLength(1);
    expect(document.body.textContent).toContain("2 dossiers non suivis");
  });
});

describe("dossier choisi à la création d'un projet", () => {
  it("est lié avec le suivi Git actif, sans toucher aux dépôts du projet", async () => {
    const h = harness([PROJECT]);
    const result = await linkProjectFolder(h.client, h.platform, { root: "C:/Work/neuf", projectId: PROJECT.id, projectSlug: PROJECT.slug });
    expect(result).toEqual({ ok: true });
    const saved = h.sent.find((item) => item.command === "workspace.save_config")?.payload["config"];
    expect(saved).toMatchObject({ profile: PROFILE, project_id: PROJECT.id, features: { watchers: true } });
    expect(h.client.POST).not.toHaveBeenCalled();
  });

  it.each([["3d-racer", null], ["a".repeat(80), null], ["racer-3d", "racer-3d"]])("lie un projet d'adresse %s", async (slug, expected) => {
    const h = harness([PROJECT]);
    expect(await linkProjectFolder(h.client, h.platform, { root: "C:/Work/neuf", projectId: PROJECT.id, projectSlug: slug })).toEqual({ ok: true });
    const config = h.sent.find((item) => item.command === "workspace.save_config")?.payload["config"];
    expect(config).toMatchObject({ project_slug: expected });
  });

  it("reconnaît un dossier déjà lié, quels que soient les séparateurs", () => {
    const items = [{ config: { roots: { workspace_root: "C:/Work/Jeu" } } }] as unknown as Parameters<typeof isFolderLinked>[0];
    expect(isFolderLinked(items, "c:\\work\\jeu\\")).toBe(true);
    expect(isFolderLinked(items, "C:/Work/autre")).toBe(false);
    expect(sameFolder("C:/Work/Jeu", "c:\\work\\jeu")).toBe(true);
  });
});
