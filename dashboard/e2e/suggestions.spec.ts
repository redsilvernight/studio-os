/**
 * P02-ecran — Suggestions d'amélioration, API stubbée avec état : les trois
 * portées, l'effet annoncé avant l'accord, le conflit, le changement de studio.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import type { components } from "../src/openapi-schema";
import { apiStub, expectClean, globalOverflow, newCaptured, P1, watchErrors } from "./support/ui16-stub";

type Improvement = components["schemas"]["Improvement"];

const ME = "00000000-0000-4000-8000-0000000000e2";
const A = "99999999-0000-4000-8000-00000000000a";
const B = "99999999-0000-4000-8000-00000000000b";
const content = (text: string) => ({ content_schema: "studio.library.rule/v1", text });

function suggestion(n: number, scope: "user" | "project" | "studio", extra: Partial<Improvement> = {}): Improvement {
  return {
    id: `77777777-0000-4000-8000-00000000000${n}`,
    version: 1,
    created_at: "2027-01-01T10:00:00Z",
    updated_at: "2027-01-01T10:00:00Z",
    scope,
    project_id: scope === "project" ? P1 : null,
    state: "proposed",
    action: "new_definition_version",
    cause: "error:Edit|file_not_read_first",
    title: `Lire avant de modifier (${scope})`,
    summary: "La même erreur est revenue dans 16 sessions.",
    risk: "low",
    evidence: { window_days: 30, occurrences: 37, sessions: 16, tasks: null, people: null, avoidable_usd: null },
    spent_usd: null,
    expected_gain_usd_30d: "4.99",
    repayment_days: null,
    measure_due: false,
    state_reason: null,
    deferred_until: null,
    state_changed_at: "2027-01-01T10:00:00Z",
    change: {
      action: "new_definition_version", kind: "rule", stable_key: "read-first", base_version: 1,
      title: "Lire d'abord", content: content("Toujours lire."), dependencies: [],
    },
    approvals: [],
    approvals_required: scope === "studio" ? 2 : 1,
    review: {
      warning_terms: [], affected_definitions: [], base_changed: false, refusal: null,
      comparisons: [{
        before: { title: "Lire d'abord", content: content("Lire parfois."), dependencies: [] },
        after: { title: "Lire d'abord", content: content("Toujours lire."), dependencies: [] },
      }],
      affected_members: scope === "user" ? 1 : 3,
      affected_machines: scope === "user" ? 1 : 4,
      missing_approvals: scope === "studio" ? 2 : 1,
      possible_approvers: scope === "studio" ? ["E2E", "Camille"] : [],
    },
    ...extra,
  };
}

interface Server {
  rows: Improvement[];
  calls: { method: string; path: string; body: Record<string, unknown> }[];
  /** Erreur renvoyée à la prochaine écriture. */
  conflict?: string;
  listStatus?: number;
  /** Retient la réponse des listes. */
  gate?: Promise<void>;
}

