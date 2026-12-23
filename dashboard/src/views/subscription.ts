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
import { createStudioBackup, getStudioExport } from "../studioLifecycleApi";
import { ApiError } from "../api";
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
export function billingNoticeHtml(status: BillingStatus, now: number = Date.now()): string {
  if (status.past_due_since !== null && status.grace_ends_at !== null)
    return `<div class="ds-notice ds-notice--danger sub-banner" role="alert"><strong>Le paiement a échoué</strong><span>Mettez à jour votre carte avant le ${esc(dayLabel(status.grace_ends_at))} (${status.grace_days} jours de grâce). Après cette date, le studio repasse en Gratuit ; vous gardez l'accès en lecture et l'export. Ensuite, ce qui dépasse les durées du plan Gratuit peut être supprimé.</span><button class="ds-btn" type="button" id="sub-card-btn">Mettre à jour la carte</button></div>`;
  if (status.status === "trialing" && status.trial_ends_at !== null) {
    const days = Math.max(0, Math.ceil((Date.parse(status.trial_ends_at) - now) / 86_400_000));
    const left = days === 0 ? "dernier jour" : `${days} jour${days > 1 ? "s" : ""} restant${days > 1 ? "s" : ""}`;
    return `<div class="ds-notice ds-notice--info sub-banner" role="status"><strong>Essai Pro : ${left}</strong><span>Premier prélèvement (${esc(PRICES)}, selon la facturation choisie) le ${esc(dayLabel(status.trial_ends_at))}. Résiliez avant cette date pour ne rien payer.</span><button class="ds-btn" type="button" id="sub-card-btn">Gérer ou résilier</button></div>`;
  }
  return "";
}

const USAGE_LABELS: Record<string, string> = {
  storage_bytes: "Stockage",
  members: "Membres",
  machines: "Appareils",
  projects: "Projets",
};

/** Compteurs du plan face à leurs plafonds ; seules les clés connues sont listées. */
export function usageHtml(entitlements: StudioEntitlements, compact = false): string {
  const rows = Object.entries(USAGE_LABELS).flatMap(([key, label]) => {
    const counter = entitlements.counters.find((item) => item.key === key);
    if (counter === undefined) return [];
    const max = entitlements.limits.find((item) => item.key === key)?.max_value ?? null;
    const fmt = (value: number): string => (key === "storage_bytes" ? formatVolume(value) : formatNumber(value));
    const text = max === null ? `${fmt(counter.value)} · illimité` : `${fmt(counter.value)} ${compact ? "/" : "sur"} ${fmt(max)}`;
    const near = max !== null && max > 0 && counter.value / max >= 0.8 ? ' class="sub-near"' : "";
    const bar =
      max === null
        ? ""
        : `<progress${near} value="${Math.min(Math.max(counter.value, 0), max <= 0 ? 100 : max)}" max="${max <= 0 ? 100 : max}" aria-label="${esc(`${label} : ${text}`)}"></progress>`;
    return [`<li class="sub-usage-row"><strong>${esc(label)}</strong><span>${esc(text)}</span>${bar}</li>`];
  });
  return rows.length === 0
    ? `<p>Aucun compteur disponible pour le moment.</p>`
    : `<ul class="sub-usage">${rows.join("")}</ul>`;
}

type LimitKey = keyof typeof PLAN_LIMITS;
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
    ["Sauvegarde du studio à la demande", "backup"],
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

const bullets = (items: string[], cls = "sub-list"): string => `<ul class="${cls}">${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;

function planCards(): string {
  const storage = (column: Column): string =>
    `${limit("storage_bytes", column)} de fichiers, ${limit("file_size_bytes", column)} par fichier`;
  const price = (value: string): string => {
    const [amount = value, period = ""] = value.split(" / ");
    return `${esc(amount)} <small>/ ${esc(period)}</small>`;
  };
  const free =
    `<section class="sub-card sub-plan" aria-labelledby="sub-free">` +
    `<h2 id="sub-free">Gratuit ${dsBadge("Votre plan", "neutral")}</h2><p class="sub-price">0 €</p>` +
    `<p class="hint">Pour démarrer et travailler en petite équipe.</p>` +
    bullets(
      [
        "Projets, tâches, roadmaps, agents IA, connaissances, application desktop",
        storage(FREE),
        `Historique sur ${limit("event_retention_days", FREE)}`,
        `${limit("members", FREE)} membres, ${limit("machines", FREE)} appareils, ${limit("projects", FREE)} projets`,
        "Lecture et export de vos données toujours ouverts",
      ],
      "sub-checks",
    ) +
    `</section>`;
  const pro =
    `<section class="sub-card sub-plan sub-plan--pro" aria-labelledby="sub-pro">` +
    `<h2 id="sub-pro">Pro</h2>` +
    `<p class="sub-price"><span class="sub-month">${price(BILLING_PRICES.month)}</span><span class="sub-year">${price(BILLING_PRICES.year)}</span></p>` +
    `<p class="hint">Prix par studio, pas par membre.</p>` +
    bullets(
      [
        "<strong>Tout le plan Gratuit, plus :</strong>",
        storage(PRO),
        `Historique sur ${limit("event_retention_days", PRO)}`,
        `${limit("members", PRO)} membres, appareils et projets illimités`,
        `Sauvegarde du studio, ${backupLabel(PRO)}`,
      ],
      "sub-checks",
    ) +
    `<button class="ds-btn ds-btn--primary" type="button" id="sub-upgrade">Essayer Pro 14 jours</button>` +
    `<p class="hint">Puis <span class="sub-month">9 € par mois</span><span class="sub-year">90 € par an</span>. Résiliable avant la fin de l'essai sans rien payer.</p></section>`;
  return (
    `<fieldset class="sub-interval"><legend>Facturation de Pro</legend>` +
    `<label><input type="radio" name="sub-interval" value="month" checked>Mensuelle</label>` +
    `<label><input type="radio" name="sub-interval" value="year">Annuelle · 2 mois offerts</label></fieldset>` +
    `<div class="sub-plans">${free}${pro}</div>`
  );
}

