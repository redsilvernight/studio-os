import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { PROJECT_ID, syncHook, syncItem, syncPreview, syncProject, syncState, syncStatus, type SyncAnswers } from "../src/testSupport/syncFixtures";
import type { SyncSending } from "../src/platform/generated/local-contracts.generated";
import { audit, auditDialog, desktopCalls, openDesktop, releaseAnswer, setAnswer } from "./support/syncDesktop";

const HOME = "#/reglages/synchronisation";
const AT = new Date().toISOString();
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
  "setup.plan": {
    plan_id: "6f1d1f5e-0d7c-4b57-9a55-6d0a7f1f2c11",
    plan_hash: "a".repeat(64),
    created_at: AT,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    harnesses: [{ harness: "codex", detected: true }],
    hooks: [{ item_id: "guard", harness: "claude_code", kind: "guard", state: "current", managed: true }],
    skills: { state: "checked" },
    adapters: { state: "checked" },
  },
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

const COMPARED = { state: "modified", title: "Relire un texte", diff: "-la mienne\n+celle du studio", publishable: true, preview_hash: "a".repeat(64) };
const backup = (backup_id: string) => ({ backup_id, created_at: AT, files: ["skills/relire/SKILL.md"] });
const CONFLICT = { waiting: 0, failed: 1, sendings: [sending("b", { reason: "conflict", title: "Idées de décor", content: "Mon texte" })] };
/** Nom, page, réponses, bouton qui ouvre la fenêtre. */
const WINDOWS: [string, string, Partial<SyncAnswers>, string][] = [
  ["s2-choix", HOME, { "sync.overview": syncState({ items: [syncItem("relire", { title: "Relire un texte", state: "modified" })] }), "sync.compare": COMPARED }, "Choisir"],
  ["s2-sans-difference", HOME, { "sync.overview": syncState({ items: [syncItem("relire", { title: "Relire un texte", state: "modified" })] }), "sync.compare": { ...COMPARED, diff: "" } }, "Choisir"],
  ["s1-restauration", HOME, { "sync.overview": syncState({ backups: [backup("b1"), backup("b2")] }) }, "Restaurer…"],
  ["s6-conflit", PENDING, { "sync.pending": CONFLICT }, "Choisir"],
];
for (const [name, route, answers, open] of WINDOWS)
  for (const width of [1280, 390])
    for (const dark of [false, true])
      test(`fenêtre ${name} · ${width} px · ${dark ? "sombre" : "clair"}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await openDesktop(page, route, answers, dark);
        await page.locator("main h1").waitFor();
        await page.locator("main [data-act]").first().waitFor();
        await page.locator("main details").evaluateAll((folds) => folds.forEach((fold) => ((fold as HTMLDetailsElement).open = true)));
        const opener = page.locator("main button", { hasText: open }).first();
        await opener.focus();
        await page.keyboard.press("Enter");
        await auditDialog(page, `${name}-${width}${dark ? "-sombre" : ""}`);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toBeHidden();
        await expect(opener).toBeFocused();
      });

for (const dark of [false, true])
  test(`S5 au clavier : en cours, terminé, puis en erreur · ${dark ? "sombre" : "clair"}`, async ({ page }) => {
    const suffix = dark ? "-sombre" : "";
    const EMPTY = syncPreview({ steps: [], writes: 0, total: 0, entry_files: [], undo_available: true });
    await openDesktop(page, `${PROJECT}/rangement`, { "sync.migration_preview": syncPreview() }, dark);
    const live = page.locator('main p[role="status"]');
    await setAnswer(page, "sync.migration_apply", { files: ["a", "b", "c"], left: [], notices: [] }, true);
    await page.getByRole("button", { name: "Appliquer…" }).focus();
    await page.keyboard.press("Enter");
    await auditDialog(page, `s5-accord${suffix}`);
    await page.getByRole("dialog").getByRole("button", { name: "Appliquer", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(live).toHaveText("Étape 2 sur 3 · Installation en cours");
    await audit(page, `s5-cours${suffix}`);
    await setAnswer(page, "sync.migration_preview", EMPTY);
    await releaseAnswer(page);
    await expect(page.getByRole("heading", { name: "Les fichiers sont rangés" })).toBeVisible();
    await expect(live).toHaveText("");
    await audit(page, `s5-fini${suffix}`);
    await setAnswer(page, "sync.migration_undo", { error: "internal_error" });
    await page.getByRole("button", { name: "Remettre comme avant…" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Remettre comme avant", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#ds-toast-region")).toContainText("La remise en place s'est arrêtée");
    await expect(page.locator("main")).toContainText("L'opération s'est arrêtée");
    await audit(page, `s5-erreur${suffix}`);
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

for (const width of [390, 900])
  test(`« Un instant… » reste visible au-dessus de la barre du bas à ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 600 });
    await openDesktop(page, HOME, DECIDE);
    const check = page.getByRole("button", { name: "Vérifier maintenant" });
    await expect(check).toBeVisible();
    await setAnswer(page, "skills.check", syncStatus(), true);
    await check.click();
    const live = page.locator('main p[role="status"]');
    await expect(live).toHaveText("Un instant…");
    const seen = await live.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const x = box.left + box.width / 2;
      return [box.top + 2, box.bottom - 2].map((y) => document.elementFromPoint(x, y) === node);
    });
    expect(seen).toEqual([true, true]);
    await releaseAnswer(page);
  });

