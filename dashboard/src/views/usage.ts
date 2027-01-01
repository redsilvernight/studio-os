/**
 * Consommation — durée, coût et qualité de mesure (P03-usage-ui).
 *
 * - Source unique : GET /api/v1/usage/summary. Les valeurs serveur sont
 *   affichées telles quelles, jamais additionnées ni recalculées ici.
 * - Honnêteté : seul un statut `exact` s'affiche comme un total. `estimated`
 *   → « ≈ … (estimé) », `partial` → « au moins … » + entrées inconnues,
 *   `unknown` → « inconnu », `mixed_currency` → pas de total, détail par
 *   devise. Un statut inconnu du client n'est jamais présenté comme exact.
 * - Base du coût (DEC-0361) : chaque coût porte son étiquette (`bases`) ;
 *   un équivalent API n'est jamais présenté comme une facture. La part
 *   d'abonnement, calculée par le serveur, s'affiche à part, marquée
 *   provisoire pour le mois en cours.
 * - Aucun prompt (le ledger n'en porte pas) ; aucun UUID visible hors
 *   dsTechDetails replié.
 */
import type { StudioClient } from "../api";
import { ApiError } from "../api";
import { dsSectionHeader, dsSkeleton, dsTechDetails, type DsTechRow } from "../ds/ds";
import { describeError, esc, fmtTime } from "../ui";
import { fetchUsageSummary, type UsageAggregate, type UsageGroupBy, type UsageSummary } from "../usageApi";
import "./usage.css";
import { renderUsageSubscriptionsInto } from "./usageSubscriptions";
import { formatAmount, formatDay, formatDuration, plural } from "../format";
import { UI_LABEL } from "../language";

type CostTotal = UsageAggregate["cost"];
type ShareTotal = NonNullable<UsageAggregate["subscription_share"]>;
type AmountTotal = Pick<CostTotal, "status" | "known_sum" | "currency" | "by_currency" | "measured_entries" | "estimated_entries" | "unknown_entries">;
type DurationTotal = UsageAggregate["duration"];
type TokenTotal = UsageAggregate["total_tokens"];
type Coverage = Pick<CostTotal, "measured_entries" | "estimated_entries" | "unknown_entries">;

export const USAGE_PERIODS: ReadonlyArray<{ id: string; label: string; days: number | null }> = [
  { id: "7d", label: "7 jours", days: 7 },
  { id: "30d", label: "30 jours", days: 30 },
  { id: "90d", label: "90 jours", days: 90 },
  { id: "all", label: "Tout", days: null },
];

const USAGE_GROUPINGS: ReadonlyArray<{ id: UsageGroupBy; label: string }> = [
  { id: "task", label: "Par tâche" },
  { id: "configuration", label: "Par moteur" },
  { id: "day", label: "Par jour" },
];

const STATUS_LABEL: Record<string, string> = {
  exact: "mesuré",
  estimated: "estimé",
  partial: "partiel",
  unknown: "inconnu",
  mixed_currency: "devises mélangées",
  none: "aucune mesure",
};

function statusLabel(status: string): string {
  return Object.prototype.hasOwnProperty.call(STATUS_LABEL, status) ? (STATUS_LABEL[status] as string) : `inconnu (${status})`;
}

/** Durée lisible à partir des secondes serveur (conversion d'unité, aucune somme). */
export function formatSeconds(raw: string): string {
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? formatDuration(seconds) : raw;
}

function formatTokens(value: number): string {
  return value.toLocaleString("fr-FR");
}

const BASIS_LABEL: Record<string, string> = {
  measured_billed: "facturé",
  api_equivalent: "équivalent au tarif de l'API, pas votre facture",
  subscription_share: "part de l'abonnement",
};

function basisLabel(basis: string): string {
  return Object.prototype.hasOwnProperty.call(BASIS_LABEL, basis) ? (BASIS_LABEL[basis] as string) : `base inconnue (${basis})`;
}

function basesHtml(bases: ReadonlyArray<string> | undefined): string {
  if (bases === undefined || bases.length === 0) return "";
  const label = bases.map(basisLabel).join(" + ");
  return ` <span class="ds-list-sub" data-usage-basis="${esc(bases.join(" "))}">(${esc(label)})</span>`;
}

