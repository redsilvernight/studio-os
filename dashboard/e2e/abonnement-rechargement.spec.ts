import { expect, test } from "@playwright/test";
import { apiStub, newCaptured } from "./support/ui16-stub";

const ID = "00000000-0000-4000-8000-0000000000a1";

test("#/abonnement avec un studio mémorisé : la vue se repeint quand la liste arrive", async ({ page }) => {
  await page.addInitScript((id) => localStorage.setItem("studios.selected", id), ID);
  await page.route("**/api/**", apiStub(newCaptured(), { role: "admin" }));
  // La liste des studios est retenue jusqu'à ce que la vue soit peinte sans elle.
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
  await page.goto("/#/abonnement");
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.getByRole("heading", { name: "Aucun studio" })).toBeVisible();
  release();
  await expect(page.getByTestId("studio-selector")).toContainText("Studio OS");
  await expect(page.locator("#subscription-plan")).toHaveText("Studio Studio OS");
});
