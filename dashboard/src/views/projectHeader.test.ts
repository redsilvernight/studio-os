import { afterEach, describe, expect, it } from "vitest";
import type { Studio } from "../studiosApi";
import { resetStudioStoreForTests, setStudios } from "../studioStore";
import { workspaceHeaderHtml } from "./projectDetail";

const project = { id: "p1", name: "Jeu", version: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const header = (role: Studio["role"]) => {
  setStudios([{ id: "s1", name: "Studio", role } as Studio]);
  return workspaceHeaderHtml(project as never);
};

afterEach(() => resetStudioStoreForTests());

describe("en-tête de projet", () => {
  it("ne propose pas de créer une tâche à un lecteur", () => {
    expect(header("member")).toContain("+ Nouvelle tâche");
    expect(header("viewer")).not.toContain("+ Nouvelle tâche");
  });
});
