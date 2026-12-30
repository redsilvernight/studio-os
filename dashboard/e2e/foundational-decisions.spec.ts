import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const P1 = "11111111-2222-4333-8444-555555555555";
const project = { id: P1, slug: "atelier", name: "Projet Atelier", description: "Objectif", archived: false, version: 1, created_at: "2026-10-01T10:00:00Z", updated_at: "2026-10-01T10:00:00Z" };
const ME = "22222222-3333-4444-8555-666666666666";
const R1 = "99999999-8888-4777-8666-555555555555";
// Jeton factice au format d'une session humaine : le sujet est le compte.
const SESSION = `e30.${Buffer.from(JSON.stringify({ sub: ME })).toString("base64url")}.e2e`;
const roadmap = { id: R1, project_id: P1, title: "Plan", goal: "", summary: "", status: "active", priority: "medium", target_date: null, version: 7, revision_no: 1, latest_revision_no: 2, approved_revision_no: 1, created_by_type: "human", created_at: "2026-10-01T10:00:00Z", updated_at: "2026-10-01T10:00:00Z", phases: [], proposals: [] };
const reviewItem = (kind: "ai_work_review" | "roadmap_proposal", id: string) => ({
  id, kind, project_id: P1, task_id: null, title: `Élément ${id}`, requested_at: "2026-10-20T09:00:00Z",
  ...(kind === "ai_work_review" ? { agent_id: ME } : { roadmap_id: R1, scope: "revision", status: "proposed", revision_no: 2, base_revision_no: 1, actor_type: "human" }),
});

type Row = Record<string, unknown> & { id: string; status: string; foundational_status?: string };
type Reply = { status: number; detail: unknown };
type State = { refuse: Reply | null; reloadFails: boolean; foundational: "ok" | "ignored" | "fails"; ordinary: (row: Row) => boolean; hold: Promise<void> | null; review: { id: string }[] };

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

