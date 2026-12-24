// @vitest-environment happy-dom
/** Retour immédiat d'une navigation : squelette et navigation active avant la vue. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setToken } from "./auth";
import { STUDIO_CHANGE_EVENT } from "./studioStore";

type Paint = (root: HTMLElement) => Promise<void>;
const views = vi.hoisted(() => ({ tasks: null as unknown as Paint, projects: null as unknown as Paint }));

vi.mock("./views/tasks", () => ({ renderTasksInto: (root: HTMLElement) => views.tasks(root) }));
vi.mock("./views/projects", () => ({ renderProjects: (root: HTMLElement) => views.projects(root) }));

const view = (): HTMLElement => document.getElementById("view") as HTMLElement;
const skeleton = (): Element | null => view().querySelector(".ds-skeleton");
const activeNav = (): string | null | undefined =>
  document.querySelector('.app-sidebar a.app-navlink[aria-current="page"]')?.getAttribute("href");

/** Vue dont le contenu n'arrive qu'à l'appel de `finish` (ou `fail`). */
function pendingView(html: string): { paint: Paint; finish: () => void; fail: (error: Error) => void; calls: () => number } {
  let finish = (): void => {};
  let fail = (_error: Error): void => {};
  let calls = 0;
  const paint: Paint = async (root) => {
    calls += 1;
    await new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    root.innerHTML = html;
  };
  return { paint, finish: () => finish(), fail: (error) => fail(error), calls: () => calls };
}

const ready = (html: string): Paint => async (root) => {
  root.innerHTML = html;
};

/** Rend la main juste après le `hashchange` traité par le shell. */
async function go(hash: string): Promise<void> {
  if (location.hash === hash) return;
  const changed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
  location.hash = hash;
  await changed;
}

const TASKS = "<h1>Tâches prêtes</h1><input id='saisie'>";

beforeAll(async () => {
  globalThis.fetch = vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  document.body.innerHTML = '<div id="app"></div>';
  views.tasks = ready(TASKS);
  history.replaceState(null, "", "#/taches");
  setToken("jeton-de-test");
  await import("./main");
  await vi.waitFor(() => expect(view().textContent).toContain("Tâches prêtes"));
});

beforeEach(async () => {
  views.tasks = ready(TASKS);
  await go("#/taches");
  window.dispatchEvent(new Event(STUDIO_CHANGE_EVENT)); // relit la vue si la route n'a pas changé
  await vi.waitFor(() => expect(view().querySelector("#saisie")).not.toBeNull());
});

afterEach(() => vi.restoreAllMocks());

describe("navigation du shell", () => {
  it("montre le squelette et la navigation active dès le clic, puis le contenu", async () => {
    const projects = pendingView("<h1>Projets prêts</h1>");
    views.projects = projects.paint;
    await go("#/projets");
    // La vue n'a encore rien rendu.
    expect(skeleton()).not.toBeNull();
    expect(view().getAttribute("aria-busy")).toBe("true");
    expect(view().querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(view().textContent).not.toContain("Tâches prêtes");
    expect(activeNav()).toBe("#/projets");

    await vi.waitFor(() => expect(projects.calls()).toBe(1));
    projects.finish();
    await vi.waitFor(() => expect(view().textContent).toBe("Projets prêts"));
    expect(view().hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(view());
  });

  it("garde le contenu et la saisie pendant un re-rendu de la même route", async () => {
    const shown = view();
    const input = shown.querySelector("input") as HTMLInputElement;
    input.value = "brouillon";
    const tasks = pendingView("<h1>Tâches relues</h1>");
    views.tasks = tasks.paint;
    window.dispatchEvent(new Event(STUDIO_CHANGE_EVENT));
    await vi.waitFor(() => expect(tasks.calls()).toBe(1));
    expect(view()).toBe(shown);
    expect(skeleton()).toBeNull();
    expect(input.value).toBe("brouillon");
    tasks.finish();
    await vi.waitFor(() => expect(view().textContent).toBe("Tâches relues"));
  });

  it("n'affiche que la dernière de deux navigations rapides, sans remplacer le squelette", async () => {
    const projects = pendingView("<h1>Projets prêts</h1>");
    const tasks = pendingView("<h1>Tâches relues</h1>");
    views.projects = projects.paint;
    views.tasks = tasks.paint;
    await go("#/projets");
    const placeholder = view();
    await vi.waitFor(() => expect(projects.calls()).toBe(1));
    await go("#/taches"); // retour à la page de départ, déjà remplacée par le squelette
    expect(view()).toBe(placeholder);
    expect(activeNav()).toBe("#/taches");
    await vi.waitFor(() => expect(tasks.calls()).toBe(1));
    projects.finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(skeleton()).not.toBeNull();
    tasks.finish();
    await vi.waitFor(() => expect(view().textContent).toBe("Tâches relues"));
  });

  it("remplace le squelette par l'erreur quand la vue échoue", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const projects = pendingView("");
    views.projects = projects.paint;
    await go("#/projets");
    await vi.waitFor(() => expect(projects.calls()).toBe(1));
    const failure = new Error("vue cassée");
    projects.fail(failure);
    await vi.waitFor(() => expect(view().querySelector('[role="alert"]')).not.toBeNull());
    expect(skeleton()).toBeNull();
    expect(view().hasAttribute("aria-busy")).toBe(false);
    expect(logged).toHaveBeenCalledWith(failure);
  });
});
