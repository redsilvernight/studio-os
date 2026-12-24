// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { billingNoticeHtml, renderSubscription, subscriptionHtml, usageHtml } from "./subscription";
import { parseCheckoutReturn } from "../billingApi";
import { parseRoute } from "../router";
import { resetStudioStoreForTests, setStudios } from "../studioStore";
import type { Studio } from "../studiosApi";

const studio = (plan: string): Studio => ({ id: "s1", name: "Atelier Phare", slug: "phare", plan, status: "active", role: "owner" });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

beforeEach(() => resetStudioStoreForTests());
afterEach(() => vi.unstubAllGlobals());

describe("subscription billing (N3)", () => {
  it("offers Pro with both prices on the free plan, no change on return", () => {
    setStudios([studio("Gratuit")]);
    const html = subscriptionHtml("owner", "success");
    expect(html).toContain("9 € / mois");
    expect(html).toContain("90 € / an");
    expect(html).toContain("En attente de confirmation");
    expect(html).toContain("Gratuit");
    expect(html).toContain("Votre plan");
    expect(html).toContain("Essayer Pro 14 jours");
    expect(html).toContain("Stripe");
    expect(html).toContain('role="dialog"');
  });

  it("shows the portal on Pro without pending notice", () => {
    setStudios([studio("Pro")]);
    const html = subscriptionHtml("owner", "success");
    expect(html).toContain("Factures, carte et résiliation");
    expect(html).not.toContain("En attente");
    expect(html).not.toContain("sub-upgrade");
  });

  it("states the prices, what Pro adds and what cancelling removes", async () => {
    setStudios([studio("Pro")]);
    const counters = [{ key: "storage_bytes", value: 3 * 1024 ** 3 }];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ counters, limits: [], past_due_since: null, status: "active" }), { status: 200 })));
    const view = document.createElement("div");
    renderSubscription(view, "owner", { baseUrl: "" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.textContent).toContain("Ce que Pro vous apporte");
    expect(view.textContent).toContain("Prix par studio");
    expect(view.textContent).toContain("modification refusée");
    view.querySelector<HTMLButtonElement>("#sub-manage-btn")!.click();
    const warning = view.querySelector("#sub-confirm-text")!.textContent;
    expect(warning).toContain("plus d'envoi tant que vous dépassez");
    expect(warning).toContain("plus de 14 jours supprimés");
  });

  it("sauvegarde à la demande, donne le lien pour le studio affiché, ou dit la limite atteinte", async () => {
    setStudios([studio("Pro")]);
    let limited = false;
    let linkDown = true;
    const sent: (string | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (/backups|exports/.test(String(url))) sent.push((init?.headers as Record<string, string>)["X-Studio-Id"]);
        if (String(url).includes("/exports/b1") && linkDown) return new Response("{}", { status: 500 });
        if (init?.method === "POST")
          return limited
            ? new Response(JSON.stringify({ detail: { error_code: "plan_limit_reached" } }), { status: 402 })
            : new Response(JSON.stringify({ id: "b1", expires_at: "2027-01-21T12:00:00Z" }), { status: 201 });
        const link = String(url).includes("/exports/b1") ? { download_url: "https://files.example/b1" } : { counters: [], limits: [] };
        return new Response(JSON.stringify(link), { status: 200 });
      }),
    );
    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    const view = document.createElement("div");
    renderSubscription(view, "owner", { baseUrl: "" });
    const button = view.querySelector<HTMLButtonElement>("#sub-backup-btn")!;
    button.click();
    await tick();
    linkDown = false;
    view.querySelector<HTMLButtonElement>("[data-backup-link]")!.click();
    await tick();
    expect(view.querySelector("#sub-backup-status a")?.getAttribute("href")).toBe("https://files.example/b1");
    expect(sent).toEqual(["s1", "s1", "s1"]);
    limited = true;
    button.disabled = false;
    button.click();
    await tick();
    expect(view.querySelector('#sub-backup-status [role="alert"]')?.textContent).toContain("24 h après la dernière");
  });

  it("affiche « Gratuit » pour le code serveur free", () => {
    setStudios([studio("free")]);
    const html = subscriptionHtml("owner", null);
    expect(html).not.toContain("Formule free");
    expect(html).not.toContain(">free<");
  });

  it("explains a cancelled checkout", () => {
    setStudios([studio("Gratuit")]);
    expect(subscriptionHtml("owner", "cancel")).toContain("Paiement annulé");
  });

  it("never shows billing controls to non-owners", () => {
    setStudios([studio("Gratuit")]);
    expect(subscriptionHtml("member", null)).not.toContain("sub-upgrade");
  });

  it("posts the chosen interval after confirmation and redirects to Stripe", async () => {
    setStudios([studio("Gratuit")]);
    const fetchMock = vi.fn(async (..._args: unknown[]) => new Response(JSON.stringify({ url: "https://checkout.stripe.com/x", counters: [], limits: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const redirect = vi.fn();
    const view = document.createElement("div");
    document.body.append(view);
    renderSubscription(view, "owner", { baseUrl: "http://api", redirect, checkoutReturn: null });
    (view.querySelector('input[value="year"]') as HTMLInputElement).checked = true;
    (view.querySelector("#sub-upgrade") as HTMLElement).click();
    expect((view.querySelector("#sub-confirm") as HTMLElement).hidden).toBe(false);
    (view.querySelector("#sub-confirm-ok") as HTMLElement).click();
    await flush();
    await flush();
    const [url, init] = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/checkout")) as unknown as [string, RequestInit];
    expect(url).toBe("http://api/api/v1/studios/s1/billing/checkout");
    expect(init.body).toBe('{"interval":"year"}');
    expect(redirect).toHaveBeenCalledWith("https://checkout.stripe.com/x");
    view.remove();
  });

  it("maps 409 already_subscribed to a readable alert", async () => {
    setStudios([studio("Gratuit")]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: { error_code: "already_subscribed" } }), { status: 409 })));
    const redirect = vi.fn();
    const view = document.createElement("div");
    document.body.append(view);
    renderSubscription(view, "owner", { baseUrl: "", redirect, checkoutReturn: null });
    (view.querySelector("#sub-upgrade") as HTMLElement).click();
    (view.querySelector("#sub-confirm-ok") as HTMLElement).click();
    await flush();
    await flush();
    expect(redirect).not.toHaveBeenCalled();
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("déjà abonné");
    view.remove();
  });
});

