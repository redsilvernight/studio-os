import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const P1 = "11111111-2222-4333-8444-555555555555";
const project = { id: P1, slug: "atelier", name: "Projet Atelier", description: "Objectif", archived: false, version: 1, created_at: "2026-10-01T10:00:00Z", updated_at: "2026-10-01T10:00:00Z" };
// Jeton factice au format d'une session humaine : { "sub": "user" }.
const SESSION = `e30.${Buffer.from('{"sub":"user"}').toString("base64url")}.e2e`;

type Row = Record<string, unknown> & { id: string; status: string; foundational_status?: string };
type Reply = { status: number; detail: unknown };

function rows(): Row[] {
  const base = { task_id: null, proposed_by_type: "user", proposed_by_id: "user", created_at: "2026-10-20T09:00:00Z", status: "accepted" };
  const validated = { foundational_status: "validated", foundational_validated_by: "user", foundational_validated_at: "2026-10-21T09:00:00Z" };
  return [
    { ...base, ...validated, id: "d-studio", readable_id: "DEC-0001", project_id: null, title: "Textes en français partout", body: "Contexte complet.", foundational_summary: "Tous les textes visibles sont écrits en français simple." },
    { ...base, ...validated, id: "d-project", readable_id: "DEC-0002", project_id: P1, title: "Le serveur fait foi", body: "Contexte complet.", foundational_summary: "L'état du projet vient du serveur, jamais d'une copie locale." },
    { ...base, id: "d-pending", readable_id: "DEC-0003", project_id: P1, title: "Une tâche, une branche", body: "Contexte complet.", foundational_status: "proposed", foundational_summary: "Chaque tâche a sa propre branche." },
    { ...base, id: "d-plain", readable_id: "DEC-0004", project_id: P1, title: "Décision ordinaire", body: "Contexte complet." },
    { ...base, id: "d-open", readable_id: "DEC-0005", project_id: P1, title: "Décision à trancher", body: "Contexte complet.", status: "proposed", foundational_status: "proposed", foundational_summary: "À voir." },
  ];
}

async function open(page: Page, hash: string, role: "owner" | "member" = "owner") {
  const decisions = rows();
  const writes: { path: string; body: unknown }[] = [];
  const state: { refuse: Reply | null } = { refuse: null };
  await page.route("**/healthz", (route) => route.fulfill({ contentType: "application/json", body: '{"status":"ok"}' }));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    if (path.endsWith("/auth/token")) return json({ access_token: SESSION, token_type: "bearer" });
    if (path === "/api/v1/studios") return json([{ id: "s1", name: "Studio", slug: "studio", plan: "free", status: "active", role }]);
    if (path.endsWith("/auth/me")) return json({ user_id: "user", display_name: "E2E", email: "e2e@example.test", role: role === "owner" ? "admin" : "developer", machine_id: "machine", machine_name: "Poste test", active: true });
    if (path.endsWith("/review-queue")) return json({ generated_at: "2026-10-20T10:00:00Z", items: [] });
    if (path.endsWith("/decisions")) return json(decisions);
    const change = /\/decisions\/([^/]+)\/foundational\/(propose|validate|withdraw)$/.exec(path);
    if (change !== null) {
      const body = request.postData() ? (request.postDataJSON() as { summary: string }) : null;
      writes.push({ path, body });
      if (state.refuse !== null) return json({ detail: state.refuse.detail }, state.refuse.status);
      const row = decisions.find((item) => item.id === change[1])!;
      if (change[2] === "withdraw") {
        delete row.foundational_status;
        delete row["foundational_summary"];
      } else {
        row.foundational_status = change[2] === "validate" ? "validated" : "proposed";
        row["foundational_summary"] = body?.summary;
        row["foundational_validated_at"] = "2026-10-22T09:00:00Z";
      }
      return json(row);
    }
    if (path.endsWith(`/projects/${P1}/state`)) return json({ project_id: P1, active_tasks: [], active_claims: [], recent_events: [], active_sessions: [] });
    if (path.endsWith(`/projects/${P1}/mission`)) return json({ project_id: P1, window_hours: 24, runs: [], counts: { total: 0, by_verdict: {} }, truncated: false });
    if (path.endsWith(`/projects/${P1}`)) return json(project);
    if (path.endsWith("/projects")) return json([project]);
    return json([]);
  });
  await page.goto(`/${hash}`);
  await page.locator("#login-email").fill("e2e@example.test");
  await page.locator("#login-password").fill("e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.locator(".app-sidebar")).toBeVisible();
  return { writes, state };
}

const scope = (page: Page, name: string) => page.locator(`.foundational-scope[aria-label="${name}"]`);
const foundationalTab = (page: Page) => page.getByRole("tab", { name: "Fondatrices" });

