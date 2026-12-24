/** Une navigation répond dès le clic : navigation active et squelette pendant que l'API tarde. */
import { expect, test, type Page, type Route } from "@playwright/test";

/** Les appels à `path` attendent `release()` ; le reste de l'API répond aussitôt. */
async function login(page: Page, path: string): Promise<{ hold: () => void; release: () => void }> {
  let gate = Promise.resolve();
  let release = (): void => {};
  await page.route("**/api/**", async (route: Route) => {
    const url = route.request().url();
    if (url.includes(path)) await gate;
    const body = url.endsWith("/api/v1/auth/token") ? { access_token: "e2e-token", token_type: "bearer" } : url.includes("/api/v1/review-queue") ? { items: [] } : [];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/#/");
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.locator("#view h1").first()).toBeVisible();
  return {
    hold: () => {
      gate = new Promise((resolve) => (release = resolve));
    },
    release: () => release(),
  };
}

test("le squelette et la navigation active précèdent la réponse de l'API", async ({ page }, testInfo) => {
  const api = await login(page, "/api/v1/transfers");
  const view = page.locator("#view");
  const link = page.locator('.app-sidebar a[href="#/fichiers"]');
  api.hold();
  await link.click();
  await expect(view).toHaveAttribute("aria-busy", "true");
  await expect(view.locator(".ds-skeleton")).toBeVisible();
  await expect(link).toHaveAttribute("aria-current", "page");
  await expect(page.locator('.app-sidebar [aria-current="page"]')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("squelette.png") });

  api.release();
  await expect(view.locator("h1").first()).toBeVisible();
  await expect(view).not.toHaveAttribute("aria-busy", "true");
  await expect(view).toBeFocused();
});

test("deux navigations rapides : seule la dernière page s'affiche", async ({ page }) => {
  const api = await login(page, "/api/v1/transfers");
  api.hold();
  await page.locator('.app-sidebar a[href="#/fichiers"]').click();
  await expect(page.locator("#view .ds-skeleton")).toBeVisible();
  await page.locator('.app-sidebar a[href="#/aide"]').click();
  await expect(page.locator("#view h1").first()).toHaveText("Aide");
  api.release();
  await page.waitForTimeout(300);
  await expect(page.locator("#view h1").first()).toHaveText("Aide");
  await expect(page.locator('.app-sidebar a[href="#/aide"]')).toHaveAttribute("aria-current", "page");
});
