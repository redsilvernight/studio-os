import { describe, expect, it } from "vitest";
import { projectProjectionsHtml } from "./projectProjections";
import type { ProjectProjectionsStatus } from "./projectProjections";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";

const status = (): ProjectProjectionsStatus => ({
  updates: [
    {
      workspace_id: WORKSPACE,
      project_id: "22222222-2222-4222-8222-222222222222",
      checked_at: "2026-11-10T10:00:00Z",
      files: [{ path: ".claude/rules/<b>.md", state: "absent" }, { path: "AGENTS.md", state: "obsolete" }],
    },
  ],
});

describe("project projections section", () => {
  it("renders nothing when no repository is pending", () => {
    expect(projectProjectionsHtml(null, false)).toBe("");
    expect(projectProjectionsHtml({ updates: [] }, false)).toBe("");
  });

  it("asks for confirmation per repository and escapes file names", () => {
    const html = projectProjectionsHtml(status(), false);
    expect(html).toContain(`data-project-projections-apply="${WORKSPACE}"`);
    expect(html).toContain("Confirmer l'écriture dans le dépôt");
    expect(html).toContain("2 fichiers");
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
  });

  it("names the target repository and keeps file paths in the expert details", () => {
    const html = projectProjectionsHtml(status(), false, new Map([[WORKSPACE, "jeu-phare"]]));
    expect(html).toContain("Confirmer l'écriture dans « jeu-phare »");
    expect(html.split('<details class="ds-tech">')[0]).not.toContain("AGENTS.md");
  });

  it("offers no confirmation when nothing can be written", () => {
    const pending = status();
    pending.updates![0]!.files = [{ path: ".claude/rules/a.md", state: "tracked" }];
    pending.updates![0]!.notices = ["Automatisme à approuver : <guard>"];
    const html = projectProjectionsHtml(pending, false);
    expect(html).not.toContain("data-project-projections-apply");
    expect(html).toContain("1 fichier généré enregistré dans Git");
    expect(html).toContain("&lt;guard&gt;");
  });

  it("warns that a locally modified file will be replaced", () => {
    const pending = status();
    pending.updates![0]!.files![0]!.state = "modified";
    expect(projectProjectionsHtml(pending, false)).toContain("dont 1 modifié localement : votre version sera remplacée");
  });

  it("disables the confirmation while an operation runs", () => {
    expect(projectProjectionsHtml(status(), true)).toContain(" disabled");
  });
});
