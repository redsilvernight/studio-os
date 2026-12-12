/**
 * Reprise d'un envoi multipart contre une VRAIE API et un vrai stockage
 * (pile jetable `desktop/e2e/gate_stack.py` + MinIO) : envoi interrompu,
 * rechargement de la page, même fichier rechoisi → seuls les morceaux
 * manquants repartent et le fichier téléchargé est identique.
 *
 * Ignoré sans `STUDIO_TRANSFER_LIVE` (JSON : api, email, password) :
 * lancer via `node scripts/transfer-resume-live.mjs`.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

interface Live {
  api: string;
  email: string;
  password: string;
}

const RAW = process.env.STUDIO_TRANSFER_LIVE;
const LIVE: Live | null = RAW ? (JSON.parse(RAW) as Live) : null;
const PART = 64 * 1024 * 1024;
const SIZE = Number(process.env.STUDIO_TRANSFER_LIVE_MIB ?? "1024") * 1024 * 1024;
const PART_COUNT = Math.ceil(SIZE / PART);
const SENT_BEFORE_CUT = Math.floor(PART_COUNT / 2);

function writeFile(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "w");
  for (let left = SIZE; left > 0; left -= PART) {
    const chunk = randomBytes(Math.min(left, PART));
    hash.update(chunk);
    writeSync(fd, chunk);
  }
  closeSync(fd);
  return hash.digest("hex");
}

const partNumber = (url: string): number => Number(new URL(url).searchParams.get("partNumber") ?? "0");

async function login(page: Page): Promise<void> {
  await page.fill("#login-email", LIVE!.email);
  await page.fill("#login-password", LIVE!.password);
  await page.locator("#login-form button[type=submit]").click();
}

/** Ouvre la boîte d'envoi des Fichiers et y choisit le fichier. */
async function chooseAndSend(page: Page, path: string): Promise<void> {
  await page.locator("#transfer-upload-open").click();
  const dialog = page.locator("#transfer-upload");
  await dialog.locator('input[type="file"]').setInputFiles(path);
  await dialog.locator('button[type="submit"]').click();
}

test.describe("Reprise d'envoi (API et stockage réels)", () => {
  test.skip(LIVE === null, "STUDIO_TRANSFER_LIVE absent : lancer node scripts/transfer-resume-live.mjs");
  test.use({ bypassCSP: true });
  test.setTimeout(600_000);

  for (const cut of ["coupure réseau", "rechargement en plein envoi"] as const) {
    test(`${cut} puis rechargement : reprise sans renvoyer les morceaux reçus`, async ({ page }, info) => {
      const path = info.outputPath(`reprise-${cut.startsWith("coupure") ? "coupure" : "rechargement"}.bin`);
      const sha256 = writeFile(path);
      // Première tentative : la moitié des morceaux part, les autres attendent dans
      // la page. Aucune interception Playwright : elle abandonne les corps de 64 Mio.
      // L'API passe par le proxy de `vite preview`.
      await page.addInitScript((keep) => {
        if (sessionStorage.getItem("test.release") !== null) return;
        const real = window.fetch.bind(window);
        const held: (() => void)[] = [];
        window.fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href);
          if (init?.method !== "PUT" || Number(url.searchParams.get("partNumber") ?? 0) <= keep) return real(input, init);
          return new Promise((resolve, reject) => held.push(() => void real(input, init).then(resolve, reject)));
        };
        Object.assign(window, { releaseHeldParts: () => held.splice(0).forEach((send) => send()) });
      }, SENT_BEFORE_CUT);
      const sent = new Set<number>();
      // `response` et non `requestfinished` : le corps vide d'un PUT n'est pas lu.
      page.on("response", (r) => {
        if (r.request().method() === "PUT" && r.ok() && partNumber(r.url()) > 0) sent.add(partNumber(r.url()));
      });

      await page.goto("/#/fichiers");
      await login(page);
      await chooseAndSend(page, path);
      await expect.poll(() => sent.size, { timeout: 180_000 }).toBe(SENT_BEFORE_CUT);
      if (cut === "coupure réseau") {
        await page.context().setOffline(true);
        await page.evaluate(() => (window as unknown as { releaseHeldParts: () => void }).releaseHeldParts());
        await expect(page.locator("#transfer-upload [data-upload-error]")).toContainText("Reprendre l'envoi");
        await page.context().setOffline(false);
      }
      await page.evaluate(() => sessionStorage.setItem("test.release", "1"));
      await page.reload();

      // Seconde tentative : même fichier rechoisi après rechargement.
      const resent: number[] = [];
      page.on("request", (request) => {
        if (request.method() === "PUT" && partNumber(request.url()) > 0) resent.push(partNumber(request.url()));
      });
      await page.goto("/#/fichiers");
      await login(page);
      const completed = page.waitForResponse((r) => r.url().endsWith("/upload/complete"), { timeout: 300_000 });
      await chooseAndSend(page, path);
      const transfer = (await (await completed).json()) as { id: string; status: string };
      expect(transfer.status).toBe("ready");
      expect(resent.sort((a, b) => a - b)).toEqual(
        Array.from({ length: PART_COUNT - SENT_BEFORE_CUT }, (_, i) => SENT_BEFORE_CUT + i + 1),
      );

      // Le fichier rendu par le stockage est celui du disque.
      const token = (await (
        await fetch(`${LIVE!.api}/api/v1/auth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: LIVE!.email, password: LIVE!.password }),
        })
      ).json()) as { access_token: string };
      const signed = (await (
        await fetch(`${LIVE!.api}/api/v1/transfers/${transfer.id}/download-url`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token.access_token}` },
        })
      ).json()) as { download_url: string };
      const hash = createHash("sha256");
      for await (const chunk of (await fetch(signed.download_url)).body as unknown as AsyncIterable<Uint8Array>) hash.update(chunk);
      expect(hash.digest("hex")).toBe(sha256);
      // La base est jetable, pas le bucket : retirer l'objet envoyé.
      const removed = await fetch(`${LIVE!.api}/api/v1/transfers/${transfer.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token.access_token}` },
      });
      expect(removed.ok).toBe(true);

      rmSync(path, { force: true });
    });
  }
});
