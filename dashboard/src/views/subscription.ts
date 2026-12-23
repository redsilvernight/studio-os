/**
 * Abonnement (fiche N3, S4-stripe) — route `#/abonnement`.
 *
 * Visible dans la barre uniquement pour le propriétaire ; l'écran reste
 * atteignable en lien direct par les autres rôles mais explique que la
 * gestion de l'abonnement est réservée au propriétaire (jamais un 403 brut).
 *
 * Le paiement se fait chez Stripe (page hébergée) : « Passer à Pro » ouvre une
 * modale de confirmation (jamais de popup native) puis redirige ; « Gérer »
 * ouvre le portail. Le plan ne change que par webhook signé : au retour
 * (`?checkout=success|portal`) on affiche « en attente de confirmation » tant
 * que le plan n'a pas changé, sans rien modifier localement.
 *
 * `GET /studios/{id}/billing` (S4b) donne l'état Stripe : essai en cours (fin
 * de l'essai), impayé (fin du délai de grâce avant retour au plan gratuit,
 * données conservées). L'onglet « Usage » montre les compteurs du plan
 * (`GET /studios/{id}/entitlements`), lisibles par tout membre. La comparaison
 * des deux plans vient de `billingPlans.ts`.
 */
import { dsBadge, dsModalHtml, dsStateHtml, closeDsDialog, focusDsErrorBox, openDsDialog } from "../ds/ds";
import { formatNumber, formatVolume } from "../format";
import { esc } from "../ui";
import { getActiveStudio } from "../studioStore";
import type { StudioRole } from "../studiosApi";
import { planLabel, settingsPageHeader } from "./settings";
import "./subscription.css";
import { PLAN_LIMITS } from "../billingPlans";
import {
  BILLING_PRICES,
  billingErrorMessage,
  createCheckout,
  createPortal,
  getBillingStatus,
  getEntitlements,
  parseCheckoutReturn,
  type BillingInterval,
  type BillingStatus,
  type CheckoutReturn,
  type StudioEntitlements,
} from "../billingApi";

export type SubscriptionTab = "plan" | "usage";

export interface SubscriptionOptions {
  baseUrl: string;
  /** Retour de Stripe, déjà extrait de l'URL. */
  checkoutReturn?: CheckoutReturn | null;
  /** Redirection vers l'URL Stripe (injectable pour les tests). */
  redirect?: (url: string) => void;
  /** Onglet ouvert à l'arrivée : `#/abonnement` ouvre le plan, `#/reglages/usage` l'usage. */
  initialTab?: SubscriptionTab;
}

function planTone(plan: string): "success" | "info" | "neutral" {
  const folded = plan.trim().toLowerCase();
  if (folded.startsWith("gratuit") || folded.startsWith("free")) return "neutral";
  if (folded.startsWith("pro")) return "info";
  return "success";
}

const isPro = (plan: string): boolean => plan.trim().toLowerCase().startsWith("pro");

function returnNotice(checkoutReturn: CheckoutReturn | null | undefined, pro: boolean): string {
  if (checkoutReturn === "cancel")
    return `<div class="ds-notice ds-notice--info" role="status"><strong>Paiement annulé.</strong> Rien n'a été facturé ; le plan reste inchangé.</div>`;
  if ((checkoutReturn === "success" || checkoutReturn === "portal") && !pro)
    return `<div class="ds-notice ds-notice--info" role="status"><strong>En attente de confirmation.</strong> Stripe confirme votre abonnement ; le plan se met à jour dès sa confirmation, rechargez la page dans un instant.</div>`;
  if (checkoutReturn === "portal")
    return `<div class="ds-notice ds-notice--info" role="status"><strong>Retour du portail.</strong> Les changements faits chez Stripe apparaîtront ici après confirmation.</div>`;
  return "";
}

const dayLabel = (iso: string): string => new Date(iso).toLocaleDateString("fr-FR");