test("voir, valider avec le résumé proposé, retirer : compteur et focus suivent", async ({ page }) => {
  const { writes, state } = await open(page, `#/projets/${P1}/decisions`);
  await foundationalTab(page).click();
  await expect(scope(page, "Tout le studio")).toContainText("1 sur 10");
  await expect(scope(page, "Ce projet")).toContainText("1 sur 10");

  const validate = page.locator('#foundational-panel [data-foundational="validate"][data-foundational-id="d-pending"]');
  await validate.click();
  const modal = page.locator("#foundational-modal");
  await expect(modal.getByRole("textbox")).toHaveValue("Chaque tâche a sa propre branche.");
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  await expect(validate).toBeFocused();
  expect(writes).toHaveLength(0);

  // Refus du serveur : la phrase est claire, la modale reste ouverte.
  state.refuse = { status: 409, detail: { error_code: "foundational_limit_reached", limit: 10, scope: "project" } };
  await validate.click();
  await modal.getByRole("button", { name: "Valider comme fondatrice" }).click();
  await expect(modal.getByRole("alert")).toHaveText("Ce projet a déjà 10 décisions fondatrices, le maximum. Retirez-en une, puis réessayez.");
  state.refuse = null;
  await modal.getByRole("textbox").fill("Une branche par tâche.");
  await modal.getByRole("button", { name: "Valider comme fondatrice" }).click();
  await expect(modal).toBeHidden();
  await expect(scope(page, "Ce projet")).toContainText("2 sur 10");
  expect(writes.at(-1)).toEqual({ path: "/api/v1/decisions/d-pending/foundational/validate", body: { summary: "Une branche par tâche." } });
  await expect(page.locator('#foundational-panel [data-foundational-id="d-pending"]').first()).toBeFocused();

  await page.locator('#foundational-panel [data-foundational="withdraw"][data-foundational-id="d-studio"]').click();
  await modal.getByRole("button", { name: "Confirmer le retrait" }).click();
  await expect(scope(page, "Tout le studio")).toContainText("0 sur 10");
  expect(writes.at(-1)).toEqual({ path: "/api/v1/decisions/d-studio/foundational/withdraw", body: null });
  await expect(foundationalTab(page)).toBeFocused();
});

test("membre : proposer depuis l'historique, sans valider ni retirer", async ({ page }) => {
  const { writes } = await open(page, `#/projets/${P1}/decisions`, "member");
  await foundationalTab(page).click();
  await expect(page.locator('[data-foundational="validate"], [data-foundational="withdraw"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Choisir une décision dans l'historique" }).click();
  await expect(page.locator("#decisions-panel")).toBeVisible();
  // L'historique du projet ne mélange pas les décisions du studio.
  await expect(page.locator('#decisions-panel [data-id="d-studio"]')).toHaveCount(0);
  await page.locator('#decisions-panel [data-foundational="propose"][data-foundational-id="d-plain"]').click();
  await page.locator("#foundational-modal").getByRole("textbox").fill("Un résumé court.");
  await page.getByRole("button", { name: "Envoyer la proposition" }).click();
  await expect.poll(() => writes).toEqual([{ path: "/api/v1/decisions/d-plain/foundational/propose", body: { summary: "Un résumé court." } }]);
  await expect(page.locator('#decisions-panel [data-id="d-plain"]')).toContainText("Fondatrice proposée");
});

test("refuser ou remplacer : la perte du niveau est annoncée", async ({ page }) => {
  await open(page, "#/a-valider");
  await page.getByRole("tab", { name: "Historique des décisions" }).click();
  await page.locator('[data-decision-supersede="d-project"]').click();
  await expect(page.locator("#replace-decision-modal")).toContainText("elle perdra ce niveau");
  await page.keyboard.press("Escape");
  await page.locator('[data-decision-refuse="d-open"]').click();
  await expect(page.locator("#decision-refuse-modal")).toContainText("Sa proposition comme décision fondatrice sera annulée.");
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [390, 1280]) {
    test(`accessible et sans débordement : ${colorScheme}, ${width} px`, async ({ page }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height: 900 });
      await open(page, `#/projets/${P1}/decisions`);
      const shot = async (name: string, fullPage = true): Promise<void> => {
        const dir = process.env["FOUNDATIONAL_SHOTS"];
        if (dir) await page.screenshot({ path: `${dir}/${name}-${colorScheme}-${width}.png`, fullPage });
      };
      const check = async (): Promise<void> => {
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target).join(" ")}`)).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      };
      await foundationalTab(page).click();
      await expect(scope(page, "Ce projet")).toBeVisible();
      await check();
      await shot("fondatrices");
      await page.locator('#foundational-panel [data-foundational="validate"][data-foundational-id="d-pending"]').click();
      await check();
      await shot("modale", false);
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "Historique des décisions" }).click();
      await check();
      await shot("historique");
    });
  }
}
