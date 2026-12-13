/**
 * DASH-4 — Machines / canonical presence.
 *
 * Canonical truth is `GET /api/v1/machines` (DEC-0082; self-service
 * create/revoke by the owner or `admin` since A5). An older API without it is
 * probed once and degrades to `null` on 404/405/501; the view then
 * builds a clearly-labelled Derived presence from existing reads only:
 * `GET /agents`, `GET /sessions`, `GET /events`. No business logic is
 * duplicated server-side — the dashboard derives a display state, nothing more.
 * Canonical heartbeat thresholds mirror `services/heartbeats.py` exactly.
 */
import type { StudioClient } from "./api";
import { ApiError, parseErrorBody } from "./api";
import { observedFetch } from "./apiEvents";
import { joinUrl } from "./config";
import { formatRelative } from "./format";
import { describeError } from "./ui";
import type { components } from "./openapi-schema";

export type Machine = components["schemas"]["Machine"];
export type MachineStatus = components["schemas"]["MachineStatus"];
export type Agent = components["schemas"]["Agent"];
export type WorkSession = components["schemas"]["WorkSession"];
export type EventEnvelope = components["schemas"]["EventEnvelope"];

/** Mirrors settings.heartbeat_interval_seconds / heartbeat_offline_after_seconds. */
const HEARTBEAT_INTERVAL_SECONDS = 30;
const HEARTBEAT_OFFLINE_AFTER_SECONDS = 90;

/** Derived fallback thresholds, deliberately looser than the canonical 30s/90s
 * heartbeat: events are sparse, so the canonical window would paint almost
 * every machine offline. Clearly surfaced as Derived in the UI. */
const DERIVED_ONLINE_MS = 5 * 60 * 1000;
const DERIVED_IDLE_MS = 30 * 60 * 1000;

/** Event types the Machines screen reacts to (the shell's SSE refetch). */
export const MACHINE_PRESENCE_EVENT_TYPES = [
  "session.started",
  "session.ended",
  "agent.started",
  "agent.stopped",
] as const;

/**
 * The dashboard's own technical identity (`get_or_create_dashboard_machine`,
 * DASH-4): a machine row created so the API can reason about a human
 * dashboard login in machine terms. It is not a user/runtime machine and
 * should not clutter the Machines list — but it is a display-only
 * exclusion (never a backend contract change): matched by `display_name`,
 * case/whitespace insensitive, only when a name is actually present. It
 * remains visible wherever `display_name`/`machineId` show up directly
 * (technical details, Inspector).
 */
export function isDashboardIdentity(displayName: string | null | undefined): boolean {
  if (displayName === null || displayName === undefined) return false;
  return displayName.trim().toLowerCase() === "dashboard";
}

function ageMs(iso: string | null | undefined, now: number): number | null {
  if (iso === null || iso === undefined || iso === "") return null;
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return null;
  return Math.max(now - time, 0);
}

/** Canonical status from `last_seen_at`, same thresholds as
 * `heartbeats_service.derive_status` (online ≤ 1.5×interval, idle ≤ offline). */
export function canonicalPresence(lastSeenAt: string | null | undefined, now: number): MachineStatus {
  const age = ageMs(lastSeenAt, now);
  if (age === null) return "offline";
  if (age <= HEARTBEAT_INTERVAL_SECONDS * 1.5 * 1000) return "online";
  if (age <= HEARTBEAT_OFFLINE_AFTER_SECONDS * 1000) return "idle";
  return "offline";
}

export function derivedPresence(lastActivityAt: string | null | undefined, now: number): MachineStatus {
  const age = ageMs(lastActivityAt, now);
  if (age === null) return "offline";
  if (age <= DERIVED_ONLINE_MS) return "online";
  if (age <= DERIVED_IDLE_MS) return "idle";
  return "offline";
}

export interface MachineRow {
  machineId: string;
  displayName: string | null;
  ownerUserId: string | null;
  /** Canonical heartbeat, only when `GET /machines` answered. */
  lastSeenAt: string | null;
  /** Newest evidence timestamp (events/sessions), always derived. */
  lastActivityAt: string | null;
  status: MachineStatus;
  statusSource: "canonical" | "derived";
  agentCount: number;
  activeSessionCount: number;
  /** Optimistic concurrency version, only when canonical. */
  version: number | null;
  /** Physical workstation (parent machine), `null` for a root or when derived. */
  workstationId: string | null;
}

