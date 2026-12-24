/**
 * UI-4 Projets & Workspace projet (browser, API stubbée déterministe) :
 * page Projets (cartes, filtre local clavier, ouverture), workspace
 * (header stable, 5 onglets quotidiens + sections Expertes, deep links,
 * back/forward), overview résumée,
 * activité lisible, claims soft-lock, décisions liées au projet.
 * Zéro violation CSP, zéro erreur page. Captures dans le dossier temp
 * (hors dépôt) pour la validation visuelle du rapport UI-4.
 */
import { expect, test, type Page, type Route } from "@playwright/test";
import { dropReadCache } from "./support/ui16-stub";

const CSP_RE = /content security policy|securitypolicyviolation/i;
const SHOTS = "C:/Users/redsi/AppData/Local/Temp/opencode/ui4";

const P1 = "11111111-2222-4333-8444-555555555555";
const P2 = "22222222-3333-4444-9555-666666666666";
const NOW = new Date("2026-09-12T10:00:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const T0 = NOW.getTime();

const PROJECTS = [
  {
    id: P1,
    slug: "phare",
    name: "Jeu Phare",
    description: "Le jeu principal du studio",
    archived: false,
    created_at: "2026-09-01T10:00:00Z",
    updated_at: "2026-09-10T10:00:00Z",
    version: 7,
  },
  {
    id: P2,
    slug: "digue",
    name: "Digue",
    description: null,
    archived: true,
    created_at: "2026-08-01T10:00:00Z",
    updated_at: "2026-08-02T10:00:00Z",
    version: 1,
  },
];

const TASKS = [
  {
    id: "t-blocked",
    project_id: P1,
    readable_id: "T-001",
    title: "Caméra Android bloquée",
    description: null,
    status: "blocked",
    claimed_by_machine_id: null,
    created_at: "2026-09-10T10:00:00Z",
    updated_at: "2026-09-11T10:00:00Z",
    version: 2,
  },
  {
    id: "t-progress",
    project_id: P1,
    readable_id: "T-002",
    title: "Optimiser les éclairages",
    description: null,
    status: "in_progress",
    claimed_by_machine_id: null,
    created_at: "2026-09-10T10:00:00Z",
    updated_at: "2026-09-11T10:00:00Z",
    version: 1,
  },
];

const CLAIMS = [
  {
    id: "c-soon",
    project_id: P1,
    task_id: null,
    resource_path: "godot/scenes/niveau.tscn",
    resource_type: "file",
    claimed_by_machine_id: "m1",
    ttl_seconds: 3600,
    status: "active",
    created_at: "2026-09-10T10:00:00Z",
    expires_at: iso(T0 + 2 * 3600 * 1000),
  },
  {
    id: "c-far",
    project_id: P1,
    task_id: null,
    resource_path: "godot/assets",
    resource_type: "folder",
    claimed_by_machine_id: "m1",
    ttl_seconds: 3600,
    status: "active",
    created_at: "2026-09-10T10:00:00Z",
    expires_at: iso(T0 + 30 * 24 * 3600 * 1000),
  },
];

function stubEvent(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    event_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    project_id: P1,
    task_id: null,
    machine_id: null,
    actor_type: "user",
    actor_id: "99999999-0000-1111-2222-333333333333",
    client_timestamp: "2026-09-12T09:00:00Z",
    server_timestamp: "2026-09-12T09:00:01Z",
    payload: {},
    schema_version: 1,
    ...overrides,
  };
}

const TIMELINE = {
  project_id: P1,
  days: [
    {
      date: "2026-09-12",
      events: [
        stubEvent({ event_id: "task-created", event_type: "task.created", payload: { title: "Caméra Android bloquée" }, task_id: "t-blocked" }),
        stubEvent({ event_id: "resource-conflict", event_type: "resource.conflict", payload: { resource_path: "godot/scenes/niveau.tscn" } }),
        stubEvent({ event_id: "future-event", event_type: "future.unknown_thing", payload: { anything: "kept-hidden" } }),
      ],
    },
    { date: "2026-09-11", events: [stubEvent({ event_type: "build.failed", server_timestamp: "2026-09-11T16:00:01Z" })] },
  ],
};

const DECISIONS = [
  {
    id: "d1",
    readable_id: "DEC-0049",
    project_id: P1,
    task_id: null,
    title: "Choisir le moteur de rendu",
    body: "Godot 4.",
    status: "proposed",
    proposed_by_type: "user",
    proposed_by_id: "99999999-0000-1111-2222-333333333333",
    created_at: "2026-09-10T10:00:00Z",
  },
];