async function open(page: Page, hash: string, role: "owner" | "member" = "owner", review: { id: string }[] = [], setup: (server: { decisions: Row[]; state: State }) => void = () => {}) {
  const decisions = rows();
  const writes: { path: string; body: unknown }[] = [];
  const state: State = { refuse: null, reloadFails: false, foundational: "ok", ordinary: () => true, hold: null, review };
  setup({ decisions, state });
  await page.route("**/healthz", (route) => route.fulfill({ contentType: "application/json", body: '{"status":"ok"}' }));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    if (path.endsWith("/auth/token")) return json({ access_token: SESSION, token_type: "bearer" });
    if (path === "/api/v1/studios") return json([{ id: "s1", name: "Studio", slug: "studio", plan: "free", status: "active", role }]);
    if (path.endsWith("/auth/me")) return json({ user_id: ME, display_name: "E2E", email: "e2e@example.test", role: role === "owner" ? "admin" : "developer", machine_id: "machine", machine_name: "Poste test", active: true });
    if (path.endsWith("/review-queue")) return json({ generated_at: "2026-10-20T10:00:00Z", items: state.review });
    if (path.endsWith("/decisions") && request.method() === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      writes.push({ path, body });
      if (state.hold !== null) await state.hold;
      if (state.refuse !== null) return json({ detail: state.refuse.detail }, state.refuse.status);
      const row = { ...rows()[3]!, ...body, id: `d-new-${writes.length}`, readable_id: "DEC-0006", status: "proposed" };
      decisions.push(row);
      return json(row, 201);
    }
    if (path.includes("/ai-work/") || path.endsWith("/review")) {
      writes.push({ path, body: null });
      state.review = [];
      return json(roadmap);
    }
    if (path.endsWith("/roadmaps")) return json([roadmap]);
    if (path.endsWith(`/roadmaps/${R1}`)) return json(roadmap);
    if (path.endsWith("/decisions")) {
      const query = new URL(request.url()).searchParams;
      const filtered = query.get("foundational") === "true";
      if (state.reloadFails || (filtered && state.foundational === "fails")) return json({ detail: "indisponible" }, 503);
      const scoped = query.get("project_id");
      if (!filtered || state.foundational === "ignored") return json(decisions.filter((row) => state.ordinary(row) && (scoped === null || row["project_id"] === scoped)));
      return json(decisions.filter((row) => row.foundational_status && (scoped === null || row["project_id"] === scoped || row["project_id"] === null)));
    }
    if (/\/decisions\/[^/]+\/(accept|refuse|supersede)$/.test(path)) {
      writes.push({ path, body: null });
      if (state.hold !== null) await state.hold;
      return json(decisions[0]);
    }
    const change = /\/decisions\/([^/]+)\/foundational\/(propose|validate|withdraw)$/.exec(path);
    if (change !== null) {
      const body = request.postData() ? (request.postDataJSON() as { summary: string }) : null;
      writes.push({ path, body });
      if (state.hold !== null) await state.hold;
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
  return { writes, state, decisions };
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

for (const [name, hash, projectScope] of [["projet", `#/projets/${P1}/decisions`, "Ce projet"], ["studio", "#/a-valider", "Projet Atelier"]] as const) {
  test(`${name} : fondatrices absentes de l'historique affichées, compteurs justes, rien de tronqué`, async ({ page }) => {
    await open(page, hash, "owner", [], ({ decisions, state }) => {
      // 9 validées de plus dans le studio (10 en tout), 8 dans le projet (9), et 30 propositions.
      const add = (id: string, from: number, over: Record<string, unknown>) =>
        decisions.push({ ...decisions[from]!, id, readable_id: id.toUpperCase(), title: `Titre ${id}`, created_at: "2020-01-01T09:00:00Z", ...over });
      for (let i = 0; i < 9; i += 1) add(`old-studio-${i}`, 0, {});
      for (let i = 0; i < 8; i += 1) add(`old-project-${i}`, 1, {});
      for (let i = 0; i < 30; i += 1) add(`old-pending-${i}`, 2, {});
      state.ordinary = (row) => !row.id.startsWith("old-") && row.id !== "d-studio";
    });
    await foundationalTab(page).click();
    await expect(scope(page, "Tout le studio")).toContainText("10 sur 10");
    await expect(scope(page, "Tout le studio")).toContainText("La limite est atteinte");
    await expect(scope(page, "Tout le studio").locator("li.foundational-item")).toHaveCount(10);
    await expect(scope(page, projectScope)).toContainText("9 sur 10");
    // 9 validées, d-pending, d-open et les 30 propositions anciennes.
    await expect(scope(page, projectScope).locator("li.foundational-item")).toHaveCount(41);
    await expect(page.locator("#foundational-panel")).not.toContainText("Décision ordinaire");
    await expect(page.locator('#decisions-panel [data-id^="old-"], #decisions-panel [data-id="d-studio"]')).toHaveCount(0);
    // Une fondatrice absente de l'historique reste actionnable.
    await page.locator('#foundational-panel [data-foundational="withdraw"][data-foundational-id="old-studio-3"]').click();
    await page.locator("#foundational-modal").getByRole("button", { name: "Confirmer le retrait" }).click();
    await expect(scope(page, "Tout le studio")).toContainText("9 sur 10");
  });
}

for (const [name, mode, message] of [
  ["serveur qui ignore le filtre", "ignored", "Ce serveur ne sait pas encore lister les décisions fondatrices."],
  ["lecture des fondatrices en échec", "fails", "HTTP 503"],
] as const) {
  test(`${name} : erreur dans l'onglet seul, aucune décision ordinaire présentée`, async ({ page }) => {
    const { state } = await open(page, `#/projets/${P1}/decisions`, "owner", [reviewItem("ai_work_review", "w1")], (server) => { server.state.foundational = mode; });
    const panel = page.locator("#foundational-panel");
    await expect(page.locator("#review-panel [data-review-approve]")).toBeVisible();
    await foundationalTab(page).click();
    await expect(panel).toContainText("Décisions fondatrices indisponibles");
    await expect(panel).toContainText(message);
    await expect(panel.locator("li, .ds-progress")).toHaveCount(0);
    await page.getByRole("tab", { name: "Historique des décisions" }).click();
    await expect(page.locator('#decisions-panel [data-id="d-plain"]')).toBeVisible();

    // Une action depuis l'historique réussit et recharge le reste, puis l'onglet revient avec le serveur.
    const withdraw = async (id: string): Promise<void> => {
      await page.locator(`#decisions-panel [data-foundational="withdraw"][data-foundational-id="${id}"]`).click();
      await page.locator("#foundational-modal").getByRole("button", { name: "Confirmer le retrait" }).click();
      await expect(page.locator(`#decisions-panel [data-foundational="withdraw"][data-foundational-id="${id}"]`)).toHaveCount(0);
    };
    await withdraw("d-pending");
    await expect(panel).toContainText(message);
    state.foundational = "ok";
    await withdraw("d-project");
    await expect(scope(page, "Tout le studio")).toContainText("1 sur 10");
    await expect(scope(page, "Ce projet")).toContainText("0 sur 10");
  });
}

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

test("deux modales à la suite : chaque champ garde son libellé", async ({ page }) => {
  await open(page, `#/projets/${P1}/decisions`);
  await page.getByRole("tab", { name: "Historique des décisions" }).click();
  const refuse = page.locator('#decisions-panel [data-decision-refuse="d-open"]');
  const found = page.locator('#decisions-panel [data-foundational="validate"][data-foundational-id="d-plain"]');
  const reason = page.locator("#decision-refuse-modal").getByRole("textbox", { name: "Motif du refus" });
  const summary = page.locator("#foundational-modal").getByRole("textbox", { name: "Résumé rappelé aux agents" });
  for (const [button, field] of [[refuse, reason], [found, summary], [refuse, reason]] as const) {
    await button.click();
    await expect(field).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await found.click();
  await expect(page.locator("#foundational-modal").getByRole("heading")).toHaveText("Rendre fondatrice");
});

for (const [name, selector, modalId, confirm] of [
  ["valider", '[data-foundational="validate"][data-foundational-id="d-pending"]', "foundational-modal", "Valider comme fondatrice"],
  ["refuser", '[data-decision-refuse="d-open"]', "decision-refuse-modal", "Confirmer le refus"],
  ["remplacer", '[data-decision-supersede="d-plain"]', "replace-decision-modal", "Confirmer le remplacement"],
  ["accepter", '[data-decision-accept="d-open"]', null, null],
  ["créer", "#create-decision-btn", "create-decision-modal", "Créer la décision"],
] as const) {
  test(`${name} : enregistré mais liste non rechargée, signalé à part`, async ({ page }) => {
    const { writes, state } = await open(page, `#/projets/${P1}/decisions`);
    await page.getByRole("tab", { name: "Historique des décisions" }).click();
    state.reloadFails = true;
    await page.locator(`#decisions-panel ${selector}`).click();
    if (modalId !== null) {
      const modal = page.locator(`#${modalId}`);
      if (name === "remplacer") await modal.locator("select").selectOption("d-project");
      if (name === "créer") {
        await modal.locator("[name=title]").fill("Titre");
        await modal.locator("[name=body]").fill("Contenu");
      }
      await modal.getByRole("button", { name: confirm }).click();
      await expect(modal).toBeHidden();
    }
    await expect(page.locator("#ds-toast-region")).toContainText("Action enregistrée, liste non actualisée : rechargez la page.");
    await expect(page.locator(".ds-toast--danger")).toHaveCount(0);
    expect(writes).toHaveLength(1);
  });
}

test("Échap pendant l'envoi : la fin du premier envoi ne ferme pas la modale suivante", async ({ page }) => {
  const { state } = await open(page, `#/projets/${P1}/decisions`);
  await foundationalTab(page).click();
  const start = (id: string) => page.locator(`#foundational-panel [data-foundational="withdraw"][data-foundational-id="${id}"]`).click();
  const modal = page.locator("#foundational-modal");
  for (const refused of [false, true]) {
    let release = (): void => {};
    state.hold = new Promise((resolve) => { release = resolve; });
    state.refuse = refused ? { status: 409, detail: { error_code: "invalid_foundational_transition" } } : null;
    await start(refused ? "d-studio" : "d-project");
    await modal.getByRole("button", { name: "Confirmer le retrait" }).click();
    // Réponse lente : le navigateur a eu le temps de retirer le focus du bouton désactivé.
    await page.waitForTimeout(150);
    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();
    await start("d-pending");
    await expect(modal).toContainText("Une tâche, une branche");
    release();
    await expect(page.locator("#ds-toast-region")).toContainText(refused ? "a changé entre-temps" : "Décision retirée des fondatrices.");
    if (!refused) await expect(scope(page, "Ce projet")).toContainText("0 sur 10");
    await expect(modal).toBeVisible();
    await expect(modal.getByRole("alert")).toBeHidden();
    await expect(modal.getByRole("heading")).toBeFocused();
    await page.keyboard.press("Escape");
    // La liste a pu être repeinte sous la modale : le focus ne se perd pas.
    await expect(page.locator(":focus")).toHaveCount(1);
    if (!refused) await expect(foundationalTab(page)).toBeFocused();
  }
});

for (const [name, selector, modalId, confirm] of [
  ["retirer", '[data-foundational="withdraw"][data-foundational-id="d-project"]', "foundational-modal", "Confirmer le retrait"],
  ["refuser", '[data-decision-refuse="d-open"]', "decision-refuse-modal", "Confirmer le refus"],
  ["remplacer", '[data-decision-supersede="d-plain"]', "replace-decision-modal", "Confirmer le remplacement"],
  ["créer", "#create-decision-btn", "create-decision-modal", "Créer la décision"],
] as const) {
  test(`${name} : pendant l'envoi, le clavier reste dans la modale et Échap la ferme`, async ({ page }) => {
    const { state } = await open(page, `#/projets/${P1}/decisions`);
    await page.getByRole("tab", { name: "Historique des décisions" }).click();
    state.hold = new Promise(() => {});
    await page.locator(`#decisions-panel ${selector}`).click();
    const modal = page.locator(`#${modalId}`);
    if (name === "remplacer") await modal.locator("select").selectOption("d-project");
    if (name === "créer") {
      await modal.locator("[name=title]").fill("Titre");
      await modal.locator("[name=body]").fill("Contenu");
    }
    await modal.getByRole("button", { name: confirm }).click();
    await page.waitForTimeout(150);
    for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      await expect(modal.locator(":focus")).toHaveCount(1);
    }
    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();
    await expect(page.locator(`#decisions-panel ${selector}`)).toBeFocused();
  });
}

for (const [name, item, selector, confirm] of [
  ["approuver un travail IA", reviewItem("ai_work_review", "w1"), "[data-review-approve]", null],
  ["demander une retouche", reviewItem("ai_work_review", "w1"), "[data-review-changes]", "Envoyer la retouche"],
  ["valider un plan", reviewItem("roadmap_proposal", "p1"), '[data-plan-review="approve"]', null],
  ["rejeter un plan", reviewItem("roadmap_proposal", "p1"), '[data-plan-review="reject"]', "Confirmer le rejet"],
] as const) {
  test(`${name} : la liste repeinte rend le focus à l'onglet`, async ({ page }) => {
    const { writes } = await open(page, "#/a-valider", "owner", [item]);
    await page.locator(`#review-panel ${selector}`).first().click();
    if (confirm !== null) {
      const field = page.locator("[data-confirm-reason]");
      if (await field.count()) await field.fill("Un motif.");
      await page.getByRole("button", { name: confirm }).click();
    }
    await expect(page.locator(`#review-panel ${selector}`)).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "À traiter" })).toBeFocused();
    expect(writes).toHaveLength(1);
  });
}

