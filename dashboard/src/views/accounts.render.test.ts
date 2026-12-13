// @vitest-environment happy-dom
/**
 * Fiche E4 — états de chargement et d'erreur de « Équipe et accès ».
 * Comportements : squelette peint avant les appels, erreur lisible avec
 * relance et détail replié.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import type { AuthIdentity } from "../identityApi";
import type { StudioMember } from "../studioLifecycleApi";
import type { Studio } from "../studiosApi";
import { renderAccounts } from "./accounts";

const mocks = vi.hoisted(() => ({
  fetchIdentity: vi.fn(),
  getActiveStudio: vi.fn(),
  setStudios: vi.fn(),
  listStudioMembers: vi.fn(),
  listStudioInvitations: vi.fn(),
  directoryPage: vi.fn(),
}));

vi.mock("../identityApi", () => ({ fetchIdentity: mocks.fetchIdentity }));
vi.mock("../studioStore", () => ({
  getActiveStudio: mocks.getActiveStudio,
  activeStudioRole: () => "owner",
  setStudios: mocks.setStudios,
}));
vi.mock("../membersApi", () => ({
  directoryPage: mocks.directoryPage,
}));
vi.mock("../studioLifecycleApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../studioLifecycleApi")>();
  return {
    ...actual,
    listStudioMembers: mocks.listStudioMembers,
    listStudioInvitations: mocks.listStudioInvitations,
  };
});

const SELF = "aaaaaaaa-0000-4111-8111-000000000001";

const STUDIO: Studio = {
  id: "studio-1",
  name: "Atelier Phare",
  slug: "atelier-phare",
  plan: "Gratuit",
  status: "active",
  role: "owner",
};

const IDENTITY: AuthIdentity = {
  user_id: SELF,
  display_name: "Flo",
  email: "flo@example.test",
  role: "developer",
  machine_id: "machine-1",
};

const MEMBER: StudioMember = {
  studio_id: STUDIO.id,
  user_id: SELF,
  role: "owner",
  granted_by_user_id: null,
  created_at: "2026-09-25T10:00:00Z",
  display_name: "Flo",
  email: "flo@example.test",
};

const ctx = { client: {} as never, baseUrl: "http://127.0.0.1:8000", authed: true };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getActiveStudio.mockReturnValue(STUDIO);
  mocks.listStudioInvitations.mockResolvedValue([]);
});

describe("renderAccounts — fiche E4", () => {
  it("peint le squelette avant l'arrivée des membres", async () => {
    let resolveIdentity!: (identity: AuthIdentity) => void;
    mocks.fetchIdentity.mockReturnValue(
      new Promise<AuthIdentity>((resolve) => {
        resolveIdentity = resolve;
      }),
    );
    mocks.listStudioMembers.mockResolvedValue([MEMBER]);
    const root = document.createElement("div");

    const pending = renderAccounts(root, ctx);

    expect(root.innerHTML).toContain('role="status"');
    expect(root.innerHTML).toContain('aria-busy="true"');
    expect(root.innerHTML).toContain("ds-skeleton");
    expect(root.innerHTML).toContain("Équipe et accès");
    expect(root.innerHTML).not.toContain("Membres du studio");

    resolveIdentity(IDENTITY);
    await pending;
    expect(root.innerHTML).toContain("Membres du studio");
    expect(root.innerHTML).not.toContain("ds-skeleton");
  });

  it("annonce l'erreur, replie le détail et relance au clic sur Réessayer", async () => {
    mocks.fetchIdentity.mockResolvedValue(IDENTITY);
    mocks.listStudioMembers.mockRejectedValueOnce(
      new ApiError({ status: 500, errorCode: "internal_error", message: "HTTP 500", serverVersion: null }),
    );
    const root = document.createElement("div");

    await renderAccounts(root, ctx);

    expect(root.innerHTML).toContain("Impossible de charger cette page");
    expect(root.innerHTML).toContain("La liste des membres n'a pas pu être lue");
    expect(root.innerHTML).toContain("Réessayer");
    expect(root.innerHTML).toContain("<details");
    expect(root.innerHTML).toContain("Voir le détail");
    expect(root.innerHTML).toContain("HTTP 500");
    expect(root.querySelector("details")?.open).toBe(false);
    // Aucun popup natif : la relance est un bouton de la page.
    expect(root.querySelector("[data-accounts-retry]")).not.toBeNull();

    mocks.listStudioMembers.mockResolvedValueOnce([MEMBER]);
    root.querySelector<HTMLButtonElement>("[data-accounts-retry]")!.click();

    await vi.waitFor(() => expect(root.innerHTML).toContain("Membres du studio"));
    expect(root.innerHTML).not.toContain("Impossible de charger cette page");
  });

  it("pagine l'annuaire de l'instance avec le total serveur", async () => {
    mocks.fetchIdentity.mockResolvedValue({ ...IDENTITY, role: "admin" });
    mocks.listStudioMembers.mockResolvedValue([MEMBER]);
    const user = (n: number) => ({ id: `u-${n}`, email: `u${n}@example.test`, display_name: `U${n}`, role: "developer", status: "active" });
    mocks.directoryPage.mockResolvedValueOnce({ users: Array.from({ length: 50 }, (_, i) => user(i)), total: 51 });
    mocks.directoryPage.mockResolvedValueOnce({ users: [user(50)], total: 51 });
    const root = document.body.appendChild(document.createElement("div"));

    await renderAccounts(root, ctx, "u");

    expect(mocks.directoryPage).toHaveBeenLastCalledWith(ctx.client, "u", 50, 0);
    expect(root.textContent).toContain("Comptes 1–50 sur 51");
    expect(root.querySelector<HTMLButtonElement>('[data-directory-page="0"]')?.disabled).toBe(true);
    root.querySelector<HTMLButtonElement>('[data-directory-page="50"]')!.click();

    await vi.waitFor(() => expect(root.textContent).toContain("Comptes 51–51 sur 51"));
    expect(mocks.directoryPage).toHaveBeenLastCalledWith(ctx.client, "u", 50, 50);
    expect(root.querySelector<HTMLButtonElement>('[data-directory-page="100"]')?.disabled).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(root.querySelector('[data-directory-page="0"]')));
    root.remove();
  });

  it("revient à la dernière page quand la page demandée est devenue vide", async () => {
    mocks.fetchIdentity.mockResolvedValue({ ...IDENTITY, role: "admin" });
    mocks.listStudioMembers.mockResolvedValue([MEMBER]);
    const user = (n: number) => ({ id: `u-${n}`, email: `u${n}@example.test`, display_name: `U${n}`, role: "developer", status: "active" });
    mocks.directoryPage.mockResolvedValueOnce({ users: [], total: 50 });
    mocks.directoryPage.mockResolvedValueOnce({ users: Array.from({ length: 50 }, (_, i) => user(i)), total: 50 });
    const root = document.createElement("div");

    await renderAccounts(root, ctx, "", "", 50);

    expect(mocks.directoryPage).toHaveBeenLastCalledWith(ctx.client, "", 50, 0);
    expect(root.querySelector("[data-directory-page]")).toBeNull();
  });
});
