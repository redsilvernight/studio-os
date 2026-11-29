/**
 * Abonnements du projet (DEC-0361) : forfaits mensuels dont le prix est
 * réparti par le serveur, à la lecture, sur la consommation couverte.
 *
 * - Liste, ajout, modification (version optimiste : un conflit est affiché,
 *   jamais écrasé) et suppression confirmée. Après chaque écriture la liste
 *   et la consommation sont relues : le serveur reste la vérité.
 * - Outils et fournisseurs couverts : cases à cocher parmi ceux déjà
 *   observés (regroupement par moteur), saisie libre en complément.
 * - Aucun UUID visible. Suppression par dialogue du design system.
 */
import type { StudioClient } from "../api";
import { confirmDs } from "../ds/confirm";
import { dsBadge, dsField, dsSkeleton, focusDsErrorBox } from "../ds/ds";
import { currencySymbol } from "./usage";
import { formatDay } from "../format";
import { describeError, esc } from "../ui";
import {
  createUsageSubscription,
  deleteUsageSubscription,
  fetchUsageSummary,
  listUsageSubscriptions,
  updateUsageSubscription,
  type UsageSubscription,
  type UsageSubscriptionTerms,
} from "../usageApi";

export interface UsageSubscriptionsContext {
  client: StudioClient;
  projectId: string;
  /** Relit la consommation après une écriture. */
  onChange?: () => void;
  /** Horloge injectable (tests). */
  now?: () => number;
}

/** Outils et fournisseurs déjà observés dans la consommation du projet. */
export interface ObservedCoverage {
  harnesses: string[];
  providers: string[];
}

export function observedCoverageOf(groups: ReadonlyArray<{ key?: Record<string, unknown> }>): ObservedCoverage {
  const harnesses = new Set<string>();
  const providers = new Set<string>();
  for (const group of groups) {
    const key = group.key ?? {};
    if (typeof key.harness === "string" && key.harness.trim() !== "") harnesses.add(key.harness);
    if (typeof key.provider === "string" && key.provider.trim() !== "") providers.add(key.provider);
  }
  return { harnesses: [...harnesses].sort(), providers: [...providers].sort() };
}

function coverageText(subscription: UsageSubscription): string {
  const parts = [...(subscription.harnesses ?? []), ...(subscription.providers ?? [])];
  return parts.length === 0 ? "—" : parts.join(", ");
}

function priceText(subscription: UsageSubscription): string {
  return `${subscription.monthly_price.replace(".", ",")} ${currencySymbol(subscription.currency)} par mois`;
}

function periodText(subscription: UsageSubscription): string {
  const start = `depuis le ${formatDay(subscription.starts_on)}`;
  return subscription.ends_on ? `${start} jusqu'au ${formatDay(subscription.ends_on)}` : `${start} (en cours)`;
}

export function subscriptionsListHtml(subscriptions: ReadonlyArray<UsageSubscription>): string {
  if (subscriptions.length === 0) {
    return `<p class="ds-list-sub" data-subscriptions-empty>Aucun abonnement déclaré : seuls les coûts équivalent API sont affichés.</p>`;
  }
  const rows = subscriptions
    .map(
      (subscription, index) => {
        const ongoing = !subscription.ends_on;
        return (
          `<li class="subs-card" data-subscription-row>` +
          `<div class="subs-card-head"><span class="ds-list-title">${esc(subscription.label)}</span>` +
          (ongoing ? dsBadge("En cours", "success") : "") +
          `</div>` +
          `<span class="ds-list-sub">${esc(priceText(subscription))}</span>` +
          `<span class="ds-list-sub">${esc(periodText(subscription))}</span>` +
          `<span class="ds-list-sub">Couvre : ${esc(coverageText(subscription))}</span>` +
          `<div class="subs-card-actions"><button type="button" class="ds-btn" data-subscription-edit="${index}" aria-label="Modifier ${esc(subscription.label)}">Modifier</button> ` +
          `<button type="button" class="ds-btn" data-subscription-delete="${index}" aria-label="Supprimer ${esc(subscription.label)}">Supprimer</button></div></li>`
        );
      },
    )
    .join("");
  return `<ul class="subs-list">${rows}</ul>`;
}

/** Alias conservé : même liste, nom d'avant la refonte Atelier. */
export const subscriptionsTableHtml = subscriptionsListHtml;

