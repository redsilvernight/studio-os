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
  searchUsers: vi.fn(),
  searchStudioMembers: vi.fn(),
}));

vi.mock("../identityApi", () => ({ fetchIdentity: mocks.fetchIdentity }));
vi.mock("../studioStore", () => ({
  getActiveStudio: mocks.getActiveStudio,
  activeStudioRole: () => "owner",
  setStudios: mocks.setStudios,
}));
vi.mock("../membersApi", () => ({
  searchUsers: mocks.searchUsers,
  searchStudioMembers: mocks.searchStudioMembers,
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
});
