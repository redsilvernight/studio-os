// @vitest-environment happy-dom
import { beforeEach, expect, test, vi } from "vitest";
import { button, dialog, openPage, press, root, sent } from "../testSupport/syncPage";
import { PROJECT_ID, syncHook, syncProject, syncState } from "../testSupport/syncFixtures";
import { forgetSyncFacts } from "../syncFacts";
import type { SyncProject } from "../platform/generated/local-contracts.generated";
import { renderSyncProject } from "./syncProject";

const library = vi.hoisted(() => ({ locks: vi.fn(), resources: vi.fn() }));
vi.mock("../libraryApi", async (load) => ({ ...(await load<object>()), listLibraryLocks: library.locks, listAllLibraryResources: library.resources }));

beforeEach(() => {
  document.body.innerHTML = "<main></main>";
  forgetSyncFacts();
  library.locks.mockResolvedValue([]);
  library.resources.mockResolvedValue([]);
});

const open = (over: Partial<SyncProject> = {}, answers = {}) =>
  openPage((node, platform) => renderSyncProject(node, PROJECT_ID, platform), {
    "sync.overview": syncState({ projects: [syncProject(over)] }),
    "project_projections.apply": { workspace_id: PROJECT_ID },
    ...answers,
  });
const text = (): string => root().textContent ?? "";
const PLAIN = { items: [{ kind: "rule" as const, stable_key: "conventions" }] };

test("un projet à jour le dit, avec ses dossiers", async () => {
  await open(PLAIN);
  expect(text()).toContain("Ce projet est à jour");
  expect(text()).toContain("2 dossiers vérifiés");
  expect(text()).toContain("Copie de travail « menu »");
  expect(text()).not.toContain("À décider");
});

test("un savoir-faire renommé annonce la commande à taper", async () => {
  await open();
  expect(text()).toContain("Dans ce projet, tapez /relire-boutique");
  expect(text()).toContain("Commun : /relire → ici : /relire-boutique");
});

test("une copie sans protection s'installe d'un bouton", async () => {
  const { calls } = await open({ checkouts: [{ name: "menu", main: false, protected: false }] });
  expect(text()).toContain("« menu » n'a pas ses protections");
  await press("Installer maintenant");
  expect(sent(calls, "project_projections.apply")).toEqual([{ workspace_id: PROJECT_ID, confirmed: true }]);
});

test("reprendre les mises à jour n'écrase jamais un fichier modifié sans accord", async () => {
  const { calls } = await open({
    checkouts: [{ name: "boutique", main: true, paused: true }],
    files: [{ path: ".claude/rules/conventions.md", kind: "rule", state: "modified", checkouts: ["boutique"] }],
  });
  expect(text()).toContain("en pause");
  await press("Reprendre les mises à jour");
  expect(dialog().textContent).toContain("conventions");
  await press("Annuler", dialog());
  expect(sent(calls, "project_projections.apply")).toEqual([]);
  await press("Reprendre les mises à jour");
  await press("Remplacer et installer", dialog());
  expect(sent(calls, "project_projections.apply")).toHaveLength(1);
});

test("un fichier modifié ouvre la même fenêtre de choix, sur le bon fichier", async () => {
  const { calls } = await open({ files: [{ path: ".claude/rules/conventions.md", kind: "rule", state: "modified", checkouts: ["boutique"] }] });
  await press("Choisir");
  expect(sent(calls, "sync.compare")[0]).toMatchObject({ target: { workspace_id: PROJECT_ID, path: ".claude/rules/conventions.md" } });
});

test("fichiers partagés : lien vers le rangement ; protections : lien vers leur page", async () => {
  await open(
    { files: [{ path: ".claude/rules/core.md", kind: "rule", state: "tracked", checkouts: ["boutique"] }] },
    { "library_hooks.list": { hooks: [syncHook("maison", { workspace_id: PROJECT_ID, state: "unapproved", approved_version: null, installed: false })], errors: [], checked_at: "2026-10-05T10:00:00Z" } },
  );
  expect([...root().querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(
    expect.arrayContaining([`#/reglages/synchronisation/projets/${PROJECT_ID}/rangement`, "#/reglages/synchronisation/protections"]),
  );
});

test("les messages du daemon sont dits sans dépôt, poste ni skill", async () => {
  await open({ notices: ["Dans ce dépôt, le skill « X » s'appelle /X-boutique.", "Déjà installée pour tout le poste."] });
  expect(text()).toContain("Dans ce projet, le savoir-faire « X »");
  expect(text()).toContain("pour tout l'ordinateur");
});

test("versions fixées : nom et version, ou la panne est dite", async () => {
  library.locks.mockResolvedValue([{ id: "l", resource_id: "r", project_id: "p", locked_version: 4 }]);
  library.resources.mockResolvedValue([{ id: "r", stable_key: "relire" }]);
  await open(PLAIN);
  expect(text()).toContain("Version 4");
  library.locks.mockRejectedValue(new Error("down"));
  document.body.innerHTML = "<main></main>";
  await open(PLAIN);
  expect(text()).toContain("La liste n'a pas pu être lue");
});

test("projet inconnu, dossier introuvable, chemin à copier", async () => {
  await openPage((node, platform) => renderSyncProject(node, "autre", platform));
  expect(text()).toContain("Ce projet n'est pas suivi sur cet ordinateur");
  document.body.innerHTML = "<main></main>";
  await open({ missing: true });
  expect(text()).toContain("Le dossier principal est introuvable");
  document.body.innerHTML = "<main></main>";
  await open({}, { "workspace.list": { items: [{ workspace_id: PROJECT_ID, config: { roots: { workspace_root: "D:/boutique" } } }] } });
  expect(button("Copier le chemin à ouvrir").dataset["arg"]).toBe("D:/boutique");
});

test("un contrôle ancien n'est pas une preuve : la page propose de vérifier", async () => {
  const checked_at = new Date(Date.now() - 87 * 24 * 60 * 60 * 1000).toISOString();
  const { calls } = await open({}, { "sync.overview": syncState({ checked_at, projects: [syncProject(PLAIN)] }), "skills.check": {} });
  expect(text()).toContain("La dernière vérification est ancienne");
  expect(text()).not.toContain("Vous n'avez rien à faire");
  await press("Vérifier maintenant");
  expect(sent(calls, "skills.check")).toHaveLength(1);
});
