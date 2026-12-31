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
  { key: "objective", label: "Objectif", hint: "Le résultat attendu, en une ou deux phrases (2000 caractères au maximum).", max: 2_000 },
  { key: "acceptance_criteria", label: "Terminé quand", hint: "Un critère par ligne, 20 au maximum (500 caractères par ligne).", max: 500, items: 20 },
  { key: "files", label: "Fichiers concernés", hint: "Un fichier ou dossier du projet par ligne, 20 au maximum (500 caractères par ligne).", max: 500, items: 20 },
  { key: "source_references", label: "À consulter", hint: "Un document ou un lien par ligne, 10 au maximum (500 caractères par ligne).", max: 500, items: 10 },
  { key: "out_of_scope", label: "À ne pas faire", hint: "Ce que cette tâche ne doit pas traiter (2000 caractères au maximum).", max: 2_000 },
];

/** Noms des champs que le serveur dit manquants : « Objectif » et « Terminé quand ». */
export function briefFieldNames(keys: readonly string[]): string {
  const names = keys.map((key) => `«\u00a0${BRIEF_FIELDS.find((field) => field.key === key)?.label ?? key}\u00a0»`);
  return new Intl.ListFormat("fr").format(names);
}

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

function fieldText(value: TaskBrief[keyof TaskBrief]): string {
  return Array.isArray(value) ? value.join("\n") : (value ?? "");
}

function fieldValue(text: string, items: number | undefined): string | string[] {
  const clean = text.replace(/\r\n?/g, "\n").trim();
  return items === undefined ? clean : clean.split("\n").map((line) => line.trim()).filter(Boolean);
}

/**
 * Champs de saisie ; `prefix` sert aux identifiants et aux noms du formulaire.
 * `missing` : champs que le serveur attend avant de confier la tâche à un agent.
 */
export function taskBriefFieldsHtml(prefix: string, brief: TaskBrief, disabled = false, missing: readonly string[] = []): string {
  return BRIEF_FIELDS.map(({ key, label, hint, max, items }) => {
    return dsField(
      `${prefix}-${key}`,
      `${label} (${missing.includes(key) ? "à remplir pour un agent" : "facultatif"})`,
      `<textarea class="ds-textarea" id="FIELD" name="${esc(prefix)}-${key}" rows="3"${items === undefined ? ` maxlength="${max}"` : ""}${disabled ? " disabled" : ""}>${esc(fieldText(brief[key]))}</textarea>`,
      hint,
    );
  }).join("");
}

/**
 * Un champ dont le texte n'a pas changé garde sa valeur d'origine : une entrée
 * enregistrée avec un saut de ligne serait sinon découpée sans que personne y touche.
 */
export function readTaskBrief(data: FormData, prefix: string, initial: TaskBrief): Required<TaskBrief> {
  return Object.fromEntries(
    BRIEF_FIELDS.map(({ key, items }) => {
      const value = fieldValue(String(data.get(`${prefix}-${key}`) ?? ""), items);
      const untouched = JSON.stringify(value) === JSON.stringify(fieldValue(fieldText(initial[key]), items));
      return [key, untouched ? (initial[key] ?? value) : value];
    }),
  ) as Required<TaskBrief>;
}

/** `data` et `prefix` retrouvent le numéro de ligne tel qu'il se voit dans le champ. */
export function taskBriefError(brief: TaskBrief, data: FormData, prefix: string): { key: keyof TaskBrief; message: string } | null {
  for (const { key, label, max, items } of BRIEF_FIELDS) {
    const value = brief[key];
    if (items !== undefined && (value?.length ?? 0) > items) {
      return { key, message: `« ${label} » : ${items} lignes au maximum.` };
    }
    const texts = Array.isArray(value) ? value : [value ?? ""];
    const tooLong = texts.find((text) => text.length > max);
    if (tooLong !== undefined) {
      const line = String(data.get(`${prefix}-${key}`) ?? "").split("\n").findIndex((text) => text.trim() === tooLong) + 1;
      return { key, message: `« ${label} » : ${items === undefined ? "" : `la ligne ${line} est trop longue, `}${max} caractères au maximum.` };
    }
  }
  return null;
}
