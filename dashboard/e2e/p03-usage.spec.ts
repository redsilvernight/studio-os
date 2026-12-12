/**
 * P03 — Consommation (vue d'ensemble projet et fiche tâche), API stubbée.
 *
 * GET /api/v1/usage/summary est stubbé avec des données conformes à
 * components["schemas"]["UsageSummary"] : coût partiel, groupe sans coût
 * connu, durée exacte. Les valeurs affichées doivent être celles du serveur,
 * jamais un total exact fabriqué, et aucun UUID visible hors détails repliés.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import type { components } from "../src/openapi-schema";
import { apiStub, expectClean, globalOverflow, newCaptured, P1, T1, UUID_RE, watchErrors } from "./support/ui16-stub";

type UsageSummary = components["schemas"]["UsageSummary"];
type UsageAggregate = components["schemas"]["UsageAggregate"];

const cov = (m: number, e: number, u: number) => ({ measured_entries: m, estimated_entries: e, unknown_entries: u });

function aggregate(overrides: Partial<UsageAggregate>): UsageAggregate {
  return {
    key: {},
    entries: 2,
    first_period_start: "2026-10-11T10:00:00Z",
    last_period_end: "2026-10-11T10:00:05Z",
    tokens_in: { status: "partial", known_sum: 25, ...cov(1, 0, 1) },
    tokens_out: { status: "partial", known_sum: 5, ...cov(1, 0, 1) },
    tokens_cached: { status: "partial", known_sum: 300, ...cov(1, 0, 1) },
    total_tokens: { status: "partial", known_sum: 330, ...cov(1, 0, 1) },
    cost: {
      status: "partial",
      known_sum: "0.125",
      currency: "USD",
      by_currency: [{ currency: "USD", known_sum: "0.125", entries: 1 }],
      ...cov(1, 0, 1),
    },
    duration: { status: "exact", known_sum: "17", ...cov(2, 0, 0) },
    sources: [
      { collector: "studio-claude-code", entries: 1 },
      { collector: "studio-runner", entries: 1 },
    ],
    ...overrides,
  };
}

function summary(groupBy: UsageSummary["group_by"], taskId: string | null): UsageSummary {
  const total = aggregate({});
  return {
    project_id: P1,
    task_id: taskId,
    group_by: groupBy,
    since: null,
    until: null,
    generated_at: "2026-10-13T12:00:00Z",
    total,
    groups:
      groupBy === "task"
        ? [
            aggregate({ key: { task_id: T1, task_title: "Afficher le coût" }, entries: 1 }),
            aggregate({
              key: {},
              entries: 1,
              cost: { status: "unknown", known_sum: null, currency: null, by_currency: [], ...cov(0, 0, 1) },
            }),
          ]
        : [],
    truncated: false,
  };
}

async function loginUsage(page: Page, startHash: string, expert = false): Promise<string[]> {
  const urls: string[] = [];
  if (expert) {
    // Fiche 22 : le détail complet de la consommation est en Mode Expert.
    await page.addInitScript(() => window.localStorage.setItem("studio-os.ui-mode", "expert"));
  }
  await page.route("**/api/**", apiStub(newCaptured()));
  await page.route("**/healthz", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route(/\/api\/v1\/usage\/summary(\?|$)/, async (route: Route) => {
    const url = new URL(route.request().url());
    urls.push(url.toString());
    const body = summary((url.searchParams.get("group_by") ?? "none") as UsageSummary["group_by"], url.searchParams.get("task_id"));
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto(`/${startHash}`);
  await expect(page.locator("#login-form")).toBeVisible({ timeout: 15_000 });
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.locator(".app-sidebar")).toBeVisible({ timeout: 15_000 });
  return urls;
}

async function visibleText(page: Page, selector: string): Promise<string> {
  return page.locator(selector).first().evaluate((node) => {
    const clone = node.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("details").forEach((d) => d.remove());
    return clone.textContent ?? "";
  });
}

test("vue d'ensemble projet Simple : « Voir le détail » ouvre coût, durée et volume", async ({ page }) => {
  const watch = watchErrors(page);
  await loginUsage(page, `#/projets/${P1}`);
  await page.locator("[data-usage-open]").click();
  const total = page.locator("section[data-usage] [data-usage-total]");
  for (const metric of ["cost", "duration"]) await expect(total.locator(`[data-usage-metric="${metric}"]`)).toBeVisible();
  await expect(total).toContainText("Volume traité");
  await expect(page.locator('[data-usage-period="30d"]')).toBeFocused();
  expectClean(watch);
});

