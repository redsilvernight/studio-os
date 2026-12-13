/**
 * UI-9 — Machines : une infrastructure compréhensible par un humain.
 *
 * Une MACHINE est l'environnement enregistré sur lequel du travail peut
 * s'exécuter ou être observé — ce n'est ni un agent (qui travaille), ni un
 * utilisateur, ni un modèle, ni un runtime (voir rapport UI-9).
 *
 * Sources réelles (audit UI-9) :
 * - `GET /machines` (DEC-0082) donne la liste canonique et `last_seen_at`
 *   (heartbeat). Face à un backend antérieur (404/405/501) la sonde
 *   dégrade vers `null` et la page construit une présence DÉDUITE depuis
 *   `GET /agents`, `GET /sessions`, `GET /events?since=24h` et
 *   `GET /runtimes` (best-effort). Pas de `GET /machines/{id}`.
 * - `display_name` canonique indisponible en liste : titre humain quand il
 *   existe, sinon "Machine sans nom enregistré" + identifiant court —
 *   jamais "Machine 1/2" fabriqué.
 * - Vocabulaire honnête : le déduit parle d'ACTIVITÉ ("Activité récente",
 *   "Aucune activité récente connue"), jamais "En ligne"/UI_LABEL.offline.
 * - Aucune action machine exposée : création et révocation (propriétaire
 *   ou admin, A5) passent par l'API/CLI, pas de bouton dans cette vue.
 * - Pas de route détail `#/reglages/appareils/<id>` (aucun endpoint) : liste de
 *   cartes + tiroir DS.
 */
import type { StudioClient } from "../api";
import { ApiError, parseErrorBody } from "../api";
import { getToken } from "../auth";
import {
  activityLabelFr,
  buildMachineRows,
  countOnlineMachines,
  fetchAgents,
  fetchCanonicalMachines,
  fetchMachineCeiling,
  fetchSessions,
  filterMachineRows,
  findProbableDuplicates,
  formatRelativeFr,
  groupMachineRows,
  initialMachinesState,
  isMachinesDefaultState,
  machineDisplayTitle,
  MACHINE_PRESENCE_EVENT_TYPES,
  mergeMachinesCommand,
  renameErrorFr,
  renameMachine,
  setMachineWorkstation,
  workstationCandidates,
  workstationErrorFr,
  type Agent,
  type DuplicateInfo,
  type EventEnvelope,
  type Machine,
  type MachineCeiling,
  type MachineActivityFilter,
  type MachineRow,
  type MachinesPageState,
  type WorkSession,
} from "../machinesApi";
import { listRuntimes, type RuntimeRegistration } from "../runtimesApi";
import { showCapacityLimit } from "./systemStates";
import { settingsTabsHtml } from "./settings";
import {
  dsBadge,
  dsDrawerHtml,
  dsEmptyState,
  dsModalHtml,
  dsPageHeader,
  dsSkeleton,
  dsStatus,
  openDsDialog,
  closeDsDialog,
} from "../ds/ds";
import { describeError, esc, fmtTime } from "../ui";
import { ACTION_LABEL, FALLBACK_LABEL, UI_LABEL } from "../language";
import "./listRows.css";
import "./machines.css";
import { sfx } from "../format";
import { getActiveStudio } from "../studioStore";