export interface MachineEvidence {
  machines?: Machine[] | null;
  agents: Agent[];
  sessions: WorkSession[];
  events: EventEnvelope[];
  now?: number;
}

function newest(current: string | null, candidate: string | null | undefined): string | null {
  if (candidate === null || candidate === undefined || candidate === "") return current;
  if (current === null) return candidate;
  return new Date(candidate).getTime() > new Date(current).getTime() ? candidate : current;
}

const STATUS_RANK: Record<MachineStatus, number> = { online: 0, idle: 1, offline: 2 };

/**
 * Builds one row per known machine id, canonical when the (missing today)
 * `GET /machines` answered, otherwise purely derived. Counts and last activity
 * always come from agents/sessions/events.
 */
export function buildMachineRows(evidence: MachineEvidence): MachineRow[] {
  const now = evidence.now ?? Date.now();
  const rows = new Map<string, MachineRow>();

  for (const machine of evidence.machines ?? []) {
    rows.set(machine.id, {
      machineId: machine.id,
      displayName: machine.display_name,
      ownerUserId: machine.owner_user_id,
      lastSeenAt: machine.last_seen_at ?? null,
      lastActivityAt: null,
      status: "offline",
      statusSource: "canonical",
      agentCount: 0,
      activeSessionCount: 0,
      version: machine.version ?? null,
      workstationId: machine.workstation_id ?? null,
    });
  }

  const ensure = (machineId: string): MachineRow => {
    const existing = rows.get(machineId);
    if (existing !== undefined) return existing;
    const created: MachineRow = {
      machineId,
      displayName: null,
      ownerUserId: null,
      lastSeenAt: null,
      lastActivityAt: null,
      status: "offline",
      statusSource: "derived",
      agentCount: 0,
      activeSessionCount: 0,
      version: null,
      workstationId: null,
    };
    rows.set(machineId, created);
    return created;
  };

  for (const agent of evidence.agents) {
    if (!agent.machine_id) continue;
    const row = ensure(agent.machine_id);
    row.agentCount += 1;
  }

  for (const session of evidence.sessions) {
    const row = ensure(session.machine_id);
    if (session.ended_at === null || session.ended_at === undefined) row.activeSessionCount += 1;
    row.lastActivityAt = newest(row.lastActivityAt, session.ended_at ?? session.started_at);
  }

  for (const event of evidence.events) {
    if (!event.machine_id) continue;
    const row = ensure(event.machine_id);
    row.lastActivityAt = newest(row.lastActivityAt, event.server_timestamp);
  }

  for (const row of rows.values()) {
    if (row.statusSource === "canonical" && row.lastSeenAt !== null) {
      row.status = canonicalPresence(row.lastSeenAt, now);
    } else {
      row.statusSource = "derived";
      row.status = derivedPresence(row.lastActivityAt, now);
    }
  }

  return [...rows.values()]
    .filter((row) => !isDashboardIdentity(row.displayName))
    .sort(
      (a, b) =>
        STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
        (new Date(b.lastActivityAt ?? 0).getTime() || 0) - (new Date(a.lastActivityAt ?? 0).getTime() || 0) ||
        a.machineId.localeCompare(b.machineId),
    );
}

/** Active sessions only (`ended_at` unset) — what the view calls "active". */
export function activeSessions(sessions: WorkSession[]): WorkSession[] {
  return sessions.filter((session) => session.ended_at === null || session.ended_at === undefined);
}

/* ------------------------------------------------------------------ */
/* UI-9 — présentation honnête (français, canonique vs déduit).        */
/*                                                                     */
/* Règle de vocabulaire : les valeurs `online`/`idle`/`offline` ne     */
/* sont des états de connectivité que lorsqu'elles viennent du         */
/* heartbeat serveur (`statusSource === "canonical"`). Sinon elles     */
/* décrivent une activité observée — les libellés le disent.           */
/* ------------------------------------------------------------------ */

export type MachineActivityFilter = "all" | MachineStatus;

export interface MachinesPageState {
  query: string;
  activity: MachineActivityFilter;
}

export function initialMachinesState(): MachinesPageState {
  return { query: "", activity: "all" };
}

export function isMachinesDefaultState(state: MachinesPageState): boolean {
  return state.activity === "all" && state.query.trim() === "";
}

export interface ActivityLabel {
  label: string;
  tone: "success" | "warning" | "danger";
  hint: string;
}

