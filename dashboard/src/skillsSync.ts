/**
 * Indicateur permanent de synchronisation de la Library (Desktop) : état courant
 * du démon (`skills.status`), notification à la fin d'une synchro qui a changé
 * quelque chose ou échoué, détail et actions (différences, réessayer).
 * Les messages affichés sont fixes : jamais le texte brut du démon.
 */
import { closeDsDialog, dsModalHtml, dsNotify, dsTechDetails, openDsDialog } from "./ds/ds";
import { alertStack, dsPersistentNotice } from "./ds/lot1";
import { esc } from "./ui";
import { harnessErrorMessage } from "./harnessApi";
import type { Platform } from "./platform";
import {
  applyProjectProjections,
  getProjectProjectionsStatus,
  projectProjectionsHtml,
  type ProjectProjectionsStatus,
} from "./projectProjections";
import {
  applySkills,
  awaitsFiles,
  configureSkillsSync,
  getSkillsSyncStatus,
  previewSkills,
  skillsApplyErrorMessage,
  skillsPreviewErrorMessage,
  SYNC_STATE_LABELS,
  SYNC_STATE_LEVELS,
  SYNC_STATE_MESSAGES,
  syncNotices,
  syncStateMessage,
  type SkillsSyncStatus,
  type SkillsPreviewResult,
  type SkillResolution,
} from "./skillsApi";
import { sfx } from "./format";

const NOTIFIED_KEY = "studio.skills-sync.notified";
const RUNNING_POLL_MS = 3000;
const IDLE_POLL_MS = 60000;
const DIALOG_ID = "skills-sync-dialog";
const ALERT_ID = "skills-sync-alert";
const SKILLS_CALL_TIMEOUT_MS = 30000;
const TIMEOUT = Symbol("timeout");

let timer: ReturnType<typeof setTimeout> | null = null;
let current: SkillsSyncStatus | null = null;
let projectUpdates: ProjectProjectionsStatus | null = null;
let projectFolders = new Map<string, string>();
let unavailable = false;
let busy = false;
let preview: SkillsPreviewResult | null = null;
let previewLoading = false;
let previewIssue = "";
let operationNote = "";
let operationIssue = "";
let confirming = false;
let previewGeneration = 0;
let contentRequest = 0;
const choices = new Map<string, "local" | "library" | "publish">();

type PreviewEntry = NonNullable<SkillsPreviewResult["skills"]>[number];
export type EntryKind = NonNullable<PreviewEntry["kind"]>;

const KIND_LABELS: Record<EntryKind, string> = { skill: "Compétence", rule: "Règle", agent: "Profil d'agent" };

function withDeadline<T>(work: Promise<T>): Promise<T | typeof TIMEOUT> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<typeof TIMEOUT>((resolve) => {
    deadline = setTimeout(() => resolve(TIMEOUT), SKILLS_CALL_TIMEOUT_MS);
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(deadline));
}

function entryKind(entry: PreviewEntry): EntryKind {
  return entry.kind ?? "skill";
}

function entryId(entry: PreviewEntry): string {
  return `${entryKind(entry)}:${entry.stable_key}`;
}

function targetPath(entry: PreviewEntry, harness: string): string {
  const key = entry.stable_key;
  const root = harness === "agents" ? ".agents" : ".claude";
  const kind = entryKind(entry);
  if (kind === "rule") return `${root}/rules/${key}.md`;
  if (kind === "agent") return harness === "agents" ? `.agents/definitions/${key}.md` : `.claude/agents/${key}.md`;
  return `${root}/skills/${key}/SKILL.md`;
}

function unreadablePaths(entry: PreviewEntry): string[] {
  return [...entry.diff.matchAll(/^Binary files (.+) and \1 differ$/gm)].map((match) => match[1]!);
}

/** Fichiers réellement différents, lus dans les en-têtes du diff ; à défaut, le fichier principal. */
function changedPaths(entry: PreviewEntry): string[] {
  const headers = [...entry.diff.matchAll(/^(?:--- .+\n\+\+\+ (\..+)\n@@ .*|Same change in (.+))$/gm)].map((match) => (match[1] ?? match[2])!);
  const paths = [...new Set([...headers, ...unreadablePaths(entry)])];
  return paths.length ? paths : entry.targets.filter((target) => target.state !== "current").map((target) => targetPath(entry, target.harness));
}

