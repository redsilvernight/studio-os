/**
 * Agents et appareils du projet — second volet de l'onglet Équipe (fiche 28),
 * aussi servi par l'ancienne adresse « Intégration IA » (Expert).
 *
 * Lit GET /api/v1/projects/{id}/ai-integration et n'affiche, par poste, que ce
 * que le poste a lui-même rapporté (verdict, dernier rapport, outils détectés).
 * Le détail des agents vit dans la page Agents, pas ici. Le daemon local
 * resynchronise le bundle IA du dépôt à chaque lancement de tâche : aucune
 * action manuelle n'est proposée, la page ne fait que constater. Verdict grand
 * public en deux états (Prêt / À mettre à jour) ; le verdict détaillé reste
 * lisible sous « Voir comment ».
 */
import type { StudioClient } from "../api";
import {
  getAiIntegrationStatus,
  type AiIntegrationStatus,
  type DesiredIntegration,
  type HarnessReport,
  type ReportedMachineIntegration,
} from "../aiIntegrationApi";
import { dsBadge, dsEmptyState, dsSkeleton } from "../ds/ds";
import { activityLabelFr, isDashboardIdentity } from "../machinesApi";
import { describeError, esc } from "../ui";
import { formatRelative, sfx } from "../format";
import { UI_LABEL } from "../language";

export interface AiIntegrationContext {
  client: StudioClient;
  projectId: string;
}

export interface MachineVerdict {
  label: string;
  tone: "success" | "warning" | "neutral";
  hint: string;
  needsAction: boolean;
}

/** Verdict en une phrase, uniquement à partir de ce que le poste a rapporté. */
export function machineVerdict(machine: ReportedMachineIntegration): MachineVerdict {
  const inSync = machine.bootstrap?.in_sync;
  if (machine.freshness === "never_reported") {
    return {
      label: "Pas encore configuré",
      tone: "neutral",
      hint: "Cet appareil n'a encore rien rapporté pour ce projet.",
      needsAction: true,
    };
  }
  if (machine.project_registered === false) {
    return {
      label: "Projet non enregistré",
      tone: "warning",
      hint: "Le projet n'est pas encore enregistré sur cet appareil.",
      needsAction: true,
    };
  }
  if (inSync === false) {
    return {
      label: "À mettre à jour",
      tone: "warning",
      hint: "La configuration IA de cet appareil n'est plus à jour.",
      needsAction: true,
    };
  }
  if (machine.freshness === "stale") {
    return {
      label: "Rapport ancien",
      tone: "warning",
      hint: "Cet appareil n'a pas donné de nouvelles récemment.",
      needsAction: true,
    };
  }
  if (inSync === true) {
    return { label: "À jour", tone: "success", hint: "La configuration IA de cet appareil est à jour.", needsAction: false };
  }
  return {
    label: "Rapport reçu",
    tone: "neutral",
    hint: "L'appareil a donné de ses nouvelles, sans détail sur sa configuration.",
    needsAction: false,
  };
}

/** « Prêt » seulement si l'appareil a lui-même rapporté une configuration à jour. */
const isReady = (machine: ReportedMachineIntegration): boolean => machineVerdict(machine).label === "À jour";

/** Configuration attendue par le projet, en une ligne (le détail vit dans Agents). */
export function desiredHtml(
  desired: DesiredIntegration | null | undefined,
  desiredError: string | null | undefined,
): string {
  if (desired === null || desired === undefined) {
    if (desiredError !== null && desiredError !== undefined && desiredError !== "") {
      return (
        `<div class="ds-notice ds-notice--danger" role="alert"><strong>Réglage attendu indisponible.</strong> ` +
        `Elle n'a pas pu être calculée (${esc(desiredError)}).</div>`
      );
    }
    return "";
  }
  const agents = (desired.agent_keys ?? []).length;
  const items = Object.values(desired.artifact_counts ?? {}).reduce((sum, n) => sum + n, 0);
  if (agents === 0 && items === 0) return "";
  return (
    `<p class="ds-list-sub">Ce projet attend ${agents} agent${sfx(agents)} ` +
    `et ${items} élément${sfx(items)} de configuration.</p>`
  );
}

const TOOL_NAMES: Record<string, string> = { "claude-code": "Claude Code", opencode: "OpenCode", codex: "Codex" };

function harnessChipHtml(harness: HarnessReport): string {
  if (!harness.detected) return "";
  return dsBadge(TOOL_NAMES[harness.harness_id] ?? harness.harness_id, harness.configured ? "success" : "neutral");
}

