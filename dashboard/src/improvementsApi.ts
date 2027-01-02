/**
 * Suggestions d'amélioration (P02) : le serveur décide des droits et des états,
 * l'écran ne fait que lire, puis relire après chaque action.
 * Le compte de l'abonnement vient du poste (pont local), jamais du serveur.
 */
import type { StudioClient } from "./api";
import { ApiError, parseErrorBody } from "./api";
import { call, type HarnessOutcome } from "./harnessApi";
import type { components } from "./openapi-schema";
import type { Platform } from "./platform";
import type { ImprovementAccountView } from "./platform/generated/local-contracts.generated";

export type Improvement = components["schemas"]["Improvement"];
export type ImprovementSummary = components["schemas"]["ImprovementSummary"];
export type ImprovementTotals = components["schemas"]["ImprovementTotals"];
export type ImprovementCreate = components["schemas"]["ImprovementCreate"];
export type ImprovementUpdate = components["schemas"]["ImprovementUpdate"];
export type ImprovementScope = ImprovementCreate["scope"];
export type ImprovementState = ImprovementSummary["state"];
export type DefinitionText = components["schemas"]["DefinitionText"];
export type { ImprovementAccountView };
export type ImprovementTrial = NonNullable<ImprovementAccountView["trial"]>;

export interface ImprovementPage {
  items: ImprovementSummary[];
  total: number;
}

const PAGE_SIZE = 50;

async function unwrap<T>(promise: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const { data, error, response } = await promise;
  if (response.ok && data !== undefined) return data;
  throw new ApiError(parseErrorBody(response.status, error));
}

export async function listImprovements(
  client: StudioClient,
  query: { scope?: ImprovementScope; state?: ImprovementState; alert?: boolean; offset?: number; limit?: number },
): Promise<ImprovementPage> {
  const page = await unwrap(client.GET("/api/v1/improvements", { params: { query: { limit: PAGE_SIZE, ...query } } }));
  return { items: page.items, total: page.total ?? page.items.length };
}

/** Une seule lecture, à l'ouverture d'un écran ; illisible, elle n'alerte pas. */
export async function countAlerts(client: StudioClient): Promise<number> {
  return listImprovements(client, { alert: true, limit: 1 }).then((page) => page.total, () => 0);
}

const at = (id: string) => ({ params: { path: { improvement_id: id } } });

export function getImprovement(client: StudioClient, id: string): Promise<Improvement> {
  return unwrap(client.GET("/api/v1/improvements/{improvement_id}", at(id)));
}

export function getImprovementTotals(client: StudioClient): Promise<ImprovementTotals> {
  return unwrap(client.GET("/api/v1/improvements/totals"));
}

export function approveImprovement(client: StudioClient, row: Improvement, confirmWarning: boolean): Promise<Improvement> {
  const body = { expected_version: row.version, confirm_warning: confirmWarning };
  return unwrap(client.POST("/api/v1/improvements/{improvement_id}/approve", { ...at(row.id), body }));
}

export function refuseImprovement(client: StudioClient, row: Improvement, reason: string): Promise<Improvement> {
  const body = { expected_version: row.version, reason };
  return unwrap(client.POST("/api/v1/improvements/{improvement_id}/refuse", { ...at(row.id), body }));
}

/** La bibliothèque revient aussitôt ; un réglage ou un dépôt attend son poste. */
export function revertImprovement(client: StudioClient, row: Improvement): Promise<Improvement> {
  return unwrap(client.POST("/api/v1/improvements/{improvement_id}/revert", { ...at(row.id), body: { expected_version: row.version } }));
}

export function deferImprovement(client: StudioClient, row: Improvement, until: string): Promise<Improvement> {
  const body = { expected_version: row.version, until };
  return unwrap(client.POST("/api/v1/improvements/{improvement_id}/defer", { ...at(row.id), body }));
}

export function reopenImprovement(client: StudioClient, row: Improvement): Promise<Improvement> {
  return unwrap(client.POST("/api/v1/improvements/{improvement_id}/reopen", { ...at(row.id), body: { expected_version: row.version } }));
}

export function editImprovement(client: StudioClient, row: Improvement, change: Omit<ImprovementUpdate, "expected_version">): Promise<Improvement> {
  return unwrap(client.PATCH("/api/v1/improvements/{improvement_id}", { ...at(row.id), body: { expected_version: row.version, ...change } }));
}

export function shareImprovement(client: StudioClient, id: string, body: ImprovementCreate): Promise<Improvement> {
  return unwrap(client.POST("/api/v1/improvements/{improvement_id}/share", { ...at(id), body }));
}

/** Compte de l'abonnement, tenu par le poste : absent hors de l'application Desktop. */
export function getImprovementAccount(platform: Platform): Promise<HarnessOutcome<ImprovementAccountView>> {
  return call(platform, "improvement.get_account", {});
}

export function resumeImprovements(platform: Platform): Promise<HarnessOutcome<ImprovementAccountView>> {
  return call(platform, "improvement.resume", { confirmed: true });
}

export function setAnalyst(platform: Platform, enabled: boolean): Promise<HarnessOutcome<ImprovementAccountView>> {
  return call(platform, "improvement.set_analyst", { enabled, confirmed: true });
}

export function decideTrial(platform: Platform, trialId: string, accepted: boolean): Promise<HarnessOutcome<ImprovementAccountView>> {
  return call(platform, "improvement.decide_trial", { trial_id: trialId, accepted, confirmed: true });
}