/**
 * Libellé d'état, un seul vocabulaire : « En ligne » ou « Vu il y a… » pour
 * le canonique (heartbeat serveur). Le déduit reste honnête : il parle
 * d'activité, jamais de connexion garantie.
 */
export function activityLabelFr(
  status: MachineStatus,
  source: "canonical" | "derived",
  lastSeenAt?: string | null,
  now: number = Date.now(),
): ActivityLabel {
  if (source === "canonical") {
    const hint = "État confirmé par le serveur (heartbeat).";
    if (status === "online") return { label: "En ligne", tone: "success", hint };
    const relative = formatRelative(lastSeenAt, now);
    return {
      label: relative === null ? "Jamais vu" : `Vu ${relative}`,
      tone: status === "idle" ? "warning" : "danger",
      hint,
    };
  }
  const hint = "Présence déduite des agents, sessions et événements — non garantie.";
  if (status === "online") return { label: "Activité récente", tone: "success", hint };
  if (status === "idle") return { label: "Peu d'activité récente", tone: "warning", hint };
  return { label: "Aucune activité récente connue", tone: "danger", hint };
}

/** Nombre d'appareils en ligne : seule fonction de calcul, partagée par Réglages et Appareils. */
export function countOnlineMachines(rows: Pick<MachineRow, "status">[]): number {
  return rows.filter((row) => row.status === "online").length;
}

export interface MachineCeiling {
  /** `null` = plan sans limite. */
  max: number | null;
  /** Compteur serveur des appareils, `null` s'il n'est pas remonté. */
  used: number | null;
  planName: string;
}

/** Plafond d'appareils du studio actif ; `null` si l'API ne l'expose pas (état dégradé, rien d'inventé). */
export async function fetchMachineCeiling(client: StudioClient, studioId: string | null): Promise<MachineCeiling | null> {
  if (studioId === null) return null;
  const result = await client.GET("/api/v1/studios/{studio_id}/entitlements", {
    params: { path: { studio_id: studioId } },
  });
  const data = result.response.ok ? result.data : undefined;
  const limit = data?.limits.find((item) => item.key === "machines");
  if (data === undefined || limit === undefined) return null;
  const counter = data.counters.find((item) => item.key === "machines");
  return { max: limit.max_value ?? null, used: counter?.value ?? null, planName: data.plan.name };
}

/** Échec de renommage, sans code HTTP. */
export function renameErrorFr(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.errorCode === "version_conflict")
      return "Cet appareil a été modifié entre-temps. Actualisez la page puis réessayez.";
    if (error.status === 404) return "Appareil introuvable.";
    if (error.status === 403) return "Renommer est réservé au propriétaire de l'appareil ou à un administrateur.";
  }
  return "Le nom n'a pas pu être enregistré. Réessayez.";
}

/**
 * Titre humain. `display_name` canonique quand GET /machines répond
 * (absent aujourd'hui) ; sinon un libellé honnête — jamais
 * "Machine 1"/"Machine 2" fabriqué depuis l'ordre de réponse.
 */
export function machineDisplayTitle(row: Pick<MachineRow, "displayName">): string {
  const name = row.displayName?.trim() ?? "";
  return name === "" ? "Machine sans nom enregistré" : name;
}

/**
 * Filtre client honnête sur les lignes déjà chargées : activité exacte,
 * puis sous-chaîne insensible à la casse sur le nom et l'identifiant.
 * L'ordre du tri (activité puis récence) est conservé.
 */
export function filterMachineRows(rows: MachineRow[], state: MachinesPageState): MachineRow[] {
  const query = state.query.trim().toLowerCase();
  return rows.filter((row) => {
    if (state.activity !== "all" && row.status !== state.activity) return false;
    if (query === "") return true;
    const haystack = `${row.displayName ?? ""}\n${row.machineId}`.toLowerCase();
    return haystack.includes(query);
  });
}

export { formatRelative as formatRelativeFr } from "./format";

/**
 * Canonical machines read. Returns `null` when the endpoint is absent
 * (404/405/501) so the caller can fall back to derived presence; throws only
 * on a real error (401/403/5xx other than 501).
 */
export async function fetchCanonicalMachines(baseUrl: string, token: string): Promise<Machine[] | null> {
  const response = await observedFetch(joinUrl(baseUrl, "/api/v1/machines"), {
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
  });
  if (response.status === 404 || response.status === 405 || response.status === 501) return null;
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(parseErrorBody(response.status, body));
  }
  const data: unknown = await response.json();
  return Array.isArray(data) ? (data as Machine[]) : null;
}

