// @vitest-environment happy-dom
/**
 * Onglets Fichiers (fiche 51 / E6) : role=tablist, flèches clavier, et
 * mémoire de vue cohérente avec le panneau réellement affiché.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { clearToken, setToken } from "../auth";
import { resetIdentityCache } from "../identityApi";
import type { Transfer } from "../transfersApi";
import { renderTransfers } from "./transfers";

const SENDER = "bbbbbbbb-2222-4222-8222-000000000002";

function transfer(id: string, status: Transfer["status"], uploaded: boolean): Transfer {
  return {
    id,
    transfer_code: `TRF-${id}`,
    sender_user_id: SENDER,
    recipient_user_id: null,
    project_id: null,
    task_id: null,
    build_id: null,
    category: "temporary",
    filename: `${id}.bin`,
    object_key: `studio/${id}.bin`,
    content_type: "application/octet-stream",
    size_bytes: 12,
    sha256: null,
    content_md5: null,
    status,
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: new Date(Date.now() - 60_000).toISOString(),
    uploaded_at: uploaded ? new Date(Date.now() - 30_000).toISOString() : null,
    downloaded_at: null,
    deleted_at: null,
  };
}

async function mount(): Promise<HTMLElement> {
  const identity = {
    user_id: SENDER,
    display_name: "Flo",
    email: "flo@example.test",
    role: "developer",
    machine_id: "machine",
  };
  const GET = vi.fn(async (path: string) => ({
    response: new Response(null, { status: 200 }),
    data:
      path === "/api/v1/auth/me"
        ? identity
        : path === "/api/v1/transfers"
          ? [transfer("en-cours", "created", false), transfer("disponible", "ready", true)]
          : path === "/api/v1/transfers/consumption"
            ? { project_id: null, consumed_bytes: 12, quota_bytes: 100, remaining_bytes: 88 }
            : [],
  }));
  const root = document.getElementById("root")!;
  await renderTransfers(root, {
    client: { GET, DELETE: vi.fn(), POST: vi.fn() } as unknown as StudioClient,
    authed: true,
  });
  return root;
}

beforeEach(() => {
  resetIdentityCache();
  setToken("test-transfers-tabs");
  document.body.innerHTML = '<div id="ds-toast-region"></div><main id="root"></main>';
});
afterEach(() => {
  clearToken();
  resetIdentityCache();
  vi.restoreAllMocks();
});

describe("onglets Fichiers", () => {
  it("expose un tablist nommé et trois onglets", async () => {
    const root = await mount();
    expect(root.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe("Fichiers par état");
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(3);
  });

  it("la flèche droite active l'onglet suivant et son panneau", async () => {
    const root = await mount();
    const ongoing = root.querySelector<HTMLElement>('[data-ds-tab="ongoing"]')!;
    expect(ongoing.getAttribute("aria-selected")).toBe("true");
    ongoing.focus();
    ongoing.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(root.querySelector('[data-ds-tab="available"]')?.getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector<HTMLElement>("#transfers-tabs-panel-available")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#transfers-tabs-panel-ongoing")?.hidden).toBe(true);
  });

  it("la recherche conserve l'onglet choisi au clavier", async () => {
    const root = await mount();
    const ongoing = root.querySelector<HTMLElement>('[data-ds-tab="ongoing"]')!;
    ongoing.focus();
    ongoing.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    const search = root.querySelector<HTMLInputElement>("#transfers-search")!;
    search.value = "disponible";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelector<HTMLElement>("#transfers-tabs-panel-available")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#transfers-tabs-panel-ongoing")?.hidden).toBe(true);
  });

  it("stockage du studio visible, bouton d'envoi actif quand il reste de l'espace", async () => {
    const root = await mount();
    expect(root.textContent).toContain("Stockage du studio");
    expect(root.querySelector("#transfer-upload-open")?.hasAttribute("disabled")).toBe(false);
  });
});