/** Ouvre `route` avec `setup.plan` retenu : l'écran est affiché, la partie tardive manque encore. */
async function openBeforePlan(page: Page, route: string, answers: Partial<SyncAnswers>, plan: object = SETUP["setup.plan"]): Promise<void> {
  await openDesktop(page, PENDING, answers);
  await expect(page.getByText("Tout est transmis").first()).toBeVisible();
  await setAnswer(page, "setup.plan", plan, true);
  await page.evaluate((hash) => (location.hash = hash), route);
  await expect.poll(async () => (await desktopCalls(page, "setup.plan")).length).toBe(1);
}

for (const [name, plan, late] of [
  ["Codex et le garde Git arrivent", SETUP["setup.plan"], "Codex n'est pas surveillé"],
  ["le garde Git n'est pas prévu", { ...SETUP["setup.plan"], hooks: [] }, "Codex n'est pas surveillé"],
  ["le contrôle échoue", { error: "internal_error" }, null],
] as const)
  test(`S2 : aucun bouton ne bouge quand ${name}`, async ({ page }) => {
    const refused = syncHook("menage", { title: "Ménage", state: "disabled", installed: false });
    await openBeforePlan(
      page,
      PROTECTIONS,
      {
        ...hooks(GUARD, refused),
        "sync.overview": syncState({ hook_refusals: [{ stable_key: refused.stable_key, fingerprint: refused.fingerprint! }] }),
      },
      plan,
    );
    await page.getByText("Refusées ou désactivées · 1").click();
    const places = () => page.locator("main button").evaluateAll((all) => all.map((node) => [node.textContent, Math.round(node.getBoundingClientRect().top)]));
    await expect(page.getByRole("button", { name: /^Revoir ma décision/ })).toBeVisible();
    const before = await places();
    await releaseAnswer(page);
    if (late) await expect(page.getByText(late)).toBeVisible();
    else await page.waitForTimeout(200);
    expect(await places()).toEqual(before);
  });

test("S1 : « Vérifier maintenant » reste occupé quand la liste des outils arrive", async ({ page }) => {
  await openBeforePlan(page, HOME, {});
  const releasePlan = await page.evaluateHandle(() => (window as unknown as { releaseAnswer: () => void }).releaseAnswer);
  await setAnswer(page, "skills.check", syncStatus(), true);
  const check = page.getByRole("button", { name: "Vérifier maintenant" });
  await check.click();
  await releasePlan.evaluate((release) => release());
  await page.waitForTimeout(200);
  await expect(check).toHaveAttribute("aria-busy", "true");
  await releaseAnswer(page);
  await expect(check).not.toHaveAttribute("aria-busy", "true");
  await expect(check).toBeFocused();
});

test("S2 : une réponse arrivée pendant une fenêtre attend sa fermeture, et le bouton reprend le focus", async ({ page }) => {
  await openBeforePlan(page, PROTECTIONS, hooks(GUARD));
  const disable = page.getByRole("button", { name: /^Désactiver/ });
  await disable.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await releaseAnswer(page);
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.getByText("Codex n'est pas surveillé")).toBeVisible();
  await expect(disable).toBeFocused();
});