/** Essai en cours ou impayé : seuls états de `GET .../billing` qui demandent un avis. */
export function billingNoticeHtml(status: BillingStatus): string {
  if (status.past_due_since !== null && status.grace_ends_at !== null)
    return `<div class="ds-notice ds-notice--danger" role="alert"><strong>Paiement en échec.</strong> Mettez à jour votre moyen de paiement avant le ${esc(dayLabel(status.grace_ends_at))} (${status.grace_days} jours de grâce) : passé ce délai, le studio repasse au plan gratuit. Ensuite, ce qui dépasse les durées du plan Gratuit peut être supprimé. <button class="ds-btn" type="button" id="sub-card-btn">Mettre à jour la carte</button></div>`;
  if (status.status === "trialing" && status.trial_ends_at !== null)
    return `<div class="ds-notice ds-notice--info"><strong>Essai gratuit en cours.</strong> Il se termine le ${esc(dayLabel(status.trial_ends_at))} ; le premier paiement (${esc(PRICES)}, selon la facturation choisie) a lieu à cette date, résiliable avant depuis le portail.</div>`;
  return "";
}

const USAGE_LABELS: Record<string, string> = {
  storage_bytes: "Stockage",
  projects: "Projets",
  members: "Membres",
  machines: "Appareils",
};

/** Compteurs du plan face à leurs plafonds ; seules les clés connues sont listées. */
export function usageHtml(entitlements: StudioEntitlements): string {
  const rows = Object.entries(USAGE_LABELS).flatMap(([key, label]) => {
    const counter = entitlements.counters.find((item) => item.key === key);
    if (counter === undefined) return [];
    const max = entitlements.limits.find((item) => item.key === key)?.max_value ?? null;
    const fmt = (value: number): string => (key === "storage_bytes" ? formatVolume(value) : formatNumber(value));
    const text = max === null ? `${fmt(counter.value)} · illimité` : `${fmt(counter.value)} sur ${fmt(max)}`;
    const bar =
      max === null
        ? ""
        : `<progress value="${Math.min(Math.max(counter.value, 0), max <= 0 ? 100 : max)}" max="${max <= 0 ? 100 : max}" aria-label="${esc(`${label} : ${text}`)}"></progress>`;
    return [`<li class="sub-usage-row"><strong>${esc(label)}</strong><span>${esc(text)}</span>${bar}</li>`];
  });
  return rows.length === 0
    ? `<p>Aucun compteur disponible pour le moment.</p>`
    : `<ul class="sub-usage">${rows.join("")}</ul>`;
}

type LimitKey = keyof typeof PLAN_LIMITS;
// Aucun bouton de sauvegarde dans le dashboard : ne pas laisser croire le contraire.
const BACKUP_HOW = "(par l'API, pas encore de bouton dans l'application)";
const PRICES = `${BILLING_PRICES.month} ou ${BILLING_PRICES.year}`;
const FREE = 0;
const PRO = 1;
type Column = typeof FREE | typeof PRO;

/** Valeur lisible d'une limite du catalogue. */
function limit(key: LimitKey, column: Column): string {
  const value: number | null = PLAN_LIMITS[key][column];
  if (value === null) return "Illimité";
  if (key.endsWith("_bytes"))
    return value < 1024 ** 3 ? `${formatNumber(value / 1024 ** 2)} Mio` : formatVolume(value);
  if (key.endsWith("_days")) return value === 365 ? "1 an" : `${formatNumber(value)} jours`;
  return formatNumber(value);
}

const backupLabel = (column: Column): string =>
  PLAN_LIMITS.on_demand_backups_per_day[column] === 0
    ? "Non"
    : `${limit("on_demand_backups_per_day", column)} par jour, gardée ${limit("backup_daily_retention_days", column)}`;

