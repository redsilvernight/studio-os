import { describe, expect, it } from "vitest";
import { ApiError, parseErrorBody, type StudioClient } from "../api";
import { describeError } from "../ui";
import { decisionHtml, type Decision } from "./decisionsV2";
import { fetchFoundational, foundationalActionsHtml, foundationalDialog, foundationalLossNotice, foundationalPanelHtml } from "./foundationalDecisions";

const P1 = "11111111-2222-4333-8444-555555555555";
const P2 = "22222222-2222-4333-8444-555555555555";
const ADMIN = { canPropose: true, canValidate: true };
const MEMBER = { canPropose: true, canValidate: false };
const READER = { canPropose: false, canValidate: false };

function decision(over: Partial<Decision> = {}): Decision {
  return {
    id: "d1", readable_id: "DEC-0001", project_id: P1, task_id: null, title: "Titre", body: "Corps", status: "accepted",
    proposed_by_type: "user", proposed_by_id: "u1", created_at: "2026-10-20T09:00:00Z", ...over,
  } as Decision;
}
const validated = (over: Partial<Decision> = {}): Decision =>
  decision({ foundational_status: "validated", foundational_summary: "Résumé", foundational_validated_by: "u1", foundational_validated_at: "2026-10-21T09:00:00Z", ...over });
const proposed = (over: Partial<Decision> = {}): Decision => decision({ foundational_status: "proposed", foundational_summary: "Projet de résumé", ...over });
const actions = (d: Decision, rights = ADMIN): string[] =>
  [...foundationalActionsHtml(d, rights).matchAll(/data-foundational="(\w+)"/g)].map((match) => match[1] ?? "");

describe("actions sur une décision fondatrice", () => {
  it("propriétaire ou administrateur : valider, modifier et retirer selon le niveau", () => {
    expect(actions(decision())).toEqual(["validate"]);
    expect(actions(proposed())).toEqual(["validate", "withdraw"]);
    expect(actions(validated())).toEqual(["validate", "withdraw"]);
    expect(actions(decision({ status: "proposed" }))).toEqual(["propose"]);
    expect(actions(proposed({ status: "proposed" }))).toEqual(["propose", "withdraw"]);
  });

  it("membre : proposer seulement ; lecture seule : rien", () => {
    expect(actions(decision(), MEMBER)).toEqual(["propose"]);
    expect(actions(proposed(), MEMBER)).toEqual(["propose"]);
    expect(actions(validated(), MEMBER)).toEqual([]);
    expect(foundationalActionsHtml(decision(), READER)).toBe("");
  });

  it("décision refusée ou remplacée : aucune action", () => {
    expect(actions(decision({ status: "refused" }))).toEqual([]);
    expect(actions(decision({ status: "superseded" }))).toEqual([]);
  });

  it("l'historique porte la pastille et n'offre rien sans droits transmis", () => {
    const html = decisionHtml(validated(), true, true);
    expect(html).toContain(">Fondatrice<");
    expect(html).not.toContain("data-foundational=");
  });
});

describe("lecture des fondatrices", () => {
  const client = (status: number, data: unknown, calls: unknown[] = []): StudioClient => ({
    GET: async (path: string, options: unknown) => {
      calls.push([path, options]);
      return status === 200 ? { response: { ok: true, status }, data } : { response: { ok: false, status }, error: data };
    },
  }) as unknown as StudioClient;

  it("demande le filtre au serveur, avec le projet ouvert s'il y en a un", async () => {
    const calls: unknown[] = [];
    const list = [validated(), proposed({ id: "d2", project_id: null })];
    expect(await fetchFoundational(client(200, list, calls), P1)).toEqual(list);
    await fetchFoundational(client(200, [], calls));
    expect(calls).toEqual([
      ["/api/v1/decisions", { params: { query: { foundational: true, project_id: P1 } } }],
      ["/api/v1/decisions", { params: { query: { foundational: true } } }],
    ]);
  });

  it("filtre ignoré par le serveur, ou lecture refusée : une erreur, jamais une liste", async () => {
    await expect(fetchFoundational(client(200, [validated(), decision({ id: "d2" })]))).rejects.toThrow("doit être mis à jour");
    await expect(fetchFoundational(client(503, { detail: "indisponible" }))).rejects.toBeInstanceOf(ApiError);
  });
});