export interface MachinesContext {
  client: StudioClient;
  baseUrl: string;
  authed: boolean;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

export function machinesLoadingHtml(): string {
  return (
    `<div class="machines">` +
    `${settingsTabsHtml("machines")}` +
    `${dsPageHeader(UI_LABEL.machines, "Les ordinateurs où le travail s'exécute, et les outils IA installés dessus.", [ADD_DEVICE_ACTION])}` +
    `${dsSkeleton(4)}</div>`
  );
}

const ACTIVITY_OPTIONS: { value: MachineActivityFilter; label: string }[] = [
  { value: "all", label: "Toutes les activités" },
  { value: "online", label: "Activité récente" },
  { value: "idle", label: "Peu d'activité récente" },
  { value: "offline", label: "Aucune activité récente connue" },
];

export function machinesToolbarHtml(state: MachinesPageState, shown: number, total: number): string {
  const options = ACTIVITY_OPTIONS.map(
    (option) =>
      `<option value="${option.value}"${state.activity === option.value ? " selected" : ""}>${esc(option.label)}</option>`,
  ).join("");
  return (
    `<div class="machines-toolbar" role="search" aria-label="Filtrer les appareils chargés">` +
    `<div class="ds-search"><span class="ds-search-icon" aria-hidden="true">⌕</span>` +
    `<label class="ds-sr-only" for="machines-search">Filtrer les appareils déjà chargés</label>` +
    `<input class="ds-input" type="search" id="machines-search" value="${esc(state.query)}" placeholder="Filtrer par nom…" autocomplete="off" /></div>` +
    `<label class="machines-activity-filter"><span>Activité</span>` +
    `<select class="ds-select" id="machines-activity">${options}</select></label>` +
    `<button class="ds-btn ds-btn--ghost" type="button" data-reset${isMachinesDefaultState(state) ? " disabled" : ""}>Réinitialiser</button>` +
    `<p class="ds-list-sub" role="status" aria-live="polite">${shown} appareil${sfx(shown)} affiché${sfx(shown)} sur ${total} chargé${sfx(total)} — recherche et filtre locaux.</p>` +
    `</div>`
  );
}

/** Pastille d'activité : couleur + libellé + source, jamais la couleur seule. */
export function machineStatusHtml(row: MachineRow, now: number = Date.now()): string {
  const activity = activityLabelFr(row.status, row.statusSource, row.lastSeenAt, now);
  const source = row.statusSource === "canonical" ? "Confirmé" : "Déduit";
  return (
    `<span class="machine-status" title="${esc(activity.hint)}">` +
    `${dsStatus(activity.tone, activity.label)}${dsBadge(source)}</span>`
  );
}

function machineTimeHtml(iso: string | null, now: number): string {
  if (iso === null) return "—";
  const relative = formatRelativeFr(iso, now);
  const suffix = relative === null || relative === "à l'instant" ? "" : ` <span class="meta">(${esc(relative)})</span>`;
  return `<time datetime="${esc(iso)}">${fmtTime(iso)}</time>${suffix}`;
}

export interface MachineCardInfo {
  agentNames: string[];
  /** Outils IA (harnais) déclarés par les runtimes de l'appareil. */
  tools: string[];
  activeSession: WorkSession | null;
}

function machineContextLine(row: MachineRow, info: MachineCardInfo): string {
  const parts: string[] = [];
  parts.push(info.tools.length === 0 ? "Aucun outil IA connu" : `${info.tools.join(" · ")} ${info.tools.length === 1 ? "installé" : "installés"}`);
  if (info.agentNames.length === 0) {
    parts.push("Aucun agent observé");
  } else if (info.agentNames.length === 1) {
    parts.push(`Agent observé : ${info.agentNames[0] ?? ""}`);
  } else {
    parts.push(`${info.agentNames.length} agents observés (${info.agentNames.slice(0, 2).join(", ")}…)`);
  }
  parts.push(info.activeSession === null ? "Aucune session en cours" : "Session en cours");
  return parts.map((part) => esc(part)).join(" · ");
}

export function machineDuplicateHtml(row: MachineRow, duplicate: DuplicateInfo | undefined): string {
  if (duplicate === undefined) return "";
  const hint =
    duplicate.targetId === row.machineId
      ? `Appareil conservé par défaut si ses doublons sont fusionnés par un administrateur.`
      : `Fusion par un administrateur (simulation par défaut, <code class="mono">--apply</code> pour écrire) : ` +
        `<code class="mono">${esc(mergeMachinesCommand(row.machineId, duplicate.targetId))}</code>`;
  return `<div class="ds-list-sub machine-duplicate">${dsBadge("Doublon probable", "warning")} <span>${hint}</span></div>`;
}

function machineCardInnerHtml(
  row: MachineRow,
  info: MachineCardInfo,
  now: number,
  duplicate: DuplicateInfo | undefined,
): string {
  return (
    `<div class="grow">` +
    `<h3 class="ds-list-title">${esc(machineDisplayTitle(row))}</h3>` +
    `<div class="ds-list-sub">${machineContextLine(row, info)}</div>` +
    `<div class="ds-list-sub">Dernière activité : ${machineTimeHtml(row.lastActivityAt, now)}</div>` +
    machineDuplicateHtml(row, duplicate) +
    `</div><div class="machine-side">${machineStatusHtml(row, now)}` +
    `<button class="ds-btn ds-btn--sm" type="button" data-machine-details="${esc(row.machineId)}">Détails</button></div>`
  );
}

export function machineCardHtml(
  row: MachineRow,
  info: MachineCardInfo,
  now: number,
  duplicate?: DuplicateInfo,
): string {
  return `<li class="ds-list-item machine-row">${machineCardInnerHtml(row, info, now, duplicate)}</li>`;
}

export function machinesListHtml(rows: MachineRow[], infos: Map<string, MachineCardInfo>, now: number): string {
  const duplicates = findProbableDuplicates(rows);
  const infoOf = (row: MachineRow): MachineCardInfo => infos.get(row.machineId) ?? { agentNames: [], tools: [], activeSession: null };
  return (
    `<ul class="ds-list machines-list">` +
    groupMachineRows(rows)
      .map(({ root, children }) => {
        if (children.length === 0) return machineCardHtml(root, infoOf(root), now, duplicates.get(root.machineId));
        return (
          `<li class="machine-group">` +
          `<div class="ds-list-item machine-row">${machineCardInnerHtml(root, infoOf(root), now, duplicates.get(root.machineId))}</div>` +
          `<ul class="ds-list machine-children" aria-label="${esc(`Appareils rattachés au poste ${machineDisplayTitle(root)}`)}">` +
          children.map((child) => machineCardHtml(child, infoOf(child), now, duplicates.get(child.machineId))).join("") +
          `</ul></li>`
        );
      })
      .join("") +
    `</ul>`
  );
}

/** Un appareil s'ajoute en installant l'application : la page Application la propose au téléchargement. */
const INSTALL_APP_HREF = "#/reglages/application";
const ADD_DEVICE_ACTION = { label: "Ajouter un appareil", href: INSTALL_APP_HREF, variant: "primary" as const };

export function machinesEmptyHtml(): string {
  return dsEmptyState(
    "Aucun appareil pour l'instant",
    "Installez l'application Studi'OS sur un ordinateur : il apparaît ici dès sa première connexion.",
    { label: "Télécharger l'application", href: INSTALL_APP_HREF },
  );
}

export function machinesNoMatchHtml(): string {
  return dsEmptyState(
    "Aucun appareil ne correspond",
    "Modifiez la recherche ou le filtre d'activité pour retrouver vos appareils déjà chargés.",
  );
}

function runtimeSummary(runtime: RuntimeRegistration): string {
  const refs = [runtime.harness_ref, runtime.provider_ref, runtime.model_ref].filter(
    (ref): ref is string => ref !== null && ref !== undefined && ref !== "",
  );
  return refs.length === 0 ? "Moteur IA sans référence déclarée" : refs.join(" · ");
}

export function machineDrawerBodyHtml(
  row: MachineRow,
  agents: Agent[],
  sessions: WorkSession[],
  runtimes: RuntimeRegistration[],
  now: number,
  allRows: MachineRow[] = [],
): string {
  const activity = activityLabelFr(row.status, row.statusSource, row.lastSeenAt, now);
  const active = sessions.filter((session) => session.ended_at === null || session.ended_at === undefined);
  const past = sessions
    .filter((session) => session.ended_at !== null && session.ended_at !== undefined)
    .sort((a, b) => (b.ended_at ?? "").localeCompare(a.ended_at ?? ""))
    .slice(0, 3);
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const linked = runtimes.filter((runtime) => runtime.machine_id === row.machineId);

  const sessionItem = (session: WorkSession): string =>
    `<li><a href="#/taches/${esc(session.task_id)}">${esc(ACTION_LABEL.openTask)}</a>` +
    ` · démarrée le ${machineTimeHtml(session.started_at, now)}` +
    (session.agent_id !== null && session.agent_id !== undefined && agentById.has(session.agent_id)
      ? ` · agent <a href="#/equipe-ia/${esc(session.agent_id)}">${esc(agentById.get(session.agent_id)?.display_name ?? FALLBACK_LABEL.agent)}</a>`
      : "") +
    `</li>`;

  const observedAgents = agents
    .filter((agent) => agent.machine_id === row.machineId)
    .map((agent) => `<a href="#/equipe-ia/${esc(agent.id)}">${esc(agent.display_name)}</a>`)
    .join(", ");

  const summary =
    `<div class="machine-drawer-summary">${machineStatusHtml(row, now)}` +
    `<p class="ds-list-sub">${esc(activity.hint)}</p>` +
    `<dl class="machine-facts">` +
    `<div><dt>Dernière activité connue</dt><dd>${machineTimeHtml(row.lastActivityAt, now)}</dd></div>` +
    `<div><dt>Agents observés</dt><dd>${agents.length === 0 ? "Aucun" : observedAgents}</dd></div>` +
    `<div><dt>Sessions en cours</dt><dd>${active.length === 0 ? "Aucune" : String(active.length)}</dd></div>` +
    `</dl></div>`;

  const usage =
    `<h3>Utilisation récente</h3>` +
    (active.length === 0 && past.length === 0
      ? `<p class="ds-list-sub">Aucune session observée pour cette machine.</p>`
      : `<ul class="machine-sessions">${active.map(sessionItem).join("")}${past.map(sessionItem).join("")}</ul>`);

  const environment =
    `<h3>Environnement</h3>` +
    (linked.length === 0
      ? `<p class="ds-list-sub">Aucun runtime rattaché à cette machine. La configuration des moteurs IA reste dans Configuration.</p>`
      : `<ul class="machine-runtimes">` +
        linked
          .map(
            (runtime) =>
              `<li><a href="#/reglages/moteurs/${esc(runtime.id)}">${esc(runtimeSummary(runtime))}</a> ` +
              `${runtime.status === "active" ? dsBadge(UI_LABEL.active, "success") : dsBadge("Révoqué", "neutral")}</li>`,
          )
          .join("") +
        `</ul>`);

  const technical =
    `<details class="machine-technical"><summary>Informations techniques</summary><dl class="machine-facts">` +
    `<div><dt>Identifiant complet</dt><dd><code class="mono">${esc(row.machineId)}</code></dd></div>` +
    `<div><dt>Nom enregistré</dt><dd>${row.displayName === null || row.displayName.trim() === "" ? "Non renseigné" : esc(row.displayName)}</dd></div>` +
    `<div><dt>Propriétaire</dt><dd>${row.ownerUserId === null ? "Inconnu — lecture canonique indisponible" : esc(FALLBACK_LABEL.user)}</dd></div>` +
    `<div><dt>Dernier signal reçu par le serveur</dt><dd>${row.lastSeenAt === null ? "Indisponible — pas de lecture canonique" : machineTimeHtml(row.lastSeenAt, now)}</dd></div>` +
    `<div><dt>Statut technique</dt><dd><code class="mono">${esc(row.status)}</code> (${row.statusSource === "canonical" ? "canonique" : "déduit"})</dd></div>` +
    `</dl>` +
    `<p class="ds-list-sub">Révocation : par le propriétaire de la machine ou un administrateur, non proposée dans cette interface.</p></details>`;

  return (
    `<h3 class="machine-drawer-title">${esc(machineDisplayTitle(row))}</h3>` +
    (row.version === null
      ? `<p class="ds-list-sub">Renommer indisponible sans lecture canonique des appareils.</p>`
      : `<button class="ds-btn ds-btn--sm" type="button" data-machine-rename="${esc(row.machineId)}" data-machine-version="${esc(String(row.version))}">Renommer l'appareil</button>`) +
    summary +
    usage +
    environment +
    machineWorkstationSectionHtml(row, allRows) +
    technical
  );
}

export function machineWorkstationSectionHtml(row: MachineRow, allRows: MachineRow[]): string {
  const heading = `<h3 id="machine-workstation-heading" tabindex="-1">Poste physique</h3>`;
  const errorBox = `<div class="ds-form-error" id="machine-workstation-error" role="alert" hidden></div>`;
  const version = esc(String(row.version ?? 0));
  if (row.workstationId !== null) {
    const parent = allRows.find((candidate) => candidate.machineId === row.workstationId);
    const parentLabel = parent === undefined ? "un poste non chargé" : machineDisplayTitle(parent);
    return (
      `<section class="machine-workstation" aria-labelledby="machine-workstation-heading">${heading}` +
      `<p class="ds-list-sub">Appareil d'outil rattaché au poste ${esc(parentLabel)}.</p>` +
      `<button class="ds-btn ds-btn--sm" type="button" data-machine-detach="${esc(row.machineId)}" data-machine-version="${version}">Détacher</button>` +
      `${errorBox}</section>`
    );
  }
  const children = allRows.filter((candidate) => candidate.workstationId === row.machineId);
  if (children.length > 0) {
    return (
      `<section class="machine-workstation" aria-labelledby="machine-workstation-heading">${heading}` +
      `<p class="ds-list-sub">Poste de travail : ${children.length} machine${sfx(children.length)} d'outil rattachée${sfx(children.length)}.</p></section>`
    );
  }
  if (row.version === null) {
    return (
      `<section class="machine-workstation" aria-labelledby="machine-workstation-heading">${heading}` +
      `<p class="ds-list-sub">Rattachement indisponible sans lecture canonique des postes.</p></section>`
    );
  }
  const candidates = workstationCandidates(row, allRows);
  if (candidates.length === 0) {
    return (
      `<section class="machine-workstation" aria-labelledby="machine-workstation-heading">${heading}` +
      `<p class="ds-list-sub">Machine non rattachée. Aucun autre poste de ce propriétaire n'est disponible pour un rattachement.</p></section>`
    );
  }
  const options = candidates
    .map((candidate) => `<option value="${esc(candidate.machineId)}">${esc(machineDisplayTitle(candidate))}</option>`)
    .join("");
  return (
    `<section class="machine-workstation" aria-labelledby="machine-workstation-heading">${heading}` +
    `<p class="ds-list-sub">Machine non rattachée. Si elle tourne sur le même PC qu'un poste, rattachez-la à ce poste.</p>` +
    `<div class="ds-form-field"><label for="machine-workstation-select">Poste de rattachement</label>` +
    `<select class="ds-select" id="machine-workstation-select">${options}</select></div>` +
    `<button class="ds-btn ds-btn--sm" type="button" data-machine-attach="${esc(row.machineId)}" data-machine-version="${version}">Rattacher à ce poste</button>` +
    `${errorBox}</section>`
  );
}

export interface MachinesPageData {
  rows: MachineRow[];
  agents: Agent[];
  sessions: WorkSession[];
  runtimes: RuntimeRegistration[];
  state: MachinesPageState;
  canonicalAvailable: boolean;
  problems: string[];
  /** `null` = plafond non exposé par l'API (état dégradé). */
  ceiling?: MachineCeiling | null;
  now: number;
}

/** Plafond d'appareils du plan, visible avant d'en ajouter un ; jamais inventé. */
export function machinesCeilingHtml(count: number, ceiling: MachineCeiling | null | undefined): string {
  if (ceiling === undefined) return "";
  if (ceiling === null) {
    return `<div class="machines-notice machines-notice--warning" role="status">Le plafond d'appareils de votre plan n'est pas disponible pour le moment.</div>`;
  }
  const used = ceiling.used ?? count;
  if (ceiling.max === null) {
    return `<p class="machines-ceiling" role="status">${used} appareil${sfx(used)} · plan ${esc(ceiling.planName)} sans limite d'appareils</p>`;
  }
  // L'alerte « limite atteinte » est portée par `data-capacity-limit` (showCapacityLimit).
  return `<p class="machines-ceiling" role="status">${used} appareil${sfx(used)} sur ${ceiling.max} avec le plan ${esc(ceiling.planName)}</p>`;
}

export function machinesPageHtml(data: MachinesPageData): string {
  const header =
    `${settingsTabsHtml("machines")}` +
    dsPageHeader(
      UI_LABEL.machines,
      "Les ordinateurs où le travail s'exécute, et les outils IA installés dessus.",
      [
        ADD_DEVICE_ACTION,
        { label: "Revoir l'appareil sans activité", id: "machines-review" },
        { label: UI_LABEL.refresh, id: "machines-reload" },
      ],
    );
  const notice = data.canonicalAvailable
    ? `<div class="machines-notice" role="status">Présence confirmée.</div>`
    : `<div class="machines-notice" role="status">Présence déduite des agents, sessions et événements récents — <strong>pas un état de connexion garanti</strong>. ` +
      `Aucune mesure CPU, RAM ou disponibilité n'est collectée par Studi'OS.</div>`;
  const degraded =
    data.problems.length === 0
      ? ""
      : `<div class="machines-notice machines-notice--warning" role="status">Données partielles : ${esc(data.problems.join(" · "))} — la liste reste consultable.</div>`;
  const infos = cardInfos(data.rows, data.agents, data.sessions, data.runtimes);
  const visible = filterMachineRows(data.rows, data.state);
  let body: string;
  if (data.rows.length === 0) {
    body = machinesEmptyHtml();
  } else if (visible.length === 0) {
    body = machinesNoMatchHtml();
  } else {
    body = machinesListHtml(visible, infos, data.now);
  }
  return (
    `<div class="machines">${header}${machinesCeilingHtml(data.rows.length, data.ceiling)}<div data-capacity-limit></div>${notice}${degraded}` +
    (data.rows.length === 0 ? "" : machinesToolbarHtml(data.state, visible.length, data.rows.length)) +
    `<div id="machines-list">${body}</div>` +
    `${dsDrawerHtml({ id: "machine-drawer", title: "Détails de l'appareil", body: `<div id="machine-drawer-body"></div>`, actions: [{ label: UI_LABEL.close, variant: "primary" }] })}` +
    `${dsModalHtml({ id: "machine-rename-dialog", title: "Renommer l'appareil", body: `<form id="machine-rename-form"><input type="hidden" id="machine-rename-id" /><input type="hidden" id="machine-rename-version" /><div class="ds-form-field"><label for="machine-rename-name">Nom de l'appareil</label><input class="ds-input" type="text" id="machine-rename-name" required maxlength="100" /></div><div class="ds-form-error" id="machine-rename-error" hidden></div></form>`, actions: [{ label: UI_LABEL.cancel, variant: "secondary", id: "machine-rename-cancel" }, { label: "Enregistrer le nom", variant: "primary", id: "machine-rename-submit" }] })}</div>`
  );
}

export function cardInfos(
  rows: MachineRow[],
  agents: Agent[],
  sessions: WorkSession[],
  runtimes: RuntimeRegistration[] = [],
): Map<string, MachineCardInfo> {
  const infos = new Map<string, MachineCardInfo>();
  for (const row of rows) infos.set(row.machineId, { agentNames: [], tools: [], activeSession: null });
  for (const runtime of runtimes) {
    const tool = runtime.harness_ref;
    const info = runtime.machine_id === null || runtime.machine_id === undefined ? undefined : infos.get(runtime.machine_id);
    if (info !== undefined && runtime.status === "active" && tool && !info.tools.includes(tool)) info.tools.push(tool);
  }
  for (const agent of agents) {
    if (agent.machine_id === null || agent.machine_id === undefined) continue;
    const info = infos.get(agent.machine_id);
    if (info !== undefined) info.agentNames.push(agent.display_name);
  }
  for (const session of sessions) {
    const info = infos.get(session.machine_id);
    if (info !== undefined && (session.ended_at === null || session.ended_at === undefined) && info.activeSession === null) {
      info.activeSession = session;
    }
  }
  return infos;
}

export async function renderMachines(root: HTMLElement, ctx: MachinesContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML =
      `<div class="machines">${settingsTabsHtml("machines")}${dsPageHeader(UI_LABEL.machines, "Les ordinateurs où le travail s'exécute, et les outils IA installés dessus.")}` +
      `${dsEmptyState(UI_LABEL.signInRequired, "Connectez-vous pour voir vos appareils.")}</div>`;
    return;
  }
  root.innerHTML = machinesLoadingHtml();