test("vue d'ensemble projet Expert : durée, coût partiel et sources, valeurs serveur sans UUID visible", async ({ page }) => {
  const watch = watchErrors(page);
  const urls = await loginUsage(page, `#/projets/${P1}`, true);
  const section = page.locator("section[data-usage]");
  await expect(section).toBeVisible({ timeout: 15_000 });
  const total = section.locator("[data-usage-total]");
  await expect(total.locator('[data-usage-metric="duration"]')).toHaveAttribute("data-usage-value", "17");
  const cost = total.locator('[data-usage-metric="cost"]');
  await expect(cost).toHaveAttribute("data-usage-status", "partial");
  await expect(cost).toHaveAttribute("data-usage-value", "0.125");
  await expect(cost).toContainText("≈ 0,13 $");
  await expect(section.locator(".usage-notice")).toContainText("au moins 0,13 $");
  await expect(total.locator("[data-usage-sources]")).toContainText("studio-claude-code (1) · studio-runner (1)");

  const groups = section.locator("[data-usage-group]");
  await expect(groups).toHaveCount(2);
  await expect(groups.nth(0)).toContainText("Afficher le coût");
  await expect(groups.nth(1)).toContainText("Sans tâche");
  await expect(groups.nth(1).locator('[data-usage-metric="cost"]')).toHaveText("inconnu");
  expect(await visibleText(page, "section[data-usage]")).not.toMatch(UUID_RE);
  expect(new URL(urls[0] ?? "").searchParams.get("group_by")).toBe("task");

  // Période : boutons segmentés « Atelier », plus de sélecteur.
  await section.locator('[data-usage-period="all"]').click();
  await expect(section.locator('[data-usage-period="all"]')).toHaveAttribute("aria-pressed", "true");
  // L'abonnement charge aussi un résumé (group_by=configuration) : on ne
  // considère que les requêtes du détail par tâche.
  const taskUrls = () => urls.map((url) => new URL(url)).filter((url) => url.searchParams.get("group_by") === "task");
  await expect.poll(() => taskUrls().length).toBe(2);
  expect(taskUrls()[1]?.searchParams.has("since")).toBe(false);
  expectClean(watch);
});

test("fiche tâche : section Consommation filtrée sur la tâche", async ({ page }) => {
  const watch = watchErrors(page);
  const urls = await loginUsage(page, `#/taches/${T1}`);
  const section = page.locator("section[data-usage]");
  await expect(section).toBeVisible({ timeout: 15_000 });
  const cost = section.locator('[data-usage-metric="cost"]').first();
  await expect(cost).toHaveAttribute("data-usage-status", "partial");
  await expect(cost).toHaveAttribute("data-usage-value", "0.125");
  // Tuiles Atelier : arrondi à l'unité, qualité en mot ; le bandeau garde
  // la valeur minimale et l'entrée inconnue (aucun total exact fabriqué).
  await expect(cost).toContainText("≈ 0,13 $");
  await expect(section).toContainText("partiel");
  await expect(section).toContainText("au moins 0,13 $");
  await expect(section).toContainText("Pour 1 mesure, le coût est inconnu");
  expect(await visibleText(page, "section[data-usage]")).not.toMatch(UUID_RE);
  const query = new URL(urls[0] ?? "").searchParams;
  expect(query.get("task_id")).toBe(T1);
  expect(query.get("project_id")).toBe(P1);
  expectClean(watch);
});

for (const [label, hash, expert] of [["fiche tâche", `#/taches/${T1}`, false], ["projet Expert", `#/projets/${P1}`, true]] as const) {
  for (const width of [1400, 400]) {
    test(`consommation (${label}) à ${width} px : sans défilement horizontal, violation axe ni erreur console`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const watch = watchErrors(page);
      await loginUsage(page, hash, expert);
      const section = page.locator("section[data-usage]");
      await expect(section.locator('[data-usage-metric="cost"]').first()).toBeVisible({ timeout: 15_000 });
      if (expert) {
        const groups = section.locator("[data-usage-groups]");
        await expect(groups).toBeVisible();
        await expect(groups.locator("h3")).toHaveText("Détail");
      }
      expect(await globalOverflow(page)).toBe(0);
      const results = await new AxeBuilder({ page }).include("section[data-usage]").analyze();
      expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
      expectClean(watch);
    });
  }
}
