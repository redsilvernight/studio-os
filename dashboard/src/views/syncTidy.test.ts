// @vitest-environment happy-dom
import { beforeEach, expect, test } from "vitest";
import { button, dialog, openPage, press, root, sent } from "../testSupport/syncPage";
import { PROJECT_ID, syncPreview } from "../testSupport/syncFixtures";
import { resetSyncFactsForTests } from "../syncFacts";
import { renderSyncTidy } from "./syncTidy";

beforeEach(() => {
  document.body.innerHTML = "<main></main>";
  resetSyncFactsForTests();
});
const open = (over = {}) =>
  openPage((node, platform) => renderSyncTidy(node, PROJECT_ID, platform), { "sync.migration_preview": syncPreview(), ...over });
const text = (): string => root().textContent ?? "";
const EMPTY = syncPreview({ steps: [], writes: 0, total: 0, entry_files: [], undo_available: true });

test("l'aperçu dit ce qui part, ce qui se range, ce qui ne bouge pas", async () => {
  await open();
  for (const part of ["À retirer du projet", "À mettre en place dans le projet", "À mettre à jour sur votre compte", "rien ne bouge", "Aucun mot de passe"])
    expect(text()).toContain(part);
  expect(button("Copier le message").dataset["arg"]).toContain(".claude/rules/git-flow.md");
  expect(button("Copier le message").dataset["arg"]).not.toContain("maison.md");
});

test("appliquer : accord, empreinte de la liste affichée, puis retour arrière possible", async () => {
  const { calls, answers } = await open({ "sync.migration_apply": { files: ["a", "b", "c"], left: [], notices: [] }, "sync.migration_undo": { files: ["a"], left: ["b"] } });
  await press("Appliquer…");
  await press("Annuler", dialog());
  expect(sent(calls, "sync.migration_apply")).toEqual([]);
  await press("Appliquer…");
  answers["sync.migration_preview"] = EMPTY;
  await press("Appliquer", dialog());
  expect(sent(calls, "sync.migration_apply")).toEqual([{ workspace_id: PROJECT_ID, fingerprint: "a".repeat(64), confirmed: true }]);
  expect(text()).toContain("Les fichiers sont rangés");
  expect(button("Appliquer…")).toBeUndefined();
  await press("Remettre comme avant…");
  await press("Remettre comme avant", dialog());
  expect(sent(calls, "sync.migration_undo")).toHaveLength(1);
  expect(text()).toContain("Les fichiers sont remis comme avant");
  expect(text()).toContain("Ce qui n'a pas changé");
});

test("un rangement partiel ou arrêté ne passe jamais pour terminé", async () => {
  const { answers } = await open({ "sync.migration_apply": { files: ["a"], left: ["menu/x"], notices: [] } });
  await press("Appliquer…");
  await press("Appliquer", dialog());
  expect(text()).toContain("Le rangement n'est pas complet");
  expect(text()).toContain("menu/x");
  answers["sync.migration_apply"] = { error: "invalid_request", details: { reason: "migration_refused" } };
  await press("Appliquer…");
  await press("Appliquer", dialog());
  expect(text()).toContain("L'opération s'est arrêtée");
  expect(text()).not.toContain("Les fichiers sont rangés");
});

test("rien à ranger, mots de passe trouvés, aperçu refusé", async () => {
  await open({ "sync.migration_preview": { ...EMPTY, findings: ["notes.md, ligne 4 : texte qui ressemble à une clé"] } });
  expect(text()).toContain("déjà rangés");
  expect(text()).toContain("À vérifier");
  document.body.innerHTML = "<main></main>";
  await open({ "sync.migration_preview": { error: "internal_error" } });
  expect(text()).toContain("L'aperçu n'a pas pu être préparé");
});