  const token = getToken();
  const [agents, sessions, events, canonical, runtimes, ceiling] = await Promise.all([
    settle(fetchAgents(ctx.client)),
    settle(fetchSessions(ctx.client)),
    settle(fetchEvents(ctx.client)),
    token === null
      ? Promise.resolve({ ok: true as const, value: null as Machine[] | null })
      : settle(fetchCanonicalMachines(ctx.baseUrl, token)),
    settle(listRuntimes(ctx.client)),
    settle(fetchMachineCeiling(ctx.client, getActiveStudio()?.id ?? null)),
  ]);

  const now = Date.now();
  const rows = buildMachineRows({
    machines: canonical.ok ? canonical.value : null,
    agents: agents.ok ? agents.value : [],
    sessions: sessions.ok ? sessions.value : [],
    events: events.ok ? events.value : [],
    now,
  });

  const problems: string[] = [];
  if (!agents.ok) problems.push(`agents indisponibles (${describeError(agents.error)})`);
  if (!sessions.ok) problems.push(`sessions indisponibles (${describeError(sessions.error)})`);
  if (!events.ok) problems.push(`événements indisponibles (${describeError(events.error)})`);
  if (!runtimes.ok) problems.push(`runtimes indisponibles (${describeError(runtimes.error)})`);
  if (!canonical.ok) problems.push(`lecture canonique indisponible (${describeError(canonical.error)})`);