const status = (over: Partial<Parameters<typeof billingNoticeHtml>[0]>): Parameters<typeof billingNoticeHtml>[0] => ({
  plan: "pro",
  status: "active",
  past_due_since: null,
  grace_ends_at: null,
  grace_days: 7,
  trial_ends_at: null,
  ...over,
});

describe("billing status and usage (S4b)", () => {
  it("announces the trial end and the unpaid grace end, nothing otherwise", () => {
    expect(billingNoticeHtml(status({ status: "trialing", trial_ends_at: "2026-12-07T10:00:00Z" }))).toContain("Essai Pro");
    const unpaid = billingNoticeHtml(status({ status: "past_due", past_due_since: "2026-11-20T10:00:00Z", grace_ends_at: "2026-11-27T10:00:00Z" }));
    expect(unpaid).toContain("Le paiement a échoué");
    expect(unpaid).toContain("7 jours de grâce");
    expect(billingNoticeHtml(status({}))).toBe("");
  });

  it("lists counters against limits, unlimited without a ceiling", () => {
    const html = usageHtml({
      studio_id: "s1",
      plan: { code: "free", name: "Gratuit", rank: 0 } as never,
      limits: [{ key: "projects", max_value: 3, unit: "" }],
      counters: [
        { key: "projects", value: 2, source: "live" },
        { key: "members", value: 4, source: "live" },
      ],
      upgrade_url: "/settings/subscription",
      generated_at: "2026-11-23T10:00:00Z",
    });
    expect(html).toContain("2 sur 3");
    expect(html).toContain("4 · illimité");
    expect(html.match(/Projets/g)?.length).toBe(2); // libellé + nom accessible de la barre, jamais deux lignes visibles
    expect(html).not.toContain("Projets : 2 sur 3</span>");
  });

  it("renders the tabs, the notice and the usage from the API", async () => {
    setStudios([studio("Pro")]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify(
            String(url).endsWith("/billing")
              ? status({ status: "trialing", trial_ends_at: "2026-12-07T10:00:00Z" })
              : { studio_id: "s1", plan: {}, limits: [], counters: [{ key: "machines", value: 2, source: "live" }], upgrade_url: "", generated_at: "" },
          ),
          { status: 200 },
        ),
      ),
    );
    const view = document.createElement("div");
    document.body.append(view);
    renderSubscription(view, "owner", { baseUrl: "", checkoutReturn: null });
    await flush();
    await flush();
    expect(view.querySelectorAll('[role="tab"]').length).toBe(0);
    expect(view.querySelector("#sub-billing")?.textContent).toContain("Essai Pro");
    expect(view.querySelector("h1")?.textContent).toBe("Abonnement");
    expect(view.textContent).toContain("Plan du studio « Atelier Phare ».");
    expect(view.textContent).not.toContain("Studio Atelier Phare");
    view.remove();
    const usageView = document.createElement("div");
    document.body.append(usageView);
    renderSubscription(usageView, "owner", { baseUrl: "", checkoutReturn: null, initialTab: "usage" });
    await flush();
    await flush();
    expect(usageView.querySelector("#sub-usage")?.textContent).toContain("Appareils");
    expect(usageView.querySelectorAll('[role="tab"]').length).toBe(0);
    usageView.remove();
  });
});

describe("checkout return parsing", () => {
  it("reads the query from search or hash only for known values", () => {
    expect(parseCheckoutReturn("?checkout=cancel", "#/abonnement")).toBe("cancel");
    expect(parseCheckoutReturn("", "#/abonnement?checkout=portal")).toBe("portal");
    expect(parseCheckoutReturn("?checkout=evil", "")).toBeNull();
  });
  it("routes #/abonnement?checkout=success to the subscription view", () => {
    expect(parseRoute("#/abonnement?checkout=success")).toEqual({ name: "subscription" });
  });
});
