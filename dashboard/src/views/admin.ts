import type { StudioClient } from "../api";
import { ApiError, apiBaseUrl, parseErrorBody } from "../api";
import type { components } from "../openapi-schema";
import { getToken } from "../auth";
import { dsBadge, dsEmptyState, dsHeroCard, dsPageHeader, dsSkeleton, type DsTone } from "../ds/ds";
import { countOnlineMachines, fetchCanonicalMachines, isDashboardIdentity, type Machine } from "../machinesApi";
import { listRuntimes, type RuntimeRegistration } from "../runtimesApi";
import { listRuntimeBindings, type RuntimeBinding } from "../bindingsApi";
import { getConsumption, type TransferConsumption } from "../transfersApi";
import { humanBytes } from "../transfersFormat";
import { getDesktopShell, refreshDaemon } from "../desktopShell";
import { conditionLabel, daemonLabel, type DaemonSummary } from "../shellStatus";
import { describeError, esc, fmtTime } from "../ui";
import "./admin.css";
import { sfx } from "../format";
import { UI_LABEL } from "../language";
import { loadUiMode, switchUiMode, type UiMode } from "../uiMode";
import { settingsPageHeader, settingsTabsHtml, uiModeSettingHtml } from "./settings";

export { uiModeSettingHtml };

export type AdminResult<T> = { data: T; error?: never } | { data?: never; error: string };

export interface AdminOverviewData {
  checkedAt: string;
  machines: AdminResult<Machine[]>;
  runtimes: AdminResult<RuntimeRegistration[]>;
  bindings: AdminResult<RuntimeBinding[]>;
  queue: AdminResult<components["schemas"]["ReviewQueue"]>;
  storage: AdminResult<TransferConsumption>;
  daemon: AdminResult<DaemonSummary> | null;
}

export interface AdminIndicator {
  title: string;
  value: string;
  detail: string;
  href: string;
  action: string;
  tone: DsTone;
  attention: boolean;
}