function firstOfMonth(now: number): string {
  const date = new Date(now);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

export function subscriptionFormHtml(
  editing: UsageSubscription | null,
  now: number,
  observed: ObservedCoverage = { harnesses: [], providers: [] },
): string {
  const value = (raw: string | null | undefined): string => (raw === null || raw === undefined ? "" : ` value="${esc(raw)}"`);
  const currency = editing?.currency ?? "EUR";
  const currencies = ["EUR", "USD"]
    .map((code) => `<option value="${code}"${code === currency ? " selected" : ""}>${code}</option>`)
    .join("");
  const editingValues = (kind: "harnesses" | "providers"): Set<string> =>
    new Set(editing?.[kind] ?? []);
  const checkObserved = (kind: "harness" | "provider", values: string[]): string =>
    values
      .map(
        (option) =>
          `<label class="subs-check"><input type="checkbox" name="${kind}" value="${esc(option)}"${editingValues(kind === "harness" ? "harnesses" : "providers").has(option) ? " checked" : ""} /> ${esc(option)}</label>`,
      )
      .join("");
  const freeValues = (kind: "harnesses" | "providers"): string => {
    const known = new Set(kind === "harnesses" ? observed.harnesses : observed.providers);
    return (editing?.[kind] ?? []).filter((item) => !known.has(item)).join(", ");
  };
  return (
    `<form data-subscription-form class="claims-form" novalidate>` +
    `<h3>${editing ? `Modifier « ${esc(editing.label)} »` : "Déclarer un abonnement"}</h3>` +
    dsField("subscription-label", "Libellé", `<input class="ds-input" id="FIELD" name="label" required maxlength="120" autocomplete="off"${value(editing?.label)} />`) +
    dsField(
      "subscription-price",
      "Prix mensuel",
      `<input class="ds-input" id="FIELD" name="monthly_price" inputmode="decimal" required${value(editing?.monthly_price.replace(".", ","))} />`,
      "Virgule ou point acceptés, par exemple 19,99.",
    ) +
    dsField("subscription-currency", "Devise", `<select class="ds-select" id="FIELD" name="currency">${currencies}</select>`) +
    `<fieldset class="subs-fieldset"><legend>Outils couverts</legend>${checkObserved("harness", observed.harnesses)}` +
    `<label class="subs-check subs-check-free">Autres : <input class="ds-input" name="free_harness" autocomplete="off" placeholder="séparés par des virgules"${value(freeValues("harnesses") === "" ? undefined : freeValues("harnesses"))} /></label></fieldset>` +
    `<fieldset class="subs-fieldset"><legend>Fournisseurs couverts</legend>${checkObserved("provider", observed.providers)}` +
    `<label class="subs-check subs-check-free">Autres : <input class="ds-input" name="free_provider" autocomplete="off" placeholder="séparés par des virgules"${value(freeValues("providers") === "" ? undefined : freeValues("providers"))} /></label></fieldset>` +
    `<p class="ds-list-sub">Cochez les outils et fournisseurs déjà observés, ou saisissez-les en toutes lettres.</p>` +
    dsField("subscription-start", "Début", `<input class="ds-input" id="FIELD" name="starts_on" type="date" required${value(editing?.starts_on ?? firstOfMonth(now))} />`) +
    dsField("subscription-end", "Fin (incluse, facultative)", `<input class="ds-input" id="FIELD" name="ends_on" type="date"${value(editing?.ends_on)} />`) +
    `<p class="ds-list-sub">Le prix du mois est réparti sur le travail qu'il couvre. Le mois en cours reste provisoire.</p>` +
    `<button type="submit" class="ds-btn ds-btn--primary">${editing ? "Enregistrer" : "Ajouter l'abonnement"}</button>` +
    ` <button type="button" class="ds-btn" data-subscription-cancel>Annuler</button>` +
    `<div data-subscription-msg class="ds-list-sub" role="status"></div></form>`
  );
}

function splitList(raw: FormDataEntryValue | null): string[] {
  return String(raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function checkedValues(form: HTMLFormElement, name: string): string[] {
  return [...form.querySelectorAll<HTMLInputElement>(`input[name="${name}"]:checked`)].map((input) => input.value.trim()).filter(
    (item) => item !== "",
  );
}

/** Termes saisis, ou un message d'erreur lisible (le serveur revalide tout). */
export function readSubscriptionTerms(form: HTMLFormElement): UsageSubscriptionTerms | string {
  const data = new FormData(form);
  const label = String(data.get("label") ?? "").trim();
  const price = String(data.get("monthly_price") ?? "").trim().replace(",", ".");
  const startsOn = String(data.get("starts_on") ?? "");
  const endsOn = String(data.get("ends_on") ?? "");
  const harnesses = [...checkedValues(form, "harness"), ...splitList(data.get("free_harness"))];
  const providers = [...checkedValues(form, "provider"), ...splitList(data.get("free_provider"))];
  if (label === "") return "Indiquez un libellé.";
  if (!/^\d+(\.\d{1,2})?$/.test(price)) return "Indiquez un prix mensuel positif (deux décimales au plus).";
  if (harnesses.length === 0 && providers.length === 0) return "Indiquez au moins un outil ou un fournisseur couvert.";
  if (startsOn === "") return "Indiquez la date de début.";
  if (endsOn !== "" && endsOn < startsOn) return "La fin précède le début.";
  return {
    label,
    monthly_price: price,
    currency: String(data.get("currency") ?? "EUR"),
    harnesses,
    providers,
    starts_on: startsOn,
    ends_on: endsOn === "" ? null : endsOn,
  };
}

export async function renderUsageSubscriptionsInto(root: HTMLElement, ctx: UsageSubscriptionsContext): Promise<void> {
  const now = ctx.now ?? Date.now;
  let subscriptions: UsageSubscription[] = [];
  let editing: UsageSubscription | null = null;
  let adding = false;
  let observed: ObservedCoverage = { harnesses: [], providers: [] };
  root.innerHTML = `<section aria-label="Abonnements" data-usage-subscriptions-panel><div data-subscriptions-body>${dsSkeleton(2)}</div></section>`;
  const body = root.querySelector<HTMLElement>("[data-subscriptions-body]");
  if (body === null) return;

  const showMessage = (text: string): void => {
    const node = body.querySelector<HTMLElement>("[data-subscription-msg]");
    if (node === null) return;
    node.textContent = text;
    if (text !== "") focusDsErrorBox(node);
  };

  const render = (): void => {
    const head =
      `<div class="subs-head"><h3 class="subs-title">Abonnements</h3>` +
      (adding || editing
        ? ""
        : `<button type="button" class="ds-btn" data-subscription-add>+ Ajouter</button>`) +
      `</div>`;
    body.innerHTML =
      head +
      subscriptionsListHtml(subscriptions) +
      `<p class="ds-list-sub">Le prix du mois est réparti sur le travail qu'il couvre. Le mois en cours reste provisoire. ` +
      `Modifier · Supprimer : une confirmation précise l'effet sur les mois passés.</p>` +
      (adding || editing ? subscriptionFormHtml(editing, now(), observed) : "");
    bind();
  };

  const reload = async (changed: boolean): Promise<void> => {
    try {
      const [list, summary] = await Promise.all([
        listUsageSubscriptions(ctx.client, ctx.projectId),
        fetchUsageSummary(ctx.client, { projectId: ctx.projectId, groupBy: "configuration" }).catch(() => null),
      ]);
      subscriptions = list;
      if (summary?.groups) observed = observedCoverageOf(summary.groups);
      render();
    } catch (error) {
      body.innerHTML = `<div class="ds-notice ds-notice--danger" role="alert"><strong>Abonnements indisponibles.</strong> ${esc(describeError(error))}</div>`;
    }
    if (changed) ctx.onChange?.();
  };

  const bind = (): void => {
    body.querySelector<HTMLButtonElement>("[data-subscription-add]")?.addEventListener("click", () => {
      adding = true;
      editing = null;
      render();
      body.querySelector<HTMLInputElement>("[name=label]")?.focus();
    });
    body.querySelectorAll<HTMLButtonElement>("[data-subscription-edit]").forEach((button) => {
      button.addEventListener("click", () => {
        editing = subscriptions[Number(button.dataset["subscriptionEdit"])] ?? null;
        adding = false;
        render();
        body.querySelector<HTMLInputElement>("[name=label]")?.focus();
      });
    });
    body.querySelectorAll<HTMLButtonElement>("[data-subscription-delete]").forEach((button) => {
      button.addEventListener("click", async () => {
        const subscription = subscriptions[Number(button.dataset["subscriptionDelete"])];
        if (subscription === undefined) return;
        if (
          !(await confirmDs(`Supprimer l'abonnement « ${subscription.label} » ? Sa part ne sera plus répartie, y compris sur les mois passés.`, {
            title: "Supprimer cet abonnement ?",
            confirmLabel: "Supprimer",
            danger: true,
          }))
        )
          return;
        button.disabled = true;
        deleteUsageSubscription(ctx.client, subscription)
          .then(() => {
            if (editing?.id === subscription.id) editing = null;
            adding = false;
            return reload(true);
          })
          .catch((error: unknown) => {
            button.disabled = false;
            showMessage(describeError(error));
          });
      });
    });
    body.querySelector<HTMLButtonElement>("[data-subscription-cancel]")?.addEventListener("click", () => {
      editing = null;
      adding = false;
      render();
    });
    const form = body.querySelector<HTMLFormElement>("[data-subscription-form]");
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      const terms = readSubscriptionTerms(form);
      if (typeof terms === "string") {
        showMessage(terms);
        return;
      }
      const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
      if (submit !== null) submit.disabled = true;
      const write = editing ? updateUsageSubscription(ctx.client, editing, terms) : createUsageSubscription(ctx.client, ctx.projectId, terms);
      write
        .then(() => {
          editing = null;
          adding = false;
          return reload(true);
        })
        .catch((error: unknown) => {
          if (submit !== null) submit.disabled = false;
          showMessage(describeError(error));
        });
    });
  };

  await reload(false);
}