/** Un appareil : « Prêt » ou « À mettre à jour » avec « Voir comment », outils détectés, dernier signe de vie. */
export function machineItemHtml(machine: ReportedMachineIntegration, now: number = Date.now()): string {
  const verdict = machineVerdict(machine);
  const presence = activityLabelFr(machine.status, "canonical");
  const lastSeen = formatRelative(machine.reported_at, now);
  const reported = lastSeen === null ? "Aucun signe de vie pour ce projet." : `Dernier signe de vie : ${lastSeen}.`;
  const tools = (machine.harnesses ?? []).map(harnessChipHtml).join(" ");
  const ready = isReady(machine);
  const how = !ready
    ? `<details class="ai-how"><summary>Voir comment</summary><p class="ds-list-sub">${esc(verdict.hint)} ` +
      (machine.bootstrap?.in_sync === false
        ? "Elle se met à jour au prochain lancement d'une tâche sur cet appareil."
        : "Ouvrez le projet depuis l'application Studi'OS sur cet appareil, puis lancez une tâche.") +
      ` <span>Détail : ${esc(verdict.label)}.</span></p></details>`
    : "";
  return (
    `<li class="ai-machine" data-machine="${esc(machine.machine_id)}">` +
    `<div class="ai-machine-head"><div class="grow">` +
    `<div class="ds-list-title">${esc(machine.display_name)}</div>` +
    `<div class="ds-list-sub">${esc(reported)}</div></div>` +
    // Sans heartbeat daté, seul « En ligne » est sûr ; la ligne du dessus donne déjà le dernier signe de vie.
    `${machine.status === "online" ? `${dsBadge(presence.label, presence.tone)} ` : ""}${dsBadge(ready ? "Prêt" : "À mettre à jour", ready ? "success" : "warning")}` +
    `</div>` +
    (tools === "" ? "" : `<div class="ai-machine-tools"><span class="ds-list-sub">Outils IA détectés</span> ${tools}</div>`) +
    how +
    `</li>`
  );
}

/** Corps de l'onglet : le résumé, puis un poste par ligne. */
export function aiIntegrationHtml(status: AiIntegrationStatus): string {
  // L'identité web du tableau de bord n'est pas un appareil (même règle que la page Appareils).
  const machines = (status.machines ?? []).filter((machine) => !isDashboardIdentity(machine.display_name));
  const ready = machines.filter(isReady).length;
  const summary =
    machines.length === 0
      ? ""
      : `<p class="ai-summary"><strong>${ready} appareil${sfx(ready)} sur ${machines.length}</strong> ${ready > 1 ? "sont prêts" : "est prêt"}.</p>`;
  const body =
    machines.length === 0
      ? dsEmptyState(
          "Aucun appareil n'a encore donné de nouvelles",
          "Quand un appareil de l'équipe travaillera sur ce projet, son état apparaîtra ici.",
        )
      : `<ul class="ds-list">${machines.map(machineItemHtml).join("")}</ul>`;
  return (
    summary +
    desiredHtml(status.desired, status.desired_error) +
    `<section class="workspace-section" aria-label="${esc(UI_LABEL.machines)}">${body}</section>`
  );
}

function panelHtml(body: string): string {
  return (
    `<section class="ds-panel" aria-label="Agents et appareils"><header><h2>Agents et appareils</h2></header>` +
    `<div class="body">${body}</div></section>`
  );
}

function bind(root: HTMLElement, ctx: AiIntegrationContext): void {
  root.querySelector<HTMLButtonElement>("[data-refresh]")?.addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    void renderAiIntegrationInto(root, ctx);
  });
}

export async function renderAiIntegrationInto(root: HTMLElement, ctx: AiIntegrationContext): Promise<void> {
  root.innerHTML = panelHtml(dsSkeleton(3));
  try {
    const status = await getAiIntegrationStatus(ctx.client, ctx.projectId);
    root.innerHTML = panelHtml(
      aiIntegrationHtml(status) +
        `<div class="ai-refresh"><button type="button" class="ds-btn" data-refresh>Actualiser</button></div>`,
    );
    bind(root, ctx);
  } catch (error) {
    root.innerHTML = panelHtml(
      `<div class="ds-notice ds-notice--danger" role="alert"><strong>Agents et appareils indisponibles.</strong> ${esc(describeError(error))}</div>`,
    );
  }
}