function apiStub(role = "user") {
  return async (route: Route) => {
    const url = route.request().url();
    const json = (status: number, body: unknown): Promise<void> =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.endsWith("/api/v1/auth/token")) {
      await json(200, { access_token: "e2e-token", token_type: "bearer" });
      return;
    }
    if (url.endsWith("/api/v1/studios")) {
      await json(200, [{ id: "00000000-0000-0000-0000-000000000001", name: "Studio OS", slug: "studio-os", plan: "free", status: "active", role: "member" }]);
      return;
    }
    // Le bouton de création et les actions de décision dépendent du rôle.
    if (url.endsWith("/api/v1/auth/me")) {
      await json(200, {
        user_id: "99999999-0000-1111-2222-333333333333",
        display_name: "E2E",
        email: "e2e@example.test",
        role,
        machine_id: null,
        machine_name: null,
        active: true,
      });
      return;
    }
    if (url.includes("/state")) {
      await json(200, { project_id: P1, active_tasks: TASKS, active_claims: CLAIMS, generated_at: iso(T0) });
      return;
    }
    if (/\/api\/v1\/projects\/[^/]+$/.test(url)) {
      await json(200, PROJECTS[0]);
      return;
    }
    if (url.endsWith("/api/v1/projects")) {
      await json(200, PROJECTS);
      return;
    }
    if (url.includes("/api/v1/timeline/dates")) {
      await json(200, TIMELINE.days.map((day) => day.date));
      return;
    }
    if (url.includes("/api/v1/timeline")) {
      const selected = new URL(url).searchParams.get("since")?.slice(0, 10);
      await json(200, { ...TIMELINE, days: selected ? TIMELINE.days.filter((day) => day.date === selected) : TIMELINE.days });
      return;
    }
    if (url.includes("/api/v1/claims")) {
      await json(200, CLAIMS);
      return;
    }
    if (url.includes("/api/v1/tasks")) {
      await json(200, TASKS);
      return;
    }
    if (url.includes("/api/v1/decisions")) {
      await json(200, DECISIONS);
      return;
    }
    if (url.includes("/api/v1/review-queue")) {
      await json(200, { items: [] });
      return;
    }
    await json(200, []);
  };
}

async function login(page: Page, startHash: string, role = "user"): Promise<void> {
  await page.route("**/api/**", apiStub(role));
  await page.goto(`/${startHash}`);
  await expect(page.locator("#login-form")).toBeVisible();
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.locator(".app-sidebar")).toBeVisible();
}

function watchErrors(page: Page): { csp: string[]; fatal: Error[] } {
  const csp: string[] = [];
  const fatal: Error[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && CSP_RE.test(msg.text())) csp.push(msg.text());
  });
  page.on("pageerror", (error) => fatal.push(error));
  return { csp, fatal };
}

