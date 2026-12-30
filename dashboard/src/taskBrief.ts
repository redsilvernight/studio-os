/** Cadre d'une tâche : les mêmes champs sur une tâche et sur une tâche prévue d'un plan. */
import type { components } from "./openapi-schema";
import { dsField } from "./ds/ds";
import { esc } from "./ui";

export type TaskBrief = Pick<
  components["schemas"]["Task"],
  "objective" | "acceptance_criteria" | "files" | "source_references" | "out_of_scope"
>;

interface BriefField {
  key: keyof TaskBrief;
  label: string;
  hint: string;
  /** Longueur du texte, ou d'une ligne de liste. */
  max: number;
  /** Absent = texte libre ; présent = liste d'une entrée par ligne. */
  items?: number;
}

export const BRIEF_FIELDS: readonly BriefField[] = [
  { key: "objective", label: "Objectif", hint: "Le résultat attendu, en une ou deux phrases.", max: 2_000 },
  { key: "acceptance_criteria", label: "Critères d'acceptation", hint: "Un critère par ligne : ce qui doit être vrai quand la tâche est finie.", max: 500, items: 20 },
  { key: "files", label: "Fichiers concernés", hint: "Un fichier ou dossier du projet par ligne.", max: 500, items: 20 },
  { key: "source_references", label: "À consulter", hint: "Un document ou un lien par ligne.", max: 500, items: 10 },
  { key: "out_of_scope", label: "Hors périmètre", hint: "Ce que cette tâche ne doit pas traiter.", max: 2_000 },
];

/** Seuls les champs remplis : un champ vide est absent, comme dans l'API. */
export function filledBrief(source: TaskBrief): TaskBrief {
  return Object.fromEntries(
    BRIEF_FIELDS.map(({ key }) => [key, source[key]] as const).filter(([, value]) => value != null && value.length > 0),
  );
}

export function taskBriefHtml(brief: TaskBrief, omit: readonly (keyof TaskBrief)[] = []): string {
  const filled = filledBrief(brief);
  const rows = BRIEF_FIELDS.filter(({ key }) => filled[key] !== undefined && !omit.includes(key)).map(({ key, label }) => {
    const value = filled[key];
    const body = Array.isArray(value)
      ? `<ul>${value.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`
      : `<p>${esc(value ?? "")}</p>`;
    return `<div><dt>${esc(label)}</dt><dd>${body}</dd></div>`;
  });
  return rows.length === 0 ? "" : `<dl class="task-brief">${rows.join("")}</dl>`;
}

/** Champs de saisie ; `prefix` sert aux identifiants et aux noms du formulaire. */
export function taskBriefFieldsHtml(prefix: string, brief: TaskBrief, disabled = false): string {
  return BRIEF_FIELDS.map(({ key, label, hint, max, items }) => {
    const value = brief[key];
    const text = Array.isArray(value) ? value.join("\n") : (value ?? "");
    return dsField(
      `${prefix}-${key}`,
      `${label} (facultatif)`,
      `<textarea class="ds-textarea" id="FIELD" name="${esc(prefix)}-${key}" rows="3"${items === undefined ? ` maxlength="${max}"` : ""}${disabled ? " disabled" : ""}>${esc(text)}</textarea>`,
      hint,
    );
  }).join("");
}

export function readTaskBrief(data: FormData, prefix: string): Required<TaskBrief> {
  return Object.fromEntries(
    BRIEF_FIELDS.map(({ key, items }) => {
      const text = String(data.get(`${prefix}-${key}`) ?? "").replace(/\r\n/g, "\n").trim();
      return [key, items === undefined ? text : text.split("\n").map((line) => line.trim()).filter(Boolean)];
    }),
  ) as Required<TaskBrief>;
}

export function taskBriefError(brief: TaskBrief): { key: keyof TaskBrief; message: string } | null {
  for (const { key, label, max, items } of BRIEF_FIELDS) {
    const value = brief[key];
    if (items !== undefined && (value?.length ?? 0) > items) {
      return { key, message: `« ${label} » : ${items} lignes au maximum.` };
    }
    const texts = Array.isArray(value) ? value : [value ?? ""];
    if (texts.some((text) => text.length > max)) {
      return { key, message: `« ${label} » : ${max} caractères au maximum${items === undefined ? "" : " par ligne"}.` };
    }
  }
  return null;
}
