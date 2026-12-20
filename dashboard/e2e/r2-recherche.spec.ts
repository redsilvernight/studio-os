/** R2-recherche : les 6 parcours de R0 se font au clavier depuis Ctrl K. */
import { expect, test, type Page, type Route } from "@playwright/test";

const PROJECT = { id: "11111111-1111-1111-1111-111111111111", slug: "jeu", name: "Jeu des étoiles", description: null, archived: false, version: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const TASK = { id: "22222222-2222-2222-2222-222222222222", project_id: PROJECT.id, title: "Dessiner le héros", description: null, status: "ready", priority: 0, version: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };

async function apiStub(route: Route): Promise<void> {
  const path = new URL(route.request().url()).pathname;
  const json = (status: number, body: unknown): Promise<void> =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  if (path.endsWith("/api/v1/auth/token")) return json(200, { access_token: "e2e-token", token_type: "bearer" });
  // Création de projet : compte developer dans le studio interne ou gestionnaire du studio
  // (authz.can_provision) ; le parcours R2 s'exécute avec un rôle autorisé.
  if (path.endsWith("/api/v1/studios")) return json(200, [{ id: "00000000-0000-0000-0000-000000000001", name: "Studio OS", slug: "studio-os", plan: "free", status: "active", role: "member" }]);
  if (path.endsWith("/api/v1/auth/me")) return json(200, { user_id: "00000000-0000-4000-8000-0000000000e2", display_name: "E2E", email: "e2e@example.test", role: "developer" });
  if (path.endsWith("/api/v1/review-queue")) return json(200, { items: [] });
  if (path.endsWith("/api/v1/transfers/consumption")) return json(200, { used_bytes: 0, remaining_bytes: 0, quota_bytes: 0 });
  if (path.endsWith("/api/v1/projects")) return json(200, [PROJECT]);
  if (path.endsWith(`/api/v1/projects/${PROJECT.id}`)) return json(200, PROJECT);
  if (path.endsWith("/api/v1/tasks")) return json(200, [TASK]);
  if (path.endsWith(`/api/v1/tasks/${TASK.id}`)) return json(200, TASK);
  if (path.endsWith("/api/v1/machines")) return json(404, { detail: "not found" });
  return json(200, []);
}

/** Ctrl K, tape, Entrée : aucun clic. */
async function command(page: Page, query: string, label: string): Promise<void> {
  await page.keyboard.press("Control+k");
  await expect(page.locator("#app-palette-input")).toBeFocused();
  await page.keyboard.type(query);
  await expect(page.locator("#app-palette-list .active .app-palette-label")).toHaveText(label);
  await page.keyboard.press("Enter");
}

test("les 6 parcours de R0 se font au clavier depuis Ctrl K", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.route("**/api/**", apiStub);
  await page.goto("/#/");

  // 1. Se connecter : Ctrl K mène au formulaire, le reste se fait au clavier.
  await expect(page.locator("#login-email")).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.locator("#login-email")).toBeFocused();
  await page.keyboard.type("e2e@example.test");
  await page.keyboard.press("Tab");
  await expect(page.locator("#login-password")).toBeFocused();
  await page.keyboard.type("e2e-secret");
  await page.keyboard.press("Enter");
  await expect(page.locator(".app-sidebar")).toBeVisible();

  // 2. Créer un projet : le formulaire est ouvert.
  await command(page, "creer un projet", "Créer un projet");
  await expect(page.locator("#project-create-dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  // 3. Créer une tâche, depuis une autre page puis depuis la même.
  await command(page, "creer une tache", "Créer une tâche");
  await expect(page.locator("#task-create-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await command(page, "creer une tache", "Créer une tâche");
  await expect(page.locator("#task-create-dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  // 4. Confier une tâche à un agent : choisir la tâche, arriver sur le panneau.
  await command(page, "confier une", "Confier une tâche à un agent");
  await expect(page.locator("#app-palette-list .active .app-palette-label")).toHaveText("Confier à un agent : Dessiner le héros");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/taches/${TASK.id}$`));
  await expect(page.locator("#task-launch-panel")).toBeFocused();

  // 5. Valider un travail.
  await command(page, "valider un", "Valider un travail");
  await expect(page).toHaveURL(/#\/a-valider$/);
  await expect(page.locator("#view")).toBeFocused();

  // 6. Envoyer un fichier : la fenêtre d'envoi est ouverte.
  await command(page, "envoyer", "Envoyer un fichier");
  await expect(page.locator("#transfer-upload")).toBeVisible();
  await page.keyboard.press("Escape");

  // Sections, thème, puis trouver par nom.
  await command(page, "appareils", "Appareils");
  await expect(page).toHaveURL(/#\/reglages\/appareils$/);
  // La nouvelle vue a le focus : sans cette attente, le Ctrl K suivant devance le changement de page.
  await expect(page.locator("#view")).toBeFocused();
  await command(page, "sombre", "Thème : Sombre");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await command(page, "etoiles", "Jeu des étoiles");
  await expect(page).toHaveURL(new RegExp(`#/projets/${PROJECT.id}$`));
});
