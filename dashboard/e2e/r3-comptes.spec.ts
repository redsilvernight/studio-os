import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { apiStub, newCaptured } from "./support/ui16-stub";

const violations = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id);

async function stub(page: Page, studios: unknown[], preview: string): Promise<void> {
  await page.route("**/api/**", apiStub(newCaptured(), { role: "admin" }));
  await page.route("**/api/v1/studios", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(studios) }),
  );
  await page.route("**/api/v1/invitations/preview", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ state: preview, studio_name: null, inviter_display_name: null, role: null, email: null }),
    }),
  );
  await page.route("**/healthz", (route) => route.fulfill({ status: 200, body: "{}" }));
}

async function login(page: Page): Promise<void> {
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
}

test("lien d'invitation reçu par e-mail : adresse interne, contexte conservé, message", async ({ page }) => {
  await stub(page, [], "used");
  await page.goto("/invitations#token=secret-e2e");
  await expect(page.getByTestId("login-invitation")).toContainText("déjà été utilisée");
  expect(page.url()).toMatch(/\/#\/invitations\/accept\/secret-e2e$/);
  expect(await violations(page)).toEqual([]);
  await page.getByRole("link", { name: "Créer un compte" }).click();
  await page.getByRole("link", { name: "Déjà un compte ? Se connecter" }).click();
  await expect(page.getByTestId("login-invitation")).toContainText("déjà été utilisée");
  await login(page);
  await expect(page.locator("#view")).toContainText("Cette invitation a déjà été utilisée");
  expect(await violations(page)).toEqual([]);
});

test("mode Expert : le formulaire du code d'appareil reste fermé", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("studio-os.ui-mode", "expert"));
  await stub(page, [], "unknown");
  await page.goto("/");
  await expect(page.locator("#login-device-form")).toBeHidden();
  await page.locator("#login-device-toggle").click();
  await expect(page.locator("#login-device-form")).toBeVisible();
});

test("écrans studio à 375 px : pas de débordement, axe sans violation", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await stub(page, [], "unknown");
  await page.goto("/#/studios");
  await login(page);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const create = page.locator("[data-studio-create]");
  await expect(create).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);
  expect(await violations(page)).toEqual([]);
  await create.click();
  await expect(page.locator("[data-studio-create-form]")).toBeVisible();
  await expect(page.locator("#view")).not.toContainText("slug");
  expect(await overflow()).toBeLessThanOrEqual(0);
  expect(await violations(page)).toEqual([]);
});

test("serveur injoignable après connexion : aucun détail technique, titre et action", async ({ page }) => {
  await stub(page, [], "valid");
  await page.route("**/api/v1/invitations/preview", (route) => route.abort());
  await page.goto("/#/invitations/accept/secret-e2e");
  await login(page);
  const view = page.locator("#view");
  await expect(view).toContainText("Impossible de joindre le serveur");
  await expect(view).not.toContainText("fetch");
  await expect(view.getByRole("button", { name: "Réessayer" })).toBeVisible();
  expect(await violations(page)).toEqual([]);
});
