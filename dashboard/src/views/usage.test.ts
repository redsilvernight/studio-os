// @vitest-environment happy-dom
/**
 * Consommation (maquette Atelier) : trois tuiles en grand (coût arrondi,
 * durée, volume), bandeau ambre d'honnêteté, détail compact par tâche /
 * moteur / jour. Les valeurs exactes du serveur restent dans les attributs
 * data-usage-* ; un coût partiel, inconnu ou en devises mélangées n'est
 * jamais présenté comme un total exact, et aucun UUID n'est visible hors
 * détails techniques repliés.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { renderUsageCompactInto } from "./projectDetail";
import type { UsageAggregate, UsageSummary } from "../usageApi";
import {
  costRoundedText,
  costValueHtml,
  currencySymbol,
  formatMillions,
  formatSeconds,
  renderProjectUsageInto,
  taskUsageSectionHtml,
  usageNoticeHtml,
  usageSince,
  usageSummaryHtml,
} from "./usage";

const PROJECT = "aaaaaaaa-1111-4222-8333-444444444444";
const TASK = "bbbbbbbb-1111-4222-8333-444444444444";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function coverage(measured: number, estimated = 0, unknown = 0) {
  return { measured_entries: measured, estimated_entries: estimated, unknown_entries: unknown };
}

function aggregate(overrides: Partial<UsageAggregate> = {}): UsageAggregate {
  const none = { status: "unknown" as const, known_sum: null, ...coverage(0, 0, 2) };
  return {
    key: {},
    entries: 2,
    first_period_start: "2026-10-11T10:00:00Z",
    last_period_end: "2026-10-11T10:00:05Z",
    tokens_in: { status: "partial", known_sum: 25, ...coverage(1, 0, 1) },
    tokens_out: none,
    tokens_cached: none,
    total_tokens: { status: "partial", known_sum: 330, ...coverage(1, 0, 1) },
    cost: {
      status: "partial",
      known_sum: "0.125",
      currency: "USD",
      by_currency: [{ currency: "USD", known_sum: "0.125", entries: 1 }],
      ...coverage(1, 0, 1),
    },
    duration: { status: "exact", known_sum: "17", ...coverage(2) },
    sources: [
      { collector: "studio-claude-code", entries: 1 },
      { collector: "studio-runner", entries: 1 },
    ],
    ...overrides,
  };
}

function summary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  const total = aggregate();
  return {
    project_id: PROJECT,
    task_id: null,
    group_by: "task",
    since: null,
    until: null,
    generated_at: "2026-10-13T12:00:00Z",
    total,
    groups: [{ ...total, key: { task_id: TASK, task_title: "Afficher le coût" } }],
    truncated: false,
    ...overrides,
  };
}

function visibleText(html: string): string {
  const root = document.createElement("div");
  root.innerHTML = html;
  root.querySelectorAll("details").forEach((node) => node.remove());
  return root.textContent ?? "";
}

function metric(html: string, kind: string): HTMLElement[] {
  const root = document.createElement("div");
  root.innerHTML = html;
  return [...root.querySelectorAll<HTMLElement>(`[data-usage-metric="${kind}"]`)];
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("formatMillions / costRoundedText / currencySymbol", () => {
  it("volume en millions à une décimale, petits volumes en entier", () => {
    expect(formatMillions(1_200_000)).toBe("1,2 M");
    expect(formatMillions(330)).toBe("330");
    expect(formatMillions(0)).toBe("0");
  });

  it("coût arrondi à l'unité, symbole ou code", () => {
    expect(costRoundedText({ status: "estimated", known_sum: "42.47", currency: "EUR", by_currency: [], ...coverage(1, 1) })).toBe("42 €");
    expect(costRoundedText({ status: "exact", known_sum: "19.99", currency: "USD", by_currency: [], ...coverage(1) })).toBe("20 $");
    expect(costRoundedText({ status: "mixed_currency", known_sum: null, currency: null, by_currency: [], ...coverage(1, 1) })).toBeNull();
    expect(currencySymbol("EUR")).toBe("€");
    expect(currencySymbol("USD")).toBe("$");
    expect(currencySymbol("GBP")).toBe("GBP");
  });
});

describe("usageSummaryHtml (tuiles Atelier)", () => {
  it("trois tuiles : Coût, Durée de travail, Volume traité", () => {
    const html = usageSummaryHtml(summary());
    const text = visibleText(html);
    expect(text).toContain("Coût");
    expect(text).toContain("Durée de travail");
    expect(text).toContain("Volume traité");
    const [totalCost] = metric(html, "cost");
    const [totalDuration] = metric(html, "duration");
    const [totalTokens] = metric(html, "tokens");
    expect(totalCost?.dataset.usageValue).toBe("0.125");
    expect(totalDuration?.dataset.usageValue).toBe("17");
    expect(totalDuration?.textContent).toBe("moins d'une minute");
    expect(totalTokens?.dataset.usageValue).toBe("330");
    expect(visibleText(html)).toContain("studio-claude-code (1) · studio-runner (1)");
  });

  it("qualité en mot sous le chiffre : estimé, mesuré, mesuré en partie", () => {
    const html = usageSummaryHtml(summary());
    expect(visibleText(html)).toContain("partiel");
    expect(visibleText(html)).toContain("mesuré");
    expect(visibleText(html)).toContain("jetons, mesuré en partie");
  });

  it("bandeau ambre : équivalent API + honnêteté sur les mesures inconnues", () => {
    const html = usageNoticeHtml({ ...aggregate(), cost: { ...aggregate().cost, bases: ["api_equivalent"] } });
    expect(html).toContain("usage-notice");
    expect(html).toContain("équivalent au tarif de l'API");
    expect(html).toContain("pas votre facture");
    expect(html).toContain("1 mesure");
    expect(html).toContain("au moins 0,13 $");
    expect(usageNoticeHtml(aggregate({ cost: { ...aggregate().cost, bases: ["measured_billed"], ...coverage(2) } }))).toBe("");
  });

  it("coût partiel : « ≈ » en tuile + « au moins » dans le bandeau, jamais un total exact", () => {
    const html = usageSummaryHtml(summary());
    const [cost] = metric(html, "cost");
    expect(cost?.dataset.usageStatus).toBe("partial");
    expect(cost?.textContent).toBe("≈ 0,13 $");
    expect(visibleText(html)).toContain("au moins 0,13 $");
  });

  it("devises mélangées : pas de total, détail par devise tel quel", () => {
    const html = costValueHtml({
      status: "mixed_currency",
      known_sum: null,
      currency: null,
      by_currency: [
        { currency: "EUR", known_sum: "3", entries: 1 },
        { currency: "USD", known_sum: "2.00", entries: 2 },
      ],
      ...coverage(2, 1),
    });
    const text = visibleText(html);
    expect(text).toContain("Devises mélangées : pas de total");
    expect(text).toContain("3 EUR (1 entrée)");
    expect(text).toContain("2,00 USD (2 entrées)");
    expect(text).not.toMatch(/5(,00)? /);
  });

  it("devises mélangées : la tuile coût liste chaque devise sans total, le bandeau est une phrase continue", () => {
    const mixed = aggregate({
      cost: {
        status: "mixed_currency",
        known_sum: null,
        currency: null,
        by_currency: [
          { currency: "EUR", known_sum: "3", entries: 1 },
          { currency: "USD", known_sum: "2.00", entries: 2 },
        ],
        bases: ["api_equivalent"],
        ...coverage(3, 0),
      },
    });
    const html = usageSummaryHtml({ ...summary(), total: mixed });
    const doc = new DOMParser().parseFromString(html, "text/html");
    const items = [...doc.querySelectorAll(".usage-tile .usage-currencies li")].map((li) => li.textContent);
    expect(items).toEqual(["3 EUR (1 entrée)", "2,00 USD (2 entrées)"]);
    expect(doc.querySelector(".usage-notice > span > strong")).not.toBeNull();
    expect(doc.querySelectorAll(".usage-notice > *").length).toBe(1);
  });

  it("coût inconnu : « inconnu », aucune valeur ni zéro", () => {
    const html = costValueHtml({ status: "unknown", known_sum: null, currency: null, by_currency: [], ...coverage(0, 0, 3) });
    expect(html).toContain(">inconnu<");
    expect(html).not.toContain("data-usage-value");
    expect(html).not.toMatch(/\b0\b/);
  });

  it("estimé : préfixe ≈ et mention « estimé »", () => {
    const html = costValueHtml({ status: "estimated", known_sum: "2.00", currency: "USD", by_currency: [], ...coverage(1, 1) });
    expect(visibleText(html)).toBe("≈ 2,00 USD (estimé)");
  });

  it("statut inconnu du client : jamais présenté comme exact", () => {
    const html = costValueHtml({
      status: "future_status" as never,
      known_sum: "1",
      currency: "USD",
      by_currency: [],
      ...coverage(1),
    });
    expect(visibleText(html)).toBe("au moins 1 USD · statut inconnu (future_status)");
  });

  it("détail : lignes compactes Par tâche, sans tableau Qualité/Couverture", () => {
    const html = usageSummaryHtml(summary());
    expect(visibleText(html)).not.toContain("Qualité");
    expect(visibleText(html)).not.toContain("Couverture");
    expect(html).toContain('href="#/taches/');
    expect(visibleText(html)).toContain("Afficher le coût");
    expect(html).toContain("data-usage-group");
  });

  it("Par moteur : affiche l'outil connu, « Moteur inconnu » sinon", () => {
    const byConfig = usageSummaryHtml(
      summary({ group_by: "configuration", groups: [aggregate({ key: { harness: "codex", provider: null, model: null } })] }),
    );
    expect(visibleText(byConfig)).toContain("codex");
    expect(visibleText(byConfig)).not.toContain("inconnu · inconnu");
    const unknown = usageSummaryHtml(
      summary({ group_by: "configuration", groups: [aggregate({ key: {} })] }),
    );
    expect(visibleText(unknown)).toContain("Moteur inconnu");
    const byDay = usageSummaryHtml(
      summary({ group_by: "day", groups: [aggregate({ key: { day: "2026-10-11" } })] }),
    );
    expect(visibleText(byDay)).toContain("11/10/2026");
    expect(visibleText(byDay)).not.toContain("UTC");
  });

  it("aucun UUID ni prompt visible hors détails techniques repliés", () => {
    const html = usageSummaryHtml(summary({ task_id: TASK }));
    expect(visibleText(html)).not.toMatch(UUID);
    expect(html).toContain('<details class="ds-tech"');
    expect(html.toLowerCase()).not.toContain("prompt");
  });

  it("lexique Simple : ni Configuration, ni Jeton machine, ni UTC en clair", () => {
    const html = usageSummaryHtml(summary());
    const text = visibleText(html).toLowerCase();
    for (const term of ["configuration", "jeton machine", "utc", "harnais", "runtime", "binding"]) {
      expect(text).not.toContain(term);
    }
  });

  it("période vide : état explicite, aucun total", () => {
    const empty = aggregate({ entries: 0 });
    const html = usageSummaryHtml(summary({ total: empty, groups: [] }));
    expect(html).toContain("data-usage-empty");
    expect(metric(html, "cost")).toHaveLength(0);
  });

  it("groupes tronqués : annoncé, le total couvre toute la période", () => {
    expect(usageSummaryHtml(summary({ truncated: true }))).toContain("data-usage-truncated");
  });
});

describe("formatSeconds", () => {
  it("convertit l'unité sans arrondir les petites durées", () => {
    expect(formatSeconds("12.25")).toBe("moins d'une minute");
    expect(formatSeconds("125")).toBe("2 min");
    expect(formatSeconds("3725")).toBe("1 h 02");
  });
});

describe("taskUsageSectionHtml", () => {
  it("absent : rien ; indisponible : mention discrète ; sinon total de la tâche", () => {
    expect(taskUsageSectionHtml(undefined)).toBe("");
    expect(taskUsageSectionHtml(null)).toContain("Consommation indisponible");
    const html = taskUsageSectionHtml(summary({ task_id: TASK, group_by: "none", groups: [] }));
    expect(html).toContain("Consommation");
    expect(metric(html, "duration")[0]?.dataset.usageValue).toBe("17");
    expect(visibleText(html)).not.toMatch(UUID);
  });
});

describe("renderProjectUsageInto", () => {
  function fakeClient(reply: { data?: unknown; status: number }): StudioClient {
    const get = vi.fn(async () => ({
      data: reply.data,
      error: undefined,
      response: new Response(null, { status: reply.status }),
    }));
    return { GET: get } as unknown as StudioClient;
  }

  it("charge 30 jours par tâche puis recharge au changement de période", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const client = fakeClient({ status: 200, data: summary() });
    const now = Date.parse("2026-10-13T12:00:00Z");
    await renderProjectUsageInto(root, { client, projectId: PROJECT, authed: true, now: () => now });
    const get = client.GET as unknown as ReturnType<typeof vi.fn>;
    expect(get.mock.calls[0]?.[0]).toBe("/api/v1/usage/summary");
    expect(get.mock.calls[0]?.[1]).toMatchObject({
      params: { query: { project_id: PROJECT, group_by: "task", since: usageSince("30d", now) } },
    });
    expect(root.querySelector('[data-usage-metric="cost"]')?.getAttribute("data-usage-value")).toBe("0.125");
    expect(root.textContent).toContain("30 jours");
    expect(root.textContent).toContain("Par tâche");
    expect(root.textContent).toContain("Par moteur");
    expect(root.textContent).toContain("Par jour");

    root.querySelector<HTMLButtonElement>('[data-usage-period="all"]')?.click();
    const summaryCalls = () => get.mock.calls.filter((call) => call[0] === "/api/v1/usage/summary");
    await vi.waitFor(() => expect(summaryCalls()).toHaveLength(3));
    const query = (summaryCalls()[2]?.[1] as { params: { query: Record<string, string> } }).params.query;
    expect(query.since).toBeUndefined();
    expect(root.querySelector('[data-usage-period="all"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("403 : refus nommé, jamais bloquant ; réponse inattendue : indisponible", async () => {
    const denied = document.createElement("div");
    await renderProjectUsageInto(denied, { client: fakeClient({ status: 403 }), projectId: PROJECT, authed: true });
    expect(denied.textContent).toContain("n'a pas accès");
    const odd = document.createElement("div");
    await renderProjectUsageInto(odd, { client: fakeClient({ status: 200, data: [] }), projectId: PROJECT, authed: true });
    expect(odd.querySelector("[data-usage-unavailable]")).not.toBeNull();
  });

  it("non connecté : rien n'est rendu et aucun appel n'est fait", async () => {
    const root = document.createElement("div");
    const client = fakeClient({ status: 200, data: summary() });
    await renderProjectUsageInto(root, { client, projectId: PROJECT, authed: false });
    expect(root.innerHTML).toBe("");
    expect(client.GET).not.toHaveBeenCalled();
  });
});

describe("base du coût et part d'abonnement", () => {
  it("étiquette un équivalent au tarif de l'API sans jamais le présenter comme une facture", () => {
    const cost = { ...aggregate().cost, bases: ["api_equivalent" as const] };
    const html = costValueHtml(cost);
    expect(html).toContain('data-usage-basis="api_equivalent"');
    expect(visibleText(html)).toContain("équivalent au tarif de l'API, pas votre facture");
  });

  it("affiche la part d'abonnement du serveur, provisoire pour le mois en cours", () => {
    const share = {
      basis: "subscription_share" as const,
      status: "estimated" as const,
      known_sum: "75",
      currency: "EUR",
      by_currency: [{ currency: "EUR", known_sum: "75", entries: 2 }],
      provisional: true,
      ...coverage(0, 2, 0),
    };
    const total = aggregate({ subscription_share: share });
    const html = usageSummaryHtml(
      summary({ total, groups: [{ ...total, key: { task_id: TASK, task_title: "Afficher le coût" } }] }),
    );
    const text = visibleText(html);
    expect(text).toContain("de l'abonnement");
    expect(text).toContain("≈ 75 €");
    expect(html).toContain("data-usage-provisional");
    expect(html).toContain("data-usage-share");
  });

  it("n'ajoute aucune mention d'abonnement quand le projet n'en déclare pas", () => {
    expect(visibleText(usageSummaryHtml(summary()))).not.toContain("abonnement");
  });
});

describe("renderUsageCompactInto", () => {
  const now = Date.parse("2026-10-13T12:00:00Z");
  const ctx = (client: StudioClient) => ({ client, projectId: PROJECT, authed: true, now: () => now });
  const costSummary = (known: string) =>
    summary({ total: aggregate({ cost: { status: "exact", known_sum: known, currency: "USD", by_currency: [], ...coverage(2) } }) });
  type Call = [string, { params: { query: { since: string } } }];
  const since = (call: unknown) => (call as Call)[1].params.query.since;

  it("ajoute « dont … sur 7 jours » : la valeur vient de l'appel sur 7 jours", async () => {
    const get = vi.fn(async (_path: string, init: Call[1]) => ({
      data: init.params.query.since === usageSince("7d", now) ? costSummary("3.1") : costSummary("12.4"),
      error: undefined,
      response: new Response(null, { status: 200 }),
    }));
    const root = document.createElement("div");
    await renderUsageCompactInto(root, ctx({ GET: get } as unknown as StudioClient));
    expect(get.mock.calls.map(since).sort()).toEqual([usageSince("30d", now), usageSince("7d", now)].sort());
    expect(root.querySelector("[data-usage-compact] [data-usage-value]")?.getAttribute("data-usage-value")).toBe("12.4");
    const week = root.querySelector("[data-usage-week]");
    expect(week?.textContent).toContain("sur 7 jours");
    expect(week?.querySelector("[data-usage-value]")?.getAttribute("data-usage-value")).toBe("3.1");
  });

  it("garde le coût 30 jours si l'appel sur 7 jours échoue", async () => {
    const get = vi.fn(async (_path: string, init: Call[1]) => {
      const failing = init.params.query.since === usageSince("7d", now);
      return { data: failing ? undefined : costSummary("12.4"), error: undefined, response: new Response(null, { status: failing ? 500 : 200 }) };
    });
    const root = document.createElement("div");
    await renderUsageCompactInto(root, ctx({ GET: get } as unknown as StudioClient));
    expect(root.querySelector("[data-usage-compact]")).not.toBeNull();
    expect(root.querySelector("[data-usage-week]")).toBeNull();
  });

  it("masque la ligne 7 jours quand son statut n'est ni exact ni estimé", async () => {
    const get = vi.fn(async (_path: string, init: Call[1]) => ({
      data: init.params.query.since === usageSince("7d", now) ? summary() : costSummary("12.4"),
      error: undefined,
      response: new Response(null, { status: 200 }),
    }));
    const root = document.createElement("div");
    await renderUsageCompactInto(root, ctx({ GET: get } as unknown as StudioClient));
    expect(root.querySelector("[data-usage-compact]")).not.toBeNull();
    expect(root.querySelector("[data-usage-week]")).toBeNull();
  });
});
