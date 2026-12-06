/**
 * R6 écarts : Appareils (actions « Ajouter un appareil » / « Télécharger
 * l'application »), Moteurs IA sans onglets dupliqués et route `nouveau`.
 */
import { expect, test, type Page, type Route } from "@playwright/test";

async function apiStub(route: Route): Promise<void> {
  const url = route.request().url();
  const json = (status: number, body: unknown): Promise<void> =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  if (url.endsWith("/api/v1/auth/token")) return json(200, { access_token: "e2e-token", token_type: "bearer" });
  if (url.includes("/api/v1/review-queue")) return json(200, { items: [] });
  if (url.includes("/api/v1/transfers/consumption")) return json(200, { used_bytes: 0, remaining_bytes: 0, quota_bytes: 0 });
  return json(200, []);
}

async function login(page: Page, hash: string): Promise<void> {
  await page.route("**/api/**", apiStub);
  await page.goto("/#/");
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.locator(".app-sidebar")).toBeVisible();
  await page.evaluate((h) => { window.location.hash = h; }, hash);
}

test("Appareils : « Ajouter un appareil » et « Télécharger l'application » mènent à l'application", async ({ page }) => {
  await login(page, "#/reglages/appareils");
  const add = page.getByRole("link", { name: "Ajouter un appareil" }).first();
  await expect(add).toHaveAttribute("href", "#/reglages/application");
  await expect(page.getByRole("link", { name: "Télécharger l'application" })).toHaveAttribute("href", "#/reglages/application");
  await add.click();
  await expect(page).toHaveURL(/#\/reglages\/application$/);
});

test("Moteurs IA : une seule barre d'onglets, sans doublon avec Réglages", async ({ page }) => {
  await login(page, "#/reglages/moteurs");
  await expect(page.getByRole("link", { name: "Moteurs IA", exact: true })).toHaveCount(1);
  await page.evaluate(() => { window.location.hash = "#/reglages/application"; });
  await expect(page.getByRole("link", { name: "Application", exact: true })).toHaveCount(1);
});

test("#/reglages/moteurs/nouveau ouvre le formulaire de création", async ({ page }) => {
  await login(page, "#/reglages/moteurs/nouveau");
  await expect(page.locator("details.settings-editor")).toHaveJSProperty("open", true);
});
