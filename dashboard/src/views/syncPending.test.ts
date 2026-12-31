// @vitest-environment happy-dom
import { beforeEach, expect, test } from "vitest";
import type { SyncPending, SyncSending } from "../platform/generated/local-contracts.generated";
import { forgetSyncFacts } from "../syncFacts";
import { button, dialog, openPage, press, root, sent, shiftTabStaysInDialog } from "../testSupport/syncPage";
import { renderSyncPending } from "./syncPending";

beforeEach(() => {
  document.body.innerHTML = '<div id="ds-toast-region"></div><main></main>';
  forgetSyncFacts();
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
  expect(text()).toContain("4 envois appartiennent à un autre compte");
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
