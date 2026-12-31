// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { filledBrief, taskBriefError, taskBriefFieldsHtml, taskBriefHtml, readTaskBrief, type TaskBrief } from "./taskBrief";

function form(initial: TaskBrief, edits: Record<string, string> = {}): FormData {
  document.body.innerHTML = `<form>${taskBriefFieldsHtml("t", initial)}</form>`;
  for (const [key, value] of Object.entries(edits)) document.querySelector<HTMLTextAreaElement>(`#t-${key}`)!.value = value;
  return new FormData(document.querySelector("form")!);
}

const refusal = (brief: TaskBrief): ReturnType<typeof taskBriefError> => taskBriefError(brief, form(brief), "t");

describe("cadre d'une tâche", () => {
  it("ne montre que les champs remplis, texte échappé", () => {
    const html = taskBriefHtml({ objective: "Livrer <b>vite</b>", files: ["src/<i>.ts"], acceptance_criteria: [] });
    expect(html).toContain("<dt>Objectif</dt><dd><p>Livrer &lt;b&gt;vite&lt;/b&gt;</p>");
    expect(html).toContain("<li>src/&lt;i&gt;.ts</li>");
    expect(html).not.toContain("Terminé quand");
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
    expect(root).toContain("Un critère par ligne, 20 au maximum");
  });

  it("refuse les mêmes dépassements que le serveur", () => {
    expect(refusal({ objective: "x".repeat(2_000), files: Array(20).fill("a") as string[] })).toBeNull();
    expect(refusal({ objective: "x".repeat(2_001) })?.message).toBe("« Objectif » : 2000 caractères au maximum.");
    expect(refusal({ files: Array(21).fill("a") as string[] })?.message).toBe("« Fichiers concernés » : 20 lignes au maximum.");
    expect(refusal({ source_references: ["x".repeat(501)] })?.key).toBe("source_references");
  });

  it("donne le numéro de la ligne trop longue tel qu'il se voit, lignes vides comprises", () => {
    const data = form({}, { acceptance_criteria: `\nUn\n\n  ${"x".repeat(501)}` });
    expect(taskBriefError(readTaskBrief(data, "t", {}), data, "t")).toEqual({
      key: "acceptance_criteria",
      message: "« Terminé quand » : la ligne 4 est trop longue, 500 caractères au maximum.",
    });
  });

  it("ne découpe pas une entrée enregistrée avec un saut de ligne tant que le champ n'est pas modifié", () => {
    const stored = { acceptance_criteria: ["Un\r\ndeux", "Trois"], files: ["a\nb"], objective: "x\r\ny " };
    expect(filledBrief(readTaskBrief(form(stored), "t", stored))).toEqual(stored);
    expect(filledBrief(readTaskBrief(form(stored, { files: "a\nb\nc" }), "t", stored))).toEqual({ ...stored, files: ["a", "b", "c"] });
    expect(readTaskBrief(form(stored, { files: "" }), "t", stored).files).toEqual([]);
  });
});