function proBenefitsHtml(owner: boolean): string {
  const row = (title: string, text: string, action = ""): string =>
    `<li class="sub-row"><div><strong>${esc(title)}</strong><span>${esc(text)}</span></div>${action}</li>`;
  const backupButton = owner ? `<button class="ds-btn" type="button" id="sub-backup-btn">Sauvegarder maintenant</button>` : "";
  return (
    `<h2 id="sub-benefits">Ce que Pro vous apporte</h2>` +
    `<section class="sub-card" aria-labelledby="sub-benefits"><ul class="sub-rows">` +
    row("Fichiers", `${limit("storage_bytes", PRO)}, ${limit("file_size_bytes", PRO)} par fichier, gardés ${limit("transfer_retention_days", PRO)} (Gratuit : ${limit("storage_bytes", FREE)}, ${limit("file_size_bytes", FREE)}, ${limit("transfer_retention_days", FREE)})`) +
    row(`Historique d'${limit("event_retention_days", PRO).replace(/^1 /, "un ")}`, `Activité, chronologie, consommation IA (Gratuit : ${limit("event_retention_days", FREE)})`) +
    row("Sauvegarde", backupLabel(PRO), backupButton) +
    `</ul><div id="sub-backup-status" aria-live="polite"></div></section>` +
    `<details class="sub-details"><summary class="ds-btn ds-btn--ghost">Voir la comparaison complète</summary><div class="sub-card">${comparisonHtml()}</div></details>`
  );
}

