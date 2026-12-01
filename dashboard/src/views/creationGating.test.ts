import { describe, expect, it } from "vitest";
import { firstDayHtml, homePageHtml } from "./overview";

const empty = {
  projects: { ok: true as const, value: [] },
  tasks: { ok: true as const, value: [] },
  reviewQueue: { ok: true as const, value: null },
  transfers: { ok: true as const, value: [] },
  authed: true,
};

describe("création masquée sans droit", () => {
  it("accueil : ni projet pour un membre, ni tâche pour un lecteur", () => {
    const member = homePageHtml({ ...empty, canCreateProject: false, canWrite: true });
    expect(member).toContain("home-new-task");
    expect(member).not.toContain("home-new-project");
    expect(member).not.toContain('data-home-create="project"');
    const viewer = homePageHtml({ ...empty, canCreateProject: false, canWrite: false });
    expect(viewer).not.toContain("home-new-task");
  });

  it("premier jour : la carte projet reste pour qui peut créer", () => {
    expect(firstDayHtml(true)).toContain('data-home-create="project"');
  });
});
