/**
 * Fiche tâche « Tâches en rapport » (maquette Atelier) : liens facultatifs
 * entre tâches d'un projet (`/api/v1/tasks/{id}/links`), jamais bloquants.
 */
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import {
  closeDsDialog,
  dsEmptyState,
  dsField,
  dsModalHtml,
  dsSectionHeader,
  dsSkeleton,
  focusDsErrorBox,
  openDsDialog,
} from "../ds/ds";
import type { components } from "../openapi-schema";
import { taskStatusLabel } from "../taskStatus";
import { listTasks, TASK_PAGE_LIMIT, type Task } from "../tasksApi";
import { describeError, esc } from "../ui";

export type TaskLink = components["schemas"]["TaskLink"];
type TaskLinkKind = components["schemas"]["TaskLinkKind"];

const DIALOG_ID = "task-link-dialog";

function section(body: string): string {
  return `<section class="task-detail-section" aria-label="Tâches en rapport">${dsSectionHeader("Tâches en rapport")}${body}</section>`;
}

function taskLinksLoadingHtml(): string {
  return section(dsSkeleton(2));
}

function taskLinksErrorHtml(message: string): string {
  return section(
    `<div class="ds-notice ds-notice--warning" role="status">Tâches en rapport indisponibles — ${esc(message)}</div>` +
      `<button class="ds-btn ds-btn--sm" type="button" data-links-retry>Réessayer</button>`,
  );
}

/** Le lien vu depuis la tâche affichée. */
function linkRowHtml(taskId: string, link: TaskLink, tasks: Task[], canWrite: boolean): string {
  const outgoing = link.from_task_id === taskId;
  const otherId = outgoing ? link.to_task_id : link.from_task_id;
  const other = tasks.find((task) => task.id === otherId);
  const title = other?.title ?? "Tâche non chargée";
  const [label, hint] =
    link.kind === "related"
      ? ["Liée", "Même sujet"]
      : outgoing
        ? ["Suit", "Cette tâche la suit"]
        : ["Suivie par", "Elle vient après cette tâche"];
  return (
    `<li class="ds-list-item"><span class="ds-badge">${label}</span>` +
    `<div class="grow"><div class="ds-list-title"><a href="#/taches/${esc(otherId)}">${esc(title)}</a></div>` +
    `<div class="ds-list-sub">${hint}${other ? ` · ${esc(taskStatusLabel(other.status))}` : ""}</div></div>` +
    (canWrite
      ? `<button class="ds-btn ds-btn--sm" type="button" data-link-remove="${esc(link.id)}" aria-label="Retirer le lien avec ${esc(title)}">Retirer</button>`
      : "") +
    `</li>`
  );
}

/** Tâches qu'on peut encore lier : ni elle-même, ni déjà en rapport. */
export function linkCandidates(taskId: string, links: TaskLink[], tasks: Task[], query: string): Task[] {
  const taken = new Set([taskId, ...links.flatMap((link) => [link.from_task_id, link.to_task_id])]);
  const needle = query.trim().toLocaleLowerCase("fr");
  return tasks.filter((task) => !taken.has(task.id) && task.title.toLocaleLowerCase("fr").includes(needle));
}

const MAX_RESULTS = 20;

function resultsHtml(candidates: Task[]): string {
  if (candidates.length === 0) return `<p class="ds-list-sub">Aucune tâche trouvée.</p>`;
  const rows = candidates
    .slice(0, MAX_RESULTS)
    .map(
      (task) =>
        `<li class="ds-list-item"><label class="grow"><input type="radio" name="to_task_id" value="${esc(task.id)}" /> ` +
        `${esc(task.title)} <span class="ds-list-sub">${esc(taskStatusLabel(task.status))}</span></label></li>`,
    )
    .join("");
  const more =
    candidates.length > MAX_RESULTS
      ? `<p class="ds-list-sub">${MAX_RESULTS} résultats sur ${candidates.length} : précisez le titre.</p>`
      : "";
  return `<ul class="ds-list">${rows}</ul>${more}`;
}

function dialogHtml(candidates: Task[]): string {
  return dsModalHtml({
    id: DIALOG_ID,
    title: "Lier une tâche",
    body:
      `<form id="task-link-form" novalidate>` +
      dsField(
        "task-link-kind",
        "Type de lien",
        `<select class="ds-select" id="FIELD" name="kind"><option value="follows">Suit (vient après)</option><option value="related">Liée (même sujet)</option></select>`,
      ) +
      dsField(
        "task-link-search",
        "Tâche",
        `<input class="ds-input" id="FIELD" type="search" autocomplete="off" />`,
        "Recherche par titre dans ce projet.",
      ) +
      `<fieldset class="task-links-results"><legend class="ds-list-sub">Résultats</legend><div data-link-results>${resultsHtml(candidates)}</div></fieldset>` +
      `<div class="ds-field-error" data-link-error role="alert" hidden></div>` +
      `<div class="ds-dialog-actions"><button class="ds-btn" type="button" data-ds-close>Annuler</button>` +
      `<button class="ds-btn ds-btn--primary" type="submit">Ajouter le lien</button></div></form>`,
  });
}