  if (rows.length === 0 && problems.length > 0) {
    // Panne commune (serveur injoignable) : la cause se dit une fois, pas une fois par source.
    const causes = new Set(
      [agents, sessions, events, canonical, runtimes].flatMap((source) => (source.ok ? [] : [describeError(source.error)])),
    );
    const reason = causes.size === 1 ? [...causes].join("") : problems.join(" · ");
    root.innerHTML =
      `<div class="machines">${settingsTabsHtml("machines")}${dsPageHeader(UI_LABEL.machines, "Les ordinateurs où le travail s'exécute, et les outils IA installés dessus.", [ADD_DEVICE_ACTION, { label: UI_LABEL.refresh, id: "machines-reload" }])}` +
      `<div class="state error" role="alert">Impossible de charger les appareils : ${esc(reason)}</div></div>`;
    root.querySelector("#machines-reload")?.addEventListener("click", () => {
      void renderMachines(root, ctx);
    });
    return;
  }

  const data: MachinesPageData = {
    rows,
    agents: agents.ok ? agents.value : [],
    sessions: sessions.ok ? sessions.value : [],
    runtimes: runtimes.ok ? runtimes.value : [],
    state: initialMachinesState(),
    canonicalAvailable: canonical.ok && canonical.value !== null,
    problems,
    ceiling: ceiling.ok ? ceiling.value : null,
    now,
  };
  root.innerHTML = machinesPageHtml(data);
  bindMachines(root, ctx, data);
  const capacity = root.querySelector<HTMLElement>("[data-capacity-limit]");
  if (capacity !== null) void showCapacityLimit(capacity, "machines", ctx.baseUrl, ctx.client);
}

