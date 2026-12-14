/**
 * UI-16 — Clôture de la refonte UI/UX : cohérence finale et non-régression.
 *
 * Cette suite ne duplique pas UI-13/14/15 : elle vérifie ce que la phase de
 * polish a changé (copy humaine, erreurs lisibles, confirmations, liens,
 * réservations, titres uniques, scroll après navigation) et rejoue en stress
 * les invariants historiques (double-soumission, modale, tiroir, navigation).
 * API entièrement stubbée ; zéro pageerror, zéro violation CSP.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { globalOverflow, go, LIB_ID, login, newCaptured, P1, T1, UUID_RE, ISO_RE, expectClean, watchErrors } from "./support/ui16-stub";
import { answerConfirm } from "./confirm";

const ROUTES = [
  "#/",
  "#/projets",
  `#/projets/${P1}`,
  `#/projets/${P1}/taches`,
  `#/projets/${P1}/reservations`,
  `#/projets/${P1}/activite`,
  `#/projets/${P1}/decisions`,
  "#/taches",
  `#/taches/${T1}`,
  "#/equipe-ia",
  "#/equipe-ia/ag-claude",
  "#/connaissances/savoir-faire",
  "#/connaissances/savoir-faire/rules",
  `#/connaissances/savoir-faire/rules/${LIB_ID}`,
  "#/a-valider",
  "#/reglages/appareils",
  "#/reglages/equipe-acces",
  "#/reglages",
  "#/fichiers",
  "#/reglages/avance/inspecteur",
  "#/reglages/moteurs",
  "#/reglages/moteurs/rt1",
  "#/reglages/moteurs/affectations",
  "#/reglages/avance/projet",
  "#/reglages/avance/design-system",
];

/** Écouteurs actifs sur document/window, par type (ajouts − retraits). */
async function installListenerProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const live = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const key = (target: EventTarget, type: string): string | null =>
      target === document ? `document:${type}` : target === window ? `window:${type}` : null;
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      const k = key(this, type);
      if (k !== null && listener !== null) {
        if (!live.has(k)) live.set(k, new Set());
        live.get(k)!.add(listener);
      }
      return add.call(this, type, listener as EventListenerOrEventListenerObject, options);
    } as typeof EventTarget.prototype.addEventListener;
    EventTarget.prototype.removeEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
      const k = key(this, type);
      if (k !== null && listener !== null) live.get(k)?.delete(listener);
      return remove.call(this, type, listener as EventListenerOrEventListenerObject, options);
    } as typeof EventTarget.prototype.removeEventListener;
    (window as unknown as { __liveListeners: () => Record<string, number> }).__liveListeners = () =>
      Object.fromEntries([...live.entries()].map(([k, v]) => [k, v.size]));
  });
}

async function liveListeners(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => (window as unknown as { __liveListeners: () => Record<string, number> }).__liveListeners());
}

