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

async function open(page: Page, hash: string, task = TASK): Promise<Record<string, unknown>[]> {
  const patches: Record<string, unknown>[] = [];
  await login(page, "#/projets", newCaptured(), { role: "admin" });
  await page.route(new RegExp(`/api/v1/tasks/${T1}$`), async (route) => {
    if (route.request().method() === "PATCH") patches.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ json: { ...task, ...patches.at(-1), version: task.version + patches.length } });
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

test("seuls les champs changés partent, un texte trop long est refusé sur place", async ({ page }, info) => {
  const patches = await open(page, `#/taches/${T1}`, { ...TASK, source_references: ["DEC-0078\net sa maquette"] });
  await page.locator("#task-head-edit").click();
  const criteria = page.getByLabel("Terminé quand (facultatif)");
  await criteria.fill(`Un\n${"x".repeat(501)}`);
  await page.locator("#task-edit-submit").click();
  const error = page.locator("#task-edit-acceptance_criteria-error");
  await expect(error).toHaveText("« Terminé quand » : la ligne 2 est trop longue, 500 caractères au maximum.");
  await expect(error).toBeInViewport({ ratio: 1 });
  await expect(criteria).toBeFocused();
  await expect(criteria).toHaveAttribute("aria-invalid", "true");
  await expect(criteria).toHaveAttribute("aria-describedby", /acceptance_criteria-error$/);
  expect((await new AxeBuilder({ page }).include("#task-manage").analyze()).violations).toEqual([]);
  await page.screenshot({ path: info.outputPath("refus-fiche.png") });
  expect(patches).toHaveLength(0);

  await criteria.fill("Un\n\nDeux");
  await page.getByLabel("À ne pas faire (facultatif)").fill("");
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
  await expect(page.locator("#task-head-edit")).toBeFocused();
});

test("l'éditeur de plan montre la tâche prévue et le champ refusés", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await open(page, `#/projets/${P1}/plan/r-brief`);
  await page.locator("[data-edit-roadmap]").click();
  await page.getByText("Tâche prévue : Suivre le joueur").click();
  const files = page.getByRole("group", { name: "Tâche prévue : Suivre le joueur" }).getByLabel("Fichiers concernés (facultatif)");
  await files.fill("C:/Users/moi/plan.md");
  await page.getByText("Tâche prévue : Suivre le joueur").click();
  await page.getByRole("button", { name: "Enregistrer le brouillon" }).click();
  const error = page.locator("#task-0-0-0-files-error");
  await expect(error).toHaveText("Tâche « Suivre le joueur », « Fichiers concernés » : Les chemins de fichiers locaux ne sont pas autorisés dans un plan.");
  await expect(error).toBeInViewport({ ratio: 1 });
  await expect(files).toBeFocused();
  await expect(files).toHaveAttribute("aria-invalid", "true");
  expect((await new AxeBuilder({ page }).include(".roadmap-editor").analyze()).violations).toEqual([]);
  await page.screenshot({ path: info.outputPath("refus-plan.png") });
});

test("un titre vide puis un refus du serveur s'affichent dans la fiche", async ({ page }) => {
  await open(page, `#/taches/${T1}`);
  await page.route(new RegExp(`/api/v1/tasks/${T1}$`), (route) =>
    route.request().method() === "PATCH" ? route.fulfill({ status: 500, json: { detail: "panne" } }) : route.fallback());
  await page.locator("#task-head-edit").click();
  const error = page.locator("#task-edit-error");
  await page.locator("#task-edit-title").fill("");
  await page.locator("#task-edit-submit").click();
  await expect(error).toBeVisible();
  await expect(error).not.toBeEmpty();
  const refusal = await error.textContent();
  await page.locator("#task-edit-title").fill("Caméra");
  await page.locator("#task-edit-submit").click();
  await expect(error).toBeVisible();
  await expect(error).not.toHaveText(refusal ?? "");
  await expect(error).not.toBeEmpty();
});