function refreshList(root: HTMLElement, data: MachinesPageData): void {
  const list = root.querySelector("#machines-list");
  if (list === null) return;
  const infos = cardInfos(data.rows, data.agents, data.sessions, data.runtimes);
  const visible = filterMachineRows(data.rows, data.state);
  if (data.rows.length === 0) list.innerHTML = machinesEmptyHtml();
  else if (visible.length === 0) list.innerHTML = machinesNoMatchHtml();
  else list.innerHTML = machinesListHtml(visible, infos, data.now);
  const toolbar = root.querySelector(".machines-toolbar");
  if (toolbar !== null) {
    const fresh = document.createElement("div");
    fresh.innerHTML = machinesToolbarHtml(data.state, visible.length, data.rows.length);
    toolbar.replaceWith(...fresh.childNodes);
    bindToolbar(root, data);
  }
  bindDetails(root, data);
}

function bindToolbar(root: HTMLElement, data: MachinesPageData): void {
  const search = root.querySelector<HTMLInputElement>("#machines-search");
  search?.addEventListener("input", () => {
    data.state.query = search.value;
    refreshList(root, data);
    const again = root.querySelector<HTMLInputElement>("#machines-search");
    if (again !== null) {
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    }
  });
  const activity = root.querySelector<HTMLSelectElement>("#machines-activity");
  activity?.addEventListener("change", () => {
    data.state.activity = (activity.value as MachineActivityFilter) ?? "all";
    refreshList(root, data);
  });
  root.querySelector("[data-reset]")?.addEventListener("click", () => {
    data.state = initialMachinesState();
    refreshList(root, data);
  });
}