async function open(page: Page, server: Server): Promise<void> {
  await page.route("**/api/**", apiStub(newCaptured(), { role: "developer" }));
  await page.route("**/healthz", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route(/\/api\/v1\/studios(\?|$)/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([[A, "Studio Alpha"], [B, "Studio Bêta"]].map(([id, name]) => ({ id, name, slug: id, role: "owner", plan: "free", status: "active" }))),
    }),
  );
  await page.route(/\/api\/v1\/improvements/, async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const [id, action] = url.pathname.replace(/^.*\/improvements\/?/, "").split("/");
    const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
    server.calls.push({ method: request.method(), path: url.pathname, body });
    if (id === "totals") return json(200, { suggestions: 2, spent_usd: "8.45", unknown_costs: 1, unknown_gains: 0, expected_gain_usd_30d: "4.99", measured_gain_usd_30d: "0" });
    const other = request.headers()["x-studio-id"] === B;
    if (!id) {
      await server.gate;
      if (server.listStatus) return json(server.listStatus, { detail: { error_code: "internal_error" } });
      const state = url.searchParams.get("state");
      const items = other ? [] : server.rows.filter((row) => row.scope === url.searchParams.get("scope") && (!state || row.state === state));
      return json(200, { items, limit: 50, offset: 0, total: items.length });
    }
    const index = server.rows.findIndex((row) => row.id === id);
    const row = server.rows[index] as Improvement;
    if (request.method() === "GET") return json(200, row);
    if (server.conflict) {
      const error_code = server.conflict;
      delete server.conflict;
      return json(409, { detail: { error_code, server_version: 9 } });
    }
    if (action === "share") {
      const shared = suggestion(9, "studio", { title: String(body["title"]) });
      server.rows.push(shared);
      return json(201, shared);
    }
    const review = row.review as NonNullable<Improvement["review"]>;
    const next: Improvement = { ...row, version: row.version + 1 };
    if (action === "approve" && row.scope === "studio") {
      next.approvals = [{ user_id: ME, name: "E2E", approved_at: "2027-01-01T11:00:00Z" }];
      next.review = { ...review, missing_approvals: 1, possible_approvers: ["Camille"] };
    } else if (action === "approve") next.state = "approved";
    else if (action === "refuse") Object.assign(next, { state: "refused", state_reason: body["reason"] });
    else if (action === "defer") Object.assign(next, { state: "deferred", deferred_until: body["until"] });
    else if (action === "reopen") next.state = "proposed";
    else Object.assign(next, { title: body["title"], summary: body["summary"], ...(body["change"] ? { change: body["change"] } : {}) });
    server.rows[index] = next;
    return json(200, next);
  });
  await page.goto("/#/a-valider/suggestions");
  await expect(page.locator("#login-form")).toBeVisible({ timeout: 15_000 });
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.getByRole("heading", { name: "Suggestions d'amélioration", level: 1 })).toBeVisible({ timeout: 15_000 });
}

const all = (): Improvement[] => [suggestion(1, "user"), suggestion(2, "project"), suggestion(3, "studio")];
const card = (page: Page, scope: string) => page.locator(".sugg-card", { hasText: `(${scope})` });
const status = (page: Page) => page.locator("[data-sugg-status]");