test.describe("UI-16 copy, routes et liens", () => {
  test("balayage des routes : un seul h1, aucune route morte, copy humaine, dates et identifiants lisibles", async ({ page }) => {
    test.setTimeout(180_000);
    const watch = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, "#/", newCaptured());
    const forbidden: Array<[string, RegExp]> = [
      ["endpoint HTTP", /\b(GET|POST|PATCH|PUT|DELETE) \/[a-z]/],
      ["jargon idempotence", /idempot/i],
      ["ancien titre", /Décisions & Review/],
      ["libellé Recharger", /Recharger(?! la page)/],
      ["code de phase", /\bUI-\d+\b/],
      ["jargon claim", /\bclaims?\b/i],
      ["valeur brute", /\bundefined\b|\[object |\bNaN\b|\bnull\b/],
      ["statut brut", /\b(created|in_progress|completed)\b/],
    ];
    for (const hash of ROUTES) {
      if (hash !== "#/") await go(page, hash);
      const view = page.locator("#view");
      await expect(view.locator("h1"), `${hash} : exactement un h1`).toHaveCount(1);
      const text = await view.innerText();
      expect(text, `${hash} : pas de page introuvable`).not.toContain("Cette page n'existe pas");
      for (const [label, re] of forbidden) {
        // L'Inspecteur est la surface technique : son pied de formulaire cite l'endpoint.
        if (label === "endpoint HTTP" && hash === "#/reglages/avance/inspecteur") continue;
        expect(text, `${hash} : ${label}`).not.toMatch(re);
      }
      expect(text, `${hash} : horodatage ISO en clair`).not.toMatch(ISO_RE);
      if (hash !== "#/reglages/avance/design-system") expect(text, `${hash} : UUID complet en clair`).not.toMatch(UUID_RE);
      expect(await page.locator("[style]").count(), `${hash} : style inline`).toBe(0);
    }
    expectClean(watch);
  });

  test("liens internes : aucun CTA ne mène à une route fictive", async ({ page }) => {
    test.setTimeout(240_000);
    const watch = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, "#/", newCaptured());
    const hrefs = new Set<string>();
    for (const hash of ROUTES) {
      if (hash !== "#/") await go(page, hash);
      const found = await page.locator('#view a[href^="#/"], .app-sidebar a[href^="#/"]').evaluateAll((els) => els.map((el) => el.getAttribute("href") ?? ""));
      for (const href of found) hrefs.add(href);
    }
    expect([...hrefs].filter((href) => /undefined|null|\[object/.test(href)), "liens construits avec une valeur vide").toEqual([]);
    expect(hrefs.size).toBeGreaterThan(20);
    let current = await page.evaluate(() => window.location.hash);
    for (const href of hrefs) {
      if (href === current) continue;
      await go(page, href);
      current = href;
      await expect(page.locator("#view"), `${href} : route fictive`).not.toContainText("Cette page n'existe pas");
    }
    expectClean(watch);
  });

  test("route inconnue : page explicite, retour à l'Accueil fonctionnel", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/", newCaptured());
    await go(page, "#/nimportequoi");
    await expect(page.locator("#view h1")).toContainText("Cette page n'existe pas");
    await page.locator("#view").getByRole("link", { name: /Retour à Aujourd'hui/ }).click();
    await expect(page.locator("#view h1")).toContainText("Aujourd'hui");
    expectClean(watch);
  });

  test("statuts cohérents : français partout, jamais la clé brute du contrat", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/", newCaptured());
    await go(page, "#/taches");
    // Les terminées ne figurent que dans la vue « Toutes », chargées à la demande.
    await page.locator('#view [data-scope="all"]').first().click();
    await expect(page.locator('#view [data-scope="all"]').first()).toHaveAttribute("aria-pressed", "true");
    await page.locator('#view [data-completed]').click();
    await expect(page.locator("#view .tasks-group-title").last()).toContainText("Terminées");
    const tasks = await page.locator("#view").innerText();
    for (const label of ["Bloquée", "En cours", "À faire", "Terminée"]) expect(tasks).toContain(label);
    await go(page, `#/taches/${T1}`);
    await expect(page.locator("#view")).toContainText("Bloquée");
    await go(page, "#/connaissances/savoir-faire/rules");
    const library = await page.locator("#view").innerText();
    expect(library).toContain("Actif");
    expect(library).toContain("Brouillon");
    expect(library).not.toMatch(/\b(draft|deprecated)\b/);
    expectClean(watch);
  });

  test("dates lisibles : format fr-FR, jamais un timestamp ISO comme information principale", async ({ page }) => {
    await login(page, "#/", newCaptured());
    await go(page, "#/fichiers");
    const text = await page.locator("#view").innerText();
    expect(text).toMatch(/\d{2}\/\d{2}\/\d{4}/);
    expect(text).not.toMatch(ISO_RE);
  });
});