function bindDetails(root: HTMLElement, data: MachinesPageData): void {
  root.querySelectorAll<HTMLElement>("[data-machine-details]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.getAttribute("data-machine-details") ?? "";
      if (!renderDrawerBody(root, data, id)) return;
      openDsDialog(root, "machine-drawer", button);
    });
  });
}

function renderDrawerBody(root: HTMLElement, data: MachinesPageData, machineId: string): boolean {
  const row = data.rows.find((candidate) => candidate.machineId === machineId);
  if (row === undefined) return false;
  const body = root.querySelector("#machine-drawer-body");
  if (body !== null) {
    body.innerHTML = machineDrawerBodyHtml(
      row,
      data.agents.filter((agent) => agent.machine_id === machineId),
      data.sessions.filter((session) => session.machine_id === machineId),
      data.runtimes,
      data.now,
      data.rows,
    );
  }
  return true;
}

function bindWorkstation(root: HTMLElement, ctx: MachinesContext, data: MachinesPageData): void {
  const body = root.querySelector<HTMLElement>("#machine-drawer-body");
  body?.addEventListener("click", async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLButtonElement>("[data-machine-attach], [data-machine-detach]") ?? null;
    if (button === null) return;
    const attaching = button.hasAttribute("data-machine-attach");
    const machineId = button.getAttribute(attaching ? "data-machine-attach" : "data-machine-detach") ?? "";
    const version = parseInt(button.getAttribute("data-machine-version") ?? "", 10);
    const workstationId = attaching
      ? (body.querySelector<HTMLSelectElement>("#machine-workstation-select")?.value ?? "")
      : null;
    if (!machineId || Number.isNaN(version) || workstationId === "") return;
    const errorBox = body.querySelector<HTMLElement>("#machine-workstation-error");
    button.disabled = true;
    try {
      const updated = await setMachineWorkstation(ctx.client, machineId, workstationId, version);
      const row = data.rows.find((candidate) => candidate.machineId === machineId);
      if (row !== undefined) {
        row.workstationId = updated.workstation_id ?? null;
        row.version = updated.version ?? null;
      }
      refreshList(root, data);
      renderDrawerBody(root, data, machineId);
      body.querySelector<HTMLElement>("[data-machine-attach], [data-machine-detach], #machine-workstation-heading")?.focus();
    } catch (error) {
      button.disabled = false;
      if (errorBox !== null) {
        errorBox.textContent = workstationErrorFr(error);
        errorBox.hidden = false;
      }
    }
  });
}

