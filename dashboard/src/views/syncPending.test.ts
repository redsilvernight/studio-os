// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as desktopShell from "../desktopShell";
import { loadOnboardingState } from "../onboarding/state";
import type { SyncPending, SyncSending } from "../platform/generated/local-contracts.generated";
import { forgetSyncFacts } from "../syncFacts";
import { button, dialog, openPage, press, root, sent, shiftTabStaysInDialog } from "../testSupport/syncPage";
import { renderSyncPending } from "./syncPending";

beforeEach(() => {
  document.body.innerHTML = '<div id="ds-toast-region"></div><main></main>';
  forgetSyncFacts();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  location.hash = "";
});
const sending = (over: Partial<SyncSending>): SyncSending => ({
  id: "n1", kind: "note", label: "note", title: "Idées", content: "clé : abc", created_at: "2026-10-05T10:00:00Z", status: "failed", reason: "secret", ...over,
});
const open = (over: Partial<SyncPending> = {}, answers = {}) => {
  const pending = { sendings: [], waiting: 0, failed: 0, ...over };
  return openPage(renderSyncPending, { "sync.pending": pending, "sync.pending_action": pending, "sync.legacy_action": { files: ["exports/x.json"] }, ...answers });
};
const text = (): string => root().textContent ?? "";
const type = (selector: string, value: string): void => {
  const field = dialog().querySelector<HTMLInputElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

test("tout est transmis, ou la liste est illisible : jamais l'un pour l'autre", async () => {
  await open();
  expect(text()).toContain("Tout est transmis");
  document.body.innerHTML = "<main></main>";
  await open({}, { "sync.pending": { error: "internal_error" } });
  expect(text()).toContain("ne peut pas être lue");
  expect(text()).not.toContain("Tout est transmis");
});

test("les envois en attente sont nommés sans terme technique et se relancent", async () => {
  const { calls } = await open({
    waiting: 2,
    sendings: [
      sending({ id: "e", kind: "event", label: "task.completed", title: null, status: "waiting", reason: null }),
      sending({ id: "f", kind: "file", label: "video.mp4 : 62 % envoyés", title: null, status: "waiting", reason: null }),
    ],
  });
  expect(text()).toContain("Compte-rendu d'activité");
  expect(text()).not.toContain("task.completed");
  expect(text()).toContain("62 % envoyés · reprend où il s'était arrêté");
  await press("Envoyer maintenant");
  expect(sent(calls, "sync.pending_action")).toEqual([{ action: "send", confirmed: true }]);
});

test("une note refusée pour un mot de passe ne repart pas sans correction", async () => {
  const { calls } = await open({ failed: 1, sendings: [sending({})] });
  await press("Corriger la note");
  expect(button("Renvoyer", dialog()).disabled).toBe(true);
  type("textarea", "sans clé");
  await press("Renvoyer", dialog());
  expect(sent(calls, "sync.pending_action")).toEqual([{ action: "retry", id: "n1", title: "Idées", content: "sans clé", confirmed: true }]);
});

test("un conflit de note : rien de coché d'avance, puis le choix part", async () => {
  const { calls } = await open({ failed: 1, sendings: [sending({ reason: "conflict" })] });
  await press("Choisir");
  expect(dialog().querySelector("pre")!.getAttribute("role")).toBe("region");
  expect(dialog().querySelector("pre")!.getAttribute("aria-label")).toBe("Mon texte");
  expect(dialog().querySelector("input:checked")).toBeNull();
  expect(button("Valider", dialog()).disabled).toBe(true);
  dialog().querySelector<HTMLInputElement>("input[value=mine]")!.click();
  await press("Valider", dialog());
  expect(sent(calls, "sync.pending_action")).toEqual([{ action: "retry", id: "n1", confirmed: true }]);
});

test("le choix d'une note sans texte garde le focus depuis un bouton radio", async () => {
  await open({ failed: 1, sendings: [sending({ reason: "conflict", content: null })] });
  await press("Choisir");
  expect(shiftTabStaysInDialog()).toBe(true);
});

test("supprimer un envoi demande un accord", async () => {
  const { calls } = await open({ failed: 1, sendings: [sending({ reason: "access" })] });
  await press("Supprimer…");
  await press("Garder", dialog());
  expect(sent(calls, "sync.pending_action")).toEqual([]);
  await press("Supprimer…");
  await press("Supprimer définitivement", dialog());
  expect(sent(calls, "sync.pending_action")).toEqual([{ action: "discard", id: "n1", confirmed: true }]);
});

test("autre compte, et anciens envois effacés seulement après le mot", async () => {
  const { calls } = await open({ other_accounts: 4, legacy: 7 });
  expect(text()).toContain("4 envois appartiennent à un autre compte ou à une ancienne machine");
  expect(text()).toContain("S'ils viennent d'une ancienne machine, changer de compte ne suffit pas.");
  await press("Enregistrer dans un fichier");
  await press("Supprimer…");
  type("input", "suppr");
  expect(button("Supprimer définitivement", dialog()).disabled).toBe(true);
  type("input", "Supprimer");
  await press("Supprimer définitivement", dialog());
  expect(sent(calls, "sync.legacy_action")).toEqual([{ action: "export" }, { action: "discard", confirmation: "Supprimer" }]);
});

test("un long envoi se poursuit en arrière-plan, et la page le dit", async () => {
  const event = sending({ id: "e", kind: "event", label: "x", status: "waiting", reason: null });
  const { answers } = await open({ waiting: 1, sendings: [event] });
  const underway = { sendings: [event], waiting: 1, failed: 0, sending: true };
  answers["sync.pending"] = underway;
  answers["sync.pending_action"] = underway;
  await press("Envoyer maintenant");
  expect(text()).toContain("Le reste part en arrière-plan");
  expect(button("Envoyer maintenant")).toBeUndefined();
  expect(document.getElementById("ds-toast-region")!.textContent).toContain("le reste part en arrière-plan");
});

const event = sending({ id: "e", kind: "event", label: "x", status: "waiting", reason: null });
const REFUSED = { sendings: [event], waiting: 1, failed: 0, access_expired: true };
const toast = (): string => document.getElementById("ds-toast-region")!.textContent!;

test("un accès refusé demande la reconnexion, sans dire l'envoi refusé", async () => {
  const { calls, answers } = await open(REFUSED);
  expect(text()).toContain("Cet ordinateur doit être reconnecté");
  expect(text()).toContain("Vos envois sont gardés ici. Ils partiront si vous reprenez la même machine.");
  expect(text()).not.toMatch(/Le studio l'a refusé|Envoi en cours|transmis normalement/);
  await press("Réessayer d'envoyer");
  expect(toast()).toContain("Rien n'est parti : reconnectez cet ordinateur");
  expect(toast()).not.toContain("relancés");
  // L'accès refusé avant même la relance : le même message.
  answers["sync.pending"] = { sendings: [sending({ reason: "other" })], waiting: 0, failed: 1 };
  answers["sync.pending_action"] = { error: "secret_revoked" };
  await press("Réessayer d'envoyer");
  document.getElementById("ds-toast-region")!.innerHTML = "";
  await press("Réessayer");
  expect(toast()).toContain("reconnectez cet ordinateur");
  expect(sent(calls, "identity.forget")).toEqual([]);
});

test("la reconnexion de l'ordinateur passe par l'assistant, celle du compte par la connexion", async () => {
  const profile = { profile_id: "default" };
  const { calls } = await openPage(renderSyncPending, {
    "sync.pending": REFUSED,
    "runtime.handshake": { outcome: "compatible", granted_capabilities: ["identity.enroll"] },
    "identity.get_view": { profile, secrets: [] },
    "identity.forget": { outcome: "forgotten" },
  } as never, { desktopInfo: async () => ({ peer: {} }) } as never);
  await press("Se reconnecter");
  expect(dialog().textContent).toContain("reprendre la machine");
  await press("Annuler", dialog());
  expect(loadOnboardingState().status).not.toBe("in_progress");
  await press("Se reconnecter");
  await press("Se reconnecter", dialog());
  expect(sent(calls, "identity.forget")).toEqual([{ profile }]);
  expect(loadOnboardingState()).toMatchObject({ status: "in_progress", current: "verification" });
  expect(location.hash).toBe("#/bienvenue");

  const authExpired = vi.fn();
  vi.spyOn(desktopShell, "getDesktopShell").mockReturnValue({ hooks: { authExpired }, monitor: { snapshot: () => ({ state: "auth_expired" }) }, daemon: { state: "running" } } as never);
  await press("Se reconnecter");
  expect(authExpired).toHaveBeenCalledOnce();
});

test("les envois non affichés sont comptés au singulier et au pluriel", async () => {
  await open({ waiting: 2, sendings: [event] });
  expect(text()).toContain("Et 1 autre envoi, affiché quand");
  document.body.innerHTML = "<main></main>";
  await open({ waiting: 3, sendings: [event] });
  expect(text()).toContain("Et 2 autres envois, affichés quand");
});