/**
 * Valeur honnête d'une métrique selon son statut serveur. `data-usage-status`
 * porte le code ; `data-usage-value` la somme connue brute (jamais totalisée ici).
 */
function honestValueHtml(status: string, raw: string | null, display: string | null, coverage: Coverage, kind: string): string {
  const attrs = `data-usage-metric="${esc(kind)}" data-usage-status="${esc(status)}"${raw === null ? "" : ` data-usage-value="${esc(raw)}"`}`;
  return `<span ${attrs}>${esc(honestText(status, display, coverage))}</span>`;
}

function honestText(status: string, known: string | null, coverage: Coverage): string {
  const unknownPart = coverage.unknown_entries > 0 ? ` · inconnu pour ${plural(coverage.unknown_entries, "entrée", "entrées")}` : "";
  switch (status) {
    case "exact":
      return known ?? "inconnu";
    case "estimated":
      return known === null ? "inconnu" : `≈ ${known} (estimé)`;
    case "partial":
      return known === null ? `inconnu${unknownPart}` : `au moins ${known}${unknownPart}`;
    case "none":
      return "Aucune mesure";
    case "mixed_currency":
      return "Devises mélangées : pas de total";
    case "unknown":
      return "inconnu";
    default:
      return known === null ? `inconnu (${status})` : `au moins ${known} · statut inconnu (${status})`;
  }
}

/** Montant par devise (jamais additionné) ; vide hors devises mélangées. */
function currencyListHtml(cost: AmountTotal): string {
  const parts = (cost.by_currency ?? [])
    .map(
      (amount) =>
        `<li data-usage-currency="${esc(amount.currency)}" data-usage-value="${esc(amount.known_sum)}">` +
        `${esc(formatAmount(amount.known_sum, amount.currency))} (${esc(plural(amount.entries, "entrée", "entrées"))})</li>`,
    )
    .join("");
  return parts === "" ? "" : `<ul class="usage-currencies">${parts}</ul>`;
}

function amountValueHtml(cost: AmountTotal, kind: string): string {
  if (cost.status === "mixed_currency") {
    return `${honestValueHtml(cost.status, null, null, cost, kind)}${currencyListHtml(cost)}`;
  }
  const raw = cost.known_sum ?? null;
  return honestValueHtml(cost.status, raw, raw === null ? null : formatAmount(raw, cost.currency), cost, kind);
}

export function costValueHtml(cost: CostTotal): string {
  return `${amountValueHtml(cost, "cost")}${basesHtml(cost.bases)}`;
}

function shareValueHtml(share: ShareTotal): string {
  const provisional = share.provisional
    ? ` <span class="ds-list-sub" data-usage-provisional>(mois en cours, provisoire)</span>`
    : "";
  return `${amountValueHtml(share, "subscription_share")}${provisional}`;
}

function durationValueHtml(duration: DurationTotal): string {
  const raw = duration.known_sum ?? null;
  return honestValueHtml(duration.status, raw, raw === null ? null : formatSeconds(raw), duration, "duration");
}

export function tokensValueHtml(tokens: TokenTotal): string {
  const raw = tokens.known_sum ?? null;
  return honestValueHtml(tokens.status, raw === null ? null : String(raw), raw === null ? null : formatTokens(raw), tokens, "tokens");
}

/** Total en une ligne de texte, mêmes règles d'honnêteté que le tableau. */
export function usageTotalText(total: UsageAggregate): string {
  const { duration, cost, total_tokens: tokens } = total;
  const costKnown = cost.known_sum ?? null;
  const durationKnown = duration.known_sum ?? null;
  const tokensKnown = tokens.known_sum ?? null;
  return [
    `durée ${honestText(duration.status, durationKnown === null ? null : formatSeconds(durationKnown), duration)}`,
    `coût ${honestText(cost.status, costKnown === null ? null : formatAmount(costKnown, cost.currency), cost)}${(cost.bases ?? []).length === 0 ? "" : ` (${(cost.bases ?? []).map(basisLabel).join(" + ")})`}`,
    `jetons ${honestText(tokens.status, tokensKnown === null ? null : formatTokens(tokensKnown), tokens)}`,
  ].join(" · ");
}