test("les trois portées : effet exact lu, puis accord", async ({ page }) => {
  const watch = watchErrors(page);
  const server: Server = { rows: all(), calls: [] };
  await open(page, server);

  await expect(page.getByRole("tab", { name: /^Pour moi \(1\)\s*à décider$/ })).toHaveAttribute("aria-selected", "true");
  await card(page, "user").getByRole("button", { name: "Voir le détail" }).click();
  await expect(card(page, "user")).toContainText("37 fois dans 16 sessions");
  await expect(card(page, "user").locator(".sync-diff-del")).toHaveText("-Lire parfois.");
  await expect(card(page, "user").locator(".sync-diff-add")).toHaveText("+Toujours lire.");
  await expect(card(page, "user")).toContainText("Le coût de la recherche est inconnu : ce n'est pas zéro.");
  await card(page, "user").getByRole("button", { name: "Valider" }).click();
  await expect(page.getByRole("dialog")).toContainText("1 membre et 1 poste");
  await page.getByRole("dialog").getByRole("button", { name: "Valider" }).click();
  await expect(status(page)).toHaveText("Suggestion validée. Elle n'est pas encore appliquée.");
  await expect(status(page)).toBeFocused();
  await page.locator("#suggestions-panel-user").getByRole("radio", { name: "Toutes, avec l'historique" }).check();
  await expect(card(page, "user")).toContainText("Validée, pas encore appliquée");

  await page.getByRole("tab", { name: /Projet/ }).click();
  await card(page, "project").getByRole("button", { name: "Voir le détail" }).click();
  await card(page, "project").getByRole("button", { name: "Refuser" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Refuser" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("Écrivez un motif.");
  await page.getByLabel("Motif").fill("Déjà réglé autrement.");
  await page.getByRole("dialog").getByRole("button", { name: "Refuser" }).click();
  await expect(status(page)).toHaveText("Suggestion refusée.");

  await page.getByRole("tab", { name: /Studio/ }).click();
  await card(page, "studio").getByRole("button", { name: "Voir le détail" }).click();
  await expect(card(page, "studio")).toContainText("Il manque 2 accords parmi : E2E, Camille.");
  await card(page, "studio").getByRole("button", { name: "Valider" }).click();
  await expect(page.getByRole("dialog")).toContainText("3 membres et 4 postes");
  await expect(page.getByRole("dialog")).toContainText("Il faudra encore l'accord d'un autre responsable");
  await page.getByRole("dialog").getByRole("button", { name: "Valider" }).click();
  await expect(card(page, "studio")).toContainText("E2E a validé le");
  await expect(card(page, "studio")).toContainText("Il manque 1 accord parmi : Camille.");
  await expect(card(page, "studio").getByRole("button", { name: "Valider" })).toHaveCount(0);
  expectClean(watch);
});

test("modifier, reporter, remettre à décider, proposer au studio", async ({ page }) => {
  const server: Server = { rows: [suggestion(1, "user")], calls: [] };
  await open(page, server);
  await page.route(/\/api\/v1\/library(\?|$)/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  const mine = card(page, "user");
  await mine.getByRole("button", { name: "Voir le détail" }).click();

  await mine.getByRole("button", { name: "Modifier" }).click();
  await page.getByLabel("Contenu : Texte").fill("Lire.\nPuis modifier.");
  await page.getByRole("dialog").getByRole("button", { name: "Enregistrer" }).click();
  await expect(status(page)).toHaveText("Suggestion modifiée. Elle reste à valider.");
  const edit = server.calls.find((call) => call.method === "PATCH");
  expect(edit?.body).toMatchObject({ expected_version: 1, change: { base_version: 1, content: content("Lire.\nPuis modifier.") } });

  await mine.getByRole("button", { name: "Proposer au studio" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Proposer au studio" }).click();
  await expect(status(page)).toContainText("Proposée au studio.");
  const share = server.calls.find((call) => call.path.endsWith("/share"));
  expect(share?.body).toMatchObject({ scope: "studio", change: { action: "create_definition" } });
  expect(share?.body["change"]).not.toHaveProperty("base_version");
  await expect(page.getByRole("tab", { name: /^Studio \(1\)\s*à décider$/ })).toBeVisible();

  await mine.getByRole("button", { name: "Plus tard" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Reporter" }).click();
  await expect(status(page)).toHaveText("Suggestion reportée.");
  await page.locator("#suggestions-panel-user").getByRole("radio", { name: "Toutes, avec l'historique" }).check();
  await mine.getByRole("button", { name: "Voir le détail" }).click();
  await mine.getByRole("button", { name: "Remettre à décider" }).click();
  await expect(status(page)).toHaveText("Suggestion remise à décider.");
});

test("mot sensible : la case est exigée ; conflit : rien n'est forcé", async ({ page }) => {
  const row = suggestion(1, "user");
  const server: Server = { rows: [{ ...row, review: { ...row.review!, warning_terms: ["jamais"] } }], calls: [], conflict: "version_conflict" };
  await open(page, server);
  const mine = card(page, "user");
  await mine.getByRole("button", { name: "Voir le détail" }).click();
  await mine.getByRole("button", { name: "Valider" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Valider" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Cochez la case pour confirmer votre relecture.");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Valider" }).click();
  await expect(status(page)).toHaveText("Cette suggestion a changé pendant votre lecture. Rien n'a été enregistré : relisez-la.");
  await expect(dialog).toHaveCount(0);
  await expect(mine.getByRole("button", { name: "Valider" })).toBeEnabled();
  expect(server.calls.filter((call) => call.path.endsWith("/approve"))).toHaveLength(1);

  await mine.getByRole("button", { name: "Refuser" }).click();
  await page.keyboard.press("Escape");
  await expect(mine.getByRole("button", { name: "Refuser" })).toBeFocused();
});

test("partage : tout ce qui part est montré, et la description s'efface", async ({ page }) => {
  const row = suggestion(1, "user");
  const change = { ...row.change, description: "NOTE-PERSO", content: { ...content("Toujours lire."), extra: { note: "STRUCT-PERSO" } } } as Improvement["change"];
  const server: Server = { rows: [{ ...row, change }], calls: [] };
  await open(page, server);
  await page.route(/\/api\/v1\/library(\?|$)/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
  await card(page, "user").getByRole("button", { name: "Voir le détail" }).click();
  await card(page, "user").getByRole("button", { name: "Proposer au studio" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("STRUCT-PERSO");
  await expect(dialog).toContainText("error:Edit|file_not_read_first");
  await expect(dialog.getByLabel(/Description de la définition/)).toHaveValue("NOTE-PERSO");
  await dialog.getByLabel(/Description de la définition/).fill("");
  await dialog.getByRole("button", { name: "Proposer au studio" }).click();
  await expect(status(page)).toContainText("Proposée au studio.");
  expect(JSON.stringify(server.calls.find((call) => call.path.endsWith("/share"))?.body)).not.toContain("NOTE-PERSO");
});

test("le compteur suit une décision prise dans l'historique", async ({ page }) => {
  await open(page, { rows: [suggestion(1, "user")], calls: [] });
  await page.locator("#suggestions-panel-user").getByRole("radio", { name: "Toutes, avec l'historique" }).check();
  await card(page, "user").getByRole("button", { name: "Voir le détail" }).click();
  await card(page, "user").getByRole("button", { name: "Valider" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Valider" }).click();
  await expect(page.getByRole("tab", { name: /^Pour moi \(0\)\s*à décider$/ })).toBeVisible();
});

test("modifier : un conflit garde la saisie ; base changée, seuls les textes se modifient", async ({ page }) => {
  const row = suggestion(1, "user");
  const server: Server = { rows: [row], calls: [], conflict: "version_conflict" };
  await open(page, server);
  const mine = card(page, "user");
  await mine.getByRole("button", { name: "Voir le détail" }).click();
  await mine.getByRole("button", { name: "Modifier" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Contenu : Texte").fill("LONG TRAVAIL");
  server.rows[0] = { ...row, review: { ...row.review!, base_changed: true } };
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Rien n'a été enregistré");
  await expect(dialog.getByLabel("Contenu : Texte")).toHaveValue("LONG TRAVAIL");
  await expect(mine.getByRole("button", { name: "Valider" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(mine.getByRole("heading", { level: 3 })).toBeFocused();

  await mine.getByRole("button", { name: "Modifier" }).click();
  await expect(dialog.getByLabel("Contenu : Texte")).toHaveCount(0);
  await dialog.getByLabel("Constat").fill("Plus clair.");
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(status(page)).toContainText("Suggestion modifiée.");
  const edits = server.calls.filter((call) => call.method === "PATCH");
  expect(edits[1]?.body).not.toHaveProperty("change");
});

test("chargement, vide, erreur puis nouvel essai", async ({ page }) => {
  let release = (): void => undefined;
  const server: Server = { rows: [], calls: [], gate: new Promise((resolve) => (release = resolve)), listStatus: 500 };
  // La vue s'affiche une fois lue : le squelette de la coquille tient la place.
  const opened = open(page, server);
  await expect(page.locator("#view .ds-skeleton").first()).toBeVisible({ timeout: 15_000 });
  release();
  await opened;
  await expect(page.locator("#suggestions-panel-user")).toContainText("Suggestions illisibles");
  delete server.listStatus;
  await page.locator("#suggestions-panel-user").getByRole("button", { name: "Réessayer" }).click();
  await expect(page.locator("#suggestions-panel-user")).toContainText("Rien à décider");
});

test("changer de studio vide l'écran avant de charger l'autre, sans interrogation périodique", async ({ page }) => {
  const server: Server = { rows: all(), calls: [] };
  await open(page, server);
  await expect(card(page, "user")).toBeVisible();
  await page.clock.install();
  const before = server.calls.length;
  await page.clock.runFor("10:00");
  expect(server.calls.length).toBe(before);

  let release = (): void => undefined;
  server.gate = new Promise((resolve) => (release = resolve));
  await page.locator("#studio-button").click();
  await page.getByRole("menuitemradio", { name: /Studio Bêta/ }).click();
  await expect(page.locator(".sugg-card")).toHaveCount(0);
  release();
  await expect(page.locator("#suggestions-panel-user")).toContainText("Rien à décider");
});

for (const width of [1400, 400]) {
  test(`à ${width} px : ni défilement horizontal ni violation axe`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, { rows: all(), calls: [] });
    await card(page, "user").getByRole("button", { name: "Voir le détail" }).click();
    await expect(card(page, "user").locator(".sync-diff")).toBeVisible();
    expect(await globalOverflow(page)).toBe(0);
    const check = async () => (await new AxeBuilder({ page }).include("#view").analyze()).violations.map((v) => `${v.id}: ${v.nodes.length}`);
    expect(await check()).toEqual([]);
    await card(page, "user").getByRole("button", { name: "Modifier" }).click();
    expect(await check()).toEqual([]);
  });
}