export function taskLinksHtml(taskId: string, links: TaskLink[], tasks: Task[], canWrite: boolean): string {
  const list =
    links.length === 0
      ? dsEmptyState("Aucune tâche en rapport", "Les liens sont facultatifs.")
      : `<ul class="ds-list">${links.map((link) => linkRowHtml(taskId, link, tasks, canWrite)).join("")}</ul>`;
  const add = canWrite
    ? `<button class="ds-btn ds-btn--sm" type="button" data-link-add>Lier une tâche</button>` +
      `<div class="ds-field-error" data-links-msg role="alert" hidden></div>` +
      dialogHtml(linkCandidates(taskId, links, tasks, ""))
    : "";
  return section(list + add);
}

function linkErrorText(error: unknown): string {
  if (error instanceof ApiError && error.errorCode === "dependency_cycle") {
    return "Ce lien n’a pas été ajouté : les deux tâches se suivraient l’une l’autre. Choisissez une autre tâche.";
  }
  return describeError(error);
}

async function listLinks(client: StudioClient, taskId: string): Promise<TaskLink[]> {
  const result = await client.GET("/api/v1/tasks/{task_id}/links", { params: { path: { task_id: taskId } } });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

async function allProjectTasks(client: StudioClient, projectId: string): Promise<Task[]> {
  const all: Task[] = [];
  for (let offset = 0; ; offset += TASK_PAGE_LIMIT) {
    const page = await listTasks(client, { projectId, offset });
    all.push(...page);
    if (page.length < TASK_PAGE_LIMIT) return all;
  }
}

/** Charge puis branche la section dans `host` ; son échec n'efface pas la fiche. */
export async function mountTaskLinks(
  host: HTMLElement,
  client: StudioClient,
  task: Task,
  canWrite: boolean,
  focusAdd = false,
): Promise<void> {
  host.innerHTML = taskLinksLoadingHtml();
  let links: TaskLink[];
  let tasks: Task[];
  try {
    [links, tasks] = await Promise.all([listLinks(client, task.id), allProjectTasks(client, task.project_id)]);
  } catch (error) {
    host.innerHTML = taskLinksErrorHtml(describeError(error));
    host.querySelector("[data-links-retry]")?.addEventListener("click", () => {
      void mountTaskLinks(host, client, task, canWrite);
    });
    return;
  }
  host.innerHTML = taskLinksHtml(task.id, links, tasks, canWrite);
  const add = host.querySelector<HTMLButtonElement>("[data-link-add]");
  if (add === null) return;
  if (focusAdd) add.focus();
  add.addEventListener("click", () => {
    // Réouverture : ni l'ancienne recherche ni l'ancienne erreur.
    host.querySelector<HTMLFormElement>("#task-link-form")?.reset();
    const error = host.querySelector<HTMLElement>("[data-link-error]");
    if (error !== null) error.hidden = true;
    const list = host.querySelector<HTMLElement>("[data-link-results]");
    if (list !== null) list.innerHTML = resultsHtml(linkCandidates(task.id, links, tasks, ""));
    openDsDialog(host, DIALOG_ID, add);
  });

  const search = host.querySelector<HTMLInputElement>("#task-link-search");
  const results = host.querySelector<HTMLElement>("[data-link-results]");
  search?.addEventListener("input", () => {
    if (results === null) return;
    const picked = results.querySelector<HTMLInputElement>("input:checked")?.value;
    results.innerHTML = resultsHtml(linkCandidates(task.id, links, tasks, search.value));
    for (const radio of results.querySelectorAll<HTMLInputElement>("input")) radio.checked = radio.value === picked;
  });

  const show = (selector: string, message: string): void => {
    const box = host.querySelector<HTMLElement>(selector);
    if (box === null) return;
    box.textContent = message;
    box.hidden = false;
    focusDsErrorBox(box);
  };

  const form = host.querySelector<HTMLFormElement>("#task-link-form");
  let busy = false;
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    const target = form.querySelector<HTMLInputElement>('input[name="to_task_id"]:checked');
    if (target === null) {
      show("[data-link-error]", "Choisissez une tâche.");
      return;
    }
    const kind = (form.querySelector<HTMLSelectElement>("#task-link-kind")?.value ?? "follows") as TaskLinkKind;
    busy = true;
    void client
      .POST("/api/v1/tasks/{task_id}/links", {
        params: { path: { task_id: task.id } },
        body: { to_task_id: target.value, kind },
      })
      .then(async (result) => {
        if (!result.response.ok) throw new ApiError(parseErrorBody(result.response.status, result.error));
        closeDsDialog(host, DIALOG_ID);
        await mountTaskLinks(host, client, task, canWrite, true);
      })
      .catch((error: unknown) => show("[data-link-error]", linkErrorText(error)))
      .finally(() => {
        busy = false;
      });
  });

  host.querySelectorAll<HTMLButtonElement>("[data-link-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      const link = links.find((item) => item.id === button.dataset["linkRemove"]);
      if (link === undefined) return;
      button.disabled = true;
      // La suppression d'un `follows` se fait depuis sa tâche d'origine.
      void client
        .DELETE("/api/v1/tasks/{task_id}/links/{other_task_id}", {
          params: {
            path: { task_id: link.from_task_id, other_task_id: link.to_task_id },
            query: { kind: link.kind },
          },
        })
        .then(async (result) => {
          if (!result.response.ok) throw new ApiError(parseErrorBody(result.response.status, result.error));
          await mountTaskLinks(host, client, task, canWrite, true);
        })
        .catch((error: unknown) => {
          button.disabled = false;
          show("[data-links-msg]", describeError(error));
        });
    });
  });
}
