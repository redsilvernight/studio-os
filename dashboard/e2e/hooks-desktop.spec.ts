import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("automatismes : accord explicite dans une modale accessible", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    const body = url.endsWith("/auth/token") ? { access_token: "e2e-token", token_type: "bearer" }
      : url.includes("/review-queue") ? { items: [] } : [];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.route("**/healthz", (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ok"}' }));
  await page.addInitScript(() => {
    localStorage.setItem("studio-os.onboarding.v1", JSON.stringify({ schema: 1, status: "completed", current: "termine" }));
    const calls: string[] = [];
    (window as unknown as { hookCalls: string[] }).hookCalls = calls;
    const hook = {
      stable_key: "garde", origin: "studio", title: "Garde Git", version: 2, trigger: "pre_tool", mode: "blocking",
      timeout_seconds: 30, state: "needs_reconsent", installed: true, locally_modified: true, fingerprint: "a".repeat(64),
    };
    const source = (body: string) => ({ os: "windows", interpreter: "pwsh", body });
    const invoke = async (name: string, args?: { request?: { command: string; message_id: string; correlation_id: string } }) => {
      if (name === "desktop_info") return { product: "Studi'OS Desktop", desktop_version: "0.1.0", mode: "desktop", protocol: "studio.local/v1", sidecar: { state: "not_started" } };
      if (name === "get_server_origin") return { configured: location.origin, applied: location.origin, restart_required: false };
      const req = args?.request;
      if (!req) throw new Error("Unexpected desktop command");
      calls.push(req.command);
      const envelope = { protocol: "studio.local/v1", message_id: `daemon-${calls.length}`, request_id: req.message_id, correlation_id: req.correlation_id, sent_at: new Date().toISOString() };
      const answer = (payload: unknown) => ({ ...envelope, kind: "response", command: req.command, payload });
      if (req.command === "library_hooks.list") return answer({ hooks: [hook], checked_at: "2026-12-27T00:00:00Z" });
      if (req.command === "library_hooks.get") return answer({
        hook, source: source("Write-Output 'nouveau'\n".repeat(60)), changes: ["script"],
        approved: { version: 1, trigger: "pre_tool", mode: "blocking", timeout_seconds: 30, source: source("Write-Output 'ancien'") },
      });
      return { ...envelope, kind: "error", error: { code: "not_supported", component: "daemon", message: "Unsupported test command", retryable: false, details: {} } };
    };
    (window as unknown as { __TAURI__: unknown }).__TAURI__ = { core: { invoke } };
  });
  await page.goto("/#/reglages/automatismes");
  await page.fill("#login-email", "e2e@example.test");
  await page.fill("#login-password", "e2e-secret");
  await page.locator("#login-form button[type=submit]").click();
  await expect(page.getByTestId("hook")).toBeVisible();
  expect((await new AxeBuilder({ page }).include("[data-testid=hooks]").analyze()).violations).toEqual([]);

  const trigger = page.getByRole("button", { name: "Revoir et approuver Garde Git" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Activer « Garde Git » ?" });
  await expect(dialog.locator("h2")).toBeFocused();
  await expect(dialog.getByTestId("hook-changes")).toContainText("ancien");
  expect((await new AxeBuilder({ page }).include(".ds-overlay").analyze()).violations).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("hooks-modal.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => (window as unknown as { hookCalls: string[] }).hookCalls)).not.toContain("library_hooks.enable");
});