export async function fetchAgents(client: StudioClient): Promise<Agent[]> {
  const result = await client.GET("/api/v1/agents");
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export async function fetchSessions(client: StudioClient): Promise<WorkSession[]> {
  const result = await client.GET("/api/v1/sessions");
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export async function renameMachine(
  client: StudioClient,
  machineId: string,
  displayName: string,
  ifMatchVersion: number,
): Promise<Machine> {
  const result = await client.PATCH("/api/v1/machines/{machine_id}", {
    params: {
      path: { machine_id: machineId },
      header: { "If-Match-Version": ifMatchVersion },
    },
    body: { display_name: displayName },
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export async function setMachineWorkstation(
  client: StudioClient,
  machineId: string,
  workstationId: string | null,
  ifMatchVersion: number,
): Promise<Machine> {
  const result = await client.PUT("/api/v1/machines/{machine_id}/workstation", {
    params: {
      path: { machine_id: machineId },
      header: { "If-Match-Version": ifMatchVersion },
    },
    body: { workstation_id: workstationId },
  });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export function workstationErrorFr(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.errorCode === "version_conflict")
      return "Cet appareil a été modifié entre-temps. Actualisez la page puis réessayez.";
    if (error.errorCode === "workstation_invalid")
      return "Rattachement refusé : l'appareil cible doit être actif, non rattaché lui-même, et cette machine ne doit pas avoir de machines rattachées.";
    if (error.status === 404) return "Machine ou appareil introuvable pour ce jeton.";
    if (error.status === 403) return "Action réservée au propriétaire de la machine ou à un administrateur.";
  }
  return `Échec du rattachement. ${describeError(error)}`;
}

export interface MachineGroup {
  root: MachineRow;
  children: MachineRow[];
}

/**
 * Groupe par poste physique en conservant l'ordre d'entrée. Une machine dont
 * le poste parent n'est pas dans `rows` reste une racine.
 */
export function groupMachineRows(rows: MachineRow[]): MachineGroup[] {
  const ids = new Set(rows.map((row) => row.machineId));
  const children = new Map<string, MachineRow[]>();
  const roots: MachineRow[] = [];
  for (const row of rows) {
    const parent = row.workstationId;
    if (parent !== null && parent !== row.machineId && ids.has(parent)) {
      const list = children.get(parent) ?? [];
      list.push(row);
      children.set(parent, list);
    } else {
      roots.push(row);
    }
  }
  return roots.map((root) => ({ root, children: children.get(root.machineId) ?? [] }));
}

export interface DuplicateInfo {
  /** Machine conservée lors d'une fusion (première du groupe dans l'ordre). */
  targetId: string;
  others: string[];
}

/**
 * Doublons probables : même propriétaire, même poste parent (ou aucun) et même
 * nom insensible à la casse. Exige un propriétaire et un nom connus.
 */
export function findProbableDuplicates(rows: MachineRow[]): Map<string, DuplicateInfo> {
  const buckets = new Map<string, MachineRow[]>();
  for (const row of rows) {
    const name = row.displayName?.trim().toLowerCase() ?? "";
    if (row.ownerUserId === null || name === "") continue;
    const key = `${row.ownerUserId}\n${row.workstationId ?? ""}\n${name}`;
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  const result = new Map<string, DuplicateInfo>();
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    const targetId = bucket[0]?.machineId ?? "";
    for (const row of bucket) {
      result.set(row.machineId, {
        targetId,
        others: bucket.filter((other) => other.machineId !== row.machineId).map((other) => other.machineId),
      });
    }
  }
  return result;
}

/** Postes racines du même propriétaire auxquels `row` peut être rattachée. */
export function workstationCandidates(row: MachineRow, rows: MachineRow[]): MachineRow[] {
  if (row.ownerUserId === null) return [];
  return rows.filter(
    (candidate) =>
      candidate.machineId !== row.machineId &&
      candidate.ownerUserId === row.ownerUserId &&
      candidate.workstationId === null &&
      candidate.version !== null,
  );
}

export function mergeMachinesCommand(sourceId: string, targetId: string): string {
  return `studio-admin merge-machines --from ${sourceId} --into ${targetId}`;
}
