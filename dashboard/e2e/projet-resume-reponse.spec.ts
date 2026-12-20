/**
 * Résumé du projet : répondre à un blocage sans quitter la page (GATE fiche 22).
 * API stubbée ; axe (WCAG 2.1 AA) sur le Résumé avec le formulaire de réponse.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { expectClean, go, login, newCaptured, P1, watchErrors } from "./support/ui16-stub";

const SIGNAL = "bbbbbbbb-0000-4111-8111-000000000001";

test("Résumé : réponse à un blocage sur place, erreur lisible, axe propre", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const watch = watchErrors(page);
  await login(page, "#/projets", newCaptured());
  let open = true;
  const posted: unknown[] = [];
  await page.route("**/api/v1/events**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        open
          ? [{ event_id: SIGNAL, event_type: "coordination.blocked_by", server_timestamp: new Date().toISOString(), payload: { text: "Quelle option choisir ?" } }]
          : [],
      ),
    }),
  );
  let fail = true;
  await page.route("**/api/v1/coordination/reply", async (route) => {
    posted.push(route.request().postDataJSON());
    if (fail) {
      fail = false;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ detail: { error_code: "task_closed", message: "target task is completed" } }) });
    }
    open = false;
    return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ event_id: SIGNAL, event_type: "coordination.heads_up", seq: 1, task_id: SIGNAL }) });
  });
  await go(page, `#/projets/${P1}`);

  const form = page.locator("form[data-coordination-reply]");
  await expect(form).toBeVisible();
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).include("body").analyze();
  expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: `${process.env.E2E_SHOT_DIR}/resume.png`, fullPage: true });

  await form.getByLabel("Votre réponse").fill("Option A");
  await form.getByRole("button", { name: "Répondre" }).click();
  await expect(form.locator("[data-coordination-reply-error]")).toBeVisible();
  await expect(form.getByLabel("Votre réponse")).toHaveValue("Option A");

  await form.getByRole("button", { name: "Répondre" }).click();
  await expect(page.getByText("Rien à traiter.")).toBeVisible();
  expect(posted).toHaveLength(2);
  expect(posted[1]).toMatchObject({ in_reply_to: SIGNAL, text: "Option A" });
  expectClean(watch, [/409/]);
});