function pathRows(entry: PreviewEntry, label: string): { label: string; value: string; mono: true }[] {
  return changedPaths(entry).map((value) => ({ label, value, mono: true }));
}

function pendingSkills(plan: SkillsPreviewResult | null): PreviewEntry[] {
  return (plan?.skills ?? []).filter((skill) => skill.targets.some((target) => target.state !== "current"));
}

function diffHtml(diff: string): string {
  return diff.split("\n").map((line) => {
    const kind = line.startsWith("+") && !line.startsWith("+++") ? "added"
      : line.startsWith("-") && !line.startsWith("---") ? "removed" : "context";
    return `<span class="skills-sync-line skills-sync-line--${kind}">${esc(line)}\n</span>`;
  }).join("");
}

function skillRowHtml(skill: PreviewEntry): string {
  const key = skill.stable_key;
  const id = entryId(skill);
  const kind = KIND_LABELS[entryKind(skill)];
  const selected = choices.get(id) ?? "";
  const missing = skill.targets.every((target) => target.state === "missing");
  const local = skill.targets.some((target) => target.state === "locally_modified");
  const unreadable = unreadablePaths(skill);
  const noteId = `skills-sync-unreadable-${id.replace(":", "-")}`;
  const state = local ? "Modifié localement" : missing ? "Absent" : "Mise à jour disponible";
  return `<li class="skills-sync-row" data-skill="${esc(id)}">` +
    `<div class="skills-sync-identity"><strong>${esc(key)}</strong><span class="ds-badge ds-badge--neutral">${kind}</span><span class="ds-badge ds-badge--${local ? "warning" : "neutral"}">${state}</span>` +
    `</div>` +
    `<select class="ds-input" data-skills-choice="${esc(id)}" aria-label="Version à utiliser pour ${kind} ${esc(key)}"${unreadable.length ? ` aria-describedby="${esc(noteId)}"` : ""}${busy || !skill.preview_hash ? " disabled" : ""}>` +
    `<option value=""${selected === "" ? " selected" : ""}>Choisir une version…</option>` +
    `<option value="local"${selected === "local" ? " selected" : ""}${missing ? " disabled" : ""}>Garder ma version</option>` +
    `<option value="library"${selected === "library" ? " selected" : ""}>Prendre celle du studio</option>` +
    (local && !unreadable.length ? `<option value="publish"${selected === "publish" ? " selected" : ""}>Garder la mienne, rien que pour moi</option>` : "") +
    `</select>` +
    (unreadable.length
      ? `<p class="ds-error" id="${esc(noteId)}">Impossible de lire ${unreadable.map((path) => `<code>~/${esc(path)}</code>`).join(", ")} : ce fichier n'est pas enregistré au format UTF-8. ` +
        `Dans votre éditeur, enregistrez-le au format UTF-8 puis cliquez sur « Vérifier de nouveau », ou prenez la version du studio (l'original est d'abord sauvegardé).</p>`
      : "") +
    dsTechDetails(pathRows(skill, "Fichier différent")) +
    `<details class="skills-sync-comparison"><summary>Comparer les versions de ${esc(key)}</summary>` +
    `<div class="skills-sync-legend"><span>− Ma version</span><span>+ Version du studio · v${skill.version}</span></div>` +
    `<pre class="skills-sync-diff"><code>${diffHtml(skill.diff || "Aucune différence.")}</code></pre></details></li>`;
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "jamais";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "jamais" : date.toLocaleString("fr-FR");
}