function bindRename(root: HTMLElement, ctx: MachinesContext, data: MachinesPageData): void {
  const body = root.querySelector<HTMLElement>("#machine-drawer-body");
  body?.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLElement>("[data-machine-rename]") ?? null;
    if (button === null) return;
    const id = button.getAttribute("data-machine-rename") ?? "";
    const version = button.getAttribute("data-machine-version") ?? "";
    const row = data.rows.find((candidate) => candidate.machineId === id);
    if (row === undefined) return;
    const nameInput = root.querySelector<HTMLInputElement>("#machine-rename-name");
    const idInput = root.querySelector<HTMLInputElement>("#machine-rename-id");
    const versionInput = root.querySelector<HTMLInputElement>("#machine-rename-version");
    const errorBox = root.querySelector<HTMLElement>("#machine-rename-error");
    if (nameInput !== null && idInput !== null && versionInput !== null && errorBox !== null) {
      nameInput.value = row.displayName ?? "";
      idInput.value = id;
      versionInput.value = version;
      errorBox.hidden = true;
      errorBox.textContent = "";
    }
    openDsDialog(root, "machine-rename-dialog", button);
  });

  const form = root.querySelector<HTMLFormElement>("#machine-rename-form");
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const idInput = root.querySelector<HTMLInputElement>("#machine-rename-id");
    const versionInput = root.querySelector<HTMLInputElement>("#machine-rename-version");
    const nameInput = root.querySelector<HTMLInputElement>("#machine-rename-name");
    const errorBox = root.querySelector<HTMLElement>("#machine-rename-error");
    if (idInput === null || versionInput === null || nameInput === null || errorBox === null) return;
    const machineId = idInput.value;
    const version = parseInt(versionInput.value, 10);
    const newName = nameInput.value.trim();
    if (!machineId || !newName || Number.isNaN(version)) return;
    const submitBtn = root.querySelector<HTMLButtonElement>("#machine-rename-submit");
    if (submitBtn !== null) submitBtn.disabled = true;
    try {
      const updated = await renameMachine(ctx.client, machineId, newName, version);
      const row = data.rows.find((r) => r.machineId === machineId);
      if (row !== undefined) {
        row.displayName = updated.display_name;
        row.version = updated.version ?? null;
      }
      closeDsDialog(root, "machine-rename-dialog");
      refreshList(root, data);
      renderDrawerBody(root, data, machineId);
    } catch (error) {
      errorBox.textContent = renameErrorFr(error);
      errorBox.hidden = false;
    } finally {
      if (submitBtn !== null) submitBtn.disabled = false;
    }
  });

  root.querySelector("#machine-rename-cancel")?.addEventListener("click", () => {
    closeDsDialog(root, "machine-rename-dialog");
  });
}