const FAQ =
  `<h2 id="sub-faq">Avant de payer</h2><section class="sub-card" aria-labelledby="sub-faq"><dl class="sub-faq">` +
  `<dt>Que se passe-t-il si j'arrête Pro ?</dt><dd>Le studio repasse en Gratuit. Lecture et export restent ouverts ; les ajouts au-delà des limites sont refusés. Les fichiers partagés, instantanés et historiques plus anciens que les durées du plan Gratuit sont supprimés, au plus tôt 7 jours après, sans e-mail d'avertissement : exportez avant ce que vous voulez garder.</dd>` +
  `<dt>Qui voit ma carte ?</dt><dd>Stripe seulement, Studi'OS ne la voit jamais. Factures et résiliation sont dans le portail Stripe.</dd>` +
  `<dt>Qui peut changer le plan ?</dt><dd>Le propriétaire du studio.</dd></dl></section>`;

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
  const owner = role === "owner";
  const pro = studio !== null && isPro(studio.plan);
  const header = settingsPageHeader(
    initialTab === "usage" ? "Usage" : "Abonnement",
    initialTab === "usage"
      ? "Consommation du studio actif face aux limites de son plan."
      : pro || !owner
        ? `Plan du studio « ${studio?.name ?? "ce studio"} ».`
        : "Toutes les fonctions sont incluses dans les deux plans. Pro ajoute de la place, de la durée et des sauvegardes.",
    initialTab === "usage" ? "usage" : "subscription",
  );
  if (studio === null) {
    return (
      `${header}` +
      dsStateHtml("empty", { title: "Aucun studio", message: "Aucun studio n'est disponible pour le moment." })
    );
  }
  const suspended = studio.status === "suspended";
  const badges = pro
    ? ` ${suspended ? dsBadge("Suspendu", "danger") : dsBadge("Actif", "success")}`
    : suspended
      ? ` ${dsBadge("Suspendu", "danger")}`
      : "";
  const title = !owner
    ? `Ce studio est en plan ${esc(planLabel(studio.plan))}${badges}`
    : pro
      ? `${esc(planLabel(studio.plan))}${badges}`
      : `${esc(studio.name)} est en plan ${esc(planLabel(studio.plan))}${badges}`;
  const hint = !owner
    ? "Seul le propriétaire peut changer de plan. Demandez-lui si vous avez besoin de plus de place."
    : pro
      ? "Montant, périodicité et factures : dans le portail Stripe."
      : "0 € · sans limite de durée";
  const manage =
    owner && pro
      ? `<button class="ds-btn ds-btn--primary" type="button" id="sub-manage-btn">Factures, carte et résiliation</button>`
      : "";
  const currentUsage = `<div id="sub-current-usage" aria-live="polite"><p>Chargement de l'usage…</p></div>`;
  const current =
    `<section class="sub-card sub-current" aria-labelledby="subscription-plan">` +
    `<div class="sub-head"><div><h2 class="sub-now" id="subscription-plan">${title}</h2><p class="hint">${esc(hint)}</p></div>${manage}</div>` +
    (suspended
      ? `<p>Ce studio est suspendu : la lecture reste possible, les nouveaux envois sont refusés. Si un paiement a échoué, mettez la carte à jour ; sinon contactez le support.</p>`
      : "") +
    (owner
      ? currentUsage
      : `<details class="sub-details sub-member"><summary class="ds-btn">Voir l'usage et comparer les plans</summary>${currentUsage}${comparisonHtml()}</details>`) +
    `</section>`;
  const modal = dsModalHtml({
    id: "sub-confirm",
    title: pro ? "Ouvrir le portail Stripe ?" : "Continuer vers Stripe",
    body: `<div id="sub-confirm-text"></div>`,
    actions: [
      { label: "Annuler", id: "sub-confirm-cancel" },
      { label: "Continuer vers Stripe", id: "sub-confirm-ok", variant: "primary" },
    ],
  });
  const compare = `<h2 id="sub-compare">Comparaison détaillée</h2><section class="sub-card" aria-labelledby="sub-compare">${comparisonHtml()}</section>`;
  const offers = !owner ? "" : pro ? proBenefitsHtml(owner) : planCards() + compare + FAQ;
  const usage = `<div id="sub-usage" aria-live="polite"><p>Chargement de l'usage…</p></div>`;
  return (
    `${header}<div id="sub-feedback">${returnNotice(checkoutReturn, pro)}</div><div id="sub-billing" aria-live="polite"></div>` +
    (initialTab === "usage" ? usage : `<div class="sub-page">${current}${offers}</div>`) +
    (owner ? modal : "")
  );
}

/** « Sauvegarder maintenant » : l'archive est prête au retour, le lien est demandé aussitôt. */
function wireBackup(view: HTMLElement, baseUrl: string, studioId: string): void {
  const button = view.querySelector<HTMLButtonElement>("#sub-backup-btn");
  const box = view.querySelector<HTMLElement>("#sub-backup-status");
  if (button === null || box === null) return;
  const notice = (tone: "info" | "danger", html: string): void => {
    box.innerHTML = `<div class="ds-notice ds-notice--${tone}" role="${tone === "danger" ? "alert" : "status"}">${html}</div>`;
  };
  let backupId = "";
  const focusAction = (): void => box.querySelector<HTMLElement>("a, button")?.focus();
  const askLink = (): Promise<void> =>
    getStudioExport(baseUrl, studioId, backupId).then(
      ({ download_url }) => {
        if (download_url === "") throw new Error("lien vide");
        notice(
          "info",
          `Sauvegarde terminée. Téléchargez-la maintenant : ce lien, valable 15 minutes, ne sera plus proposé après avoir quitté la page. <a class="ds-btn" href="${esc(download_url)}">Télécharger</a>`,
        );
      },
    ).catch(() => notice("danger", `Lien indisponible. <button class="ds-btn" type="button" data-backup-link>Réessayer</button>`));
  button.addEventListener("click", () => {
    button.disabled = true;
    notice("info", "Sauvegarde en cours…");
    createStudioBackup(baseUrl, studioId).then(
      ({ id }) => {
        backupId = id;
        return askLink();
      },
      (error: unknown) => {
        button.disabled = false;
        notice(
          "danger",
          error instanceof ApiError && error.status === 402
            ? "Limite atteinte : une sauvegarde par jour. Réessayez 24 h après la dernière."
            : "Sauvegarde impossible. Réessayez dans un instant.",
        );
      },
    );
  });
  box.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("[data-backup-link]") === null) return;
    void askLink().then(focusAction);
  });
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
      if (usage !== null) usage.innerHTML = usageHtml(entitlements, usage.id === "sub-current-usage");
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
  wireBackup(view, options.baseUrl, studio.id);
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