const PROJECTION_PATHS: readonly [EntryKind, RegExp][] = [
  ["skill", /\/skills\/([^/]+)\//],
  ["rule", /\/rules\/([^/]+)\.md$/],
  ["agent", /\/(?:agents|definitions)\/([^/]+)\.md$/],
];

/** Un élément par ligne : les copies `.agents`/`.claude` et les fichiers d'un même skill sont un seul savoir-faire. */
function nameList(items: readonly string[] | undefined, seen: Set<string>): string {
  const rows: string[] = [];
  for (const path of items ?? []) {
    const match = PROJECTION_PATHS.map(([kind, pattern]) => ({ kind, key: pattern.exec(path)?.[1] })).find((found) => found.key);
    const id = match?.key ? `${match.kind}:${match.key}` : path;
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push(match?.key
      ? `<li>${KIND_LABELS[match.kind]} <strong>${esc(match.key)}</strong> ` +
        `<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-skills-view="${match.kind}" data-skills-key="${esc(match.key)}" ` +
        `aria-label="Voir le contenu : ${KIND_LABELS[match.kind]} ${esc(match.key)}"${busy ? " disabled" : ""}>Voir le contenu</button></li>`
      : `<li>${esc(path)}</li>`);
  }
  return rows.length === 0 ? "" : `<ul>${rows.join("")}</ul>`;
}

/** Conflits sans version à choisir : le studio a retiré l'élément, le fichier modifié ici reste. */
function retiredConflictsHtml(status: SkillsSyncStatus | null, pending: PreviewEntry[]): string {
  if (!preview || status?.state !== "conflicts") return "";
  const paths = (status.conflicts ?? []).filter((path) =>
    !pending.some(({ stable_key: key }) => path.includes(`/${key}/`) || path.includes(`/${key}.`)));
  return paths.length
    ? `<p class="skills-sync-notice">Le studio a retiré ces éléments, mais vous les aviez modifiés : vos fichiers restent sur cet appareil. Supprimez-les si vous n'en avez plus besoin.</p>` +
      `<ul class="skills-sync-list">${paths.map((path) => `<li><code>~/${esc(path)}</code></li>`).join("")}</ul>`
    : "";
}

function syncedListsHtml(status: SkillsSyncStatus | null): string {
  const seen = new Set<string>();
  const added = nameList(status?.added, seen);
  const updated = nameList(status?.updated, seen);
  return (added ? `<h3>Ajoutés</h3>${added}` : "") + (updated ? `<h3>Mis à jour</h3>${updated}` : "");
}

export function skillsIndicatorHtml(status: SkillsSyncStatus | null, failed = false): string {
  const known = status !== null && !failed;
  const level = known ? SYNC_STATE_LEVELS[status.state] : "warn";
  const label = known ? SYNC_STATE_LABELS[status.state] : "Savoir-faire : état indisponible";
  const conflicts = known ? (status.conflicts ?? []).length : 0;
  const updates = known ? (status.updated ?? []).length + (status.added ?? []).length : 0;
  const parts = [
    conflicts > 0 ? `${conflicts} conflit${sfx(conflicts)}` : "",
    updates > 0 ? `${updates} mise${sfx(updates)} à jour` : "",
  ].filter(Boolean);
  const suffix = known && parts.length && status.state !== "up_to_date" ? ` (${parts.join(", ")})` : "";
  return (
    `<button class="app-connection app-connection--${level} app-skills-sync" id="skills-sync" type="button" ` +
    `data-testid="skills-sync" data-state="${known ? status.state : "unavailable"}" ` +
    `aria-haspopup="dialog" aria-controls="${DIALOG_ID}" title="${esc(label + suffix)}">` +
    `<span class="app-connection-dot" aria-hidden="true"></span>` +
    `<span class="app-connection-label">${esc(label + suffix)}</span></button>`
  );
}

function confirmationGroupHtml(group: "replaced" | "kept", title: string, help: string, items: PreviewEntry[]): string {
  if (items.length === 0) return "";
  return `<div data-skills-group="${group}"><h4>${title}</h4><p>${help}</p>` +
    `<ul>${items.map((skill) => `<li><strong>${KIND_LABELS[entryKind(skill)]} ${esc(skill.stable_key)}</strong></li>`).join("")}</ul>` +
    dsTechDetails(items.flatMap((skill) => pathRows(skill, skill.stable_key))) + `</div>`;
}

export function skillsDetailHtml(status: SkillsSyncStatus | null, failed: boolean): string {
  const pending = pendingSkills(preview);
  const count = choices.size;
  const replaced = pending.filter((skill) => choices.get(entryId(skill)) === "library");
  const published = pending.filter((skill) => choices.get(entryId(skill)) === "publish");
  const compatible = pending.every((skill) => Boolean(skill.preview_hash));
  const message = status === null || failed ? SYNC_STATE_MESSAGES.not_synced : syncStateMessage(status);
  const unreadable = !confirming && pending.some((skill) => unreadablePaths(skill).length > 0);
  const recheck = `<button class="ds-btn${unreadable ? "" : " ds-btn--ghost"}" type="button" data-skills-action="refresh"${busy || previewLoading ? " disabled" : ""}>Vérifier de nouveau</button>`;
  const subtitle = pending.length ? `${pending.length} élément${sfx(pending.length)} à vérifier avant la mise à jour` : message;
  const confirmation = confirming
    ? `<section class="skills-sync-confirmation" aria-labelledby="skills-sync-confirm-title"><h3 id="skills-sync-confirm-title">Vérifier les choix</h3>` +
      (replaced.length || published.length ? "" : `<p>Vos versions seront conservées pour cette synchronisation.</p>`) +
      confirmationGroupHtml("replaced", "Remplacés par la version du studio", "Votre version actuelle est d'abord sauvegardée.", replaced) +
      confirmationGroupHtml("kept", "Gardés pour moi", "Votre version devient une version personnalisée, utilisée seulement par vos propres appareils. Les administrateurs du studio peuvent encore la consulter.", published) +
      (pending.length > count ? `<p class="skills-sync-help">Les éléments sans choix restent en attente.</p>` : "") +
      dsTechDetails([{ label: "Sauvegardes", value: "~/.studio-os/backups", mono: true }]) + `</section>` : "";
  return `<div class="skills-sync-content"><p class="skills-sync-subtitle">${esc(subtitle)}</p>` +
    (pending.some((skill) => skill.targets.some((target) => target.state === "locally_modified")) || status?.state === "conflicts"
      ? `<p class="skills-sync-notice">Vos modifications ont été conservées.</p>` : "") +
    (status ? syncNotices(status) : []).map((notice) => `<p class="skills-sync-notice">${esc(notice)}</p>`).join("") +
    (previewLoading ? `<p role="status">Chargement des versions à comparer…</p>` : "") +
    (previewIssue ? `<p class="ds-error" role="alert">${esc(previewIssue)}</p>` : "") +
    (operationIssue ? `<p class="ds-error" role="alert" data-skills-issue>${esc(operationIssue)}</p>` : "") +
    (!compatible ? `<p class="ds-error" role="alert">Mettez à jour l'assistant local pour choisir une version par fichier.</p>` : "") +
    (!confirming && pending.length ? `<h3 class="skills-sync-section-title">Choisissez la version à utiliser</h3><ul class="skills-sync-list">${pending.map(skillRowHtml).join("")}</ul>` : "") +
    retiredConflictsHtml(status, pending) +
    confirmation +
    (operationNote ? `<p class="skills-sync-help" role="status">${esc(operationNote)}</p>` : "") +
    projectProjectionsHtml(projectUpdates, busy, projectFolders) +
    `<details class="skills-sync-technical"><summary>Détails de synchronisation</summary>` +
    `<p>Dernière vérification : ${esc(formatDate(status?.last_check))}<br>Dernière synchronisation réussie : ${esc(formatDate(status?.last_successful_sync))}</p>` +
    syncedListsHtml(status) +
    (status ? `<button class="ds-btn ds-btn--ghost" type="button" data-skills-action="toggle"${busy ? " disabled" : ""}>${status.auto_sync_enabled ? "Désactiver" : "Activer"} la synchronisation automatique</button>` : "") +
    (unreadable ? "" : recheck) + `</details></div>` +
    `<footer class="skills-sync-footer"><span class="skills-sync-progress" aria-live="polite">${count ? `${count} choix prêt${sfx(count)} · ${pending.length - count} en attente` : "Les éléments sans choix restent en attente."}</span>` +
    `<div class="skills-sync-actions">` +
    (unreadable ? recheck : "") +
    (confirming ? `<button class="ds-btn" type="button" data-skills-action="back"${busy ? " disabled" : ""}>Revenir aux choix</button>` : `<button class="ds-btn" type="button" data-ds-close>${pending.length ? "Plus tard" : "Fermer"}</button>`) +
    (pending.length && compatible ? `<button class="ds-btn ds-btn--${confirming && replaced.length ? "danger" : "primary"}" type="button" data-skills-action="${confirming ? "confirm" : "apply"}"${busy || count === 0 || previewLoading ? " disabled" : ""}>${busy ? "Application…" : confirming ? replaced.length ? "Confirmer le remplacement" : "Confirmer les choix" : `Appliquer ${count || "les"} choix`}</button>` : "") +
    (!pending.length && previewIssue ? `<button class="ds-btn ds-btn--primary" type="button" data-skills-action="refresh"${busy || previewLoading ? " disabled" : ""}>Réessayer</button>` : "") +
    `</div></footer>`;
}

/**
 * Identity of what the toast reports. `last_check` changes on every daemon
 * check (each launch), so it must not be part of it: the same conflicts or
 * pending updates are announced once, not at every start. A completed sync
 * stays identified by its own `last_successful_sync`.
 */
export function notificationKey(status: SkillsSyncStatus): string {
  const names = (list?: string[]): string => [...(list ?? [])].sort().join(",");
  const sync = status.state === "updated" ? (status.last_successful_sync ?? "") : "";
  return `${status.state}|${names(status.added)}|${names(status.updated)}|${names(status.conflicts)}|${sync}`;
}

const ALERTS: Partial<Record<SkillsSyncStatus["state"], { tone: "info" | "warning"; title: string; action: string }>> = {
  update_pending: { tone: "info", title: "Mise à jour du savoir-faire à confirmer", action: "Voir les changements" },
  conflicts: { tone: "warning", title: "Savoir-faire : choix à faire", action: "Choisir les versions" },
  not_synced: { tone: "warning", title: "Savoir-faire non synchronisé", action: "Voir le détail" },
};

/**
 * Fiche 18 : une alerte qui demande un geste reste affichée jusqu'à ce que
 * l'état change (choix appliqués, synchro réussie), jamais un toast éphémère.
 */
function syncAlert(platform: Platform, status: SkillsSyncStatus): void {
  const alert = awaitsFiles(status) ? undefined : ALERTS[status.state];
  const existing = document.getElementById(ALERT_ID);
  if (alert === undefined) { existing?.parentElement?.remove(); return; }
  const key = notificationKey(status);
  if (existing?.dataset["key"] === key) return;
  existing?.parentElement?.remove();
  const region = document.createElement("div");
  region.innerHTML = dsPersistentNotice(ALERT_ID, alert.tone, alert.title, syncStateMessage(status));
  const banner = region.firstElementChild as HTMLElement;
  banner.dataset["key"] = key;
  const open = document.createElement("button");
  open.type = "button";
  open.className = "ds-btn ds-btn--sm";
  open.dataset["skillsAlertOpen"] = "";
  open.textContent = alert.action;
  open.addEventListener("click", () => openDetail(platform, open));
  banner.append(open);
  alertStack().append(region);
}

function notifyIfChanged(status: SkillsSyncStatus): void {
  if (!document.getElementById(DIALOG_ID)?.hidden) return;
  if (status.state !== "updated") return;
  const key = notificationKey(status);
  try {
    if (localStorage.getItem(NOTIFIED_KEY) === key) return;
    localStorage.setItem(NOTIFIED_KEY, key);
  } catch {
    // Best effort: a missing storage only means the toast may repeat.
  }
  const count = (status.added ?? []).length + (status.updated ?? []).length;
  dsNotify(`Savoir-faire synchronisé : ${count} élément${sfx(count)} ajouté${sfx(count)} ou mis à jour.`, "success");
  document.getElementById("ds-toast-region")?.lastElementChild?.setAttribute("data-skills-notice", "");
}

function openDetail(platform: Platform, trigger: HTMLElement | null): void {
  if (busy) return;
  document.querySelectorAll("[data-skills-notice]").forEach((notice) => notice.remove());
  contentRequest += 1;
  choices.clear();
  preview = null;
  confirming = false;
  operationNote = "";
  operationIssue = "";
  previewIssue = "";
  previewLoading = true;
  renderDetail(platform);
  openDsDialog(document, DIALOG_ID, trigger);
  void loadPreview(platform);
}

function renderDetail(platform: Platform, focusAction?: string): void {
  const body = document.getElementById(`${DIALOG_ID}-body`);
  if (body === null) return;
  body.innerHTML = skillsDetailHtml(current, unavailable);
  bindActions(platform);
  if (focusAction && !document.getElementById(DIALOG_ID)?.hidden) {
    body.querySelector<HTMLElement>(`[data-skills-action="${focusAction}"]`)?.focus();
  }
}

async function loadPreview(platform: Platform): Promise<void> {
  const generation = ++previewGeneration;
  previewLoading = true;
  previewIssue = "";
  const outcome = await withDeadline(previewSkills(platform)).catch(() => null);
  if (generation !== previewGeneration) return;
  previewLoading = false;
  if (outcome === TIMEOUT) {
    preview = null;
    choices.clear();
    previewIssue = "L'assistant local n'a pas répondu à temps. Il est peut-être occupé : réessayez dans un instant.";
  } else if (outcome?.ok) {
    const previous = new Map((preview?.skills ?? []).map((skill) => [entryId(skill), skill.preview_hash]));
    preview = outcome.value;
    const changed: string[] = [];
    for (const key of choices.keys()) {
      const skill = pendingSkills(preview).find((entry) => entryId(entry) === key);
      if (skill && previous.get(key) === skill.preview_hash) continue;
      choices.delete(key);
      if (skill) changed.push(skill.stable_key);
    }
    if (changed.length) operationIssue = `Ces éléments ont changé depuis votre choix : ${changed.join(", ")}. Comparez de nouveau les versions, puis choisissez encore une version.`;
  } else {
    preview = null;
    choices.clear();
    previewIssue = outcome ? skillsPreviewErrorMessage(outcome.error) : "Impossible de charger les versions. Vérifiez la connexion puis réessayez.";
  }
  confirming = false;
  renderDetail(platform);
  document.querySelector(`#${DIALOG_ID}-body [data-skills-issue]`)?.scrollIntoView({ block: "nearest" });
}

function paint(): void {
  const existing = document.getElementById("skills-sync");
  const holder = document.createElement("template");
  holder.innerHTML = skillsIndicatorHtml(current, unavailable);
  const next = holder.content.firstElementChild;
  if (existing === null || next === null) return;
  existing.innerHTML = next.innerHTML;
  existing.dataset["state"] = (next as HTMLElement).dataset["state"];
  existing.className = next.className;
  existing.title = (next as HTMLElement).title;
}

function bindActions(platform: Platform): void {
  const root = document.getElementById(`${DIALOG_ID}-body`);
  if (root === null) return;
  root.querySelectorAll('[data-skills-action="refresh"]').forEach((button) => button.addEventListener("click", () => {
    if (busy || previewLoading) return;
    confirming = false;
    operationIssue = "";
    previewLoading = true;
    renderDetail(platform);
    void refresh(platform, false).then(() => loadPreview(platform));
  }));
  root.querySelectorAll<HTMLSelectElement>("[data-skills-choice]").forEach((select) => select.addEventListener("change", () => {
    const key = select.dataset["skillsChoice"];
    if (!key) return;
    if (select.value === "local" || select.value === "library" || select.value === "publish") choices.set(key, select.value);
    else choices.delete(key);
    const count = choices.size;
    const apply = root.querySelector<HTMLButtonElement>('[data-skills-action="apply"]');
    if (apply) { apply.disabled = count === 0; apply.textContent = `Appliquer ${count || "les"} choix`; }
    const progress = root.querySelector<HTMLElement>(".skills-sync-progress");
    if (progress) progress.textContent = `${count} choix prêt${sfx(count)} · ${pendingSkills(preview).length - count} en attente`;
  }));
  root.querySelector('[data-skills-action="apply"]')?.addEventListener("click", () => {
    if (busy || choices.size === 0) return;
    confirming = true;
    renderDetail(platform, "confirm");
  });
  root.querySelector('[data-skills-action="back"]')?.addEventListener("click", () => {
    if (busy) return;
    confirming = false;
    renderDetail(platform, "apply");
  });
  root.querySelector('[data-skills-action="confirm"]')?.addEventListener("click", () => {
    if (busy) return;
    const selection: SkillResolution[] = pendingSkills(preview).flatMap((skill) => {
      const choice = choices.get(entryId(skill));
      if (!choice || !skill.preview_hash) return [];
      const kind = entryKind(skill);
      return [{ ...(kind === "skill" ? {} : { kind }), stable_key: skill.stable_key, choice, preview_hash: skill.preview_hash }];
    });
    if (!confirming || selection.length === 0) return;
    busy = true;
    operationNote = "";
    operationIssue = "";
    renderDetail(platform);
    document.getElementById(`${DIALOG_ID}-title`)?.focus();
    void (async () => {
      try {
        const outcome = await applySkills(platform, selection);
        if (!outcome.ok) operationIssue = skillsApplyErrorMessage(outcome.error);
        else {
          const kept = selection.filter((item) => item.choice === "local").length;
          const shared = selection.filter((item) => item.choice === "publish").length;
          const notes = [
            shared ? `${shared} version${sfx(shared)} gardée${sfx(shared)} rien que pour vous.` : "",
            kept ? "Les versions locales conservées restent personnalisées et seront signalées aux prochaines vérifications." : "",
          ].filter(Boolean);
          operationNote = `Choix appliqués. ${notes.join(" ")}`;
          if (document.getElementById(DIALOG_ID)?.hidden) {
            dsNotify("Vos choix de synchronisation ont été appliqués.", "success");
          }
        }
      } catch {
        operationIssue = "Impossible d'appliquer les choix. Vérifiez la connexion puis réessayez.";
      } finally {
        busy = false;
        choices.clear();
        await refresh(platform, false);
        await loadPreview(platform);
        if (!document.getElementById(DIALOG_ID)?.hidden) document.getElementById(`${DIALOG_ID}-title`)?.focus({ preventScroll: operationIssue !== "" });
      }
    })();
  });
  root.querySelectorAll<HTMLElement>("[data-project-projections-apply]").forEach((button) => button.addEventListener("click", () => {
    const workspaceId = button.dataset["projectProjectionsApply"];
    if (busy || !workspaceId) return;
    busy = true;
    renderDetail(platform);
    void (async () => {
      try {
        const outcome = await applyProjectProjections(platform, workspaceId);
        operationNote = outcome.ok
          ? `Dépôt mis à jour : ${outcome.value.written?.length ?? 0} fichier${sfx(outcome.value.written?.length ?? 0)} écrit${sfx(outcome.value.written?.length ?? 0)}.`
          : harnessErrorMessage(outcome.error);
      } catch {
        operationNote = "Impossible d'écrire dans le dépôt. Vérifiez que l'assistant local est démarré puis réessayez.";
      } finally {
        busy = false;
        await refresh(platform, false);
        renderDetail(platform);
      }
    })();
  }));
  root.querySelectorAll<HTMLButtonElement>("[data-skills-view]").forEach((button) => button.addEventListener("click", () => {
    const kind = button.dataset["skillsView"] as EntryKind;
    const key = button.dataset["skillsKey"] ?? "";
    if (button.ariaDisabled === "true") return;
    const request = ++contentRequest;
    const label = button.ariaLabel;
    // `aria-disabled` et non `disabled` : le bouton garde le focus, donc Échap ferme toujours la fenêtre.
    button.ariaDisabled = "true";
    button.ariaLabel = `Ouverture de ${key}…`;
    button.textContent = "Ouverture…";
    void withDeadline(resolveContentHref(kind, key)).catch(() => null).then((href) => {
      button.ariaDisabled = null;
      button.ariaLabel = label;
      button.textContent = "Voir le contenu";
      if (request !== contentRequest || document.getElementById(DIALOG_ID)?.hidden) return;
      if (href === null || href === TIMEOUT) {
        dsNotify(`Impossible d'ouvrir ${key} dans la bibliothèque. Vérifiez votre connexion, puis réessayez.`, "warning");
        return;
      }
      closeDsDialog(document, DIALOG_ID);
      location.hash = href;
    });
  }));
  root.querySelector('[data-skills-action="toggle"]')?.addEventListener("click", () => {
    if (busy) return;
    busy = true;
    renderDetail(platform);
    document.getElementById(`${DIALOG_ID}-title`)?.focus();
    void (async () => {
      try {
        const outcome = await configureSkillsSync(platform, current?.auto_sync_enabled !== true);
        if (!outcome.ok) dsNotify(harnessErrorMessage(outcome.error), "warning");
      } catch { dsNotify("Impossible de modifier la synchronisation automatique.", "warning"); }
      finally { busy = false; await refresh(platform, false); renderDetail(platform); }
    })();
  });
}

/** Faux sans compte : ni indicateur ni alerte (rien ne peut se synchroniser). */
let signedIn: () => boolean = () => true;

export type ContentHrefResolver = (kind: EntryKind, stableKey: string) => Promise<string | null>;
let resolveContentHref: ContentHrefResolver = async () => null;

async function refresh(platform: Platform, notify = true): Promise<void> {
  if (!signedIn()) {
    document.getElementById(ALERT_ID)?.parentElement?.remove();
    return;
  }
  const answer = await withDeadline(getSkillsSyncStatus(platform)).catch(() => null);
  const outcome = answer === TIMEOUT ? null : answer;
  unavailable = outcome === null || !outcome.ok;
  if (outcome?.ok) {
    current = outcome.value;
    syncAlert(platform, outcome.value);
    if (notify) notifyIfChanged(outcome.value);
  }
  const projects = await withDeadline(getProjectProjectionsStatus(platform)).catch(() => null);
  if (projects !== null && projects !== TIMEOUT && projects.ok) {
    projectUpdates = projects.value;
    if ((projects.value.updates ?? []).length > 0) projectFolders = await folderNames(platform);
  }
  paint();
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => void refresh(platform), current?.state === "in_progress" ? RUNNING_POLL_MS : IDLE_POLL_MS);
}