function sourcesText(aggregate: UsageAggregate): string {
  const sources = aggregate.sources ?? [];
  if (sources.length === 0) return "aucune";
  return sources.map((source) => `${source.collector} (${source.entries})`).join(" · ");
}

/* ------------------------------------------------------------------ */
/* Tuiles Atelier : trois chiffres en grand, qualité en mot sous le   */
/* chiffre. Les valeurs exactes du serveur restent dans les attributs */
/* data-usage-* (lecture exacte possible, arrondi affiché).            */
/* ------------------------------------------------------------------ */

/** Symbole monétaire : « € », « $ », sinon le code (jamais inventé). */
export function currencySymbol(currency: string | null | undefined): string {
  if (currency === "EUR") return "€";
  if (currency === "USD") return "$";
  return currency ?? "(devise inconnue)";
}

/** Coût arrondi à l'unité (au centime sous 1) : « 42 € », « 0,13 $ ». Null quand aucun total honnête. */
export function costRoundedText(cost: CostTotal): string | null {
  if (cost.known_sum === null || cost.known_sum === undefined) return null;
  if (cost.status === "mixed_currency") return null;
  const amount = Number(cost.known_sum);
  if (!Number.isFinite(amount)) return null;
  // Sous 1, l'unité afficherait « 0 » pour un coût réel.
  const rounded =
    amount > 0 && amount < 0.01
      ? "< 0,01"
      : amount > 0 && amount < 1
        ? amount.toLocaleString("fr-FR", { maximumFractionDigits: 2 })
        : Math.round(amount).toLocaleString("fr-FR", { maximumFractionDigits: 0 });
  return `${rounded} ${currencySymbol(cost.currency)}`;
}

/** Volume en millions : « 1,2 M ». Valeurs < 1 M affichées en entier. */
export function formatMillions(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1_000_000) return value.toLocaleString("fr-FR", { maximumFractionDigits: 0 });
  return `${(value / 1_000_000).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} M`;
}

function costTileText(cost: CostTotal): { display: string; quality: string } {
  if (cost.status === "mixed_currency") return { display: "Devises mélangées", quality: "détaillées ci-dessous" };
  if (cost.status === "none") return { display: "Aucune mesure", quality: "aucune mesure" };
  const rounded = costRoundedText(cost);
  if (rounded === null) return { display: "inconnu", quality: statusLabel(cost.status) };
  const prefix = cost.status === "exact" ? "" : "≈ ";
  return { display: `${prefix}${rounded}`, quality: statusLabel(cost.status) };
}

function volumeQualityText(tokens: TokenTotal): string {
  const quality = tokens.status === "partial" ? "mesuré en partie" : statusLabel(tokens.status);
  return `jetons, ${quality}`;
}

function shareShortText(share: ShareTotal): string {
  const rounded = costRoundedText({ ...share, bases: [] });
  const amount = rounded === null ? "montant inconnu" : `${share.status === "exact" ? "" : "≈ "}${rounded}`;
  const provisional = share.provisional ? " (mois en cours, provisoire)" : "";
  return `dont ${amount} de l'abonnement${provisional}`;
}

/** Bandeau ambre : équivalent API + honnêteté sur les mesures inconnues. */
export function usageNoticeHtml(total: UsageAggregate): string {
  const parts: string[] = [];
  if ((total.cost.bases ?? []).includes("api_equivalent")) {
    parts.push("Le coût est un <strong>équivalent au tarif de l'API</strong>, pas votre facture.");
  }
  const unknown = total.cost.unknown_entries;
  if (unknown > 0) {
    const rounded = costRoundedText(total.cost);
    parts.push(
      rounded === null
        ? `Pour ${esc(plural(unknown, "mesure"))}, le coût est inconnu.`
        : `Pour ${esc(plural(unknown, "mesure"))}, le coût est inconnu : le total est donc « au moins ${esc(rounded)} ».`,
    );
  }
  if (total.cost.status === "mixed_currency") {
    parts.push("Les coûts sont en plusieurs devises : montants détaillés ci-dessous, sans total.");
  }
  if (parts.length === 0) return "";
  return `<div class="ds-notice ds-notice--warning usage-notice" role="note"><span>${parts.join(" ")}</span></div>`;
}