export function adminIndicators(data: AdminOverviewData): AdminIndicator[] {
  const unavailable = (title: string, error: string, href: string, action: string): AdminIndicator => ({ title, value: "État inconnu", detail: error, href, action, tone: "warning", attention: true });
  const cards: AdminIndicator[] = [];
  if (data.machines.error !== undefined) cards.push(unavailable("Appareils", data.machines.error, "#/reglages/appareils", "Vérifier les appareils"));
  else {
    const machines = data.machines.data.filter((machine) => !isDashboardIdentity(machine.display_name));
    const offline = machines.filter((machine) => machine.status === "offline");
    const idle = machines.filter((machine) => machine.status === "idle");
    const value = `${countOnlineMachines(machines)} en ligne sur ${machines.length}`;
    const names = offline.slice(0, 3).map((machine) => machine.display_name).join(", ");
    cards.push({ title: UI_LABEL.machines, value, detail: `${machines.length} appareil${sfx(machines.length)} accessible${sfx(machines.length)}, ${idle.length} en veille.${offline.length === 0 ? " Présence remontée par le serveur." : ` À vérifier : ${names}.`}`, href: "#/reglages/appareils", action: "Vérifier les appareils", tone: offline.length > 0 ? "warning" : "success", attention: offline.length > 0 });
  }
  const configErrors = [data.runtimes.error, data.bindings.error].filter((value): value is string => value !== undefined);
  if (configErrors.length > 0) cards.push(unavailable("Moteurs IA", configErrors.join(" · "), "#/reglages/moteurs", "Ouvrir les moteurs IA"));
  else if (data.runtimes.data !== undefined && data.bindings.data !== undefined) {
    const active = data.runtimes.data.filter((runtime) => runtime.status === "active");
    const incomplete = active.filter((runtime) => !runtime.harness_ref || !runtime.provider_ref || !runtime.model_ref);
    const broken = data.bindings.data.filter((binding) => binding.target.runtime_id && !active.some((runtime) => runtime.id === binding.target.runtime_id));
    const missing = active.length === 0 || data.bindings.data.length === 0;
    const attention = missing || incomplete.length > 0 || broken.length > 0;
    const value = active.length === 0
      ? "Aucun moteur actif"
      : `${active.length} moteur${sfx(active.length)} actif${sfx(active.length)}${incomplete.length === 0 ? "" : `, ${incomplete.length} à compléter`}`;
    const details = [
      data.bindings.data.length === 0 ? "Aucune affectation définie." : `${broken.length} affectation${sfx(broken.length)} vers un moteur IA absent ou révoqué.`,
      incomplete.length === 0 ? "" : `${incomplete.length} moteur${sfx(incomplete.length)} à compléter (outil, fournisseur ou modèle).`,
    ].filter((part) => part !== "");
    cards.push({ title: "Moteurs IA", value, detail: details.join(" "), href: broken.length > 0 || data.bindings.data.length === 0 ? "#/reglages/moteurs/affectations" : "#/reglages/moteurs", action: "Ouvrir les moteurs IA", tone: attention ? "warning" : "success", attention });
  }
  if (data.daemon === null) cards.push({ title: "Synchronisation", value: "État local non observé", detail: "La synchronisation des autres appareils n'est pas observable depuis ce navigateur. Consultez l'application sur l'appareil concerné.", href: "#/reglages/application", action: "Voir l'état de l'application", tone: "neutral", attention: false });
  else if (data.daemon.error !== undefined) cards.push(unavailable("Synchronisation", data.daemon.error, "#/reglages/application", "Diagnostiquer l'application"));
  else {
    const daemon = data.daemon.data;
    const health = daemon.kind === "state" ? daemon.health : null;
    const healthy = daemon.kind === "state" && daemon.state === "running" && health?.outboxReplay === "healthy";
    const value = health == null ? daemonLabel(daemon) : healthy ? "Cet appareil : file à jour" : `Cet appareil : ${conditionLabel(health.outboxReplay)}`;
    cards.push({ title: "Synchronisation", value, detail: `Cet appareil uniquement.${health ? ` Observation locale : ${fmtTime(health.observedAt)}.` : " La synchronisation n'a pas été observée."}`, href: "#/reglages/application", action: "Diagnostiquer l'application", tone: healthy ? "success" : "warning", attention: !healthy });
  }
  if (data.queue.error !== undefined) cards.push(unavailable("À valider", data.queue.error, "#/a-valider", "Ouvrir la file À valider"));
  else {
    const keys = new Set(data.queue.data.items.filter((item) => ["ai_work_review", "decision_proposal", "roadmap_proposal"].includes(item.kind)).map((item) => item.kind === "roadmap_proposal" ? `roadmap:${item.project_id}:${item.roadmap_id}` : `${item.kind}:${item.id}`));
    cards.push({ title: "À valider", value: `${keys.size} en attente`, detail: `${keys.size} élément${sfx(keys.size)} attend${keys.size > 1 ? "ent" : ""} un avis. File générée le ${fmtTime(data.queue.data.generated_at)}.`, href: "#/a-valider", action: "Ouvrir la file À valider", tone: keys.size > 0 ? "warning" : "success", attention: keys.size > 0 });
  }
  if (data.storage.error !== undefined) cards.push(unavailable("Stockage", data.storage.error, "#/fichiers", "Gérer les fichiers"));
  else {
    const storage = data.storage.data;
    cards.push({ title: "Stockage", value: `${humanBytes(storage.consumed_bytes)} utilisés sur ${humanBytes(storage.quota_bytes)}`, detail: `${humanBytes(storage.remaining_bytes)} disponibles pour vos fichiers.`, href: "#/fichiers", action: "Gérer les fichiers", tone: storage.remaining_bytes <= 0 ? "warning" : "neutral", attention: storage.remaining_bytes <= 0 });
  }
  return cards;
}

/** Pages de Réglages sans onglet propre : leur accès en deux clics passe par cette liste. */
function otherSettingsHtml(): string {
  return `<section class="ds-panel" aria-label="Autres réglages"><header><h2>Autres réglages</h2></header><div class="body settings-actions">` +
    `<a class="ds-btn" href="#/reglages/dossiers">Dossiers du projet</a> <a class="ds-btn" href="#/reglages/mesures">Mesures d'infrastructure</a></div></section>`;
}

