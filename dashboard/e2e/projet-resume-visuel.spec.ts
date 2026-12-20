/**
 * Résumé du projet : rendu à 1400 px et 400 px (pas de défilement horizontal)
 * et axe WCAG 2.1 AA sans violation. API stubbée.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { go, globalOverflow, login, newCaptured, P1 } from "./support/ui16-stub";

const SIGNAL = "bbbbbbbb-0000-4111-8111-000000000001";

for (const width of [1400, 400]) {
  test(`Résumé à ${width} px : sans défilement horizontal, axe propre`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await login(page, "#/projets", newCaptured());
    await page.route("**/api/v1/events**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          { event_id: SIGNAL, event_type: "coordination.blocked_by", server_timestamp: new Date().toISOString(), payload: { text: "Quelle option choisir pour la migration de la base de données ?" } },
        ]),
      }),
    );
    const cost = (known: string) => ({
      project_id: P1, task_id: null, group_by: "none", since: null, until: null, generated_at: new Date().toISOString(), groups: [], truncated: false,
      total: { key: {}, entries: 1, first_period_start: null, last_period_end: null, cost: { status: "exact", known_sum: known, currency: "EUR", by_currency: [], measured_entries: 1, estimated_entries: 0, unknown_entries: 0 } },
    });
    await page.route("**/api/v1/usage/summary**", (route) => {
      const since = new URL(route.request().url()).searchParams.get("since") ?? "";
      const days = (Date.now() - Date.parse(since)) / 86_400_000;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(cost(days < 8 ? "3.10" : "12.40")) });
    });
    await go(page, `#/projets/${P1}`);
    await expect(page.locator("form[data-coordination-reply]")).toBeVisible();
    await expect(page.locator("[data-slot][aria-busy='true']")).toHaveCount(0);
    await expect(page.locator("[data-usage-compact] [data-usage-value]")).toHaveAttribute("data-usage-value", "12.40");
    const week = page.locator("[data-usage-week]");
    await expect(week).toContainText("sur 7 jours");
    await expect(week.locator("[data-usage-value]")).toHaveAttribute("data-usage-value", "3.10");
    expect(await globalOverflow(page)).toBe(0);
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).include("body").analyze();
    expect(axe.violations.map((v) => `${v.id}:${v.impact}`)).toEqual([]);
    if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: `${process.env.E2E_SHOT_DIR}/resume-${width}.png`, fullPage: true });
  });
}
