/**
 * Cadre d'une tâche (API mockée) : lecture dans la fiche et dans un plan,
 * saisie au clavier, PATCH limité aux champs changés, refus local d'un texte
 * trop long, axe et absence de débordement en clair et sombre, 390 et 1280 px.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { globalOverflow, go, login, newCaptured, P1, T1 } from "./support/ui16-stub";

const BRIEF = {
  objective: "La caméra suit le joueur dès le lancement.\nSur tous les téléphones du studio.",
  acceptance_criteria: ["La caméra suit le joueur sur Android 12 à 16", "Aucun saut d'image au premier déplacement"],
  files: ["game/scenes/camera/camera_controller_with_a_very_long_name_for_small_screens_and_no_space.gd"],
  source_references: ["DEC-0078", "docs/camera.md"],
  out_of_scope: "Le mode photo.",
};
const TASK = {
  id: T1,
  project_id: P1,
  readable_id: "T-001",
  title: "Caméra Android bloquée",
  description: "La caméra reste figée au lancement sur Android.",
  status: "in_progress",
  claimed_by_machine_id: null,
  claimed_by_agent_id: null,
  created_at: "2026-09-10T10:00:00Z",
  updated_at: "2026-09-11T10:00:00Z",
  version: 3,
  ...BRIEF,
};
const ROADMAP = {
  id: "r-brief",
  project_id: P1,
  title: "Plan caméra",
  objective: "Une caméra fiable",
  status: "proposed",
  revision_no: 1,
  version: 1,
  progress: { done: 0, total: 1, skipped: 0, ratio: 0 },
  phases: [{
    id: "ph1", roadmap_id: "r-brief", key: "p1", position: 0, title: "Correctifs",
    progress: { done: 0, total: 1, skipped: 0, ratio: 0 },
    steps: [{
      id: "s1", roadmap_id: "r-brief", phase_id: "ph1", key: "s1", position: 0, title: "Android", state: "not_started",
      available: true, waiting_on: [], acceptance_criteria: ["Validé sur appareil"], depends_on: [], linked_tasks: [], criteria_checked: [],
      tasks: [{ hydration_key: "h1", title: "Suivre le joueur", description: null, ...BRIEF }],
    }],
  }],
};

async function open(page: Page, hash: string): Promise<Record<string, unknown>[]> {
  const patches: Record<string, unknown>[] = [];
  await login(page, "#/projets", newCaptured(), { role: "admin" });
  await page.route(new RegExp(`/api/v1/tasks/${T1}$`), async (route) => {
    if (route.request().method() === "PATCH") patches.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ json: { ...TASK, ...patches.at(-1), version: TASK.version + patches.length } });
  });
  await page.route(new RegExp(`/api/v1/projects/${P1}/roadmaps`), (route) => route.fulfill({ json: [{ ...ROADMAP, phases: undefined }] }));
  await page.route(/\/api\/v1\/roadmaps\/r-brief$/, (route) => route.fulfill({ json: ROADMAP }));
  await page.route(/\/api\/v1\/roadmaps\/r-brief\/revisions/, (route) => route.fulfill({ json: [] }));
  await go(page, hash);
  return patches;
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [390, 1280]) {
    test(`fiche et plan lisibles et accessibles, ${colorScheme}, ${width} px`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 900 });
      const check = async (name: string, scope: string): Promise<void> => {
        expect(await globalOverflow(page)).toBeLessThanOrEqual(0);
        expect((await new AxeBuilder({ page }).include(scope).analyze()).violations).toEqual([]);
        await page.screenshot({ path: info.outputPath(`${name}-${colorScheme}-${width}.png`), fullPage: true });
      };
      await open(page, `#/taches/${T1}`);
      const frame = page.getByRole("region", { name: "Cadre de la tâche" });
      await expect(frame.getByRole("listitem")).toHaveCount(5);
      await expect(page.locator(".task-detail-objective")).toContainText("dès le lancement");
      await check("fiche", "#view");
      await page.locator("#task-head-edit").click();
      await expect(page.getByLabel("Objectif (facultatif)")).toHaveValue(BRIEF.objective);
      await check("modifier", "#task-manage");
      await go(page, `#/projets/${P1}/plan/r-brief`);
      await expect(page.locator(".roadmap-planned .task-brief")).toContainText("Le mode photo.");
      await check("plan", ".roadmap-planned");
      await page.locator("[data-edit-roadmap]").click();
      const planned = page.getByText("Tâche prévue : Suivre le joueur");
      await planned.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#task-0-0-0-objective")).toHaveValue(BRIEF.objective);
      await page.locator("#task-0-0-0-out_of_scope").scrollIntoViewIfNeeded();
      await check("editeur", ".roadmap-editor");
    });
  }
}

test("seuls les champs changés partent, un texte trop long est refusé sur place", async ({ page }) => {
  const patches = await open(page, `#/taches/${T1}`);
  await page.locator("#task-head-edit").click();
  const criteria = page.getByLabel("Critères d'acceptation (facultatif)");
  await criteria.fill("x".repeat(501));
  await page.locator("#task-edit-submit").click();
  await expect(page.locator("#task-edit-error")).toContainText("500 caractères au maximum par ligne");
  await expect(criteria).toBeFocused();
  expect(patches).toHaveLength(0);

  await criteria.fill("Un\n\nDeux");
  await page.getByLabel("Hors périmètre (facultatif)").fill("");
  await page.locator("#task-edit-title").focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toEqual({
    title: TASK.title,
    description: TASK.description,
    status: TASK.status,
    acceptance_criteria: ["Un", "Deux"],
    out_of_scope: "",
  });
  await expect(page.getByRole("region", { name: "Cadre de la tâche" })).not.toContainText("Le mode photo.");
});
