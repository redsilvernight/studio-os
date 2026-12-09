/**
 * R8-acces — Accessibilité et mobile sur toutes les routes.
 *
 * - Zéro violation axe (WCAG 2.1 A/AA, toutes sévérités) en clair et en sombre.
 * - Aucun défilement horizontal de 360 à 1920 px.
 * - GATE fiche 15 : à 390 px, on approuve un élément « À valider » en deux
 *   touches depuis n'importe quel écran, sans ouvrir de menu.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { LIB_ID, login, newCaptured, P1, T1, globalOverflow } from "./support/ui16-stub";

export const ALL_ROUTES = [
  "#/",
  "#/projets",
  `#/projets/${P1}`,
  `#/projets/${P1}/plan`,
  `#/projets/${P1}/executions`,
  `#/projets/${P1}/taches`,
  `#/projets/${P1}/reservations`,
  `#/projets/${P1}/activite`,
  `#/projets/${P1}/historique`,
  `#/projets/${P1}/equipe`,
  `#/projets/${P1}/integration-ia`,
  "#/taches",
  `#/taches/${T1}`,
  "#/a-valider",
  "#/equipe-ia",
  "#/equipe-ia/ag-claude",
  "#/connaissances/savoir-faire",
  `#/connaissances/savoir-faire/rules/${LIB_ID}`,
  "#/connaissances/notes",
  "#/connaissances/carte",
  "#/fichiers",
  "#/reglages",
  "#/reglages/mesures",
  "#/reglages/equipe-acces",
  "#/reglages/mon-compte",
  "#/reglages/usage",
  "#/reglages/confidentialite",
  "#/reglages/appareils",
  "#/reglages/moteurs",
  "#/reglages/moteurs/affectations",
  "#/reglages/connexions-ia",
  "#/reglages/application",
  "#/reglages/dossiers",
  "#/reglages/avance/projet",
  "#/reglages/avance/inspecteur",
  "#/reglages/avance/design-system",
  "#/abonnement",
  "#/aide",
  "#/studios",
  "#/studios/invitations",
] as const;

const WIDTHS = [360, 390, 768, 1024, 1440, 1920] as const;

async function open(page: Page, hash: string): Promise<void> {
  await page.evaluate((target) => {
    window.location.hash = target;
  }, hash);
  await page.waitForTimeout(150);
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await expect(page.locator("#view h1, #view h2").first()).toBeVisible({ timeout: 10_000 });
  // Laisse finir les rendus asynchrones (blocs chargés après le titre).
  await page.waitForTimeout(250);
}

async function axeViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return results.violations.flatMap((v) => v.nodes.map((n) => `${v.id} (${v.impact}) ${n.target.join(" ")} — ${n.failureSummary?.split("\n")[1]?.trim() ?? ""}`));
}

test.describe.configure({ retries: 0 });
test.setTimeout(240_000);

for (const theme of ["light", "dark"] as const) {
  test(`R8 axe — toutes les routes, thème ${theme}`, async ({ page }) => {
    await page.addInitScript((mode) => localStorage.setItem("studio-os.theme", mode), theme);
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, "#/", newCaptured(), { role: "owner" });
    const problems: string[] = [];
    for (const hash of ALL_ROUTES) {
      await open(page, hash);
      for (const v of await axeViolations(page)) problems.push(`${hash} : ${v}`);
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });
}

test("R8 axe — mobile 390 px (barre d'onglets, tiroir)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, "#/", newCaptured(), { role: "owner" });
  const problems: string[] = [];
  for (const hash of ["#/", "#/a-valider", "#/taches", `#/projets/${P1}`]) {
    await open(page, hash);
    for (const v of await axeViolations(page)) problems.push(`${hash} : ${v}`);
  }
  expect(problems, problems.join("\n")).toEqual([]);
});

test("R8 aucun défilement horizontal de 360 à 1920 px", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, "#/", newCaptured(), { role: "owner" });
  const problems: string[] = [];
  for (const hash of ALL_ROUTES) {
    await open(page, hash);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(120);
      const overflow = await globalOverflow(page);
      if (overflow > 0) {
        const culprit = await page.evaluate(() => {
          const limit = window.innerWidth;
          const el = [...document.querySelectorAll<HTMLElement>("body *")].find((node) => {
            const r = node.getBoundingClientRect();
            return r.right > limit + 1 && r.width > 0 && getComputedStyle(node).position !== "fixed";
          });
          return el ? `${el.tagName.toLowerCase()}.${String(el.className).split(" ").slice(0, 2).join(".")}` : "?";
        });
        problems.push(`${hash} @${width}px : +${overflow}px (${culprit})`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  expect(problems, problems.join("\n")).toEqual([]);
});

test("R8 fiche 15 — tablette : barre complète (plus de rail), libellé complet, sans volet flottant", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await login(page, "#/", newCaptured(), { role: "owner" });
  for (const hash of ["#/", "#/reglages/equipe-acces", "#/reglages/avance/inspecteur"]) {
    await open(page, hash);
    await expect(page.locator(".app-tabbar")).toBeHidden();
    const rail = await page.evaluate(() => {
      const sidebar = document.querySelector<HTMLElement>(".app-sidebar")!;
      const edge = sidebar.getBoundingClientRect().right;
      // Tout contenu de navigation reste dans la barre (pas de volet qui en sort).
      const outside = [...sidebar.querySelectorAll<HTMLElement>(".app-nav *")]
        .filter((node) => {
          const r = node.getBoundingClientRect();
          return r.width > 1 && r.height > 1 && r.right > edge + 1;
        })
        .map((node) => `${node.tagName.toLowerCase()}.${String(node.className).split(" ")[0]}`);
      // Libellé raccourci visible : le libellé complet est au survol (title).
      const unnamed = [...sidebar.querySelectorAll<HTMLAnchorElement>("a.app-navlink")]
        .filter((link) => {
          const full = link.querySelector(".app-navlabel")?.textContent?.trim() ?? "";
          const shown = link.innerText.trim();
          return shown !== full && link.title !== full;
        })
        .map((link) => link.getAttribute("href"));
      return { width: sidebar.getBoundingClientRect().width, outside, unnamed, details: sidebar.querySelectorAll("details").length };
    });
    expect(rail.width, hash).toBeGreaterThan(200);
    expect(rail.details, hash).toBe(0);
    expect(rail.outside, `${hash} : ${rail.outside.join(", ")}`).toEqual([]);
    expect(rail.unnamed, `${hash} : ${rail.unnamed.join(", ")}`).toEqual([]);
  }
});

test("R8 GATE fiche 15 — approuver en deux touches à 390 px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const captured = newCaptured();
  await login(page, "#/", captured, { role: "owner" });
  for (const start of ["#/projets", `#/taches/${T1}`, "#/reglages"]) {
    await open(page, start);
    const tabbar = page.getByRole("navigation", { name: "Navigation rapide" });
    await expect(tabbar).toBeVisible();
    await expect(page.locator("#app-sidebar")).not.toBeInViewport();
    // Touche 1 : l'onglet « À valider » (compteur dans le nom accessible).
    await tabbar.getByRole("link", { name: /À valider/ }).click();
    await expect(page.locator("#view h1")).toContainText(/valider/i);
    // Touche 2 : « Approuver » visible sans défilement horizontal ni menu.
    const approve = page.locator("#view").getByRole("button", { name: /^Approuver/ }).first();
    await expect(approve).toBeVisible();
    const box = await approve.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 390).toBeTruthy();
    expect(box && box.height >= 44).toBeTruthy();
    // Actions empilées sur toute la largeur (fiche 15).
    expect(box && box.width >= 300).toBeTruthy();
  }
  // Le contenu ne passe jamais sous la barre d'onglets.
  const padding = await page.locator("#view").evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
  expect(padding).toBeGreaterThanOrEqual(64);
  // Touche 2 effective : l'approbation part sans menu ni confirmation.
  const approvals: string[] = [];
  await page.route(/\/api\/v1\/ai-work\/[^/]+$/, async (route) => {
    approvals.push(`${route.request().method()} ${route.request().postData() ?? ""}`);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "rw1", status: "approved" }) });
  });
  await page.locator("#view").getByRole("button", { name: /^Approuver/ }).first().click();
  await expect.poll(() => approvals).toEqual([expect.stringMatching(/^PATCH .*approved/)]);
  // « Plus » ouvre la navigation complète ; Échap la referme et rend le focus.
  const more = page.getByRole("navigation", { name: "Navigation rapide" }).getByRole("button", { name: "Plus" });
  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#app-sidebar")).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(more).toBeFocused();
  const tabs = page.getByRole("navigation", { name: "Navigation rapide" }).getByRole("link");
  await expect(tabs).toHaveText([/Aujourd'hui/, /Projets/, /À valider/, /Équipe IA/]);
  await expect(page.getByRole("navigation", { name: "Navigation rapide" }).getByRole("button", { name: "Plus" })).toBeVisible();
});
