import { expect, test, type Page } from "@playwright/test";
import { apiStub, newCaptured } from "./support/ui16-stub";

const A = "00000000-0000-4000-8000-0000000000a1";
const studios = [{ id: A, name: "Studio OS", slug: "studio-os", plan: "pro", status: "active", role: "owner" }];

const json = (status: number, body: unknown) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

async function login(page: Page): Promise<void> {
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
}

/** `post` répond aux créations, dans l'ordre ; `list` retarde le GET des studios. */
async function open(page: Page, hash: string, post: [number, unknown][] = [], list?: Promise<void>): Promise<void> {
  await page.route("**/api/**", apiStub(newCaptured(), { role: "admin" }));
  await page.route("**/api/v1/studios", async (route) => {
    if (route.request().method() === "POST") {
      const [status, body] = post.shift()!;
      return route.fulfill(json(status, body));
    }
    await list;
    return route.fulfill(json(200, studios));
  });
  await page.route("**/healthz", (route) => route.fulfill({ status: 200, body: "{}" }));
  await page.goto(hash);
  await login(page);
}

test("le squelette s'affiche pendant un premier chargement lent", async ({ page }) => {
  let release!: () => void;
  await open(page, "/#/studios", [], new Promise<void>((resolve) => (release = resolve)));
  await expect(page.getByRole("heading", { name: "Vos studios…" })).toBeVisible();
  release();
  await expect(page.getByRole("button", { name: "Ouvrir Studio OS" })).toBeVisible();
});

test("créer : URL, erreur de champ, slug épuisé puis limite", async ({ page }) => {
  await open(page, "/#/studios", [
    [409, { detail: { error_code: "studio_slug_unavailable", message: "x", retryable: false, details: {} } }],
    [402, { detail: { error_code: "plan_limit_reached", message: "x", limit: "studios_per_account", max_value: 1, current: 1 } }],
  ]);
  await page.locator("[data-studio-create]").click();
  await expect(page).toHaveURL(/#\/studios\/create$/);
  await page.locator("[data-studio-cancel]").click();
  await expect(page).toHaveURL(/#\/studios$/);
  await page.locator("[data-studio-create]").click();

  const name = page.locator('input[name="name"]');
  const submit = page.locator("[data-studio-submit]");
  await name.fill("a/b");
  await submit.click();
  await expect(page.locator("#studio-name-error")).toBeVisible();
  await name.fill("スタジオ");
  await submit.click();
  await expect(page.locator("[data-studio-create-msg]")).toContainText("Choisissez-en un autre");
  await expect(page.locator("#studio-name-error")).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByText("avec le plan Pro")).toBeVisible();
});

test("studio unique : le menu mène à la création, et la reconnexion repart de l'accueil", async ({ page }) => {
  await open(page, "/#/reglages/mon-compte");
  await page.locator("#studio-button").click();
  await page.getByRole("menuitem", { name: "＋ Créer un studio" }).click();
  await expect(page).toHaveURL(/#\/studios\/create$/);
  await page.goto("/#/reglages/mon-compte");
  await page.locator("[data-my-account-logout]").click();
  await login(page);
  await expect(page).toHaveURL(/#\/$/);
});
