// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { fetchAgentProjects } from "../agentsApi";
import { listAllLibraryResources } from "../libraryApi";
import { listRuntimes } from "../runtimesApi";
import { postResolution } from "../resolutionApi";
import { uiState } from "../store";
import { renderInspector } from "./inspector";

vi.mock("../agentsApi", () => ({ fetchAgentProjects: vi.fn() }));
vi.mock("../libraryApi", () => ({ listAllLibraryResources: vi.fn() }));
vi.mock("../runtimesApi", () => ({ listRuntimes: vi.fn() }));
vi.mock("../resolutionApi", async (original) => ({
  ...await original<typeof import("../resolutionApi")>(), postResolution: vi.fn(),
}));

const projects = [{ id: "p1", name: "Studio" }, { id: "p2", name: "Second projet" }];
const ctx = { client: {} as StudioClient, authed: true, stableKey: null };
let root: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  uiState.selectedProjectId = "p2";
  root = document.createElement("div");
  document.body.append(root);
  vi.mocked(fetchAgentProjects).mockResolvedValue(projects as Awaited<ReturnType<typeof fetchAgentProjects>>);
  vi.mocked(listAllLibraryResources).mockResolvedValue([{ stable_key: "review-helper" }, { stable_key: "other-agent" }] as Awaited<ReturnType<typeof listAllLibraryResources>>);
  vi.mocked(listRuntimes).mockResolvedValue([{ id: "rt9", harness_ref: "opencode", model_ref: "model_b", machine_id: null }] as Awaited<ReturnType<typeof listRuntimes>>);
  vi.mocked(postResolution).mockRejectedValue(new Error("Resolution unavailable"));
});

afterEach(() => { root.remove(); uiState.selectedProjectId = null; });

describe("Inspector project selection", () => {
  it("shows project loading before rendering authorized project names", async () => {
    let finish!: (value: Awaited<ReturnType<typeof fetchAgentProjects>>) => void;
    vi.mocked(fetchAgentProjects).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const rendering = renderInspector(root, ctx);
    expect(root.textContent).toContain("Chargement en cours");
    finish(projects as Awaited<ReturnType<typeof fetchAgentProjects>>);
    await rendering;
    const select = root.querySelector<HTMLSelectElement>('[name="project_id"]')!;
    expect(select.value).toBe("p2");
    expect(select.selectedOptions[0]!.textContent).toBe("Second projet");
    expect(root.querySelector('input[name="project_id"]')).toBeNull();
  });

  it("submits the selected internal id without asking the user for an UUID", async () => {
    await renderInspector(root, ctx);
    root.querySelector<HTMLSelectElement>('[name="stable_key"]')!.value = "review-helper";
    root.querySelector<HTMLSelectElement>('[name="project_id"]')!.value = "p1";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(postResolution).toHaveBeenCalledWith(ctx.client, expect.objectContaining({ project_id: "p1", stable_key: "review-helper" })));
  });

  it("handles no accessible projects and does not preserve a stale project id", async () => {
    vi.mocked(fetchAgentProjects).mockResolvedValue([]);
    await renderInspector(root, ctx);
    expect(root.textContent).toContain("Aucun projet accessible");
    expect(root.querySelector<HTMLSelectElement>('[name="project_id"]')!.value).toBe("");
  });

  it("shows project access errors, retries, and does not auto-inspect a wrong context", async () => {
    vi.mocked(fetchAgentProjects).mockRejectedValueOnce(new Error("Access denied"));
    await renderInspector(root, { ...ctx, stableKey: "review-helper" });
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("Impossible de charger les projets");
    expect(postResolution).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>("[data-projects-retry]")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLSelectElement>('[name="project_id"]')?.value).toBe("p2"));
    expect(fetchAgentProjects).toHaveBeenCalledTimes(2);
  });

  it("picks the agent and the trial engine from lists, never a typed key", async () => {
    await renderInspector(root, ctx);
    expect(root.querySelector('input[name="stable_key"]')).toBeNull();
    const agent = root.querySelector<HTMLSelectElement>('select[name="stable_key"]')!;
    expect(Array.from(agent.options).map((o) => o.value)).toEqual(["", "review-helper", "other-agent"]);
    agent.value = "other-agent";
    root.querySelector<HTMLSelectElement>('select[name="override_runtime_id"]')!.value = "rt9";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect(postResolution).toHaveBeenCalledWith(
        ctx.client,
        expect.objectContaining({
          stable_key: "other-agent",
          session_overrides: [expect.objectContaining({ target_kind: "agent_definition", target_stable_key: "other-agent" })],
        }),
      ),
    );
  });

  it("asks for an engine instead of silently ignoring a trial key alone", async () => {
    await renderInspector(root, ctx);
    root.querySelector<HTMLSelectElement>('select[name="stable_key"]')!.value = "review-helper";
    root.querySelector<HTMLInputElement>('input[name="override_stable_key"]')!.value = "other-agent";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector("[data-msg]")?.textContent).toContain("Choisissez un moteur pour l'essai"));
    expect(postResolution).not.toHaveBeenCalled();
  });

  it("offers an action on failure that focuses the right field", async () => {
    const { ApiError, parseErrorBody } = await import("../api");
    vi.mocked(postResolution).mockRejectedValue(
      new ApiError(parseErrorBody(422, { detail: { error_code: "runtime_incompatible", unsatisfied: ["coding"] } })),
    );
    await renderInspector(root, { ...ctx, stableKey: "review-helper" });
    await vi.waitFor(() => expect(root.querySelector("[data-inspector-focus]")).not.toBeNull());
    expect(root.textContent).toContain("Choisir un autre moteur");
    root.querySelector<HTMLButtonElement>("[data-inspector-focus]")!.click();
    expect(document.activeElement?.getAttribute("name")).toBe("override_runtime_id");
    expect(root.querySelector<HTMLDetailsElement>("[data-inspector-trial]")!.open).toBe(true);
  });
});