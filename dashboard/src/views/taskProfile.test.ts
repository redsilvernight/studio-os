// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import type { Task } from "../tasksApi";
import { mountTaskProfile, type TaskProfile } from "./taskProfile";

const task = { id: "t1", status: "completed" } as unknown as Task;
const profile = (kind: TaskProfile["kind"], human = false): TaskProfile => ({
  task_id: "t1",
  kind,
  kind_is_human: human,
  size: "small",
  quality: { reviews: null, changes_requested: null, failed_checks: 0, reopenings: 1, linked_fixes: 0 },
});

beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div><div id="ds-toast-region"></div>';
});

async function mount(canWrite = true, putStatus = 200, getStatus = 200) {
  const reply = (status: number, data: TaskProfile) =>
    status === 200
      ? { response: new Response(null, { status }), data }
      : { response: new Response(null, { status }), error: { detail: "non" } };
  const GET = vi.fn(async () => reply(getStatus, profile("code")));
  const PUT = vi.fn(async () => reply(putStatus, profile("screen", true)));
  const host = document.getElementById("host")!;
  await mountTaskProfile(host, { GET, PUT } as unknown as StudioClient, task, canWrite);
  return { host, GET, PUT };
}

const choose = async (host: HTMLElement, value: string): Promise<void> => {
  const select = host.querySelector<HTMLSelectElement>("[data-task-kind]")!;
  select.value = value;
  host.querySelector<HTMLButtonElement>("[data-kind-save]")!.click();
  await vi.waitFor(() => expect(document.querySelector(".ds-toast")).not.toBeNull());
};

describe("type et qualité", () => {
  it("distingue zéro et inconnu", async () => {
    const { host } = await mount();
    const rows = [...host.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows).toContain("Reviewsinconnu");
    expect(rows).toContain("Contrôles échoués0");
    expect(host.textContent).toContain("trouvé automatiquement");
  });

  it("enregistre le type choisi, puis « Automatique » le rend aux règles", async () => {
    const { host, PUT } = await mount();
    await choose(host, "screen");
    expect(PUT).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: { kind: "screen" } }));
    expect(host.textContent).toContain("choisi par une personne");
    await choose(host, "auto");
    expect(PUT).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: { kind: null } }));
  });

  it("un échec garde l’ancien type affiché", async () => {
    const { host } = await mount(true, 403);
    await choose(host, "screen");
    expect(host.textContent).toContain("trouvé automatiquement");
    expect(document.querySelector(".ds-toast")?.textContent).toContain("Type non enregistré");
  });

  it("précise ce qu’une correction a corrigé", async () => {
    const host = document.getElementById("host")!;
    const show = async (fixed_area: TaskProfile["fixed_area"]): Promise<string> => {
      const GET = async () => ({ response: new Response(null), data: { ...profile("fix"), fixed_area } });
      await mountTaskProfile(host, { GET } as unknown as StudioClient, task, false);
      return host.querySelector("b")?.textContent ?? "";
    };
    expect(await show("api")).toBe("Correction · Serveur");
    expect(await show("unknown")).toBe("Correction");
  });

  it("lecture seule : aucune commande ; panne : bouton Réessayer", async () => {
    expect((await mount(false)).host.querySelector("select")).toBeNull();
    const { host, GET } = await mount(true, 200, 500);
    host.querySelector<HTMLButtonElement>("[data-profile-retry]")!.click();
    expect(GET).toHaveBeenCalledTimes(2);
  });
});
