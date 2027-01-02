// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthIdentity } from "../identityApi";
import type { Improvement, ImprovementAccountView } from "../improvementsApi";
import * as studioStore from "../studioStore";
import { accountHtml, trialHtml, cardHtml, detailHtml, usd } from "./suggestions";

const me = { user_id: "u1", role: "developer" } as AuthIdentity;
const row = (extra: Partial<Improvement> = {}): Improvement =>
  ({
    id: "i1", version: 1, scope: "user", state: "proposed", action: "delete_definition", cause: "c", title: "<b>Titre</b>", summary: "S", risk: "low",
    evidence: { window_days: 30, occurrences: 3, sessions: 2, avoidable_usd: null }, spent_usd: null, expected_gain_usd_30d: null, repayment_days: null,
    change: { action: "delete_definition", kind: "rule", stable_key: "k", base_version: 1 }, approvals: [], approvals_required: 1,
    review: { warning_terms: [], affected_definitions: [], base_changed: false, refusal: null, comparisons: [], affected_members: 1, affected_machines: 0, missing_approvals: 1, possible_approvers: [] },
    ...extra,
  }) as Improvement;
const dom = (html: string): HTMLElement => {
  document.body.innerHTML = html;
  return document.body;
};
const acts = (html: string): string[] => [...dom(html).querySelectorAll<HTMLElement>("[data-sugg-act]:not([disabled])")].map((node) => node.dataset["suggAct"] ?? "");

