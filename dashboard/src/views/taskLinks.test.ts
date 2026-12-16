// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import type { Task } from "../tasksApi";
import { linkCandidates, mountTaskLinks, taskLinksHtml, type TaskLink } from "./taskLinks";

const task = (id: string, title: string): Task =>
  ({ id, title, project_id: "p1", status: "created" }) as unknown as Task;
const current = task("t1", "Courante");
const tasks = [current, task("t2", "Écrire les <tests>"), task("t3", "Publier")];
const link = (id: string, from: string, to: string, kind: "follows" | "related"): TaskLink =>
  ({ id, project_id: "p1", from_task_id: from, to_task_id: to, kind }) as unknown as TaskLink;

beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div>';
});

async function mount(links: TaskLink[], canWrite = true, post = { status: 201, errorCode: "" }) {
  const GET = vi.fn(async (path: string) => ({
    response: new Response(null, { status: 200 }),
    data: path === "/api/v1/tasks" ? tasks : links,
  }));
  const POST = vi.fn(async () => ({
    response: new Response(null, { status: post.status }),
    error: post.errorCode === "" ? undefined : { detail: { error_code: post.errorCode } },
  }));
  const DELETE = vi.fn(async () => ({ response: new Response(null, { status: 204 }) }));
  const host = document.getElementById("host")!;
  await mountTaskLinks(host, { GET, POST, DELETE } as unknown as StudioClient, current, canWrite);
  return { host, POST, DELETE };
}

const submit = (host: HTMLElement): void => {
  host.querySelector("#task-link-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
};

describe("tâches en rapport", () => {
  it("dit le sens de chaque lien et échappe les titres", () => {
    const html = taskLinksHtml(
      "t1",
      [link("a", "t1", "t2", "follows"), link("b", "t3", "t1", "follows")],
      tasks,
      true,
    );
    expect(html).toContain(">Suit<");
    expect(html).toContain(">Suivie par<");
    expect(html).toContain("Retirer le lien avec Publier");
    expect(html).toContain("&lt;tests&gt;");
    expect(html).not.toContain("<tests>");
  });

  it("ne propose ni elle-même ni une tâche déjà en rapport", () => {
    expect(linkCandidates("t1", [link("a", "t1", "t2", "related")], tasks, "").map((t) => t.id)).toEqual(["t3"]);
    expect(linkCandidates("t1", [], tasks, "publ").map((t) => t.id)).toEqual(["t3"]);
  });

  it("état vide ; aucune commande en lecture seule", async () => {
    const { host } = await mount([], false);
    expect(host.textContent).toContain("Aucune tâche en rapport");
    expect(host.querySelector("button")).toBeNull();
  });

  it("ajoute le lien choisi dans la modale", async () => {
    const { host, POST } = await mount([]);
    host.querySelector<HTMLButtonElement>("[data-link-add]")!.click();
    expect(host.querySelector("#task-link-dialog")!.hasAttribute("hidden")).toBe(false);
    host.querySelector<HTMLInputElement>('input[value="t3"]')!.checked = true;
    submit(host);
    await vi.waitFor(() => expect(POST).toHaveBeenCalledTimes(1));
    expect(POST).toHaveBeenCalledWith("/api/v1/tasks/{task_id}/links", {
      params: { path: { task_id: "t1" } },
      body: { to_task_id: "t3", kind: "follows" },
    });
  });

  it("explique le refus d'un cycle sans fermer la modale", async () => {
    const { host } = await mount([], true, { status: 409, errorCode: "dependency_cycle" });
    host.querySelector<HTMLButtonElement>("[data-link-add]")!.click();
    host.querySelector<HTMLInputElement>('input[value="t3"]')!.checked = true;
    submit(host);
    await vi.waitFor(() => expect(host.querySelector("[data-link-error]")!.textContent).toContain("se suivraient"));
    expect(host.querySelector("#task-link-dialog")!.hasAttribute("hidden")).toBe(false);
  });

  it("retire un lien entrant depuis sa tâche d'origine", async () => {
    const { host, DELETE } = await mount([link("b", "t3", "t1", "follows")]);
    host.querySelector<HTMLButtonElement>("[data-link-remove]")!.click();
    await vi.waitFor(() => expect(DELETE).toHaveBeenCalledTimes(1));
    expect(DELETE).toHaveBeenCalledWith("/api/v1/tasks/{task_id}/links/{other_task_id}", {
      params: { path: { task_id: "t3", other_task_id: "t1" }, query: { kind: "follows" } },
    });
  });
});