const COMPARISON: [string, [string, LimitKey | "backup"][]][] = [
  ["Fichiers", [
    ["Stockage du studio", "storage_bytes"],
    ["Taille maximale d'un fichier", "file_size_bytes"],
    ["Fichiers partagés conservés", "transfer_retention_days"],
  ]],
  ["Historique", [
    ["Activité", "event_retention_days"],
    ["Chronologie", "timeline_retention_days"],
    ["Consommation IA", "usage_retention_days"],
    ["Versions maximales par note de connaissance (au-delà, modification refusée)", "vault_versions_per_note"],
    ["Instantanés d'exécution des agents", "snapshot_retention_days"],
  ]],
  ["Équipe", [
    ["Membres", "members"],
    ["Appareils", "machines"],
    ["Projets", "projects"],
    ["Studios créés par compte", "studios_per_account"],
  ]],
  ["Sécurité et débit", [
    [`Sauvegarde du studio à la demande ${BACKUP_HOW}`, "backup"],
    ["Connexions en direct simultanées", "sse_connections"],
    ["Requêtes par minute", "requests_per_minute"],
  ]],
];

function comparisonHtml(): string {
  const groups = COMPARISON.map(([group, rows]) => {
    const lines = rows.map(([label, key]) => {
      const cell = (column: Column): string => esc(key === "backup" ? backupLabel(column) : limit(key, column));
      return `<tr><th scope="row">${esc(label)}</th><td>${cell(FREE)}</td><td>${cell(PRO)}</td></tr>`;
    });
    return `<tbody><tr><th scope="colgroup" colspan="3">${esc(group)}</th></tr>${lines.join("")}</tbody>`;
  });
  groups.unshift(`<tbody><tr><th scope="row">Prix par studio</th><td>0 €</td><td>${esc(PRICES)}</td></tr></tbody>`);
  return (
    `<table class="sub-cmp"><caption class="sub-sr">Comparaison des plans Gratuit et Pro</caption>` +
    `<thead><tr><th scope="col">Ce qui change</th><th scope="col">Gratuit</th><th scope="col">Pro</th></tr></thead>${groups.join("")}</table>`
  );
}

const bullets = (items: string[]): string => `<ul class="sub-list">${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;

function planCards(): string {
  const storage = (column: Column): string =>
    `${limit("storage_bytes", column)} de fichiers, ${limit("file_size_bytes", column)} par fichier`;
  const free =
    `<section class="app-card sub-plan" aria-labelledby="sub-free"><div class="app-card-text">` +
    `<h2 id="sub-free">Gratuit ${dsBadge("Votre plan", "neutral")}</h2><p class="sub-price">0 €</p>` +
    `<p class="hint">Pour démarrer et travailler en petite équipe.</p>` +
    bullets([
      "Projets, tâches, roadmaps, agents IA, connaissances, application desktop",
      storage(FREE),
      `Historique sur ${limit("event_retention_days", FREE)}`,
      `${limit("members", FREE)} membres, ${limit("machines", FREE)} appareils, ${limit("projects", FREE)} projets`,
      "Lecture et export de vos données toujours ouverts",
    ]) +
    `</div></section>`;
  const pro =
    `<section class="app-card sub-plan sub-plan--pro" aria-labelledby="sub-pro"><div class="app-card-text">` +
    `<h2 id="sub-pro">Pro</h2>` +
    `<p class="sub-price"><span class="sub-month">${esc(BILLING_PRICES.month)}</span><span class="sub-year">${esc(BILLING_PRICES.year)}</span></p>` +
    `<p class="hint">Prix par studio, pas par membre.</p>` +
    bullets([
      "<strong>Tout le plan Gratuit, plus :</strong>",
      storage(PRO),
      `Historique sur ${limit("event_retention_days", PRO)}`,
      `${limit("members", PRO)} membres, appareils et projets illimités`,
      `Sauvegarde du studio, ${backupLabel(PRO)} ${BACKUP_HOW}`,
    ]) +
    `</div><div class="settings-actions"><button class="ds-btn ds-btn--primary" type="button" id="sub-upgrade">Essayer Pro 14 jours</button></div>` +
    `<p class="hint">Résiliable avant la fin de l'essai sans rien payer.</p></section>`;
  return (
    `<fieldset class="ds-field sub-interval"><legend>Facturation de Pro</legend>` +
    `<label><input type="radio" name="sub-interval" value="month" checked> Mensuelle · ${esc(BILLING_PRICES.month)}</label>` +
    `<label><input type="radio" name="sub-interval" value="year"> Annuelle · ${esc(BILLING_PRICES.year)} (2 mois offerts)</label></fieldset>` +
    `<div class="sub-plans">${free}${pro}</div>`
  );
}