beforeEach(() => {
  vi.spyOn(studioStore, "activeStudioRole").mockReturnValue("member");
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("suggestions", () => {
  it("un montant inconnu n'est jamais zéro", () => {
    expect(usd(null)).toBe("inconnu");
    expect(usd("0")).toBe("0,00 $");
  });

  it("échappe les textes reçus", () => {
    expect(dom(cardHtml(row())).querySelector("h3 b")).toBeNull();
  });

  it("offre les décisions de l'état, et rien une fois validée", () => {
    expect(acts(detailHtml(row(), me))).toEqual(["approve", "edit", "refuse", "defer", "share"]);
    expect(acts(detailHtml(row({ state: "deferred" }), me))).toEqual(["reopen", "edit", "refuse", "defer", "share"]);
    expect(acts(detailHtml(row({ state: "approved" }), me))).toEqual([]);
  });

  it("bloque l'accord, pas les autres décisions, si la base a changé", () => {
    const html = detailHtml(row({ review: { ...row().review!, base_changed: true } }), me);
    expect(acts(html)).not.toContain("approve");
    expect(acts(html)).toContain("refuse");
    expect(html).toContain("Validation impossible");
  });

  it("un lecteur et un simple membre du studio ne décident pas", () => {
    expect(acts(detailHtml(row(), { ...me, role: "readonly" } as AuthIdentity))).toEqual([]);
    expect(acts(detailHtml(row({ scope: "studio" }), me))).toEqual([]);
    vi.mocked(studioStore.activeStudioRole).mockReturnValue("admin");
    expect(acts(detailHtml(row({ scope: "studio" }), me))).toEqual(["approve", "edit", "refuse", "defer"]);
  });

  it("des droits illisibles ne sont pas une lecture seule", () => {
    expect(detailHtml(row(), null)).toContain("Vos droits n'ont pas pu être lus");
  });

  it("une version déjà décidée ne passe pas pour une création", () => {
    const change = { action: "new_definition_version", kind: "rule", stable_key: "k", base_version: 3, title: "T", content: { text: "Lire\u202e." }, dependencies: [{ kind: "skill", stable_key: "s", version: 2 }] };
    const html = detailHtml(row({ state: "approved", review: null, change: change as unknown as Improvement["change"] }), me);
    expect(html).not.toContain("Avant : rien.");
    expect(html).toContain("skill:s v2");
    expect(html).toContain("<mark>⟨U+202E⟩</mark>");
    const created = { ...change, action: "create_definition", base_version: null };
    expect(detailHtml(row({ state: "approved", review: null, change: created as unknown as Improvement["change"] }), me)).toContain("Avant : rien.");
  });

  it("le suivi nomme ses postes, compte les autres et prévient pour les sessions ouvertes", () => {
    const deployment = { applied_at: "2027-01-02T10:00:00Z", version: 4, previous_version: 3, own_machines: [{ name: "<b>PC</b>", state: "synced" as const }], machines: { synced: 1, conflict: 2 } };
    const html = detailHtml(row({ state: "applied", review: null, deployment }), me);
    const text = dom(html).textContent ?? "";
    expect(document.body.querySelector("li b")).toBeNull();
    expect(text).toContain("Version 4 active");
    expect(text).toContain("à la place de la version 3");
    expect(text).toContain("<b>PC</b> : à jour");
    expect(text).toContain("2 postes : modifié sur le poste");
    expect(text).toContain("garde l'ancien contexte");
    const alone = { ...deployment, version: null, own_machines: [], machines: {} };
    expect(dom(detailHtml(row({ state: "applied", review: null, deployment: alone }), me)).textContent).toContain("peut être réactivée");
    expect(detailHtml(row(), me)).not.toContain("<h4>Application</h4>");
  });

  it("une validation en attente dit qui agit, et un échec dit pourquoi", () => {
    const local = { action: "local_setting", hook_key: "k", setting: "disable", machine_id: "m" } as unknown as Improvement["change"];
    const waiting = row({ state: "approved", action: "local_setting", review: null, change: local });
    expect(detailHtml(waiting, me)).toContain("Sans réponse en 7 jours");
    const url = "https://github.com/studio/game/pull/3";
    const patch = { action: "repository_pr", branch: "task/a", base_commit: "0", diff: "x" } as unknown as Improvement["change"];
    const opened = row({ state: "approved", action: "repository_pr", review: null, change: patch, pull_request_url: url });
    expect(dom(detailHtml(opened, me)).querySelector("a")?.getAttribute("href")).toBe(url);
    expect(acts(detailHtml(opened, me))).toEqual(["refuse"]);
    expect(acts(detailHtml(waiting, me))).toEqual([]);
    expect(detailHtml({ ...opened, pull_request_url: "javascript:alert(1)" }, me)).not.toContain("<a ");
    expect(cardHtml(row({ state: "failed", state_reason: "file_modified" }))).toContain("rien n'a été écrasé");
    expect(cardHtml(row({ state: "refused", state_reason: "Pas utile" }))).toContain("Pas utile");
  });

  it("un résultat se lit avec son intervalle, et s'annule une seule fois", () => {
    const result = { measured_at: "2027-01-31T00:00:00Z", stage_days: 30, window_days: 30, verdict: "degraded", attributable: false, cause: { before: 20, after: 18, low: 0.2, high: 0.9 } } as Improvement["result"];
    const worse = row({ state: "inconclusive", state_reason: "degraded_not_attributable", review: null, result });
    expect(detailHtml(worse, me)).toContain("entre +20 % et +90 % (20 avant, 18 après)");
    expect(detailHtml(worse, me)).toContain("aucun gain n'est compté");
    expect(cardHtml(worse)).toContain("Dégradation mesurée");
    expect(acts(detailHtml(worse, me))).toEqual(["revert"]);
    const asked = row({ state: "applied", action: "local_setting", review: null, revert_requested_at: "2027-01-31T00:00:00Z" });
    expect(acts(detailHtml(asked, me))).toEqual([]);
    expect(detailHtml(asked, me)).toContain("Annulation demandée");
    expect(acts(detailHtml({ ...asked, revert_pull_request_url: "https://github.com/o/r/pull/2" }, me))).toEqual(["revert"]);
    expect(acts(detailHtml(row({ state: "reverted", review: null }), me))).toEqual([]);
    const gain = row({ state: "confirmed", review: null, measured_gain_usd_30d: "3.10" });
    expect(cardHtml(gain)).toContain("3,10 $");
  });

  it("le compte distingue studio, abonnement et arrêt à lever", () => {
    const totals = { suggestions: 2, spent_usd: "8.45", unknown_costs: 1, expected_gain_usd_30d: "0", unknown_gains: 2, measured_gain_usd_30d: "0" };
    expect(accountHtml(totals, null)).toContain("8,45 $, plus 1 coût inconnu");
    expect(accountHtml(totals, null)).toContain("inconnu (2 gains inconnus)");
    expect(accountHtml({ ...totals, spent_usd: "0" }, null)).toContain("inconnu (1 coût inconnu)");
    expect(accountHtml(totals, null)).toContain("Studi'OS Desktop");
    const account = { periods: [], laboratory_usd: "0", analyses_blocked_by: "stopped" } as unknown as ImprovementAccountView;
    expect(dom(accountHtml(totals, account)).querySelector("[data-sugg-resume]")).not.toBeNull();
    expect(dom(accountHtml(totals, { ...account, analyses_blocked_by: "daily_limit" })).querySelector("[data-sugg-resume]")).toBeNull();
    expect(dom(accountHtml(totals, account)).querySelector('[data-sugg-analyst="on"]')?.textContent).toBe("Autoriser");
    expect(dom(accountHtml(totals, { ...account, analyst_enabled: true })).querySelector('[data-sugg-analyst="off"]')?.textContent).toBe("Désactiver");
  });

  it("un texte proposé se lit avant d'être autorisé", () => {
    const trial = { id: "t1", kind: "rule", stable_key: "code", scope: "studio", is_new: false, title: "<b>T</b>", summary: "s", risk: "high", before: "a\n", after: "b\u202e\n", estimated_usd: "1.66", expires_at: "2027-02-01T00:00:00Z", accepted: false } as const;
    const box = dom(trialHtml(trial));
    expect(box.textContent).toContain("1,66");
    expect(box.textContent).toContain("exécute du code");
    expect(box.querySelector("b")).toBeNull();
    expect(box.innerHTML).toContain("⟨U+202E⟩");
    expect(box.textContent).toContain("pour tout le studio");
    const empty = ["\ufe0f", "\u{e0101}", "\u3164", "\u2800"].map((char) => dom(trialHtml({ ...trial, after: `a${char}\n` })).querySelectorAll("mark").length);
    expect(empty).toEqual([1, 1, 1, 1]);
    expect(dom(trialHtml({ ...trial, after: "⚠️\n" })).querySelector("mark")).toBeNull();
    const answers = (html: string): string[] => [...dom(html).querySelectorAll("[data-sugg-trial-answer]")].map((button) => button.textContent ?? "");
    expect(answers(trialHtml(trial))).toEqual(["Autoriser l'essai", "Refuser"]);
    expect(answers(trialHtml({ ...trial, accepted: true }))).toEqual(["Annuler l'essai"]);
  });
});
