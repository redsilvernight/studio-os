import { describe, expect, it } from "vitest";
import { filledBrief, taskBriefError, taskBriefFieldsHtml, taskBriefHtml } from "./taskBrief";

describe("cadre d'une tâche", () => {
  it("ne montre que les champs remplis, texte échappé", () => {
    const html = taskBriefHtml({ objective: "Livrer <b>vite</b>", files: ["src/<i>.ts"], acceptance_criteria: [] });
    expect(html).toContain("<dt>Objectif</dt><dd><p>Livrer &lt;b&gt;vite&lt;/b&gt;</p>");
    expect(html).toContain("<li>src/&lt;i&gt;.ts</li>");
    expect(html).not.toContain("Critères d'acceptation");
    expect(taskBriefHtml({ objective: null })).toBe("");
    expect(filledBrief({ objective: "", files: [] })).toEqual({});
  });

  it("chaque champ de saisie a son libellé et son aide", () => {
    const root = taskBriefFieldsHtml("t", { acceptance_criteria: ["Un", "Deux"] });
    for (const key of ["objective", "acceptance_criteria", "files", "source_references", "out_of_scope"]) {
      expect(root).toContain(`for="t-${key}"`);
      expect(root).toContain(`id="t-${key}"`);
    }
    expect(root).toContain(">Un\nDeux</textarea>");
  });

  it("refuse les mêmes dépassements que le serveur", () => {
    expect(taskBriefError({ objective: "x".repeat(2_000), files: Array(20).fill("a") as string[] })).toBeNull();
    expect(taskBriefError({ objective: "x".repeat(2_001) })?.message).toBe("« Objectif » : 2000 caractères au maximum.");
    expect(taskBriefError({ files: Array(21).fill("a") as string[] })?.message).toBe("« Fichiers concernés » : 20 lignes au maximum.");
    expect(taskBriefError({ source_references: ["x".repeat(501)] })?.key).toBe("source_references");
  });
});
