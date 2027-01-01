/**
 * Fiche tâche « Type et qualité » : ce qui rend une tâche terminée comparable à
 * une autre (`/api/v1/tasks/{id}/profile`). Une personne peut corriger le type.
 */
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { dsField, dsNotify, dsSectionHeader, dsSkeleton } from "../ds/ds";
import type { components } from "../openapi-schema";
import type { Task } from "../tasksApi";
import { describeError, esc } from "../ui";

export type TaskProfile = components["schemas"]["TaskProfile"];
type TaskKind = components["schemas"]["TaskKind"];

const KINDS: Record<TaskKind, string> = {
  fix: "Correction",
  screen: "Interface",
  api: "Serveur",
  game: "Jeu",
  infra: "Infrastructure",
  code: "Logiciel",
  asset_2d: "Image 2D",
  asset_3d: "Modèle 3D",
  sound: "Son",
  documentation: "Documentation",
  release: "Publication",
  audit: "Audit et mesure",
  unknown: "Inconnu",
};
const SIZES: Record<TaskProfile["size"], string> = {
  small: "petite (3 fichiers au plus)",
  medium: "moyenne (4 à 10 fichiers)",
  large: "grande (plus de 10 fichiers)",
  unknown: "inconnue",
};
const QUALITY: [keyof TaskProfile["quality"], string][] = [
  ["reviews", "Reviews"],
  ["changes_requested", "Corrections demandées"],
  ["failed_checks", "Contrôles échoués"],
  ["reopenings", "Réouvertures"],
  ["linked_fixes", "Corrections liées"],
];

const AUTO = "auto";

function section(body: string): string {
  return `<section class="task-detail-section" aria-label="Type et qualité">${dsSectionHeader("Type et qualité")}${body}</section>`;
}

function taskProfileHtml(profile: TaskProfile, canWrite: boolean): string {
  const area = profile.fixed_area && profile.fixed_area !== "unknown" ? ` · ${KINDS[profile.fixed_area]}` : "";
  const source = profile.kind_is_human ? "choisi par une personne" : "trouvé automatiquement";
  const options = Object.entries(KINDS)
    .map(([value, label]) => {
      const selected = profile.kind_is_human && value === profile.kind ? " selected" : "";
      return `<option value="${value}"${selected}>${label}</option>`;
    })
    .join("");
  const control = canWrite
    ? dsField(
        "task-kind",
        "Corriger le type",
        `<select class="ds-select" id="FIELD" data-task-kind><option value="${AUTO}">Automatique</option>${options}</select>`,
        "Sert à comparer le coût de tâches semblables.",
      ) + `<button class="ds-btn ds-btn--sm" type="button" data-kind-save>Enregistrer le type</button>`
    : "";
  const quality = QUALITY.map(
    ([key, label]) => `<li class="ds-list-item"><span class="grow">${label}</span><b>${profile.quality[key] ?? "inconnu"}</b></li>`,
  ).join("");
  return section(
    `<p>Type : <b>${KINDS[profile.kind]}${area}</b> <span class="ds-list-sub">(${source})</span> · Taille : ${SIZES[profile.size]}</p>` +
      `${control}<ul class="ds-list">${quality}</ul>`,
  );
}

/** Charge puis branche la section dans `host` ; son échec n'efface pas la fiche. */
export async function mountTaskProfile(
  host: HTMLElement,
  client: StudioClient,
  task: Task,
  canWrite: boolean,
): Promise<void> {
  const params = { params: { path: { task_id: task.id } } };
  const show = (profile: TaskProfile): void => {
    host.innerHTML = taskProfileHtml(profile, canWrite);
    const select = host.querySelector<HTMLSelectElement>("[data-task-kind]");
    const save = host.querySelector<HTMLButtonElement>("[data-kind-save]");
    save?.addEventListener("click", () => {
      if (select === null) return;
      save.disabled = true;
      const kind = select.value === AUTO ? null : (select.value as TaskKind);
      void client
        .PUT("/api/v1/tasks/{task_id}/kind", { ...params, body: { kind } })
        .then((result) => {
          if (result.data === undefined) throw new ApiError(parseErrorBody(result.response.status, result.error));
          show(result.data);
          dsNotify("Type enregistré.", "success");
        })
        .catch((error: unknown) => {
          show(profile);
          dsNotify(`Type non enregistré : ${describeError(error)}`, "danger");
        })
        .finally(() => host.querySelector<HTMLButtonElement>("[data-kind-save]")?.focus());
    });
  };
  host.innerHTML = section(dsSkeleton(2));
  try {
    const result = await client.GET("/api/v1/tasks/{task_id}/profile", params);
    if (result.data === undefined) throw new ApiError(parseErrorBody(result.response.status, result.error));
    show(result.data);
  } catch (error) {
    host.innerHTML = section(
      `<div class="ds-notice ds-notice--warning" role="status">Type et qualité indisponibles — ${esc(describeError(error))}</div>` +
        `<button class="ds-btn ds-btn--sm" type="button" data-profile-retry>Réessayer</button>`,
    );
    host.querySelector("[data-profile-retry]")?.addEventListener("click", () => {
      void mountTaskProfile(host, client, task, canWrite);
    });
  }
}
