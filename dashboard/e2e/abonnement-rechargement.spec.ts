import { expect, test, type Page } from "@playwright/test";
import { apiStub, newCaptured } from "./support/ui16-stub";

const ID = "00000000-0000-4000-8000-0000000000a1";

/** Ouvre `hash` avec un studio mémorisé ; la liste des studios est retenue jusqu'à l'appel du retour. */
async function openBeforeStudios(page: Page, hash: string): Promise<() => Promise<void>> {
  await page.addInitScript((id) => localStorage.setItem("studios.selected", id), ID);
  await page.route("**/api/**", apiStub(newCaptured(), { role: "admin" }));
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/studios", async (route) => {
    await held;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ id: ID, name: "Studio OS", slug: "studio-os", plan: "free", status: "active", role: "owner" }]),
    });
  });
  await page.route("**/healthz", (route) => route.fulfill({ status: 200, body: "{}" }));
  await page.goto(`/${hash}`);
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  return async () => {
    // Laisse à la vue le temps de se peindre sans la liste, si elle ne l'attend pas.
    await page.waitForTimeout(1500);
    await expect(page.getByRole("heading", { name: "Aucun studio" })).toHaveCount(0);
    release();
    await expect(page.getByTestId("studio-selector")).toContainText("Studio OS");
  };
}

test("#/abonnement avec un studio mémorisé : la vue attend la liste des studios", async ({ page }) => {
  const arrive = await openBeforeStudios(page, "#/abonnement");
  await arrive();
  await expect(page.locator("#subscription-plan")).toHaveText("Studio Studio OS");
});

test("réglages des moteurs : les droits du propriétaire sont là dès le premier rendu", async ({ page }) => {
  const arrive = await openBeforeStudios(page, "#/reglages/application");
  await arrive();
  await expect(page.locator("#view a").first()).toBeVisible();
  await expect(page.locator("#view")).not.toContainText("Propriétaire");
});