/** Bloc total : trois tuiles, bandeau ambre, part d'abonnement, sources. */
function usageTotalHtml(total: UsageAggregate): string {
  if (total.entries === 0) {
    return `<p class="ds-list-sub" data-usage-empty>Aucune mesure sur cette période.</p>`;
  }
  const span =
    total.first_period_start && total.last_period_end
      ? ` · du ${fmtTime(total.first_period_start)} au ${fmtTime(total.last_period_end)}`
      : "";
  const cost = costTileText(total.cost);
  const costRaw = total.cost.known_sum ?? null;
  const durationRaw = total.duration.known_sum ?? null;
  const tokensRaw = total.total_tokens.known_sum ?? null;
  const tokensDisplay = tokensRaw === null ? "inconnu" : formatMillions(tokensRaw);
  const share = total.subscription_share;
  return (
    `<div data-usage-total><p class="ds-list-sub">${esc(plural(total.entries, "mesure", "mesures"))}${span}</p>` +
    `<div class="usage-tiles">` +
    `<div class="usage-tile"><span class="usage-tile-label">Coût</span>` +
    `<span class="usage-tile-value" data-usage-metric="cost" data-usage-status="${esc(total.cost.status)}"${costRaw === null ? "" : ` data-usage-value="${esc(costRaw)}"`}>${esc(cost.display)}</span>` +
    `<span class="ds-list-sub">${esc(cost.quality)}</span>${total.cost.status === "mixed_currency" ? currencyListHtml(total.cost) : ""}</div>` +
    `<div class="usage-tile"><span class="usage-tile-label">Durée de travail</span>` +
    `<span class="usage-tile-value" data-usage-metric="duration" data-usage-status="${esc(total.duration.status)}"${durationRaw === null ? "" : ` data-usage-value="${esc(durationRaw)}"`}>${durationRaw === null ? "inconnu" : esc(formatSeconds(durationRaw))}</span>` +
    `<span class="ds-list-sub">${esc(statusLabel(total.duration.status))}</span></div>` +
    `<div class="usage-tile"><span class="usage-tile-label">Volume traité</span>` +
    `<span class="usage-tile-value" data-usage-metric="tokens" data-usage-status="${esc(total.total_tokens.status)}"${tokensRaw === null ? "" : ` data-usage-value="${esc(String(tokensRaw))}"`}>${esc(tokensDisplay)}</span>` +
    `<span class="ds-list-sub">${esc(volumeQualityText(total.total_tokens))}</span></div>` +
    `</div>` +
    `${usageNoticeHtml(total)}` +
    (share
      ? `<p class="ds-list-sub" data-usage-share${share.provisional ? " data-usage-provisional" : ""}>${esc(shareShortText(share))}</p>`
      : "") +
    `<p class="ds-list-sub" data-usage-sources>Sources : ${esc(sourcesText(total))}</p></div>`
  );
}

function groupLabelHtml(groupBy: string, group: UsageAggregate): string {
  const key = group.key ?? {};
  if (groupBy === "task") {
    if (key.task_id === null || key.task_id === undefined) return "Sans tâche";
    const title = key.task_title !== null && key.task_title !== undefined && key.task_title !== "" ? key.task_title : "Tâche sans titre";
    return `<a href="#/taches/${esc(key.task_id)}">${esc(title)}</a>`;
  }
  if (groupBy === "configuration") {
    const parts = [key.harness, key.provider, key.model].filter(
      (part): part is string => part !== null && part !== undefined && part !== "",
    );
    return parts.length === 0 ? "Moteur inconnu" : esc(parts.join(" · "));
  }
  if (groupBy === "day") {
    return key.day === null || key.day === undefined ? "Jour inconnu" : esc(formatDay(key.day));
  }
  return "Total";
}