test.describe("UI-16 erreurs, confirmations, formulaires", () => {
  test("erreur humaine : phrase d'abord, code technique ensuite (403 création de projet)", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/projets", newCaptured(), { role: "developer", createProjectStatus: 403, createProjectError: { detail: { error_code: "forbidden" } } });
    await page.locator("#project-new").click();
    await page.locator("#project-name").fill("Nouveau projet");
    await page.locator("[data-wizard-next]:visible").click();
    await page.locator("[data-wizard-next]:visible").click();
    await page.locator("#project-create-submit").click();
    const error = page.locator("#project-create-error");
    await expect(error).toBeVisible();
    const text = (await error.innerText()).trim();
    expect(text.startsWith("Vous n'avez pas les droits nécessaires")).toBe(true);
    expect(text).toContain("(HTTP 403 · forbidden)");
    expectClean(watch);
  });

  test("401 : la session terminée renvoie au login avec un message explicite, sans crash", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/reglages/appareils", newCaptured(), { tasksUnauthorized: true });
    await page.evaluate(() => {
      location.hash = "#/taches";
    });
    await expect(page.getByTestId("login-session-ended").first()).toContainText("Session terminée");
    await expect(page.locator("#login-form")).toBeVisible();
    expectClean(watch);
  });

  test("dégradation partielle : l'Accueil garde projets et tâches quand la file d'examen échoue", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/", newCaptured(), { reviewQueueFails: true });
    const view = page.locator("#view");
    await expect(view).toContainText("Jeu Phare");
    await expect(view).toContainText("Caméra Android bloquée");
    await expect(view).toContainText("Le serveur a rencontré une erreur");
    expectClean(watch);
  });

  test("confirmation destructive : le message dit ce qui arrive ; refuser n'envoie rien", async ({ page }) => {
    const watch = watchErrors(page);
    const captured = newCaptured();
    await login(page, "#/reglages/moteurs/affectations", captured);
    const del = page.locator("[data-delete-binding]").first();
    await expect(del).toBeVisible();
    await del.click();
    const message = await answerConfirm(page, false);
    expect(message).toContain("Supprimer cette affectation");
    expect(message).toContain("le moteur n'est pas supprimé");
    expect(captured.bindingDeletes).toEqual([]);
    await del.click();
    await answerConfirm(page, true);
    await expect.poll(() => captured.bindingDeletes.length).toBe(1);
    expectClean(watch);
  });

  test("réservations : vocabulaire propre, statut et type en français, libération confirmée", async ({ page }) => {
    const watch = watchErrors(page);
    const captured = newCaptured();
    await login(page, `#/projets/${P1}/reservations`, captured);
    const view = page.locator("#view");
    await expect(view).toContainText("sans jamais bloquer Git");
    await expect(view.locator("table tbody")).toContainText("Active");
    await expect(view.locator("table tbody")).toContainText("Fichier");
    await expect(view).not.toContainText("verrou souple");
    await view.locator("[data-release]").click();
    const message = await answerConfirm(page, false);
    expect(message).toContain("Libérer le fichier occupé « ");
    expect(message).toContain("détenu par la machine");
    expect(captured.claimReleases).toEqual([]);
    await view.locator("[data-release]").click();
    await answerConfirm(page, true);
    await expect.poll(() => captured.claimReleases.length).toBe(1);
    expectClean(watch);
  });

  test("FilePicker : l'input natif est conservé (un fichier, libellé, clavier, nom affiché)", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/fichiers", newCaptured());
    await page.locator("#transfer-upload-open, #view [data-transfer-upload-open]").first().click();
    const dialog = page.locator("[role=dialog]:visible");
    await expect(dialog).toBeVisible();
    // Un seul input ciblé : le choix natif de la modale (id stable).
    const input = dialog.locator("#transfer-file");
    await expect(input).toHaveCount(1);
    expect(await input.getAttribute("multiple")).toBeNull();
    // Libellé « Fichier » : le champ miroir qui affiche le nom choisi.
    await expect(dialog.locator('label[for="transfer-file-label"]')).toContainText("Fichier");
    await expect(dialog.locator("#transfer-file-label")).toHaveCount(1);
    await input.focus();
    await expect(input).toBeFocused();
    await input.setInputFiles({ name: "rapport-de-build.zip", mimeType: "application/zip", buffer: Buffer.from("contenu") });
    await expect(dialog.locator("[data-file-info]")).toContainText("rapport-de-build.zip");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expectClean(watch);
  });
});