function proBenefitsHtml(): string {
  const rows: [string, string][] = [
    ["Fichiers", `${limit("storage_bytes", PRO)}, ${limit("file_size_bytes", PRO)} par fichier, gardés ${limit("transfer_retention_days", PRO)} (Gratuit : ${limit("storage_bytes", FREE)}, ${limit("file_size_bytes", FREE)}, ${limit("transfer_retention_days", FREE)})`],
    ["Historique", `Activité, chronologie et consommation IA sur ${limit("event_retention_days", PRO)} (Gratuit : ${limit("event_retention_days", FREE)})`],
    ["Équipe", `${limit("members", PRO)} membres, appareils et projets illimités (Gratuit : ${limit("members", FREE)}, ${limit("machines", FREE)}, ${limit("projects", FREE)})`],
    ["Sauvegarde", `Sauvegarde du studio à la demande, ${backupLabel(PRO)} ${BACKUP_HOW}`],
  ];
  return (
    `<section class="app-card" aria-labelledby="sub-benefits"><div class="app-card-text"><h2 id="sub-benefits">Ce que Pro vous apporte</h2>` +
    bullets(rows.map(([label, text]) => `<strong>${esc(label)}</strong> · ${esc(text)}`)) +
    `</div></section>` +
    `<details class="app-card sub-details"><summary>Voir la comparaison complète</summary>${comparisonHtml()}</details>`
  );
}

const FAQ =
  `<section class="app-card" aria-labelledby="sub-faq"><div class="app-card-text"><h2 id="sub-faq">Avant de payer</h2><dl class="sub-faq">` +
  `<dt>Que se passe-t-il si j'arrête Pro ?</dt><dd>Le studio repasse en Gratuit. Lecture et export restent ouverts ; les ajouts au-delà des limites sont refusés. Les fichiers partagés, instantanés et historiques plus anciens que les durées du plan Gratuit sont supprimés, au plus tôt 7 jours après, sans e-mail d'avertissement : exportez avant ce que vous voulez garder.</dd>` +
  `<dt>Qui voit ma carte ?</dt><dd>Stripe seulement, Studi'OS ne la voit jamais. Factures et résiliation sont dans le portail Stripe.</dd>` +
  `<dt>Qui peut changer le plan ?</dt><dd>Le propriétaire du studio.</dd></dl></div></section>`;

/** Ce que la résiliation retire, rappelé avant d'ouvrir le portail. */
function portalWarningHtml(storageUsed: number | null): string {
  const over = storageUsed !== null && storageUsed > PLAN_LIMITS.storage_bytes[FREE];
  return (
    `<p>Vous allez être redirigé vers le portail Stripe : factures, carte et résiliation.</p>` +
    `<p>Si vous résiliez, à la fin de la période payée :</p>` +
    bullets([
      `stockage ramené à ${limit("storage_bytes", FREE)}` +
        (over ? ` (vous utilisez ${esc(formatVolume(storageUsed))} : plus d'envoi tant que vous dépassez)` : ""),
      `fichiers partagés et instantanés d'agents de plus de ${limit("transfer_retention_days", FREE)} supprimés`,
      `historique de plus de ${limit("event_retention_days", FREE)} supprimé`,
      `note de connaissance ayant déjà ${limit("vault_versions_per_note", FREE)} versions : plus modifiable`,
      "plus de nouvelle sauvegarde",
    ]) +
    `<p>Les suppressions ont lieu au plus tôt 7 jours après, sans e-mail d'avertissement : exportez avant ce que vous voulez garder.</p>`
  );
}