/** Valeurs courtes d'une ligne de détail : « ≈ » sauf total exact. */
function shortDurationText(duration: DurationTotal): string {
  const raw = duration.known_sum ?? null;
  if (raw === null) return "durée inconnue";
  const text = formatSeconds(raw);
  return duration.status === "exact" ? text : `≈ ${text}`;
}

function shortVolumeText(tokens: TokenTotal): string {
  const raw = tokens.known_sum ?? null;
  if (raw === null) return "volume inconnu";
  const text = `${formatMillions(raw)} jetons`;
  return tokens.status === "exact" ? text : `≈ ${text}`;
}

function shortCostText(cost: CostTotal): string {
  if (cost.status === "mixed_currency") return "plusieurs devises";
  const rounded = costRoundedText(cost);
  if (rounded === null) return cost.status === "none" ? "Aucune mesure" : "inconnu";
  if (cost.status === "exact") return rounded;
  if (cost.status === "partial") return cost.known_sum === null ? "inconnu" : `au moins ${rounded}`;
  return `≈ ${rounded}`;
}

/** Détail compact : une ligne par tâche / moteur / jour. */
function usageGroupsHtml(summary: UsageSummary): string {
  const groups = summary.groups ?? [];
  if (groups.length === 0) return "";
  const rows = groups
    .map(
      (group) =>
        `<li class="usage-row" data-usage-group><span class="grow">` +
        `<span class="usage-row-title">${groupLabelHtml(summary.group_by, group)}</span>` +
        `<span class="ds-list-sub">${esc(shortDurationText(group.duration))} · ${esc(shortVolumeText(group.total_tokens))}</span></span>` +
        `<span class="usage-row-cost" data-usage-metric="cost" data-usage-status="${esc(group.cost.status)}"${group.cost.known_sum == null ? "" : ` data-usage-value="${esc(group.cost.known_sum)}"`}>${esc(shortCostText(group.cost))}</span></li>`,
    )
    .join("");
  const truncated = summary.truncated
    ? `<p class="ds-list-sub" data-usage-truncated>Liste limitée aux ${groups.length} groupes les plus récents ; le total couvre toute la période.</p>`
    : "";
  return (
    `<div class="usage-detail" data-usage-groups><h3 class="usage-detail-title">Détail</h3>` +
    `<ul class="usage-rows">${rows}</ul></div>${truncated}`
  );
}

function techRows(summary: UsageSummary): DsTechRow[] {
  const rows: DsTechRow[] = [
    { label: UI_LABEL.project, value: summary.project_id, mono: true },
    { label: "Regroupement (code)", value: summary.group_by, mono: true },
    { label: "Calculé le", value: fmtTime(summary.generated_at) },
  ];
  if (summary.task_id) rows.push({ label: UI_LABEL.task, value: summary.task_id, mono: true });
  if (summary.since) rows.push({ label: "Depuis (inclus)", value: summary.since, mono: true });
  if (summary.until) rows.push({ label: "Jusqu'à (exclu)", value: summary.until, mono: true });
  rows.push({ label: "Statut coût (code)", value: summary.total.cost.status, mono: true });
  return rows;
}

export function usageSummaryHtml(summary: UsageSummary): string {
  return `${usageTotalHtml(summary.total)}${usageGroupsHtml(summary)}${dsTechDetails(techRows(summary), "Détails techniques · période et identifiants")}`;
}

function usageUnavailableHtml(error: unknown): string {
  const text =
    error instanceof ApiError && error.status === 403
      ? "Votre compte n'a pas accès à la consommation de ce projet."
      : `Consommation indisponible. ${describeError(error)}`;
  return `<p class="ds-list-sub" data-usage-unavailable>${esc(text)}</p>`;
}

/** Section de la fiche tâche : total de la tâche, toute période. */
export function taskUsageSectionHtml(usage: UsageSummary | null | undefined): string {
  if (usage === undefined) return "";
  const body =
    usage === null
      ? `<p class="ds-list-sub" data-usage-unavailable>Consommation indisponible pour le moment.</p>`
      : `${usageTotalHtml(usage.total)}${dsTechDetails(techRows(usage), "Détails techniques · période et identifiants")}`;
  return `<section class="task-detail-section" aria-label="Consommation" data-usage>${dsSectionHeader("Consommation")}${body}</section>`;
}

