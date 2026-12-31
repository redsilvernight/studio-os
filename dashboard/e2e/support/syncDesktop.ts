import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { syncAnswers, type SyncAnswers } from "../../src/testSupport/syncFixtures";

export interface DesktopCall {
  command: string;
  payload: Record<string, unknown>;
}

type Answer = { error?: string; details?: object };

/** L'application de bureau simulée, ouverte sur `route` : aucune commande n'atteint un vrai poste. */
export async function openDesktop(page: Page, route: string, over: Partial<SyncAnswers> = {}, dark = false): Promise<void> {
  await page.route("**/api/**", async (request) => {
    const url = request.request().url();
    const body = url.endsWith("/auth/token")
      ? { access_token: "e2e-token", token_type: "bearer" }
      : url.includes("/review-queue")
        ? { items: [] }
        : [];
    await request.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.route("**/healthz", (request) => request.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ok"}' }));
  await page.addInitScript(
    ({ answers, theme }) => {
      localStorage.setItem("studio-os.onboarding.v1", JSON.stringify({ schema: 1, status: "completed", current: "termine" }));
      localStorage.setItem("studio-os.theme", theme);
      const calls: unknown[] = [];
      Object.assign(window, { desktopCalls: calls, desktopAnswers: answers });
      const invoke = async (name: string, args?: { request?: { command: string; message_id: string; correlation_id: string; payload: unknown } }) => {
        if (name === "desktop_info") return { product: "Studi'OS Desktop", desktop_version: "0.1.0", mode: "desktop", protocol: "studio.local/v1", sidecar: { state: "running", pid: 1 } };
        if (name === "get_server_origin") return { configured: location.origin, applied: location.origin, restart_required: false };
        const asked = args?.request;
        if (!asked) throw new Error("Unexpected desktop command");
        calls.push({ command: asked.command, payload: asked.payload });
        const envelope = { protocol: "studio.local/v1", message_id: `daemon-${calls.length}`, request_id: asked.message_id, correlation_id: asked.correlation_id, sent_at: new Date().toISOString() };
        const answer = await (window as unknown as { desktopAnswers: Record<string, Answer | Promise<Answer> | undefined> }).desktopAnswers[asked.command];
        if (answer === undefined || answer.error)
          return { ...envelope, kind: "error", error: { code: answer?.error ?? "not_supported", component: "daemon", message: "refus simulé", retryable: false, details: answer?.details ?? {} } };
        return { ...envelope, kind: "response", command: asked.command, payload: answer };
      };
      (window as unknown as { __TAURI__: unknown }).__TAURI__ = { core: { invoke } };
    },
    { answers: syncAnswers(over), theme: dark ? "dark" : "light" },
  );
  await page.goto(`/${route}`);
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
}

export const desktopCalls = (page: Page, command: string): Promise<DesktopCall[]> =>
  page.evaluate(
    (name) => (window as unknown as { desktopCalls: DesktopCall[] }).desktopCalls.filter((call) => call.command === name),
    command,
  );

/** Change la réponse d'une commande ; retenue, elle n'arrive qu'à l'appel de `releaseAnswer`. */
export const setAnswer = (page: Page, command: string, answer: unknown, held = false): Promise<void> =>
  page.evaluate(
    ([name, value, wait]) => {
      const desktop = window as unknown as { desktopAnswers: Record<string, unknown>; releaseAnswer: () => void };
      desktop.desktopAnswers[name as string] = wait ? new Promise((resolve) => (desktop.releaseAnswer = () => resolve(value))) : value;
    },
    [command, answer, held] as const,
  );
export const releaseAnswer = (page: Page): Promise<void> =>
  page.evaluate(() => (window as unknown as { releaseAnswer: () => void }).releaseAnswer());

/** Dans une fenêtre : axe, puis Tab et Maj+Tab qui n'en sortent jamais, y compris depuis un bouton radio. */
export async function auditDialog(page: Page, name: string): Promise<void> {
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading").first()).toBeFocused();
  const inside = (): Promise<boolean> => dialog.evaluate((node) => node.contains(document.activeElement));
  for (const key of ["Tab", "Shift+Tab"]) {
    for (const radio of await dialog.getByRole("radio").all()) {
      await radio.focus();
      await page.keyboard.press(key);
      expect(await inside(), `${name} : ${key} depuis un bouton radio`).toBe(true);
    }
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press(key);
      expect(await inside(), `${name} : ${key} n° ${i + 1}`).toBe(true);
    }
  }
  const scan = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
  expect(scan.violations.map((violation) => `${violation.id} : ${violation.nodes.map((node) => node.target).join(" ; ")}`), name).toEqual([]);
  const folder = process.env["SYNC_CAPTURES"];
  if (folder) await page.screenshot({ path: `${folder}/${name}.png` });
}

/** Aucune faute axe et aucun débordement horizontal, puis une capture si `SYNC_CAPTURES` est posé. */
export async function audit(page: Page, name: string): Promise<void> {
  const scan = await new AxeBuilder({ page }).include("main").analyze();
  expect(scan.violations.map((violation) => `${violation.id} : ${violation.nodes.map((node) => node.target).join(" ; ")}`), name).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${name} déborde`).toBe(true);
  const folder = process.env["SYNC_CAPTURES"];
  if (folder) await page.screenshot({ path: `${folder}/${name}.png`, fullPage: true });
}