export function subscriptionHtml(
  role: StudioRole,
  checkoutReturn?: CheckoutReturn | null,
  initialTab: SubscriptionTab = "plan",
): string {
  const studio = getActiveStudio();
  const header = settingsPageHeader(
    initialTab === "usage" ? "Usage" : "Abonnement",
    initialTab === "usage"
      ? "Consommation du studio actif face aux limites de son plan."
      : `Plan de «${studio?.name ?? "ce studio"}». Pro ajoute de la place, de la durée et des sauvegardes.`,
    initialTab === "usage" ? "usage" : "subscription",
  );
  if (studio === null) {
    return (
      `${header}` +
      dsStateHtml("empty", { title: "Aucun studio", message: "Aucun studio n'est disponible pour le moment." })
    );
  }
  const owner = role === "owner";
  const pro = isPro(studio.plan);
  const status = studio.status === "suspended" ? dsBadge("Suspendu", "danger") : dsBadge("Actif", "success");
  const price = !pro
    ? "0 € · sans limite de durée"
    : owner
      ? "Montant, périodicité et factures : dans le portail Stripe."
      : "Plan payant, géré par le propriétaire.";
  const current =
    `<section class="app-card sub-current" aria-labelledby="subscription-plan"><div class="app-card-text">` +
    `<h2 id="subscription-plan">Plan actuel</h2>` +
    `<p class="sub-now">${esc(studio.name)} est en plan ${dsBadge(planLabel(studio.plan), planTone(studio.plan))} ${status}</p>` +
    `<p class="hint">${esc(price)}</p>` +
    (studio.status === "suspended"
      ? `<p>Ce studio est suspendu : la lecture reste possible, les nouveaux envois sont refusés. Si un paiement a échoué, mettez la carte à jour ; sinon contactez le support.</p>`
      : "") +
    (owner ? "" : `<p>Seul le propriétaire peut changer de plan. Demandez-lui si vous avez besoin de plus de place.</p>`) +
    `<div id="sub-current-usage" aria-live="polite"><p>Chargement de l'usage…</p></div></div>` +
    (owner && pro
      ? `<div class="settings-actions"><button class="ds-btn ds-btn--primary" type="button" id="sub-manage-btn">Gérer l'abonnement</button></div>`
      : "") +
    `</section>`;
  const modal = dsModalHtml({
    id: "sub-confirm",
    title: "Continuer vers Stripe",
    body: `<div id="sub-confirm-text"></div>`,
    actions: [
      { label: "Annuler", id: "sub-confirm-cancel" },
      { label: "Continuer", id: "sub-confirm-ok", variant: "primary" },
    ],
  });
  const compare = `<section class="app-card" aria-labelledby="sub-compare"><div class="app-card-text"><h2 id="sub-compare">Comparaison détaillée</h2>${comparisonHtml()}</div></section>`;
  const offers = pro ? proBenefitsHtml() : (owner ? planCards() : "") + compare + FAQ;
  const usage = `<div id="sub-usage" aria-live="polite"><p>Chargement de l'usage…</p></div>`;
  return (
    `${header}<div id="sub-feedback">${returnNotice(checkoutReturn, pro)}</div><div id="sub-billing" aria-live="polite"></div>` +
    (initialTab === "usage" ? usage : `<div class="sub-page">${current}${offers}</div>`) +
    (owner ? modal : "")
  );
}

