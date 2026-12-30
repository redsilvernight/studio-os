/**
 * Ce qui attend une décision dans les dépôts du projet (`project_projections.*`).
 * Le démon tient les fichiers générés à jour ; il ne remplace un fichier modifié,
 * ou n'écrit sans synchronisation automatique, qu'après une confirmation explicite.
 */
import { esc } from "./ui";
import { call, type HarnessOutcome } from "./harnessApi";
import type { Platform } from "./platform";
import type {
  ProjectProjectionsApplyResult,
  ProjectProjectionsStatus,
} from "./platform/generated/local-contracts.generated";
import { sfx } from "./format";

export type { ProjectProjectionsApplyResult, ProjectProjectionsStatus };

export function getProjectProjectionsStatus(platform: Platform): Promise<HarnessOutcome<ProjectProjectionsStatus>> {
  return call(platform, "project_projections.status", {});
}

export function applyProjectProjections(
  platform: Platform,
  workspaceId: string,
): Promise<HarnessOutcome<ProjectProjectionsApplyResult>> {
  return call(platform, "project_projections.apply", { workspace_id: workspaceId, confirmed: true });
}

const FILE_STATE_LABELS = { absent: "à créer", obsolete: "à mettre à jour", modified: "modifié localement", tracked: "suivi par Git, jamais modifié ici" } as const;

/** `folders` : nom du dossier de chaque espace (workspace_id → nom), pour nommer le dépôt visé. */
export function projectProjectionsHtml(
  status: ProjectProjectionsStatus | null,
  busy: boolean,
  folders: ReadonlyMap<string, string> = new Map(),
): string {
  const updates = status?.updates ?? [];
  if (updates.length === 0) return "";
  const items = updates.map((update) => {
    const all = update.files ?? [];
    const files = all.map((file) => `<li>${esc(file.path)} — ${FILE_STATE_LABELS[file.state]}</li>`).join("");
    const writable = all.filter((file) => file.state !== "tracked").length;
    const modified = all.filter((file) => file.state === "modified").length;
    const tracked = all.length - writable;
    const notices = (update.notices ?? []).map((notice) => `<li>${esc(notice)}</li>`).join("");
    const folder = folders.get(update.workspace_id);
    const target = folder ? `« ${esc(folder)} »` : "le dépôt";
    return `<li class="project-projections-item">` +
      (writable
        ? `<p>${writable} fichier${sfx(writable)} à écrire dans ${target}${modified ? `, dont ${modified} modifié${sfx(modified)} localement : votre version sera remplacée` : ""}.</p>`
        : `<p>À vérifier dans ${target} :</p>`) +
      (tracked ? `<p>${tracked} fichier${sfx(tracked)} généré${sfx(tracked)} enregistré${sfx(tracked)} dans Git : Studio OS n'y touche pas.</p>` : "") +
      (notices ? `<ul>${notices}</ul>` : "") +
      (files ? `<details class="ds-tech"><summary>Fichiers concernés</summary><ul>${files}</ul></details>` : "") +
      (writable ? `<button class="ds-btn ds-btn--primary" type="button" data-project-projections-apply="${esc(update.workspace_id)}"${busy ? " disabled" : ""}>Confirmer l'écriture dans ${target}</button>` : "") +
      `</li>`;
  }).join("");
  return `<h3 class="skills-sync-section-title">Dépôts du projet à vérifier</h3>` +
    `<p class="skills-sync-help">La synchronisation automatique tient à jour les fichiers générés dans chaque copie de travail du dépôt. Un fichier que vous avez modifié n'est remplacé qu'après votre confirmation.</p>` +
    `<ul class="skills-sync-list" data-project-projections>${items}</ul>`;
}
