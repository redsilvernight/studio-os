import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * R8-acces — console opérateur (services/operator-console) : axe clair et
 * sombre sur chaque écran, aucun défilement horizontal de 360 à 1920 px.
 * Les fichiers statiques sont servis depuis le dépôt, l'API est simulée
 * d'après studio_operator/schemas.py.
 */
const ORIGIN = "http://console.test";
const STATIC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "services", "operator-console", "src", "studio_operator", "static");
const NOW = "2026-12-08T10:00:00Z";
const S1 = "11111111-1111-4111-8111-111111111111";
const storage = { used_bytes: 734003200, quota_bytes: 1073741824, percent: 68.4 };
const usage = { tokens_in: 120000, tokens_out: 45000, duration_seconds: 3600, costs: [{ currency: "EUR", amount: "4.20" }] };
const studio = { id: S1, name: "Atelier Lune", slug: "atelier-lune", plan: "pro", status: "active", suspension_reason: null, created_at: "2026-09-01T10:00:00Z", owner_email: "owner@example.test", storage, members: 3, members_limit: 5 };
const suspended = { ...studio, id: "22222222-2222-4222-8222-222222222222", name: "Studio Brume", status: "suspended", suspension_reason: "Impayé", since: "2026-12-01T10:00:00Z" };
const usageRow = { id: S1, name: studio.name, plan: "pro", status: "active", storage, members: 3, members_limit: 5, usage };

const API: Record<string, unknown> = {
  "/auth/me": { email: "ops@example.test", display_name: "Opératrice" },
  "/dashboard": {
    generated_at: NOW, active_studios: 12, new_studios_7d: 2, storage, error_rate_5xx_24h: 0.4, api_latency_p50_ms: 85, unpaid_in_grace: 1,
    services: [
      { key: "api", label: "API", state: "ok", detail: "Répond", measured_at: NOW },
      { key: "database", label: "Base de données", state: "degraded", detail: "Lente", measured_at: NOW },
      { key: "stripe_webhooks", label: "Webhooks Stripe", state: "unavailable", detail: "Aucun événement", measured_at: null },
    ],
    alerts: [{ level: "warning", title: "Stockage", detail: "Un studio dépasse 90 %" }, { level: "critical", title: "Webhooks", detail: "Aucun depuis 2 h" }],
    has_measures: true,
  },
  "/studios": { total: 2, studios: [studio, { ...suspended, created_at: studio.created_at }] },
  [`/studios/${S1}`]: { studio, usage_window_days: 30, usage },
  "/usage": { window_days: 30, generated_at: NOW, studios: 12, storage, api_calls: 5400, totals: usage, top_studios: [usageRow], over_quota: [usageRow], has_measures: true },
  "/billing": {
    generated_at: NOW, grace_days: 7, counts: { pro: 4, free: 7, trialing: 1, past_due: 1 },
    past_due: [{ id: S1, name: studio.name, plan: "pro", status: "past_due", past_due_since: NOW, grace_ends_at: NOW, trial_ends_at: null }],
    trials: [{ id: S1, name: studio.name, plan: "pro", status: "trialing", past_due_since: null, grace_ends_at: null, trial_ends_at: NOW }],
    recent_events: [{ type: "invoice.paid", processed_at: NOW }],
  },
  "/suspensions": { total: 1, studios: [suspended] },
  "/break-glass": {
    total: 1,
    requests: [{ id: "33333333-3333-4333-8333-333333333333", studio_id: S1, studio_name: studio.name, operator_ref: "ops", reason: "Support ticket 42", scope: "metadata", status: "requested", requested_at: NOW, decided_at: null, expires_at: null }],
  },
};

const EXPECTED: Record<string, string> = { "#/dashboard": "Base de données", "#/billing": "invoice.paid", "#/suspensions": "Studio Brume", "#/break-glass": "Support ticket 42" };
const SCREENS = ["#/dashboard", "#/studios", `#/studios/${S1}`, "#/usage", "#/billing", "#/suspensions", "#/break-glass"];

async function serve(page: Page, authed: boolean): Promise<void> {
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/v1")) {
      const body = API[url.pathname.slice("/api/v1".length)];
      return route.fulfill(body === undefined ? { status: 404, body: "{}" } : { status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
    return route.fulfill({ status: 200, contentType: type, body: readFileSync(join(STATIC, file)) });
  });
  if (authed) {
    await page.addInitScript(() => {
      sessionStorage.setItem("studio-operator-token", "e2e");
      sessionStorage.setItem("studio-operator-profile", JSON.stringify({ email: "ops@example.test", display_name: "Opératrice" }));
    });
  }
}

async function open(page: Page, hash: string): Promise<void> {
  await page.goto(`${ORIGIN}/${hash}`);
  await expect(page.locator("h1").first()).toBeVisible();
  await page.waitForTimeout(150);
}

async function violations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join(" | ")}`);
}

for (const scheme of ["light", "dark"] as const) {
  test(`R8 console — axe ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const problems: string[] = [];
    await serve(page, false);
    await open(page, "");
    problems.push(...(await violations(page)).map((v) => `login ${v}`));
    await page.context().clearCookies();
    const authed = await page.context().newPage();
    await authed.emulateMedia({ colorScheme: scheme });
    await serve(authed, true);
    for (const hash of SCREENS) {
      await open(authed, hash);
      // Écran réellement rempli par l'API simulée, pas une carte d'erreur.
      await expect(authed.locator("#root")).toContainText(EXPECTED[hash] ?? "Atelier Lune");
      await expect(authed.getByRole("button", { name: /Réessayer/ })).toHaveCount(0);
      problems.push(...(await violations(authed)).map((v) => `${hash} ${v}`));
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });
}

test("R8 console — aucun défilement horizontal de 360 à 1920 px", async ({ page }) => {
  test.setTimeout(120_000);
  await serve(page, true);
  const problems: string[] = [];
  for (const width of [360, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    for (const hash of SCREENS) {
      await open(page, hash);
      const overflow = await page.evaluate(() => {
        const extra = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        if (extra <= 0) return null;
        const limit = document.documentElement.clientWidth;
        const culprit = [...document.querySelectorAll<HTMLElement>("#root *")].reverse().find((el) => el.getBoundingClientRect().right > limit + 1);
        return `+${extra}px ${culprit ? `${culprit.tagName.toLowerCase()}.${culprit.className}` : "?"}`;
      });
      if (overflow !== null) problems.push(`${width}px ${hash}: ${overflow}`);
    }
  }
  expect(problems, problems.join("\n")).toEqual([]);
});