test.describe("UI-4 projets et workspace", () => {
  test("page Projets : cartes, filtre local au clavier, ouverture", async ({ page }) => {
    const { csp, fatal } = watchErrors(page);
    await login(page, "#/projets");
    const view = page.locator("#view");
    await expect(view.locator("h1")).toContainText("Projets");
    // Fiche 21 : l'état « Actifs » est sélectionné par défaut ; « Tous »
    // montre aussi les projets archivés sans quitter la page.
    await view.locator('input[name="projects-state"][value="all"]').check();
    await expect(view).toContainText("Jeu Phare");
    await expect(view).toContainText("Digue");
    await expect(view.locator(".projects-grid .project-card")).toHaveCount(2);

    // Filtre client au clavier : ne quitte jamais la page, annonce le compte.
    await view.locator("#projects-filter").click();
    await page.keyboard.type("phare");
    await expect(view.locator(".projects-grid .project-card")).toHaveCount(1);
    await expect(view).toContainText("1 sur 2 projets");
    await page.keyboard.press("Escape");
    await view.locator("#projects-filter").fill("");
    await expect(view.locator(".projects-grid .project-card")).toHaveCount(2);

    // Filtre d'état segmenté.
    await view.locator('input[name="projects-state"][value="archived"]').check();
    await expect(view.locator(".projects-grid .project-card")).toHaveCount(1);
    await expect(view).toContainText("Digue");
    await view.locator('input[name="projects-state"][value="all"]').check();

    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(view.locator("h1")).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/projets-desktop.png` });

    // Ouverture : deep link + contexte conservé.
    await view.locator('.project-card-title a[href$="t-blocked"], .project-card-title a').first().click();
    await expect(page).toHaveURL(new RegExp(`#/projets/${P1}$`));
    await expect(view.locator("h1")).toContainText("Jeu Phare");

    expect(csp).toEqual([]);
    expect(fatal).toEqual([]);
  });

  test("changer d'onglet garde l'en-tête : seul le panneau montre le squelette", async ({ page }) => {
    await login(page, `#/projets/${P1}`);
    const view = page.locator("#view");
    await expect(view).toContainText("Caméra Android bloquée");
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/state", async (route) => {
      await gate;
      await route.fallback();
    });
    // Sans cela, un clic dans les 2 s est servi par le cache : rien à retenir.
    await dropReadCache(page);
    await view.locator('[data-ws-tab="tasks"]').click();
    await expect(view).toHaveAttribute("aria-busy", "true");
    await expect(view.locator("#workspace-panel .ds-skeleton")).toBeVisible();
    await expect(view.locator("h1")).toContainText("Jeu Phare");
    await expect(view.locator('[role="tab"]')).toHaveCount(5);
    await expect(view.locator('[aria-selected="true"]')).toHaveAttribute("data-ws-tab", "tasks");
    await expect(page.locator("#breadcrumb-slot")).toBeHidden();
    release();
    await expect(view).not.toHaveAttribute("aria-busy", "true");
    await expect(view.locator("#workspace-panel")).toContainText("Caméra Android bloquée");
  });

  test("workspace : header stable, 5 onglets, deep links, back/forward", async ({ page }) => {
    const { csp, fatal } = watchErrors(page);
    await login(page, `#/projets/${P1}`);
    const view = page.locator("#view");
    await expect(view.locator("h1")).toContainText("Jeu Phare");

    // Fiche 22 : cinq onglets quotidiens ; les sections expertes restent
    // joignables par leurs deep links dans le menu « ··· ».
    const tabs = view.locator('[role="tab"]');
    await expect(tabs).toHaveCount(5);
    await expect(tabs).toHaveText(["Résumé", "Plan", "Tâches", "Activité", "Équipe"]);
    await expect(view.locator('[data-ws-tab="overview"]')).toHaveAttribute("aria-selected", "true");

    // Overview résumée : pas de tableau complet.
    await expect(view).toContainText("Tâches en cours");
    await expect(view).toContainText("À débloquer");
    await expect(view).toContainText("Caméra Android bloquée");
    await expect(view.locator(".workspace-overview table")).toHaveCount(0);

    // Flèches clavier entre les cinq onglets visibles.
    await view.locator('[data-ws-tab="overview"]').focus();
    await page.keyboard.press("ArrowRight");
    await expect(view.locator('[data-ws-tab="roadmap"]')).toBeFocused();

    // Deep links directs (onglet visible ou Expert).
    await page.goto(`/#/projets/${P1}/taches`);
    await expect(view.locator('[data-ws-tab="tasks"]')).toHaveAttribute("aria-selected", "true");
    await expect(view.locator("h1")).toContainText("Jeu Phare");
    await page.goto(`/#/projets/${P1}/reservations`);
    await expect(view.locator('[data-ws-tab="claims"]')).toHaveAttribute("aria-current", "page");

    // Back/forward navigateur.
    await page.goBack();
    await expect(view.locator('[data-ws-tab="tasks"]')).toHaveAttribute("aria-selected", "true");
    await page.goForward();
    await expect(view.locator('[data-ws-tab="claims"]')).toHaveAttribute("aria-current", "page");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/#/projets/${P1}`);
    await expect(view.locator("h1")).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/workspace-overview-desktop.png` });

    expect(csp).toEqual([]);
    expect(fatal).toEqual([]);
  });

  test("activité : timeline lisible, type futur toléré, sans dump JSON", async ({ page }) => {
    const { csp, fatal } = watchErrors(page);
    await login(page, `#/projets/${P1}/activite`);
    const view = page.locator("#view");
    await expect(view).toContainText("Chevauchement de fichier occupé");
    await expect(view).toContainText("godot/scenes/niveau.tscn");
    await expect(view).toContainText("Événement");
    await expect(view.locator('.tl-task[href="#/taches/t-blocked"]')).toBeVisible();
    await expect(view).not.toContainText("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    await expect(view).not.toContainText("anything");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: `${SHOTS}/workspace-activity-desktop.png` });
    expect(csp).toEqual([]);
    expect(fatal).toEqual([]);
  });

  test("claims : explication non bloquante, Create/Renew/Release préservés", async ({ page }) => {
    const { csp, fatal } = watchErrors(page);
    await login(page, `#/projets/${P1}/reservations`);
    const view = page.locator("#view");
    await expect(view).toContainText("sans jamais bloquer Git");
    // Les réservations actives sont listées par défaut : « Toutes » inclut les expirées.
    await view.locator("[data-filter]").selectOption("all");
    await expect(view).toContainText("godot/scenes/niveau.tscn");
    await expect(view.locator("[data-renew]")).toHaveCount(2);
    await expect(view.locator("[data-release]")).toHaveCount(2);
    await expect(view.locator("[data-create]")).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: `${SHOTS}/workspace-claims-desktop.png` });
    expect(csp).toEqual([]);
    expect(fatal).toEqual([]);
  });

  test("décisions : liées au projet, note d'honnêteté, sans transition inventée", async ({ page }) => {
    const { csp, fatal } = watchErrors(page);
    await login(page, `#/projets/${P1}/decisions`);
    const view = page.locator("#view");
    await expect(view.locator('[data-ws-tab="decisions"]')).toHaveAttribute("aria-current", "page");
    await expect(view).toContainText("Choisir le moteur de rendu");
    await expect(view).toContainText("DEC-0049");
    await expect(view).toContainText("décisions globales");
    // DEC-0098 : seules les transitions que le service autorise depuis
    // `proposed` (accepter, remplacer) sont proposées ; pour un non-admin
    // elles restent visibles mais désactivées, avec la raison affichée.
    const accept = view.locator("[data-decision-accept]");
    const refuse = view.locator("[data-decision-refuse]");
    await expect(accept).toHaveCount(1);
    await expect(refuse).toHaveCount(1);
    await expect(accept).toHaveText("Accepter");
    await expect(refuse).toHaveText("Refuser");
    await expect(accept).toBeDisabled();
    await expect(refuse).toBeDisabled();
    await expect(view).toContainText("Réservé aux propriétaires et administrateurs du studio.");
    await expect(view.locator(".decision-actions button")).toHaveCount(2);
    await expect(view).not.toContainText("Supersede");
    expect(csp).toEqual([]);
    expect(fatal).toEqual([]);
  });

  test("création projet : modale accessible, focus, Escape, retour focus", async ({ page }) => {
    const { csp, fatal } = watchErrors(page);
    await login(page, "#/projets", "developer");
    const view = page.locator("#view");
    await view.locator("#project-new").click();
    const dialog = view.locator("#project-create-dialog");
    await expect(dialog).toBeVisible();
    // Fiche 21 : l'assistant commence par le nom, pas par l'adresse courte.
    await expect(view.locator("#project-name")).toBeFocused();
    await expect(view.locator("[data-wizard-caption]")).toHaveText("Étape 1 sur 3 · Nom");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(view.locator("#project-new")).toBeFocused();
    expect(csp).toEqual([]);
    expect(fatal).toEqual([]);
  });
});

