// @vitest-environment happy-dom
/**
 * Abonnements (maquette Atelier) : cartes avec prix et période, ajout validé
 * côté client (virgule acceptée), couverture par cases à cocher parmi les
 * outils observés, modification avec la version lue, suppression par dialogue
 * du design system ; la consommation est relue après chaque écriture.
 */
import { answerConfirm } from "../ds/confirmTest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import type { UsageSubscription, UsageSummary } from "../usageApi";
import { observedCoverageOf, readSubscriptionTerms, renderUsageSubscriptionsInto, subscriptionFormHtml, subscriptionsListHtml } from "./usageSubscriptions";

const PROJECT = "aaaaaaaa-1111-4222-8333-444444444444";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const NOW = Date.UTC(2026, 10, 15);

const MAX: UsageSubscription = {
  id: "cccccccc-1111-4222-8333-444444444444",
  project_id: PROJECT,
  label: "Claude Max",
  monthly_price: "100.00",
  currency: "EUR",
  harnesses: ["claude-code"],
  providers: [],
  starts_on: "2026-10-01",
  ends_on: null,
  created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:00Z",
  version: 3,
};

const CONFIG_SUMMARY = {
  total: {},
  groups: [{ key: { harness: "claude-code", provider: "anthropic", model: "opus" } }, { key: { harness: null, provider: "openai", model: null } }],
} as unknown as UsageSummary;

function ok<T>(data: T, status = 200) {
  return Promise.resolve({ data, error: undefined, response: new Response(null, { status }) });
}

function routeClient(lists: { subscriptions: unknown; summary: unknown }) {
  const get = vi.fn((path: string) => {
    if (path === "/api/v1/usage/subscriptions") return ok(lists.subscriptions);
    return ok(lists.summary);
  });
  return { get, client: { GET: get, PUT: vi.fn(), POST: vi.fn(), DELETE: vi.fn() } as unknown as StudioClient };
}