export function adminOverviewHtml(data?: AdminOverviewData, loading = false, mode: UiMode = loadUiMode()): string {
  const indicators = data === undefined ? [] : adminIndicators(data);
  const attention = indicators.filter((item) => item.attention);
  const next = attention[0];
  const hero = dsHeroCard({
    eyebrow: UI_LABEL.administration,
    title: data === undefined ? "Vérifier l'état du système" : attention.length > 0 ? `${attention.length} point${sfx(attention.length)} à vérifier` : "Aucun problème détecté dans les données consultées",
    body: "Les indicateurs concernent les ressources accessibles à votre compte. La synchronisation locale décrit uniquement l'appareil qui exécute l'application.",
    primary: { label: next?.action ?? "Voir les appareils", href: next?.href ?? "#/reglages/appareils" },
  });
  const context = `<section class="admin-indicators" aria-label="Points de contrôle" aria-busy="${loading ? "true" : "false"}">` +
    (data === undefined ? dsSkeleton(5) : indicators.map((item) => `<article class="ds-card admin-indicator"><div class="admin-indicator-head"><h2>${esc(item.title)}</h2>${dsBadge(item.value, item.tone)}</div><p class="ds-list-sub">${esc(item.detail)}</p><a class="ds-btn ds-btn--sm" href="${esc(item.href)}">${esc(item.action)}</a></article>`).join("")) + `</section>`;
  return (
    `<div class="admin">` +
    settingsPageHeader("Réglages", "Votre compte, votre équipe et le fonctionnement de Studi'OS.", "overview") +
    `<div class="admin-main">${hero}<div class="admin-refresh"><p class="ds-list-sub" role="status">${data === undefined ? "Chargement des indicateurs…" : `Consulté le ${esc(fmtTime(data.checkedAt))}. Actualisation manuelle.`}</p><button class="ds-btn" type="button" data-admin-refresh${loading ? " disabled" : ""}>Actualiser</button></div>${context}${otherSettingsHtml()}${uiModeSettingHtml(mode)}</div>` +
    `</div>`
  );
}

export interface AdminContext { client: StudioClient; authed: boolean; now?: () => Date }

export async function loadAdminOverview(ctx: AdminContext): Promise<AdminOverviewData> {
  const settle = async <T>(promise: Promise<T>): Promise<AdminResult<T>> => {
    try { return { data: await promise }; } catch (error) { return { error: describeError(error) }; }
  };
  const machines = async (): Promise<Machine[]> => {
    const rows = await fetchCanonicalMachines(apiBaseUrl(), getToken() ?? "");
    if (rows === null) throw new Error("Présence des appareils indisponible sur ce serveur.");
    return rows;
  };
  const queue = async (): Promise<components["schemas"]["ReviewQueue"]> => {
    const result = await ctx.client.GET("/api/v1/review-queue");
    if (result.response.ok && result.data !== undefined) return result.data;
    throw new ApiError(parseErrorBody(result.response.status, result.error));
  };
  const [machineResult, runtimes, bindings, review, storage, daemon] = await Promise.all([
    settle(machines()), settle(listRuntimes(ctx.client)), settle(listRuntimeBindings(ctx.client)), settle(queue()), settle(getConsumption(ctx.client)), getDesktopShell() === null ? Promise.resolve(null) : settle(refreshDaemon()),
  ]);
  return { checkedAt: (ctx.now?.() ?? new Date()).toISOString(), machines: machineResult, runtimes, bindings, queue: review, storage, daemon };
}

export async function renderAdmin(root: HTMLElement, ctx?: AdminContext): Promise<void> {
  if (ctx === undefined || !ctx.authed) {
    // Desktop : l'adresse du serveur et les mises à jour se règlent sans compte.
    const desktop = getDesktopShell() !== null;
    root.innerHTML =
      (desktop ? settingsTabsHtml("overview") : "") +
      dsPageHeader(UI_LABEL.administration) +
      dsEmptyState(
        UI_LABEL.signIn,
        "Connectez-vous pour consulter les indicateurs et les outils d'administration.",
        desktop ? { label: "Serveur et mises à jour", href: "#/reglages/application" } : undefined,
      );
    return;
  }
  let data: AdminOverviewData | undefined;
  const load = async (): Promise<void> => {
    root.innerHTML = adminOverviewHtml(data, true);
    data = await loadAdminOverview(ctx);
    root.innerHTML = adminOverviewHtml(data);
    root.querySelector("[data-admin-refresh]")?.addEventListener("click", () => { void load(); });
    root.querySelector<HTMLInputElement>("[data-ui-mode-toggle]")?.addEventListener("change", (event) => {
      switchUiMode((event.target as HTMLInputElement).checked ? "expert" : "simple");
    });
  };
  await load();
}
