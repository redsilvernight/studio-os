import { expect, test, type Page } from "@playwright/test";
import { apiStub, newCaptured } from "./support/ui16-stub";

const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b2";
const studios = [
  { id: A, name: "Studio OS", slug: "studio-os", plan: "free", status: "active", role: "owner" },
  { id: B, name: "Deuxieme", slug: "deuxieme", plan: "free", status: "active", role: "owner" },
];

/** Relève `METHODE chemin → X-Studio-Id` de chaque appel API. */
function record(page: Page): { method: string; path: string; studio: string | undefined }[] {
  const calls: { method: string; path: string; studio: string | undefined }[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/")) calls.push({ method: request.method(), path, studio: request.headers()["x-studio-id"] });
  });
  return calls;
}

test("deux studios : lectures et écritures visent le studio affiché", async ({ page }) => {
  const calls = record(page);
  await page.addInitScript((id) => localStorage.setItem("studios.selected", id), B);
  // La route enregistrée en dernier a la priorité sur le stub générique.
  await page.route("**/api/**", apiStub(newCaptured(), { role: "admin" }));
  await page.route("**/api/v1/studios",(route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(studios) }),
  );
  await page.route("**/healthz", (route) => route.fulfill({ status: 200, body: "{}" }));
  await page.goto("/#/projets");
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.locator("#studio-button")).toContainText("Deuxieme");

  calls.length = 0;
  await page.locator("#project-new").click();
  await page.fill('#project-create-form input[name="name"]', "Jeu Phare");
  await page.locator("[data-wizard-pane=\"1\"] [data-wizard-next]").click();
  await page.locator("[data-wizard-pane=\"2\"] [data-wizard-next]").click();
  await page.locator("#project-create-submit").click();
  await expect.poll(() => calls.find((c) => c.method === "POST" && c.path === "/api/v1/projects")?.studio).toBe(B);

  // Les relectures déclenchées par la création (encore sur B) doivent être finies.
  // `networkidle` est déjà atteint depuis la connexion : on attend un vrai silence.
  await expect.poll(() => calls.some((c) => c.method === "GET" && c.path.endsWith("/tasks"))).toBe(true);
  await expect
    .poll(async () => {
      const before = calls.length;
      await page.waitForTimeout(500);
      return calls.length - before;
    })
    .toBe(0);
  calls.length = 0;
  await page.locator("#studio-button").click();
  await page.locator(`#studio-menu [data-studio-id="${A}"]`).click();
  await expect(page.locator("#studio-button")).toContainText("Studio OS");
  await expect.poll(() => calls.some((c) => c.path === "/api/v1/projects" && c.studio === A)).toBe(true);
  expect(calls.filter((c) => c.studio === B)).toEqual([]);
});