export interface UsageViewContext {
  client: StudioClient;
  projectId: string;
  authed: boolean;
  /** Horloge injectable (tests). */
  now?: () => number;
}

export function usageSince(periodId: string, now: number): string | undefined {
  const days = USAGE_PERIODS.find((period) => period.id === periodId)?.days ?? null;
  return days === null ? undefined : new Date(now - days * 86_400_000).toISOString();
}

function segHtml(name: string, label: string, options: ReadonlyArray<{ id: string; label: string }>, current: string): string {
  const buttons = options
    .map(
      (option) =>
        `<button type="button" class="seg-btn" data-${name}="${esc(option.id)}" aria-pressed="${option.id === current ? "true" : "false"}">${esc(option.label)}</button>`,
    )
    .join("");
  return `<div class="seg" role="group" aria-label="${esc(label)}">${buttons}</div>`;
}

function controlsHtml(groupBy: UsageGroupBy): string {
  return (
    `<div class="usage-controls">` +
    segHtml("usage-group-by", "Détail par", USAGE_GROUPINGS, groupBy) +
    `</div>`
  );
}

function projectSectionHtml(periodId: string, controls: string, body: string): string {
  return (
    `<section data-usage aria-label="Consommation">` +
    `<div class="ds-section-header"><h2>Consommation</h2>${segHtml("usage-period", "Période", USAGE_PERIODS, periodId)}</div>` +
    `<p class="ds-list-sub">Ce que le travail des agents a coûté et duré. <a href="#/a-valider/suggestions">Voir ce que les suggestions d'amélioration coûtent et rapportent</a></p>` +
    `${controls}<div data-usage-body aria-live="polite">${body}</div><div data-usage-subscriptions></div></section>`
  );
}

/** Section de la vue d'ensemble projet : période et regroupement au choix. */
export async function renderProjectUsageInto(root: HTMLElement, ctx: UsageViewContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML = "";
    return;
  }
  const now = ctx.now ?? Date.now;
  let periodId = "30d";
  let groupBy: UsageGroupBy = "task";
  let generation = 0;
  root.innerHTML = projectSectionHtml(periodId, controlsHtml(groupBy), dsSkeleton(3));

  const load = async (): Promise<void> => {
    generation += 1;
    const current = generation;
    const body = root.querySelector<HTMLElement>("[data-usage-body]");
    if (body === null) return;
    body.innerHTML = dsSkeleton(3);
    let html: string;
    try {
      const since = usageSince(periodId, now());
      const summary = await fetchUsageSummary(ctx.client, {
        projectId: ctx.projectId,
        groupBy,
        ...(since === undefined ? {} : { since }),
      });
      html = usageSummaryHtml(summary);
    } catch (error) {
      html = usageUnavailableHtml(error);
    }
    if (current === generation) body.innerHTML = html;
  };

  root.querySelectorAll<HTMLButtonElement>("[data-usage-period]").forEach((button) => {
    button.addEventListener("click", () => {
      periodId = button.dataset["usagePeriod"] ?? periodId;
      root.querySelectorAll<HTMLButtonElement>("[data-usage-period]").forEach((other) => {
        other.setAttribute("aria-pressed", other === button ? "true" : "false");
      });
      void load();
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-usage-group-by]").forEach((button) => {
    button.addEventListener("click", () => {
      groupBy = (button.dataset["usageGroupBy"] as UsageGroupBy | undefined) ?? groupBy;
      root.querySelectorAll<HTMLButtonElement>("[data-usage-group-by]").forEach((other) => {
        other.setAttribute("aria-pressed", other === button ? "true" : "false");
      });
      void load();
    });
  });
  const subscriptionsSlot = root.querySelector<HTMLElement>("[data-usage-subscriptions]");
  await Promise.all([
    load(),
    subscriptionsSlot === null
      ? Promise.resolve()
      : renderUsageSubscriptionsInto(subscriptionsSlot, { client: ctx.client, projectId: ctx.projectId, onChange: () => void load(), now }),
  ]);
}