describe("onglet Fondatrices", () => {
  it("compte les seules validées, par portée, le studio d'abord", () => {
    const html = foundationalPanelHtml([validated(), validated({ id: "d2" }), proposed({ id: "d3" }), validated({ id: "d4", project_id: null })], ADMIN);
    expect([...html.matchAll(/class="ds-progress-label">([^<]+)</g)].map((match) => match[1])).toEqual(["1 sur 10 décisions validées", "2 sur 10 décisions validées"]);
    expect(html).toContain('aria-label="Décisions fondatrices : Tout le studio"');
    expect(html.indexOf("Tout le studio")).toBeLessThan(html.indexOf("2 sur 10"));
    expect(html).toContain("rappelée à chaque agent au début de chaque tâche");
  });

  it("dans un projet : ce projet même vide, jamais les autres", () => {
    const html = foundationalPanelHtml([validated({ project_id: P2 })], MEMBER, P1);
    expect(html).toContain("Ce projet");
    expect(html.match(/>0 sur 10/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain('data-id="d1"');
  });

  it("limite atteinte annoncée, contenu échappé", () => {
    const full = Array.from({ length: 10 }, (_, index) => validated({ id: `d${index}`, foundational_summary: "<img src=x>" }));
    const html = foundationalPanelHtml(full, ADMIN, P1);
    expect(html).toContain("La limite est atteinte");
    expect(html).not.toContain("<img");
  });
});

describe("textes", () => {
  it("le bouton et la modale disent la même chose ; le bouton nomme la décision", () => {
    for (const d of [decision(), proposed(), validated(), decision({ status: "proposed" }), proposed({ status: "proposed" })]) {
      const buttons = [...foundationalActionsHtml(d, ADMIN).matchAll(/data-foundational="(\w+)"[^>]*aria-label="([^"]+)">([^<]+)</g)];
      expect(buttons.length).toBeGreaterThan(0);
      for (const [, action, name, label] of buttons) {
        expect(foundationalDialog(action as "propose" | "validate" | "withdraw", d).title).toBe(label);
        expect(name).toBe(`${label} : Titre`);
      }
    }
  });

  it("la modale part du résumé proposé ; un retrait n'en demande pas", () => {
    expect(foundationalDialog("validate", proposed()).summary).toBe("Projet de résumé");
    expect(foundationalDialog("propose", decision()).summary).toBe("");
    expect(foundationalDialog("withdraw", validated()).summary).toBeUndefined();
    expect(foundationalDialog("validate", decision({ project_id: null })).effect).toContain("tous les projets du studio");
  });

  it("perte du niveau annoncée seulement si la décision en a un", () => {
    expect(foundationalLossNotice(validated())).toContain("perdra ce niveau");
    expect(foundationalLossNotice(proposed())).toContain("sera annulée");
    expect(foundationalLossNotice(decision())).toBe("");
    expect(foundationalLossNotice(undefined)).toBe("");
  });

  it("refus du serveur traduits", () => {
    const text = (status: number, detail: unknown): string => describeError(new ApiError(parseErrorBody(status, { detail })));
    expect(text(409, { error_code: "foundational_limit_reached", limit: 10, scope: "project" })).toContain("Ce projet a déjà 10 décisions fondatrices");
    expect(text(409, { error_code: "foundational_limit_reached", limit: 10, scope: "studio" })).toContain("Le studio a déjà 10");
    expect(text(403, { error_code: "foundational_requires_user_session", action: "validate" })).toContain("connectez-vous avec votre compte");
    expect(text(409, { error_code: "invalid_foundational_transition" })).toContain("a changé entre-temps");
  });
});
