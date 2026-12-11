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
    await go(page, `#/projets/${P1}`);
    await expect(page.locator("form[data-coordination-reply]")).toBeVisible();
    await expect(page.locator("[data-slot][aria-busy='true']")).toHaveCount(0);
    expect(await globalOverflow(page)).toBe(0);
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).include("body").analyze();
    expect(axe.violations.map((v) => `${v.id}:${v.impact}`)).toEqual([]);
    if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: `${process.env.E2E_SHOT_DIR}/resume-${width}.png`, fullPage: true });
  });
}