function formWith(values: Record<string, string>, observed = { harnesses: ["codex", "opencode"], providers: [] as string[] }): HTMLFormElement {
  const root = document.createElement("div");
  root.innerHTML = subscriptionFormHtml(null, NOW, observed);
  const form = root.querySelector<HTMLFormElement>("form") as HTMLFormElement;
  for (const [name, value] of Object.entries(values)) {
    const field = form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name=${name}]`);
    if (field !== null) field.value = value;
  }
  return form;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("observedCoverageOf", () => {
  it("retient les outils et fournisseurs déjà observés, sans doublon ni vide", () => {
    expect(observedCoverageOf(CONFIG_SUMMARY.groups ?? [])).toEqual({
      harnesses: ["claude-code"],
      providers: ["anthropic", "openai"],
    });
    expect(observedCoverageOf([])).toEqual({ harnesses: [], providers: [] });
  });
});

describe("subscriptionsListHtml", () => {
  it("affiche prix, période et couverture sans UUID", () => {
    const html = subscriptionsListHtml([MAX]);
    expect(html).toContain("Claude Max");
    expect(html).toContain("100,00 € par mois");
    expect(html).toContain("depuis le 01/10/2026");
    expect(html).toContain("En cours");
    expect(html).toContain("claude-code");
    expect(html).not.toMatch(UUID);
  });

  it("explique l'absence d'abonnement", () => {
    expect(subscriptionsListHtml([])).toContain("Aucun abonnement déclaré");
  });
});

describe("readSubscriptionTerms", () => {
  it("cases à cocher + virgule acceptée + début par défaut", () => {
    const form = formWith({ label: "Codex Pro", monthly_price: "19,99", free_provider: "openai" });
    form.querySelector<HTMLInputElement>('input[name="harness"][value="codex"]')?.click();
    const terms = readSubscriptionTerms(form);
    expect(terms).toEqual({
      label: "Codex Pro",
      monthly_price: "19.99",
      currency: "EUR",
      harnesses: ["codex"],
      providers: ["openai"],
      starts_on: "2026-11-01",
      ends_on: null,
    });
  });

  it("refuse une saisie sans couverture, un prix invalide ou une fin avant le début", () => {
    expect(readSubscriptionTerms(formWith({ label: "X", monthly_price: "10" }))).toMatch(/outil ou un fournisseur/);
    expect(readSubscriptionTerms(formWith({ label: "X", monthly_price: "-1", free_provider: "openai" }))).toMatch(/prix/);
    expect(
      readSubscriptionTerms(formWith({ label: "X", monthly_price: "1", free_provider: "openai", ends_on: "2026-10-01" })),
    ).toMatch(/fin précède/);
  });
});

describe("renderUsageSubscriptionsInto", () => {
  it("affiche Ajouter puis le formulaire avec les outils observés", async () => {
    const { client } = routeClient({ subscriptions: [MAX], summary: CONFIG_SUMMARY });
    const root = document.createElement("div");
    await renderUsageSubscriptionsInto(root, { client, projectId: PROJECT, now: () => NOW });
    expect(root.textContent).toContain("Abonnements");
    expect(root.querySelector("[data-subscription-add]")).not.toBeNull();
    expect(root.querySelector("[data-subscription-form]")).toBeNull();
    root.querySelector<HTMLButtonElement>("[data-subscription-add]")?.click();
    expect(root.querySelector("[data-subscription-form]")).not.toBeNull();
    expect(root.querySelector('input[name="harness"][value="claude-code"]')).not.toBeNull();
  });

  it("modifie avec la version lue puis relit la consommation", async () => {
    const put = vi.fn(() => ok({ ...MAX, monthly_price: "150.00", version: 4 }));
    const get = vi.fn((path: string) => {
      if (path === "/api/v1/usage/subscriptions") return ok([MAX]);
      return ok(CONFIG_SUMMARY);
    });
    const client = { GET: get, PUT: put, POST: vi.fn(), DELETE: vi.fn() } as unknown as StudioClient;
    const onChange = vi.fn();
    const root = document.createElement("div");
    await renderUsageSubscriptionsInto(root, { client, projectId: PROJECT, onChange, now: () => NOW });
    root.querySelector<HTMLButtonElement>("[data-subscription-edit]")?.click();
    const price = root.querySelector<HTMLInputElement>("[name=monthly_price]") as HTMLInputElement;
    expect(price.value).toBe("100,00");
    price.value = "150";
    root.querySelector<HTMLFormElement>("[data-subscription-form]")?.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(put).toHaveBeenCalledWith("/api/v1/usage/subscriptions/{subscription_id}", {
      params: { path: { subscription_id: MAX.id } },
      body: expect.objectContaining({ monthly_price: "150", expected_version: 3 }),
    });
  });

  it("ne supprime qu'après confirmation, effet sur le passé annoncé", async () => {
    const del = vi.fn(() => Promise.resolve({ data: undefined, error: undefined, response: new Response(null, { status: 204 }) }));
    const get = vi.fn((path: string) => {
      if (path === "/api/v1/usage/subscriptions") return ok([MAX]);
      return ok(CONFIG_SUMMARY);
    });
    const client = { GET: get, DELETE: del } as unknown as StudioClient;
    const root = document.createElement("div");
    await renderUsageSubscriptionsInto(root, { client, projectId: PROJECT, now: () => NOW });
    root.querySelector<HTMLButtonElement>("[data-subscription-delete]")?.click();
    await answerConfirm(false);
    expect(del).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>("[data-subscription-delete]")?.click();
    await answerConfirm(true);
    await vi.waitFor(() => expect(del).toHaveBeenCalledOnce());
    expect(del).toHaveBeenCalledWith("/api/v1/usage/subscriptions/{subscription_id}", {
      params: { path: { subscription_id: MAX.id }, query: { expected_version: 3 } },
    });
  });
});