test.describe("UI-4 viewports 1280 et tablette 768", () => {
  for (const [name, size] of [["1280", { width: 1280, height: 800 }], ["tablette", { width: 768, height: 900 }]] as const) {
    test(`aucun débordement horizontal à ${name}`, async ({ page }) => {
      const { csp, fatal } = watchErrors(page);
      await login(page, "#/projets");
      await page.setViewportSize(size);
      const view = page.locator("#view");
      await expect(view.locator(".project-card").first()).toBeVisible();
      for (const hash of ["#/projets", `#/projets/${P1}`, `#/projets/${P1}/activite`, `#/projets/${P1}/reservations`]) {
        await page.goto(`/${hash}`);
        await expect(view).not.toBeEmpty();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow).toBeLessThanOrEqual(1);
      }
      if (name === "1280") {
        await page.goto(`/#/projets/${P1}/taches`);
        // P04-work : Maintenant en liste par défaut, le Tableau reste disponible dans Toutes.
        await expect(view.locator(".tasks-list").first()).toBeVisible();
        await view.locator('[data-scope="all"]').first().click();
        await view.locator('[data-view="board"]').click();
        await expect(view.locator(".kanban").first()).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/workspace-tasks-1280.png` });
      }
      expect(csp).toEqual([]);
      expect(fatal).toEqual([]);
    });
  }
});

test.describe("UI-4 mobile 375", () => {
  test.use({ viewport: { width: 375, height: 800 } });

  test("projets + workspace utilisables sans débordement", async ({ page }) => {
    const { csp, fatal } = watchErrors(page);
    await login(page, "#/projets");
    const view = page.locator("#view");
    await expect(view.locator(".project-card").first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/projets-mobile.png` });

    await page.goto(`/#/projets/${P1}`);
    await expect(view.locator("h1")).toContainText("Jeu Phare");
    await expect(view.locator('[role="tab"]')).toHaveCount(5);
    await page.screenshot({ path: `${SHOTS}/workspace-overview-mobile.png` });

    await page.goto(`/#/projets/${P1}/activite`);
    await expect(view).toContainText("Chevauchement de fichier occupé");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    expect(csp).toEqual([]);
    expect(fatal).toEqual([]);
  });
});