function bindMachines(root: HTMLElement, ctx: MachinesContext, data: MachinesPageData): void {
  root.querySelector("#machines-reload")?.addEventListener("click", () => {
    void renderMachines(root, ctx);
  });
  root.querySelector("#machines-review")?.addEventListener("click", () => {
    const target = root.querySelector<HTMLElement>('[data-machine-details]');
    const rows = [...root.querySelectorAll<HTMLElement>("[data-machine-details]")];
    const idle = data.rows.find((row) => row.status !== "online");
    const chosen =
      idle !== undefined
        ? rows.find((node) => node.getAttribute("data-machine-details") === idle.machineId) ?? null
        : (target ?? null);
    if (chosen instanceof HTMLElement) {
      chosen.scrollIntoView({ block: "nearest" });
      chosen.focus();
    } else {
      root.querySelector<HTMLInputElement>("#machines-search")?.focus();
    }
  });
  bindToolbar(root, data);
  bindDetails(root, data);
  bindRename(root, ctx, data);
  bindWorkstation(root, ctx, data);
}

async function fetchEvents(client: StudioClient): Promise<EventEnvelope[]> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const result = await client.GET("/api/v1/events", { params: { query: { limit: 200, since } } });
  if (result.response.ok && result.data !== undefined) return result.data;
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Types d'événements qui justifient le re-rendu temps réel du shell. */
export { MACHINE_PRESENCE_EVENT_TYPES };
