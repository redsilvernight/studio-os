import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { PROJECT_ID, syncHook, syncItem, syncPreview, syncProject, syncState, type SyncAnswers } from "../src/testSupport/syncFixtures";
import type { SyncSending } from "../src/platform/generated/local-contracts.generated";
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

const PROTECTIONS = `${HOME}/protections`;
const PROJECT = `${HOME}/projets/${PROJECT_ID}`;
const project = (over: Parameters<typeof syncProject>[0]): Partial<SyncAnswers> => ({ "sync.overview": syncState({ projects: [syncProject(over)] }) });
const PENDING = `${HOME}/envois`;
const sending = (id: string, over: Partial<SyncSending>): SyncSending => ({ id, kind: "note", label: "note", title: "Notes de réunion", created_at: AT, status: "failed", ...over });
const hooks = (...list: ReturnType<typeof syncHook>[]): Partial<SyncAnswers> => ({ "library_hooks.list": { hooks: list, errors: [], checked_at: AT } });
const script = (body: string) => ({ os: "windows", interpreter: "pwsh", body }) as const;
const GUARD = syncHook("gardien", { title: "Gardien des branches", mode: "blocking", timeout_seconds: 10 });
const NEW = syncHook("secrets", { title: "Repérer les mots de passe", state: "disabled", installed: false, approved_version: null, mode: "blocking", timeout_seconds: 10 });
const CHANGED = syncHook("gardien", { title: "Gardien des branches", state: "unapproved", mode: "blocking", timeout_seconds: 10 });
const SETUP = {
  "setup.plan": { harnesses: [{ harness: "codex", detected: true }], hooks: [{ item_id: "guard", harness: "claude_code", kind: "guard", state: "current", managed: true }] },
};

const SCREENS: [string, string, Partial<SyncAnswers>, string][] = [
  ["s1-ok", HOME, {}, "Tout est à jour"],
  ["s1-dec", HOME, DECIDE, "Votre avis est nécessaire"],
  ["s1-pause", HOME, { "sync.overview": { error: "secret_revoked" } as never }, "La synchronisation est en pause"],
  ["s3-n", PROTECTIONS, { ...hooks(GUARD), ...SETUP }, "1 protection active"],
  ["s3-new", PROTECTIONS, hooks(NEW, syncHook("notes", { title: "Rappel de compte-rendu", state: "needs_reconsent" }), GUARD), "À décider"],
  [
    "s3-place",
    PROTECTIONS,
    {
      ...hooks(CHANGED, syncHook("absente", { title: "Vérifier la fin des tâches", state: "missing", installed: false })),
      "library_hooks.get": {
        hook: CHANGED,
        approved: { version: 2, trigger: "pre_tool", mode: "blocking", timeout_seconds: 10, source: script("lire\nexit 2") },
        installed_source: script("lire\nexit 0"),
      },
    },
    "Une protection a été changée sans votre accord",
  ],
  ["s4-n", PROJECT, project({ items: [{ kind: "rule", stable_key: "conventions" }] }), "Ce projet est à jour"],
  [
    "s4-tout",
    PROJECT,
    project({
      checkouts: [{ name: "boutique", main: true, protected: true, paused: true }, { name: "menu", main: false, protected: false }],
      files: [
        { path: ".claude/rules/conventions.md", kind: "rule", state: "modified", checkouts: ["boutique"] },
        { path: ".claude/rules/core.md", kind: "rule", state: "tracked", checkouts: ["boutique"] },
      ],
      notices: ["Les remplacements du projet ne valent que pour une session ouverte à la racine du dépôt."],
    }),
    "Dans ce projet, tapez /relire-boutique",
  ],
  ["s4-vide", PROJECT, { "sync.overview": syncState({ projects: [] }) }, "Aucun projet suivi sur cet ordinateur"],
  ["s4-err", PROJECT, project({ missing: true, checkouts: [], items: [], files: [] }), "Le dossier principal est introuvable"],
  ["s5-prev", `${PROJECT}/rangement`, { "sync.migration_preview": syncPreview({ findings: ["docs/notes.md, ligne 4 : chemin propre à un ordinateur"], undo_available: true }) }, "Ce qui change"],
  ["s5-vide", `${PROJECT}/rangement`, { "sync.migration_preview": syncPreview({ steps: [], writes: 0, total: 0, entry_files: [] }) }, "Les fichiers de ce projet sont déjà rangés"],
  ["s6-n", PENDING, {}, "Tout est transmis"],
  [
    "s6-ech",
    PENDING,
    {
      "sync.pending": {
        waiting: 2,
        failed: 3,
        other_accounts: 4,
        legacy: 7,
        sendings: [
          sending("a", { reason: "secret", content: "Mon texte" }),
          sending("b", { reason: "conflict", title: "Idées de décor", content: "Mon texte" }),
          sending("c", { kind: "mutation", label: "POST /x", reason: "access" }),
          sending("d", { kind: "event", label: "x", status: "waiting" }),
          sending("e", { kind: "file", label: "video.mp4 : 62 % envoyés", status: "waiting" }),
        ],
      },
    },
    "À régler · 3",
  ],
];

for (const [name, route, answers, title] of SCREENS)
  for (const width of [1280, 390])
    for (const dark of [false, true])
      test(`${name} · ${width} px · ${dark ? "sombre" : "clair"}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await openDesktop(page, route, answers, dark);
        await expect(page.locator("main").getByText(title).first()).toBeVisible();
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

for (const dark of [false, true])
  test(`S3 : fenêtre d'accord · ${dark ? "sombre" : "clair"}`, async ({ page }) => {
    await openDesktop(page, PROTECTIONS, { ...hooks(NEW), "library_hooks.get": { hook: NEW, source: script("lire\u202E\nexit 2") } }, dark);
    const examine = page.getByRole("button", { name: "Examiner : Repérer les mots de passe" });
    await examine.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Autoriser cette protection ?" });
    await expect(dialog.getByRole("heading")).toBeFocused();
    await expect(dialog.getByTestId("hidden-chars")).toContainText("1 caractère invisible");
    expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
    if (process.env.SYNC_CAPTURES) await page.screenshot({ path: `${process.env.SYNC_CAPTURES}/fenetre-accord${dark ? "-sombre" : ""}.png` });
    await page.keyboard.press("Escape");
    await expect(examine).toBeFocused();
    expect(await desktopCalls(page, "library_hooks.enable")).toEqual([]);
  });

test("un seul indicateur en pied de barre mène à l'écran", async ({ page }) => {
  await openDesktop(page, "#/aide", DECIDE);
  const indicator = page.getByTestId("skills-sync");
  await expect(indicator).toHaveText("À décider (4)");
  await expect(page.locator(".app-connection:visible")).toHaveCount(1);
  await indicator.click();
  await expect(page.getByTestId("sync-hero")).toContainText("Votre avis est nécessaire");
});

test("l'ancienne adresse des automatismes ouvre les protections", async ({ page }) => {
  await openDesktop(page, "#/reglages/automatismes", {}, false);
  await expect(page).toHaveURL(/#\/reglages\/synchronisation\/protections$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Protections");
});
