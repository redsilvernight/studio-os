/**
 * A3 — Comptes : DOM-free (vitest, node), assertions sur les chaînes et sur
 * les appels de l'API cliente.
 */
import { describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { applyAccountAction, listUserMemberships } from "../accountsApi";
import type { DirectoryUser } from "../membersApi";
import { parseRoute } from "../router";
import { shellNavGroups } from "../shell";
import { pageHtml, teamRestrictedHtml, accountsTableHtml, membershipsHtml, studioTeamHtml } from "./accounts";
import type { StudioInvitation, StudioMember, StudioRole } from "../studioLifecycleApi";

const SELF = "aaaaaaaa-0000-4111-8111-000000000001";
const OTHER = "bbbbbbbb-0000-4111-8111-000000000002";
const P = "11111111-2222-4333-8444-555555555555";

const user = (id: string, status: DirectoryUser["status"], name = "Ada"): DirectoryUser => ({
  id,
  display_name: name,
  email: `${name.toLowerCase()}@example.test`,
  role: "developer",
  status,
  created_at: "2026-09-25T10:00:00Z",
  updated_at: "2026-09-25T10:00:00Z",
  version: 1,
});

describe("vue Comptes", () => {
  it("a sa route et son entrée de navigation", () => {
    expect(parseRoute("#/reglages/equipe-acces")).toEqual({ name: "accounts" });
    expect(parseRoute("#/reglages/equipe-acces/x")).toEqual({ name: "notFound", hash: "#/reglages/equipe-acces/x" });
    const labels = shellNavGroups({ name: "accounts" }).flatMap((g) => g.items.filter((i) => i.active).map((i) => i.label));
    expect(labels).toEqual(["Réglages"]);
  });

  it("explique la restriction admin sans rien lister", () => {
    const html = teamRestrictedHtml();
    expect(html).toContain("réservée aux administrateurs du studio");
    expect(html).not.toContain("<table");
  });

  it("affiche l'état en français et les actions adaptées, jamais sur son propre compte", () => {
    const html = accountsTableHtml(
      [user(SELF, "active", "Moi"), user(OTHER, "disabled", "Dora"), user("c", "pending", "Pia")],
      SELF,
    );
    expect(html).toContain("Actif");
    expect(html).toContain("Désactivé");
    expect(html).toContain("En attente de vérification");
    expect(html).toContain("Votre compte");
    expect(html).not.toContain(`data-account-action="disable" data-user="${SELF}"`);
    expect(html).toContain(`data-account-action="enable" data-user="${OTHER}"`);
    expect(html).toContain(`data-account-action="disable" data-user="c"`);
    expect(html).not.toMatch(/\b(pending|active|disabled)\b(?![-"])/);
  });

  it("montre un état vide explicite pour un compte sans accès", () => {
    expect(membershipsHtml([])).toContain("Aucun projet accessible");
    const html = membershipsHtml([
      { project_id: P, user_id: OTHER, granted_by_user_id: null, created_at: "2026-09-25T10:00:00Z" },
    ]);
    expect(html).toContain(`#/projets/${P}/equipe`);
  });

  it("lit le rôle serveur developer comme « Membre » en mode Simple", () => {
    const html = accountsTableHtml([user(OTHER, "active", "Dora")], SELF);
    expect(html).toContain("<td>Membre</td>");
    expect(html).not.toContain("Développeur");
  });
});

describe("transfert de propriété (fiche E4)", () => {
  const teamMember = (user_id: string, role: StudioRole, display_name: string): StudioMember => ({
    studio_id: "s1",
    user_id,
    role,
    granted_by_user_id: null,
    created_at: "2026-09-25T10:00:00Z",
    display_name,
    email: `${display_name.toLowerCase()}@example.test`,
  });
  const members = [
    teamMember(SELF, "owner", "Moi"),
    teamMember("admin-1", "admin", "Alice"),
    teamMember("member-1", "member", "Bob"),
  ];
  const options = { selfId: SELF, canManage: true, isOwner: true, studioName: "Atelier", seatsTotal: 5 };

  it("propose le transfert au propriétaire, sur les administrateurs seulement", () => {
    const html = studioTeamHtml(members, [], options);
    expect(html).toContain('data-member-transfer="admin-1"');
    expect(html).toContain("Transférer la propriété");
    expect(html).not.toContain('data-member-transfer="member-1"');
    expect(html).not.toContain(`data-member-transfer="${SELF}"`);
  });

  it("affiche l'activité fournie aux gestionnaires et la vérification en attente", () => {
    const html = studioTeamHtml(
      [
        { ...teamMember("admin-1", "admin", "Alice"), active_session_count: 2, device_count: 1 },
        { ...teamMember("member-1", "member", "Bob"), status: "pending", active_session_count: null, device_count: null },
      ],
      [],
      options,
    );
    expect(html).toContain("2 sessions en cours · 1 appareil");
    expect(html).toContain("En attente de vérification");
    expect(html.match(/en cours/g)).toHaveLength(1);
  });

  it("ne propose aucun transfert quand on n'est pas propriétaire", () => {
    const html = studioTeamHtml(members, [], { ...options, isOwner: false });
    expect(html).not.toContain("data-member-transfer");
    // Le changement de rôle et le retrait restent possibles pour un administrateur.
    expect(html).toContain('data-member-role="admin-1"');
    expect(html).toContain('data-member-remove="member-1"');
  });

  it("un membre sans droit de gestion ne voit aucun contrôle", () => {
    const html = studioTeamHtml(members, [], { ...options, canManage: false, isOwner: false, role: "member" });
    expect(html).not.toContain("data-member-role");
    expect(html).not.toContain("data-member-remove");
    expect(html).not.toContain("data-member-transfer");
    expect(html).not.toContain("Inviter");
    expect(html).toContain("Vous êtes Membre : vous voyez l'équipe, sans pouvoir la gérer.");
  });

  it("en lecture seule, le dit sans promettre l'invitation", () => {
    const alone = studioTeamHtml([teamMember(SELF, "viewer", "Moi")], [], {
      ...options,
      canManage: false,
      isOwner: false,
      role: "viewer",
    });
    expect(alone).toContain("Vous êtes en lecture seule");
    expect(alone).toContain("Personne d'autre n'est encore membre de ce studio.");
    expect(alone).not.toContain("Inviter");
  });

  it("liste les invités sans rien inventer quand il n'y a personne d'autre", () => {
    const alone = studioTeamHtml([teamMember(SELF, "owner", "Moi")], [], options);
    expect(alone).toContain("Vous êtes seul(e) dans ce studio");
  });

  it("compte les places du studio dans l'en-tête", () => {
    const invitations: StudioInvitation[] = [];
    expect(studioTeamHtml(members, invitations, options)).toContain("3 sur 5 places");
  });

  it("n'écrit le rôle du propriétaire qu'une seule fois", () => {
    const html = studioTeamHtml(members, [], options);
    expect(html.match(/Propriétaire/g) ?? []).toHaveLength(1);
  });
});

describe("sous-titre de la page (fiche E4)", () => {
  it("nomme le studio, avec repli neutre", () => {
    expect(pageHtml("", "Atelier Lune")).toContain("Qui peut faire quoi dans Atelier Lune.");
    expect(pageHtml("")).toContain("Qui peut faire quoi dans ce studio.");
  });
});

describe("API Comptes", () => {
  it("appelle la route d'action et renvoie le compte mis à jour", async () => {
    const POST = vi.fn().mockResolvedValue({ data: user(OTHER, "disabled"), response: { ok: true, status: 200 } });
    const client = { POST } as unknown as StudioClient;
    for (const action of ["disable", "enable", "revoke-sessions"] as const) {
      await applyAccountAction(client, OTHER, action);
      expect(POST).toHaveBeenLastCalledWith(`/api/v1/users/{user_id}/${action}`, {
        params: { path: { user_id: OTHER } },
      });
    }
  });

  it("remonte le refus serveur comme erreur typée", async () => {
    const GET = vi.fn().mockResolvedValue({
      error: { detail: { error_code: "forbidden" } },
      response: { ok: false, status: 403 },
    });
    await expect(listUserMemberships({ GET } as unknown as StudioClient, OTHER)).rejects.toMatchObject({
      status: 403,
      errorCode: "forbidden",
    });
  });
});