async function folderNames(platform: Platform): Promise<Map<string, string>> {
  const [{ listWorkspaces }, { toWorkspaceViewModel }] = await Promise.all([
    import("./workspaces/api"),
    import("./workspaces/workspaces"),
  ]);
  const listed = await withDeadline(listWorkspaces(platform)).catch(() => null);
  if (listed === null || listed === TIMEOUT || !listed.ok) return projectFolders;
  return new Map(listed.value.flatMap((item) => {
    const view = toWorkspaceViewModel(item);
    return view === null ? [] : [[view.workspaceId, view.folderName] as const];
  }));
}

/** Monte l'indicateur sous la pastille de connexion (Desktop uniquement). */
export function mountSkillsSync(
  platform: Platform,
  isSignedIn: () => boolean = () => true,
  contentHref?: ContentHrefResolver,
): void {
  if (contentHref) resolveContentHref = contentHref;
  if (platform.mode !== "desktop") return;
  signedIn = isSignedIn;
  if (!signedIn()) {
    document.getElementById(ALERT_ID)?.parentElement?.remove();
    return;
  }
  const anchor = document.getElementById("connection-status");
  if (anchor === null || document.getElementById("skills-sync") !== null) return;
  const holder = document.createElement("template");
  holder.innerHTML = skillsIndicatorHtml(current, unavailable);
  anchor.after(...Array.from(holder.content.childNodes));
  document.getElementById("skills-sync")?.addEventListener("click", (event) =>
    openDetail(platform, event.currentTarget as HTMLElement),
  );
  if (document.getElementById(DIALOG_ID) === null) {
    const dialog = document.createElement("template");
    dialog.innerHTML = dsModalHtml({
      id: DIALOG_ID,
      title: "Synchronisation du savoir-faire",
      body: `<div id="${DIALOG_ID}-body"></div>`,
      actions: [],
    });
    document.body.append(...Array.from(dialog.content.childNodes));
    document.querySelector(`#${DIALOG_ID} .ds-modal > .ds-dialog-actions`)?.remove();
  }
  void refresh(platform);
}

/** Test seam: forget the module state. */
export function resetSkillsSyncForTests(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  current = null;
  projectUpdates = null;
  projectFolders = new Map();
  document.getElementById(ALERT_ID)?.parentElement?.remove();
  unavailable = false;
  busy = false;
  preview = null;
  previewLoading = false;
  previewIssue = "";
  operationNote = "";
  operationIssue = "";
  confirming = false;
  previewGeneration += 1;
  choices.clear();
}