test("« Nouvelle décision » : envoi, erreur du serveur, puis deux créations de suite", async ({ page }) => {
  const { writes, state } = await open(page, "#/a-valider");
  const opener = page.getByRole("button", { name: "Nouvelle décision" });
  const modal = page.locator("#create-decision-modal");
  const keys: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/decisions")) keys.push(request.headers()["idempotency-key"]);
  });
  const send = async (title: string): Promise<void> => {
    await modal.locator("[name=title]").fill(title);
    await modal.locator("[name=body]").fill("Le contexte.");
    await modal.getByRole("button", { name: "Créer la décision" }).click();
  };
  await opener.click();
  state.refuse = { status: 422, detail: { error_code: "invalid_content" } };
  await send("Première");
  await expect(modal.getByRole("alert")).toContainText("n'est pas valide");
  await expect(modal.locator("[name=title]")).toHaveValue("Première");
  state.refuse = null;
  for (const title of ["Première", "Deuxième"]) {
    if (title === "Deuxième") {
      await opener.click();
      await expect(modal.locator("[name=title]")).toHaveValue("");
    }
    await send(title);
    await expect(modal).toBeHidden();
    await expect(opener).toBeFocused();
    expect(writes.at(-1)).toEqual({ path: "/api/v1/decisions", body: { project_id: null, task_id: null, title, body: "Le contexte.", proposed_by_type: "user", proposed_by_id: ME } });
    await expect(page.locator("#decisions-panel")).toContainText(title);
  }
  expect(writes).toHaveLength(3);
  expect(new Set(keys).size).toBe(3);
});

test("« Voir les décisions du studio » ouvre l'historique", async ({ page }) => {
  await open(page, `#/projets/${P1}/decisions`);
  await foundationalTab(page).click();
  await page.getByRole("link", { name: "Voir les décisions du studio" }).click();
  await expect(page.getByRole("tab", { name: "Historique des décisions" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('#decisions-panel [data-id="d-studio"]')).toBeVisible();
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
