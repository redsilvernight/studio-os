import { describe, expect, it } from "vitest";
import { commandEntries } from "../paletteCommands";
import { INTERNAL_STUDIO_ID } from "../identityApi";
import { firstDayHtml, homePageHtml } from "./overview";
import { tasksPageHtml, initialTasksState } from "./tasks";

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

  it("page tâches : un lecteur n'a ni bouton ni formulaire, et aucun projet n'est mis en cause", () => {
    const html = tasksPageHtml({
      tasks: [], state: initialTasksState(""), limit: 20, exhausted: true, authed: true, canWrite: false,
      scopeLabel: "Toutes", projects: [], projectNames: {}, msg: { human: "" },
    });
    expect(html).not.toContain('id="task-new"');
    expect(html).not.toContain("task-create-dialog");
    expect(html).not.toContain("Ce projet");
  });

  it("palette : dans le studio interne, seul un compte développeur crée un projet", () => {
    const ctx = { authed: true, role: "member" as const, studios: [], activeStudioId: INTERNAL_STUDIO_ID, chooseStudio: () => {} };
    const has = (accountRole: string) => commandEntries({ ...ctx, accountRole }).some((e) => e.label === "Créer un projet");
    expect(has("developer")).toBe(true);
    expect(has("agent")).toBe(false);
  });
});