export function renderSubscription(view: HTMLElement, role: StudioRole, options?: SubscriptionOptions): void {
  const checkoutReturn =
    options?.checkoutReturn !== undefined ? options.checkoutReturn : parseCheckoutReturn(window.location.search, window.location.hash);
  const initialTab: SubscriptionTab = options?.initialTab ?? "plan";
  view.innerHTML = subscriptionHtml(role, checkoutReturn, initialTab);
  const studio = getActiveStudio();
  if (options === undefined || studio === null) return;
  // Page Usage ou carte « Plan actuel » : les mêmes compteurs, lisibles par tout membre.
  const usage = view.querySelector<HTMLElement>("#sub-usage, #sub-current-usage");
  let storageUsed: number | null = null;
  getEntitlements(options.baseUrl, studio.id).then(
    (entitlements) => {
      storageUsed = entitlements.counters.find((item) => item.key === "storage_bytes")?.value ?? null;
      if (usage !== null) usage.innerHTML = usageHtml(entitlements);
    },
    () => {
      if (usage !== null) usage.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert">Impossible de charger l'usage du studio. Rechargez la page.</div>`;
    },
  );
  if (role !== "owner") return;
  const billing = view.querySelector<HTMLElement>("#sub-billing");
  getBillingStatus(options.baseUrl, studio.id).then(
    (status) => {
      if (billing !== null) billing.innerHTML = billingNoticeHtml(status);
    },
    () => {
      if (billing !== null)
        billing.innerHTML = `<div class="ds-notice ds-notice--info">État de facturation indisponible. Rechargez la page.</div>`;
    },
  );
  billing?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("#sub-card-btn");
    if (button === null) return;
    button.disabled = true;
    go(createPortal(options.baseUrl, studio.id));
  });
  const redirect = options.redirect ?? ((url: string) => window.location.assign(url));
  const feedback = view.querySelector<HTMLElement>("#sub-feedback");
  const ok = view.querySelector<HTMLButtonElement>("#sub-confirm-ok");
  const confirmText = view.querySelector<HTMLElement>("#sub-confirm-text");
  let pending: "checkout" | "portal" = "checkout";
  const fail = (error: unknown): void => {
    if (feedback !== null) {
      feedback.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Action impossible.</strong> ${esc(billingErrorMessage(error))}</div>`;
      const box = feedback.firstElementChild;
      if (box instanceof HTMLElement) focusDsErrorBox(box);
    }
    setBusy(false);
  };
  // Interrogé à chaque appel : « Mettre à jour la carte » arrive après coup.
  const setBusy = (busy: boolean): void =>
    view.querySelectorAll<HTMLButtonElement>("#sub-upgrade, #sub-manage-btn, #sub-card-btn").forEach((button) => (button.disabled = busy));
  const go = (call: Promise<{ url: string }>): void => {
    setBusy(true);
    if (feedback !== null) feedback.innerHTML = `<div class="ds-notice ds-notice--info" role="status">Redirection vers Stripe…</div>`;
    call.then(({ url }) => redirect(url), fail);
  };
  const upgrade = view.querySelector<HTMLButtonElement>("#sub-upgrade");
  upgrade?.addEventListener("click", () => {
    pending = "checkout";
    const yearly = view.querySelector<HTMLInputElement>('input[name="sub-interval"][value="year"]')?.checked === true;
    const price = yearly ? BILLING_PRICES.year : BILLING_PRICES.month;
    if (confirmText !== null)
      confirmText.textContent = `14 jours d'essai, puis ${price}. Vous allez être redirigé vers la page de paiement sécurisée de Stripe.`;
    openDsDialog(view, "sub-confirm", upgrade);
  });
  const manage = view.querySelector<HTMLButtonElement>("#sub-manage-btn");
  manage?.addEventListener("click", () => {
    pending = "portal";
    if (confirmText !== null) confirmText.innerHTML = portalWarningHtml(storageUsed);
    openDsDialog(view, "sub-confirm", manage);
  });
  ok?.addEventListener("click", () => {
    closeDsDialog(view, "sub-confirm");
    if (pending === "portal") return go(createPortal(options.baseUrl, studio.id));
    const interval = view.querySelector<HTMLInputElement>('input[name="sub-interval"]:checked')?.value;
    go(createCheckout(options.baseUrl, studio.id, (interval === "year" ? "year" : "month") satisfies BillingInterval));
  });
}
