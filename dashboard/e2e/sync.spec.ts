import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { syncHook, syncItem, syncProject, syncState, type SyncAnswers } from "../src/testSupport/syncFixtures";
import { audit, desktopCalls, openDesktop } from "./support/syncDesktop";

const HOME = "#/reglages/synchronisation";
const AT = "2026-10-05T10:00:00Z";
const DECIDE: Partial<SyncAnswers> = {
  "sync.overview": syncState({
    items: [
      syncItem("core", { kind: "rule", title: "Règles de base", origin: "platform" }),
      syncItem("relire", { title: "Relire un texte", state: "modified" }),
    ],
    projects: [syncProject({ files: [{ path: ".claude/rules/conventions.md", kind: "rule", state: "tracked", checkouts: ["boutique"] }] })],
  }),
  "library_hooks.list": {
    hooks: [
      syncHook("gardien", { title: "Gardien des branches", state: "unapproved" }),
      syncHook("secrets", { title: "Repérer les mots de passe", state: "disabled", installed: false }),
    ],
    errors: [],
    checked_at: AT,
  },
};

const SCREENS: [string, string, Partial<SyncAnswers>, string][] = [
  ["s1-ok", HOME, {}, "Tout est à jour"],
  ["s1-dec", HOME, DECIDE, "Votre avis est nécessaire"],
  ["s1-pause", HOME, { "sync.overview": { error: "secret_revoked" } as never }, "La synchronisation est en pause"],
];

for (const [name, route, answers, title] of SCREENS)
  for (const width of [1280, 390])
    for (const dark of [false, true])
      test(`${name} · ${width} px · ${dark ? "sombre" : "clair"}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await openDesktop(page, route, answers, dark);
        await expect(page.getByTestId("sync-hero")).toContainText(title);
        await page.locator("main details").evaluateAll((folds) => folds.forEach((fold) => ((fold as HTMLDetailsElement).open = true)));
        await audit(page, `${name}-${width}${dark ? "-sombre" : ""}`);
      });

test("S1 au clavier : la fenêtre prend le focus, le garde, le rend, et Échap ne change rien", async ({ page }) => {
  await openDesktop(page, HOME);
  await page.getByText("Réglages et sauvegardes").click();
  const stop = page.getByRole("button", { name: "Arrêter : Synchronisation automatique" });
  await stop.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Arrêter la synchronisation automatique ?" });
  await expect(dialog.getByRole("heading")).toBeFocused();
  for (let i = 0; i < 4; i += 1) await page.keyboard.press("Tab");
  expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(stop).toBeFocused();
  expect(await desktopCalls(page, "skills.configure")).toEqual([]);
});

test("un seul indicateur en pied de barre mène à l'écran", async ({ page }) => {
  await openDesktop(page, "#/aide", DECIDE);
  const indicator = page.getByTestId("skills-sync");
  await expect(indicator).toHaveText("À décider (4)");
  await expect(page.locator(".app-connection:visible")).toHaveCount(1);
  await indicator.click();
  await expect(page.getByTestId("sync-hero")).toContainText("Votre avis est nécessaire");
});