test.describe("UI-16 navigation, focus et stress", () => {
  test("navigation : la nouvelle page démarre en haut, titre visible sous la barre", async ({ page }) => {
    const watch = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 600 });
    await login(page, "#/", newCaptured());
    for (const [from, to] of [
      ["#/taches", "#/a-valider"],
      ["#/connaissances/savoir-faire/rules", "#/projets"],
      ["#/", "#/taches"],
    ] as const) {
      if ((await page.evaluate(() => window.location.hash)) !== from) await go(page, from);
      await page.evaluate(() => window.scrollTo(0, 200));
      await page.locator(`.app-sidebar a[href="${to}"]`).click();
      await expect(page.locator("#view h1")).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      const top = await page.locator("#view h1").evaluate((el) => el.getBoundingClientRect().top);
      // P03-shell : pas de barre supérieure au-delà de 900 px (hauteur 0).
      const bar = await page.locator("header.app-topbar").evaluate((el) => el.getBoundingClientRect().height);
      expect(top, `${from} → ${to} : titre masqué par la barre`).toBeGreaterThanOrEqual(bar + 16);
      await expect(page.locator("#view")).toBeFocused();
    }
    expectClean(watch);
  });

  test("stress navigation ×10 : shell et vue uniques, requêtes stables, aucun écouteur en trop", async ({ page }) => {
    test.setTimeout(180_000);
    await installListenerProbe(page);
    const watch = watchErrors(page);
    const captured = newCaptured();
    await login(page, "#/", captured);
    const cycle = ["#/taches", "#/connaissances/savoir-faire/rules", "#/a-valider", "#/fichiers", "#/reglages/moteurs/affectations", "#/"];
    const perCycle: number[] = [];
    let baseline: Record<string, number> | null = null;
    for (let i = 0; i < 10; i += 1) {
      const before = captured.apiCalls.length;
      for (const hash of cycle) {
        if ((await page.evaluate(() => window.location.hash)) !== hash) await go(page, hash);
      }
      perCycle.push(captured.apiCalls.length - before);
      expect(await page.locator(".app-shell").count()).toBe(1);
      expect(await page.locator("#view").count()).toBe(1);
      expect(await page.locator("main").count()).toBe(1);
      expect(await page.locator("#ds-toast-region").count()).toBe(1);
      const live = await liveListeners(page);
      if (i === 0) baseline = live;
      else expect(live, `cycle ${i + 1} : écouteurs document/window`).toEqual(baseline);
    }
    // Chaque cycle refait les mêmes requêtes : pas de fetch qui dérive.
    expect(new Set(perCycle.slice(1)).size, `requêtes par cycle : ${perCycle.join(",")}`).toBe(1);
    expectClean(watch);
  });

  test("stress modale ×10 : piège de focus, Échap, retour focus, aucun écouteur en trop", async ({ page }) => {
    test.setTimeout(120_000);
    await installListenerProbe(page);
    const watch = watchErrors(page);
    await login(page, "#/projets", newCaptured(), { role: "developer" });
    const trigger = page.locator("#project-new");
    const dialog = page.locator("#project-create-dialog");
    let baseline: Record<string, number> | null = null;
    for (let i = 0; i < 10; i += 1) {
      await trigger.click();
      await expect(dialog).toBeVisible();
      for (let t = 0; t < 8; t += 1) {
        await page.keyboard.press("Tab");
        expect(await dialog.evaluate((el) => el.contains(document.activeElement)), `cycle ${i + 1} : focus hors modale`).toBe(true);
      }
      await page.keyboard.press("Shift+Tab");
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
      const live = await liveListeners(page);
      if (i === 0) baseline = live;
      else expect(live, `cycle ${i + 1} : écouteurs document/window`).toEqual(baseline);
    }
    // La palette « Aller à… » (P03-shell) est un dialogue du shell, fermé.
    expect(await page.locator("[role=dialog]:not(.app-palette)").count()).toBe(1);
    expectClean(watch);
  });

  test("stress tiroir ×10 : ouverture, fermeture, retour focus, aucun écouteur en trop", async ({ page }) => {
    test.setTimeout(120_000);
    await installListenerProbe(page);
    const watch = watchErrors(page);
    await login(page, "#/reglages/appareils", newCaptured());
    const trigger = page.locator("[data-machine-details]").first();
    const drawer = page.locator("#machine-drawer");
    let baseline: Record<string, number> | null = null;
    for (let i = 0; i < 10; i += 1) {
      await trigger.click();
      await expect(drawer).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      await expect(trigger).toBeFocused();
      const live = await liveListeners(page);
      if (i === 0) baseline = live;
      else expect(live, `cycle ${i + 1} : écouteurs document/window`).toEqual(baseline);
    }
    expectClean(watch);
  });

  test("double soumission ×20 : une seule création par tentative, bouton verrouillé", async ({ page }) => {
    test.setTimeout(240_000);
    const watch = watchErrors(page);
    const captured = newCaptured();
    await login(page, "#/taches", captured, { createTaskDelayMs: 150 });
    const dialog = page.locator("#task-create-dialog");
    for (let i = 1; i <= 20; i += 1) {
      await page.locator("#task-new").click();
      await expect(dialog).toBeVisible();
      await dialog.locator("#task-title").fill(`Tâche de stress ${i}`);
      await dialog.locator("#task-project").selectOption(P1);
      const submit = dialog.locator("#task-create-submit");
      await submit.click();
      await expect(submit).toBeDisabled();
      await page.evaluate(() => {
        const form = document.querySelector<HTMLFormElement>("#task-create-form");
        form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await expect(dialog).toBeHidden();
      expect(captured.taskPosts, `tentative ${i}`).toBe(i);
    }
    expectClean(watch);
  });

  test("clavier : skip-link, navigation, onglets, formulaire, action destructive", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/", newCaptured(), { role: "developer" });
    // Le jeton n'est gardé qu'en mémoire : pas de rechargement, on repart du haut de page.
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      window.scrollTo(0, 0);
    });
    await page.keyboard.press("Tab");
    await expect(page.locator(".ds-skip-link")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#view")).toBeFocused();
    // Onglets du workspace : flèches, sélection, panneau associé.
    await go(page, `#/projets/${P1}/taches`);
    const tabs = page.locator('#view [role="tab"]');
    await tabs.first().focus();
    await page.keyboard.press("ArrowRight");
    await expect(tabs.nth(1)).toBeFocused();
    // Formulaire : Entrée dans un champ vide déclenche la validation accessible, pas de crash.
    await go(page, "#/projets");
    await page.locator("#project-new").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#project-create-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    // Action destructive au clavier : la confirmation s'ouvre et bloque.
    await go(page, "#/reglages/moteurs/affectations");
    await page.locator("[data-delete-binding]").first().focus();
    await page.keyboard.press("Enter");
    await answerConfirm(page, false);
    expectClean(watch);
  });

  test("connexion et déconnexion : le cycle complet fonctionne", async ({ page }) => {
    const watch = watchErrors(page);
    await login(page, "#/", newCaptured());
    // La déconnexion vit dans « Mon compte », ouvert par le nom en pied de barre.
    await page.locator("#me-name").click();
    await page.locator("[data-my-account-logout]").click();
    await expect(page.locator("#login-form")).toBeVisible();
    await page.fill("#login-email", "e2e@example.test");
    await page.fill("#login-password", "e2e-secret");
    await page.locator("#login-form button[type=submit]").click();
    await expect(page.locator(".app-sidebar")).toBeVisible();
    // La reconnexion repart de l'accueil (fiche N1), pas de « Mon compte ».
    await expect(page.locator("#view h1")).toContainText("Aujourd'hui");
    expectClean(watch);
  });
});

test.describe("UI-16 responsive et accessibilité finales", () => {
  test("smoke 1440 → 375 : aucun overflow horizontal global sur les surfaces représentatives", async ({ page }) => {
    test.setTimeout(240_000);
    const watch = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, "#/", newCaptured());
    const surfaces = ["#/", "#/taches", "#/connaissances/savoir-faire/rules", "#/a-valider", "#/fichiers", "#/reglages/moteurs/affectations", `#/projets/${P1}/reservations`, "#/reglages/avance/inspecteur"];
    for (const hash of surfaces) {
      if ((await page.evaluate(() => window.location.hash)) !== hash) await go(page, hash);
      for (const width of [1440, 1280, 1024, 900, 768, 640, 480, 375]) {
        await page.setViewportSize({ width, height: 800 });
        expect(await globalOverflow(page), `${hash} @${width}`).toBeLessThanOrEqual(1);
      }
    }
    expectClean(watch);
  });

  test("axe : surfaces retouchées, 0 critique/sérieuse, sans exclusion", async ({ page }) => {
    test.setTimeout(180_000);
    const watch = watchErrors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page, "#/", newCaptured());
    const surfaces = ["#/", `#/projets/${P1}/reservations`, `#/projets/${P1}/decisions`, "#/a-valider", "#/connaissances/savoir-faire/rules", "#/reglages/moteurs/affectations", "#/reglages/moteurs", "#/reglages/avance/inspecteur"];
    for (const hash of surfaces) {
      if ((await page.evaluate(() => window.location.hash)) !== hash) await go(page, hash);
      const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      const blocking = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
      expect(blocking.map((v) => `${hash} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    }
    expectClean(watch);
  });

  test("mouvement réduit : aucune animation ni transition longue", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await login(page, "#/", newCaptured(), { role: "developer" });
    await go(page, "#/projets");
    await page.locator("#project-new").click();
    const dialog = page.locator("#project-create-dialog");
    await expect(dialog).toBeVisible();
    const longest = await page.evaluate(() => {
      let max = 0;
      for (const el of document.querySelectorAll<HTMLElement>("*")) {
        const cs = getComputedStyle(el);
        for (const value of [cs.animationDuration, cs.transitionDuration]) {
          for (const part of value.split(",")) {
            const seconds = part.trim().endsWith("ms") ? parseFloat(part) / 1000 : parseFloat(part);
            if (Number.isFinite(seconds)) max = Math.max(max, seconds);
          }
        }
      }
      return max;
    });
    expect(longest).toBeLessThan(0.05);
  });
});
