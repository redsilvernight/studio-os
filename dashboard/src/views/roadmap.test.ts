// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureRoadmapDataSource } from "../roadmapData";
import { roadmapFixtureProjectIds } from "../roadmapFixtures";
import { ApiError, parseErrorBody } from "../api";
import type { StudioClient } from "../api";
import { roadmapCurrentStepHtml, roadmapDonePhasesHtml, roadmapExecutionHtml, roadmapExportFilename, roadmapFullyDone, roadmapLifecycleHtml, roadmapPhaseStripHtml, roadmapPlanHtml, roadmapPrintHtml, roadmapProposalsHtml, roadmapShellHtml, roadmapStepDetailHtml, roadmapSwitcherHtml, planListHtml, renderRoadmapInto, EXPORT_REVOKE_DELAY_MS } from "./roadmap";
import type { Roadmap, RoadmapDataSource, RoadmapDocument, RoadmapListItem, RoadmapPendingProposal } from "../roadmapTypes";
import { parseRoadmapDocument, roadmapToDocument, serializeRoadmapDocument } from "../roadmapFormat";

describe("Roadmap workspace", () => {
  beforeEach(() => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
  });

  async function render(projectId: string): Promise<HTMLElement> {
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, {
      dataSource: createFixtureRoadmapDataSource(),
      projectId,
      projectName: "Projet test",
    });
    return root;
  }

  it("présente l'absence de plan comme un choix normal", async () => {
    const root = await render(roadmapFixtureProjectIds.noRoadmap);
    expect(root.textContent).toContain("Ce projet fonctionne sans plan");
    expect(root.textContent).toContain("uniquement si un plan par étapes vous aide");
    expect(root.textContent).not.toContain("mal configuré");
  });

  it("couvre roadmap vide, draft, proposed, active, completed, large, bloquée et partielle", async () => {
    const cases: Array<[string, string]> = [
      [roadmapFixtureProjectIds.empty, "Le plan est vide"],
      [roadmapFixtureProjectIds.draft, "Brouillon"],
      [roadmapFixtureProjectIds.proposed, "Proposition à examiner"],
      [roadmapFixtureProjectIds.active, "Active"],
      [roadmapFixtureProjectIds.completed, "Terminée"],
      [roadmapFixtureProjectIds.large, "Phase 11"],
      [roadmapFixtureProjectIds.blocked, "Bloquée"],
      [roadmapFixtureProjectIds.partial, "Roadmap partielle"],
    ];
    for (const [projectId, expected] of cases) {
      const root = await render(projectId);
      expect(root.textContent, projectId).toContain(expected);
    }
  });

  it("sépare Plan et Exécution sans créer un second Kanban", async () => {
    const source = createFixtureRoadmapDataSource();
    const roadmap = await source.load(roadmapFixtureProjectIds.active);
    expect(roadmap).not.toBeNull();
    if (roadmap === null) return;
    const plan = roadmapPlanHtml(roadmap, roadmap.current_step_key ?? null);
    const execution = roadmapExecutionHtml(roadmap, roadmap.current_step_key ?? null);
    expect(plan).toContain("Plan par phases");
    expect(execution).toContain("À suivre");
    expect(`${plan}${execution}`).not.toContain("kanban");
  });

  it("rend le détail humain avant les informations techniques", async () => {
    const source = createFixtureRoadmapDataSource();
    const roadmap = await source.load(roadmapFixtureProjectIds.active);
    const step = roadmap?.phases?.flatMap((phase) => phase.steps ?? []).find((item) => item.key === "P1.2") ?? null;
    expect(roadmap).not.toBeNull();
    if (roadmap === null) return;
    const html = roadmapStepDetailHtml(step, roadmap);
    expect(html).toContain("Objectif");
    expect(html).toContain("Tâches");
    expect(html).toContain("Critères d'acceptation");
    expect(html).toContain("Dépendances");
    expect(html).toContain("Informations techniques");
    expect(html.indexOf("Objectif")).toBeLessThan(html.indexOf("Informations techniques"));
  });

  it("expose le flux de proposition complet sur une fixture clairement signalée", async () => {
    const root = await render(roadmapFixtureProjectIds.proposed);
    expect(root.textContent).toContain("Données de démonstration");
    expect(root.textContent).toContain("Modifications proposées");
    expect(root.querySelectorAll("[data-review]")).toHaveLength(3);
    expect(root.textContent).toContain("Valider et créer les tâches");
    expect(root.textContent).toMatch(/\d+ tâches? prévues?, en une seule validation\. Rejeter ne crée aucune tâche\./);
    expect(root.textContent).toContain("tâche prévue · pas encore créée");
    expect(root.textContent).toContain("Implémenter la boucle de jeu");
    expect(root.textContent).toContain("Motif (obligatoire pour demander des retouches ou rejeter)");
    expect(root.textContent).toContain("Demander des retouches");
    expect(root.textContent).toContain("Rejeter");
    (root.querySelector('[data-review="approve"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(root.textContent).toContain("Active"));
  });

  it("exige un motif puis confirme le rejet d'une proposition", async () => {
    const source = createFixtureRoadmapDataSource();
    const review = vi.spyOn(source, "reviewProposal");
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmapFixtureProjectIds.proposed, projectName: "P" });
    (root.querySelector('[data-review="reject"]') as HTMLButtonElement).click();
    expect(root.querySelector("[data-review-error]")?.textContent).toContain("Écrivez un motif avant de rejeter.");
    expect(review).not.toHaveBeenCalled();
    (root.querySelector("[data-review-comment]") as HTMLTextAreaElement).value = "Le portage attendra la version 1.1";
    (root.querySelector('[data-review="reject"]') as HTMLButtonElement).click();
    const dialog = document.querySelector("[role=dialog]");
    expect(dialog?.textContent).toContain("Le portage attendra la version 1.1");
    expect(dialog?.textContent).toContain("Aucune tâche prévue ne sera créée.");
    (document.querySelector('[data-ds-confirm="ok"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(root.textContent).toContain("Archivée"));
    expect(review).toHaveBeenCalledWith(roadmapFixtureProjectIds.proposed, "reject", "Le portage attendra la version 1.1", expect.any(String));
  });

  it("présente une proposition de révision IA (auteur, base, diff) et exige un commentaire pour la refuser", async () => {
    const root = await render(roadmapFixtureProjectIds.active);
    // Une proposition en attente est d'abord un bandeau « Examiner », pas un formulaire.
    expect(root.querySelector(".roadmap-proposal-review")).toBeNull();
    expect(root.querySelector(".roadmap-proposal-banner")?.textContent).toContain("Proposition à examiner");
    (root.querySelector("[data-examine-revision]") as HTMLButtonElement).click();
    expect(root.querySelector(".roadmap-proposal-review")).not.toBeNull();
    expect(root.querySelector(".roadmap-proposal-banner")).toBeNull();
    expect(root.textContent).toContain("Proposition à examiner");
    expect(root.textContent).toContain("Clarifier la première étape");
    expect(root.textContent).toContain("fondée sur la révision");
    expect(root.textContent).toContain("Modifications proposées");
    expect(root.querySelectorAll("[data-proposal-review]")).toHaveLength(3);

    (root.querySelector('[data-proposal-review="request_changes"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(root.textContent).toContain("Écrivez un motif avant de demander des retouches."));
    expect(root.querySelector(".roadmap-proposal-review")).not.toBeNull();

    (root.querySelector("[data-proposal-comment]") as HTMLTextAreaElement).value = "À revoir";
    (root.querySelector('[data-proposal-review="request_changes"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(root.querySelector(".roadmap-proposal-review")).toBeNull());
  });

  it("approuve une proposition de révision et aligne la version approuvée", async () => {
    const root = await render(roadmapFixtureProjectIds.active);
    (root.querySelector("[data-examine-revision]") as HTMLButtonElement).click();
    (root.querySelector('[data-proposal-review="approve"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(root.querySelector(".roadmap-proposal-review")).toBeNull());
  });

  it("permet la création manuelle locale depuis un projet sans roadmap", async () => {
    const root = await render(roadmapFixtureProjectIds.noRoadmap);
    (root.querySelector("[data-create-roadmap]") as HTMLButtonElement).click();
    const dialog = root.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Vous écrivez un brouillon");
    expect(dialog?.textContent).toContain("Enregistrer le brouillon");
    expect(dialog?.textContent).not.toContain("Rien n'est envoyé au serveur");
    const title = root.querySelector<HTMLInputElement>('[name="title"]');
    expect(title).not.toBeNull();
    if (title === null) return;
    title.value = "";
    (root.querySelector("[data-roadmap-editor]") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(root.querySelector("[data-editor-error]")?.textContent).toContain("Donnez un titre au plan.");
    title.value = "Plan manuel";
    (root.querySelector("[data-roadmap-editor]") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.textContent).toContain("Plan manuel"));
  });

  it("montre et modifie le cadre d'une tâche prévue sans toucher au reste du plan", async () => {
    const source = createFixtureRoadmapDataSource();
    const current = (await source.load(roadmapFixtureProjectIds.proposed))!;
    const step = current.phases![0]!.steps![0]!;
    step.tasks = [{ hydration_key: "h1", title: "Dessiner", description: "Au trait", objective: "Avant", files: ["art/a.png"] }];
    const before = roadmapToDocument(current);
    const replaceDocument = vi.fn(async (_projectId: string, _document: RoadmapDocument) => current);
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: { ...source, load: async () => current, replaceDocument }, projectId: roadmapFixtureProjectIds.proposed, projectName: "P" });
    expect(root.querySelector(".roadmap-planned .task-brief")?.textContent).toContain("Avant");
    (root.querySelector("[data-edit-roadmap]") as HTMLButtonElement).click();
    root.querySelector<HTMLTextAreaElement>('[name="task-0-0-0-objective"]')!.value = "Après";
    root.querySelector<HTMLTextAreaElement>('[name="task-0-0-0-acceptance_criteria"]')!.value = "Un\n\n Deux ";
    root.querySelector<HTMLTextAreaElement>('[name="task-0-0-0-files"]')!.value = "";
    (root.querySelector("[data-roadmap-editor]") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(replaceDocument).toHaveBeenCalled());
    const saved = replaceDocument.mock.calls[0]![1];
    expect(saved.phases[0]!.steps[0]!.tasks).toEqual([
      { hydration_key: "h1", title: "Dessiner", description: "Au trait", objective: "Après", acceptance_criteria: ["Un", "Deux"] },
    ]);
    expect(saved.phases.slice(1)).toEqual(before.phases.slice(1));
  });

  it("situe l'erreur d'une tâche prévue : tâche, champ, bloc ouvert, focus", async () => {
    const source = createFixtureRoadmapDataSource();
    const current = (await source.load(roadmapFixtureProjectIds.proposed))!;
    const stored = ["Une ligne\ncoupée"];
    current.phases![0]!.steps![0]!.tasks = [
      { hydration_key: "h1", title: "Dessiner", description: null, acceptance_criteria: stored },
      { hydration_key: "h2", title: "Peindre", description: null },
    ];
    const replaceDocument = vi.fn(async (_projectId: string, _document: RoadmapDocument) => current);
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: { ...source, load: async () => current, replaceDocument }, projectId: roadmapFixtureProjectIds.proposed, projectName: "P" });
    (root.querySelector("[data-edit-roadmap]") as HTMLButtonElement).click();
    expect(root.querySelector('[role="group"][aria-label="Tâche prévue : Peindre"] #task-0-0-1-files')).not.toBeNull();
    const submit = (): boolean => root.querySelector("[data-roadmap-editor]")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const field = root.querySelector<HTMLTextAreaElement>("#task-0-0-1-files")!;
    const refused = (message: string): void => {
      expect(root.querySelector("#task-0-0-1-files-error")?.textContent).toBe(message);
      expect(root.querySelectorAll(".ds-field-error, [data-editor-error] > *")).toHaveLength(1);
      expect(field.closest("details")!.open).toBe(true);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(field.getAttribute("aria-describedby")).toBe("task-0-0-1-files-hint task-0-0-1-files-error");
      expect(document.activeElement).toBe(field);
      field.closest("details")!.open = false;
      field.blur();
    };

    field.value = `a\n${"x".repeat(501)}`;
    submit();
    refused("Tâche « Peindre », « Fichiers concernés » : la ligne 2 est trop longue, 500 caractères au maximum.");
    field.value = "C:/Users/moi/plan.md";
    submit();
    refused("Tâche « Peindre », « Fichiers concernés » : Les chemins de fichiers locaux ne sont pas autorisés dans un plan.");
    expect(replaceDocument).not.toHaveBeenCalled();

    field.value = "docs/plan.md";
    submit();
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.getAttribute("aria-describedby")).toBe("task-0-0-1-files-hint");
    await vi.waitFor(() => expect(replaceDocument).toHaveBeenCalled());
    const [untouched, changed] = replaceDocument.mock.calls[0]![1].phases[0]!.steps[0]!.tasks;
    expect(untouched!.acceptance_criteria).toEqual(stored);
    expect(changed!.files).toEqual(["docs/plan.md"]);
  });

  it("déclenche l'export PDF via la vue d'impression", async () => {
    const print = vi.spyOn(window, "print").mockImplementation(() => undefined);
    const root = await render(roadmapFixtureProjectIds.active);
    (root.querySelector("[data-export-pdf]") as HTMLButtonElement).click();
    expect(print).toHaveBeenCalledOnce();
  });

  it("prépare un PDF lisible avec phases, objectifs, tâches, dépendances, critères, statut et progression", async () => {
    const roadmap = await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active);
    expect(roadmap).not.toBeNull();
    if (roadmap === null) return;
    const html = roadmapPrintHtml(roadmap);
    for (const expected of ["Phase 1", "Objectif", "Tâches", "Dépendances", "Critères d'acceptation", "Statut", "Progression"]) {
      expect(html).toContain(expected);
    }
    expect(html).not.toContain(roadmap.project_id);
    expect(html).not.toContain("machine_id");
    expect(html).not.toContain("actor_id");
  });

  it("garde les identifiants et la provenance hors de l'aperçu principal", async () => {
    const source = createFixtureRoadmapDataSource();
    const roadmap = await source.load(roadmapFixtureProjectIds.active);
    expect(roadmap).not.toBeNull();
    if (roadmap === null) return;
    const html = roadmapShellHtml(roadmap, "plan", roadmap.current_step_key ?? null);
    expect(roadmapStepDetailHtml(roadmap.phases?.[0]?.steps?.[0] ?? null, roadmap)).toContain("Informations techniques");
    expect(html).not.toContain("provider");
    expect(html).not.toContain("harness");
  });
});

describe("Roadmap switcher and targeted roadmap", () => {
  beforeEach(() => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
  });

  it("garde le retour à la liste et la bande avec un seul plan actif", async () => {
    const source = createFixtureRoadmapDataSource();
    const roadmap = await source.load(roadmapFixtureProjectIds.proposed);
    expect(roadmap).not.toBeNull();
    const html = roadmapSwitcherHtml(roadmap!, [{ id: roadmap!.id, title: roadmap!.title, status: "active" }]);
    expect(html).toContain("‹ Tous les plans");
    expect(html).toContain('aria-current="page"');
    expect(roadmapSwitcherHtml(roadmap!, [])).toBe("");
  });

  it("ouvre la roadmap ciblée et la relit avec son propre id", async () => {
    const fixture = createFixtureRoadmapDataSource();
    const proposed = (await fixture.load(roadmapFixtureProjectIds.proposed))!;
    const active = { ...(await fixture.load(roadmapFixtureProjectIds.active))!, project_id: proposed.project_id };
    const load = vi.fn(async (_projectId: string, roadmapId?: string) => (roadmapId === proposed.id ? proposed : active));
    const loadPendingProposal = vi.fn(async () => null);
    const source: RoadmapDataSource = {
      ...fixture,
      load,
      loadPendingProposal,
      listRoadmaps: async () => [
        { id: active.id, title: active.title, status: "active" },
        { id: proposed.id, title: proposed.title, status: "proposed" },
      ],
    };
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId: proposed.project_id, projectName: "P", roadmapId: proposed.id });
    expect(load).toHaveBeenCalledWith(proposed.project_id, proposed.id);
    expect(loadPendingProposal).toHaveBeenCalledWith(proposed.project_id, proposed.id);
    expect(root.textContent).toContain("Modifications proposées");
    expect(root.querySelector("[data-roadmap-select]")).toBeNull();
    expect(root.textContent).not.toContain("Plan à consulter");
    const links = [...root.querySelectorAll<HTMLAnchorElement>("[data-plan-card]")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([`#/projets/${active.project_id}/plan/${active.id}`]);
  });

  it("indique la progression et les roadmaps historiques dans un contrôle compact", async () => {
    const roadmap = (await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active))!;
    const root = document.getElementById("root")!;
    root.innerHTML = roadmapSwitcherHtml(roadmap, [
      { id: roadmap.id, title: roadmap.title, status: "active", progress: { done: 1, total: 4, skipped: 0, ratio: 0.25 } },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `history-${i}`, title: `Historique ${i} ${"long".repeat(40)}`, status: "archived" as const, progress: { done: 4, total: 4, skipped: 0, ratio: 1 } })),
    ]);
    expect(root.querySelector("select")).toBeNull();
    expect(root.querySelectorAll("[data-plan-card]")).toHaveLength(1);
    expect(root.textContent).toContain("25 %");
    expect(root.textContent).not.toContain("Historique");
  });
});

describe("Roadmap lifecycle and review errors", () => {
  beforeEach(() => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
  });

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const click = (root: HTMLElement, selector: string): void => {
    const button = root.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull();
    button?.click();
  };

  async function render(source: RoadmapDataSource, projectId: string, canManageLifecycle?: boolean): Promise<HTMLElement> {
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId, projectName: "P", canManageLifecycle });
    return root;
  }

  it("clôture une roadmap active après confirmation", async () => {
    const root = await render(createFixtureRoadmapDataSource(), roadmapFixtureProjectIds.active);
    click(root, '[data-lifecycle="complete"]');
    expect(root.textContent).toContain("Clôturer ce plan ?");
    click(root, "[data-lifecycle-confirm]");
    await flush();
    expect(root.querySelector(".roadmap-title-line")?.textContent).toContain("Terminée");
    expect(root.querySelector('[data-lifecycle="reopen"]')).not.toBeNull();
  });

  it("exige un motif pour rouvrir, puis rouvre", async () => {
    const source = createFixtureRoadmapDataSource();
    const transition = vi.spyOn(source, "transitionRoadmap");
    const root = await render(source, roadmapFixtureProjectIds.completed);
    click(root, '[data-lifecycle="reopen"]');
    click(root, "[data-lifecycle-confirm]");
    await flush();
    expect(root.textContent).toContain("Motif requis");
    expect(transition).not.toHaveBeenCalled();
    (root.querySelector("[data-lifecycle-comment]") as HTMLTextAreaElement).value = "Étape oubliée";
    click(root, "[data-lifecycle-confirm]");
    await flush();
    expect(transition).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }), "reopen", "Étape oubliée");
    expect(root.querySelector(".roadmap-title-line")?.textContent).toContain("Active");
  });

  it("annuler referme la confirmation sans rien envoyer", async () => {
    const source = createFixtureRoadmapDataSource();
    const transition = vi.spyOn(source, "transitionRoadmap");
    const root = await render(source, roadmapFixtureProjectIds.active);
    click(root, '[data-lifecycle="archive"]');
    click(root, "[data-lifecycle-cancel]");
    expect(root.querySelector(".roadmap-lifecycle-confirm")).toBeNull();
    expect(transition).not.toHaveBeenCalled();
  });

  it("affiche un 409 de transition et relit la roadmap sur version_conflict", async () => {
    const fixture = createFixtureRoadmapDataSource();
    const load = vi.fn(fixture.load);
    const source: RoadmapDataSource = {
      ...fixture,
      load,
      transitionRoadmap: async () => {
        throw new ApiError(parseErrorBody(409, { detail: { error_code: "version_conflict", server_version: 9 } }));
      },
    };
    const root = await render(source, roadmapFixtureProjectIds.active);
    load.mockClear();
    click(root, '[data-lifecycle="complete"]');
    click(root, "[data-lifecycle-confirm]");
    await flush();
    expect(root.querySelector("[data-lifecycle-error] [role=alert]")?.textContent).toContain("modifié ailleurs");
    expect(root.querySelector("[data-lifecycle-error] [role=alert]")?.textContent).not.toContain("version_conflict");
    expect(load).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".roadmap-title-line")?.textContent).toContain("Active");
  });

  it("masque les actions de cycle de vie sans droit de gestion", async () => {
    const root = await render(createFixtureRoadmapDataSource(), roadmapFixtureProjectIds.active, false);
    expect(root.querySelector("[data-lifecycle]")).toBeNull();
  });

  it("signale une roadmap active à 100 % et propose de la clôturer", async () => {
    const roadmap = (await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active))!;
    const done = { ...roadmap, progress: { done: 3, total: 4, skipped: 1, ratio: 1 } };
    expect(roadmapFullyDone(done)).toBe(true);
    expect(roadmapFullyDone(roadmap)).toBe(false);
    const html = roadmapLifecycleHtml(done, { allowed: true });
    expect(html).toContain("Toutes les étapes sont terminées");
    expect(html).toContain('data-lifecycle="complete"');
    expect(roadmapLifecycleHtml(done, { allowed: false })).not.toContain("data-lifecycle=");
  });

  it("choisit parmi les plans actifs avec des cartes et désigne celui affiché", async () => {
    const fixture = createFixtureRoadmapDataSource();
    const roadmap = (await fixture.load(roadmapFixtureProjectIds.active))!;
    const source: RoadmapDataSource = {
      ...fixture,
      listRoadmaps: async () => [
        { id: roadmap.id, title: roadmap.title, status: "active" },
        { id: "r-two", title: "Second plan", status: "active" },
        { id: "r-draft", title: "Brouillon", status: "draft" },
      ],
    };
    const root = document.createElement("div");
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmap.project_id, projectName: "P", roadmapId: roadmap.id });
    const links = [...root.querySelectorAll<HTMLAnchorElement>("[data-plan-card]")];
    expect(links.map((link) => link.textContent)).toEqual([expect.stringContaining(roadmap.title), expect.stringContaining("Second plan")]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null]);
    expect(links[1]?.getAttribute("href")).toBe(`#/projets/${roadmap.project_id}/plan/r-two`);
  });

  it("affiche une erreur réseau à l'approbation", async () => {
    const source: RoadmapDataSource = {
      ...createFixtureRoadmapDataSource(),
      reviewProposal: async () => {
        throw new TypeError("Failed to fetch");
      },
    };
    const root = await render(source, roadmapFixtureProjectIds.proposed);
    click(root, '[data-review="approve"]');
    await flush();
    expect(root.querySelector("[data-review-error] [role=alert]")?.textContent).toContain("Impossible de joindre le serveur");
    expect(root.querySelector(".roadmap-title-line")?.textContent).toContain("À examiner");
  });
});

describe("Roadmap recentrée sur l'étape courante (P05-roadmaps)", () => {
  beforeEach(() => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
  });

  async function renderDefault(projectId: string): Promise<HTMLElement> {
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, {
      dataSource: createFixtureRoadmapDataSource(),
      projectId,
      projectName: "Projet test",
    });
    return root;
  }

  function doneRoadmap(): Roadmap {
    const step = (key: string, state: "done" | "in_progress" | "not_started", available = false) => ({
      key,
      title: `Étape ${key}`,
      objective: `Objectif ${key}`,
      context: null,
      instructions: null,
      acceptance_criteria: [`Critère ${key}`],
      notes: null,
      metadata: {},
      depends_on: [],
      tasks: [],
      state,
      available,
      waiting_on: [],
      linked_tasks: [],
      criteria_checked: [],
    });
    return {
      id: "r-focus",
      project_id: "p-focus",
      title: "Plan focus",
      objective: "Recentrer",
      status: "active",
      revision_no: 2,
      approved_revision_no: 1,
      context: null,
      metadata: {},
      progress: { done: 2, total: 3, skipped: 0, ratio: 2 / 3 },
      current_step_key: "P2.1",
      phases: [
        { key: "P1", title: "Phase terminée", objective: null, steps: [step("P1.1", "done"), step("P1.2", "done")] },
        { key: "P2", title: "Phase courante", objective: null, steps: [step("P2.1", "in_progress", true)] },
      ],
    };
  }

  it("s'ouvre en Exécution avec l'étape courante et ses critères visibles", async () => {
    const root = await renderDefault(roadmapFixtureProjectIds.active);
    const executionTab = root.querySelector('[data-mode="execution"]');
    expect(executionTab?.getAttribute("aria-selected")).toBe("true");
    const current = root.querySelector("[data-current-step]");
    expect(current).not.toBeNull();
    expect(root.querySelector(".roadmap-phase-strip")).not.toBeNull();
    expect(root.querySelector(".roadmap-current-criteria")?.textContent).toContain("critère");
    expect(root.textContent).toContain("Étape actuelle :");
    expect(root.textContent).toMatch(/Phase \d+ sur \d+ · /);
    expect(root.querySelector("[data-launch-ready]")).toBeNull();
    expect(root.querySelector("[data-view-step]")?.textContent).toBe("Voir l'étape");
    expect(root.querySelector(".roadmap-detail")).toBeNull();
    root.querySelector<HTMLButtonElement>("[data-view-step]")!.click();
    expect(root.querySelector(".roadmap-detail")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("[data-close-detail]")!.click();
    expect(root.querySelector(".roadmap-detail")).toBeNull();
  });

  it("coche un critère de l'étape en cours et réaffiche l'état enregistré", async () => {
    const source = createFixtureRoadmapDataSource();
    const setStepCriteria = vi.spyOn(source, "setStepCriteria");
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmapFixtureProjectIds.active, projectName: "P" });
    const box = root.querySelector<HTMLInputElement>(".roadmap-current-criteria input[data-criterion-index]");
    expect(box).not.toBeNull();
    box!.checked = true;
    box!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(setStepCriteria).toHaveBeenCalledWith(expect.objectContaining({ id: expect.any(String) }), expect.objectContaining({ key: expect.any(String) }), [0]));
    await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>(".roadmap-current-criteria input[data-criterion-index]")?.checked).toBe(true));
  });

  it("revient à l'état précédent quand le critère n'a pas été enregistré", async () => {
    const source: RoadmapDataSource = {
      ...createFixtureRoadmapDataSource(),
      setStepCriteria: async () => {
        throw new TypeError("Failed to fetch");
      },
    };
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmapFixtureProjectIds.active, projectName: "P" });
    const box = root.querySelector<HTMLInputElement>(".roadmap-current-criteria input[data-criterion-index]");
    box!.checked = true;
    box!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(root.querySelector("[data-roadmap-reading]")?.textContent).toContain("Le critère n'a pas été enregistré."));
    expect(root.querySelector<HTMLInputElement>(".roadmap-current-criteria input[data-criterion-index]")?.checked).toBe(false);
  });

  it("affiche le bandeau des phases avec la position courante", async () => {
    const roadmap = (await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active))!;
    const html = roadmapPhaseStripHtml(roadmap);
    expect(html).toContain("roadmap-phase-strip");
    expect(html).toContain("Phase");
    expect(roadmapCurrentStepHtml(roadmap, roadmap.current_step_key ?? null)).toContain("data-current-step");
  });

  it("replit les phases terminées tout en gardant leurs étapes consultables", () => {
    const roadmap = doneRoadmap();
    const plan = roadmapPlanHtml(roadmap, "P2.1");
    expect(plan).toContain("1 phase terminée");
    expect(plan).toContain("Phase terminée");
    expect(plan).toContain("<details");
    const execution = roadmapExecutionHtml(roadmap, "P2.1");
    expect(execution).toContain("roadmap-done-phases");
    expect(execution).toContain("Phase terminée");
    expect(roadmapDonePhasesHtml(roadmap, "P2.1")).toContain('data-step-key="P1.1"');
  });

  it.each(["plan", "execution"] as const)("garde chaque phase repliée quand tout est terminé en mode %s", (mode) => {
    const roadmap = doneRoadmap();
    roadmap.current_step_key = null;
    roadmap.phases = roadmap.phases!.map((phase) => ({ ...phase, steps: phase.steps!.map((step) => ({ ...step, state: "done", available: false })) }));
    const root = document.getElementById("root")!;
    root.innerHTML = mode === "plan" ? roadmapPlanHtml(roadmap, null) : roadmapExecutionHtml(roadmap, null);
    const phases = [...root.querySelectorAll<HTMLDetailsElement>("[data-done-phase]")];
    expect(phases).toHaveLength(2);
    expect(phases.every((phase) => !phase.open)).toBe(true);
    expect(phases[0]?.querySelectorAll("[data-step-key]")).toHaveLength(2);
    expect(root.querySelector(".roadmap-phase")).toBeNull();
  });

  it("conserve la phase ouverte et le focus en consultant une de ses étapes", async () => {
    const roadmap = doneRoadmap();
    const fixture = createFixtureRoadmapDataSource();
    const root = document.getElementById("root")!;
    await renderRoadmapInto(root, { dataSource: { ...fixture, load: async () => roadmap }, projectId: roadmap.project_id, projectName: "Test" });
    root.querySelector<HTMLDetailsElement>("[data-done-phase]")!.open = true;
    root.querySelector<HTMLButtonElement>('[data-step-key="P1.1"]')!.click();
    expect(root.querySelector<HTMLDetailsElement>("[data-done-phase]")!.open).toBe(true);
    expect(root.querySelector(".roadmap-detail")?.textContent).toContain("Objectif P1.1");
    expect((document.activeElement as HTMLElement).dataset.stepKey).toBe("P1.1");
    root.querySelector<HTMLButtonElement>('[data-mode="plan"]')!.click();
    expect(root.querySelector<HTMLDetailsElement>("[data-done-phase]")!.open).toBe(true);
  });

  it("regroupe proposition et révision en un seul bloc sans perdre de carte", async () => {
    const source = createFixtureRoadmapDataSource();
    const proposed = (await source.load(roadmapFixtureProjectIds.proposed))!;
    const pending: RoadmapPendingProposal = {
      roadmapId: proposed.id,
      roadmapVersion: 1,
      revision: {
        id: "rev-group",
        roadmap_id: proposed.id,
        revision_no: 2,
        kind: "proposal",
        status: "pending",
        base_revision_no: 1,
        summary: "Révision groupée",
        provenance: { origin: "ai_proposal", actor_type: "agent", actor_id: "a", agent_id: "a", machine_id: null, at: "2026-09-20T11:00:00Z" },
        reviewed_by_user_id: null,
        reviewed_at: null,
        review_comment: null,
      },
      diff: { base_revision_no: 1, proposal_revision_no: 2, entries: [] },
    };
    const grouped = roadmapProposalsHtml(proposed, pending);
    expect(grouped).toContain("roadmap-proposals");
    expect(grouped).toContain("Propositions (2)");
    expect(grouped).toContain("roadmap-proposal-review");
    const single = roadmapProposalsHtml(proposed, null);
    expect(single).toContain("roadmap-proposals");
    expect(roadmapProposalsHtml({ ...proposed, status: "active" }, null)).toBe("");
  });

  it("garde l'onglet Plan complet après recentrage", async () => {
    const root = await renderDefault(roadmapFixtureProjectIds.active);
    (root.querySelector('[data-mode="plan"]') as HTMLButtonElement).click();
    expect(root.querySelector('[data-mode="plan"]')?.getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector(".roadmap-timeline")).not.toBeNull();
  });
});

describe("Roadmap — exports JSON et PDF", () => {
  beforeEach(() => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
  });

  interface ObjectUrlStubs {
    blobs: Blob[];
    revoked: string[];
    restore: () => void;
  }

  function stubObjectUrls(create?: (blob: Blob) => string): ObjectUrlStubs {
    const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    const blobs: Blob[] = [];
    const revoked: string[] = [];
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: (blob: Blob) => {
        blobs.push(blob);
        return create === undefined ? `blob:roadmap-${blobs.length}` : create(blob);
      },
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: (url: string) => revoked.push(url),
    });
    return {
      blobs,
      revoked,
      restore: () => {
        if (originalCreate === undefined) delete (URL as unknown as Record<string, unknown>).createObjectURL;
        else Object.defineProperty(URL, "createObjectURL", originalCreate);
        if (originalRevoke === undefined) delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
        else Object.defineProperty(URL, "revokeObjectURL", originalRevoke);
      },
    };
  }

  it("télécharge un roadmap-<slug>.json attaché au document, libéré après le clic", async () => {
    const roadmap = (await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active))!;
    const urls = stubObjectUrls();
    const clicks: Array<{ attached: boolean; download: string; href: string }> = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ attached: document.body.contains(this), download: this.download, href: this.getAttribute("href") ?? "" });
    });
    try {
      const root = document.getElementById("root") as HTMLElement;
      await renderRoadmapInto(root, { dataSource: createFixtureRoadmapDataSource(), projectId: roadmapFixtureProjectIds.active, projectName: "P" });
      (root.querySelector("[data-export-json]") as HTMLButtonElement).click();

      expect(clicks).toHaveLength(1);
      expect(clicks[0]).toEqual({
        attached: true,
        download: roadmapExportFilename(roadmap),
        href: "blob:roadmap-1",
      });
      expect(clicks[0]!.download).toMatch(/^roadmap-[a-z0-9-]+\.json$/);
      expect(urls.revoked).toEqual([]);
      expect(root.querySelector("[data-roadmap-export-error]")?.textContent).toBe("");

      const text = await urls.blobs[0]!.text();
      const exported = JSON.parse(text) as { format: string; phases: unknown[] };
      expect(exported.format).toBe("studio.roadmap/v1");
      expect(exported.phases.length).toBe(roadmap.phases?.length ?? 0);
      expect(urls.blobs[0]!.type).toContain("application/json");

      await new Promise((resolve) => setTimeout(resolve, EXPORT_REVOKE_DELAY_MS + 100));
      expect(urls.revoked).toEqual(["blob:roadmap-1"]);
      expect(document.querySelectorAll("a[download]")).toHaveLength(0);
    } finally {
      click.mockRestore();
      urls.restore();
    }
  });

  it("signale l'échec de l'export JSON au lieu de rester silencieux", async () => {
    const urls = stubObjectUrls(() => {
      throw new Error("blob indisponible");
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    try {
      const root = document.getElementById("root") as HTMLElement;
      await renderRoadmapInto(root, { dataSource: createFixtureRoadmapDataSource(), projectId: roadmapFixtureProjectIds.active, projectName: "P" });
      (root.querySelector("[data-export-json]") as HTMLButtonElement).click();
      const alert = root.querySelector("[data-roadmap-export-error] [role=alert]");
      expect(alert?.textContent).toContain("Export JSON impossible");
      expect(alert?.textContent).toContain("blob indisponible");
      expect(click).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      urls.restore();
    }
  });

  it("imprime la page entière : toutes les phases dans la feuille d'impression", async () => {
    const print = vi.spyOn(window, "print").mockImplementation(() => undefined);
    const source = createFixtureRoadmapDataSource();
    const roadmap = (await source.load(roadmapFixtureProjectIds.large))!;
    const phaseCount = roadmap.phases?.length ?? 0;
    expect(phaseCount).toBeGreaterThan(10);
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmapFixtureProjectIds.large, projectName: "P" });
    expect(root.querySelectorAll(".roadmap-print-phase")).toHaveLength(phaseCount);
    expect(root.querySelectorAll(".roadmap-print-step").length).toBeGreaterThanOrEqual(phaseCount);
    // Ctrl+P as well as the button must rebuild the sheet from the live plan.
    root.querySelector(".roadmap-print-document")?.remove();
    window.dispatchEvent(new Event("beforeprint"));
    expect(root.querySelectorAll(".roadmap-print-phase")).toHaveLength(phaseCount);
    (root.querySelector("[data-export-pdf]") as HTMLButtonElement).click();
    expect(print).toHaveBeenCalledOnce();
    expect(root.querySelector(".roadmap-print-document")).not.toBeNull();
    print.mockRestore();
  });
});

describe("Roadmap — panneau « Lancer un lot »", () => {
  beforeEach(() => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
  });

  function fakeClient(): StudioClient {
    return { GET: vi.fn(), POST: vi.fn() } as unknown as StudioClient;
  }

  async function renderWith(
    projectId: string,
    extra: { client?: StudioClient; canManageLifecycle?: boolean } = {},
  ): Promise<HTMLElement> {
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, {
      dataSource: createFixtureRoadmapDataSource(),
      projectId,
      projectName: "Projet test",
      ...extra,
    });
    return root;
  }

  it("monte le panneau après l'étape courante sur une roadmap active", async () => {
    const root = await renderWith(roadmapFixtureProjectIds.active, { client: fakeClient() });
    expect(root.querySelector("[data-admission-slot]")).toBeNull();
    (root.querySelector("[data-launch-ready]") as HTMLButtonElement).click();
    const slot = root.querySelector("[data-admission-slot]");
    expect(slot).not.toBeNull();
    expect(root.querySelector("[data-admission-panel]")).not.toBeNull();
    const current = root.querySelector("[data-current-step]");
    expect(current?.nextElementSibling).toBe(slot);
  });

  it("n'affiche le panneau ni hors exécution, ni sans client, ni sans droit de gestion", async () => {
    const withoutClient = await renderWith(roadmapFixtureProjectIds.active);
    expect(withoutClient.querySelector("[data-admission-slot]")).toBeNull();

    const withoutRight = await renderWith(roadmapFixtureProjectIds.active, { client: fakeClient(), canManageLifecycle: false });
    expect(withoutRight.querySelector("[data-admission-slot]")).toBeNull();

    const archived = await renderWith(roadmapFixtureProjectIds.completed, { client: fakeClient() });
    expect(archived.querySelector("[data-admission-slot]")).toBeNull();
  });

  it("retire le panneau quand on passe en lecture Plan", async () => {
    const root = await renderWith(roadmapFixtureProjectIds.active, { client: fakeClient() });
    (root.querySelector("[data-launch-ready]") as HTMLButtonElement).click();
    (root.querySelector('[data-mode="plan"]') as HTMLButtonElement).click();
    expect(root.querySelector('[data-mode="plan"]')?.getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector("[data-admission-slot]")).toBeNull();
  });

  it("conserve l'état du panneau d'un paint à l'autre", async () => {
    const client = {
      GET: vi.fn().mockResolvedValue({
        data: {
          roadmap_id: "r1",
          project_id: "p1",
          roadmap_status: "active",
          roadmap_version: 1,
          harness_id: null,
          launchable: [],
          excluded: [],
          machines: [{ machine_id: "m1", display_name: "appareil-1", harnesses: [{ harness_id: "claude-code", detected: true, configured: true }] }],
          plan_digest: "digest-admission",
          evaluated_at: new Date().toISOString(),
        },
        response: { ok: true, status: 200 },
      }),
      POST: vi.fn(),
    } as unknown as StudioClient;
    const root = await renderWith(roadmapFixtureProjectIds.active, { client });
    (root.querySelector("[data-launch-ready]") as HTMLButtonElement).click();
    const slot = root.querySelector("[data-admission-slot]");
    (root.querySelector("[data-admission-preview]") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(root.querySelector("[data-admission-harness] option[value='claude-code']")).not.toBeNull());

    // Un changement d'étape repaint la roadmap : le panneau garde son dry-run.
    (root.querySelector<HTMLButtonElement>("[data-step-key]") as HTMLButtonElement).click();

    expect(root.querySelector("[data-admission-slot]")).toBe(slot);
    expect(root.querySelector("[data-admission-harness] option[value='claude-code']")).not.toBeNull();
    // Un dry-run à l'ouverture + celui du clic ; aucun au repaint (la liste des tâches ne compte pas).
    expect((vi.mocked(client.GET).mock.calls as unknown as string[][]).filter(([path]) => path !== "/api/v1/tasks")).toHaveLength(2);
  });
});

describe("roadmap assignee", () => {
  const members = [{ id: "me", name: "Moi" }, { id: "you", name: "Collègue" }];

  it("n'affiche plus de champ d'attribution dans l'en-tête du plan", async () => {
    const projectId = roadmapFixtureProjectIds.active;
    const base = createFixtureRoadmapDataSource();
    const current = { ...(await base.load(projectId))!, status: "active" as const, version: 1, assignee_user_id: "me" };
    const root = document.createElement("div");
    document.body.append(root);
    await renderRoadmapInto(root, {
      dataSource: { ...base, load: async () => current, assignRoadmap: async (roadmap) => roadmap },
      projectId,
      projectName: "P",
      members,
      currentUserId: "me",
      canManageLifecycle: true,
    });
    expect(root.querySelector("[data-roadmap-assignee-form]")).toBeNull();
    expect(root.querySelector(".roadmap-header")?.textContent).not.toContain("Attribué à");
    root.remove();
  });

  it("retire l'attribution depuis l'éditeur", async () => {
    const projectId = roadmapFixtureProjectIds.active;
    const base = createFixtureRoadmapDataSource();
    const current = { ...(await base.load(projectId))!, status: "active" as const, version: 1, assignee_user_id: "me" };
    const assignRoadmap = vi.fn(async (roadmap: Roadmap, userId: string | null) => ({ ...roadmap, assignee_user_id: userId }));
    const root = document.createElement("div");
    document.body.append(root);
    await renderRoadmapInto(root, {
      dataSource: { ...base, load: async () => current, replaceDocument: async () => current, assignRoadmap },
      projectId,
      projectName: "P",
      members,
      currentUserId: "me",
      canManageLifecycle: true,
    });
    (root.querySelector("[data-edit-roadmap]") as HTMLButtonElement).click();
    root.querySelector<HTMLSelectElement>("[data-editor-assignee]")!.value = "";
    (root.querySelector("[data-roadmap-editor]") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(assignRoadmap).toHaveBeenCalledWith(current, null));
    root.remove();
  });

  it("propose l'attribution facultative dans l'éditeur", async () => {
    const projectId = roadmapFixtureProjectIds.active;
    const base = createFixtureRoadmapDataSource();
    const current = { ...(await base.load(projectId))!, status: "active" as const, version: 1, assignee_user_id: "me" };
    const root = document.createElement("div");
    document.body.append(root);
    await renderRoadmapInto(root, {
      dataSource: { ...base, load: async () => current, assignRoadmap: async (roadmap) => roadmap },
      projectId,
      projectName: "P",
      members,
      currentUserId: "me",
      canManageLifecycle: true,
    });
    (root.querySelector("[data-edit-roadmap]") as HTMLButtonElement).click();
    const field = root.querySelector<HTMLSelectElement>("[data-editor-assignee]");
    expect(field).not.toBeNull();
    expect(field?.value).toBe("me");
    expect(field?.textContent).toContain("Vous (Moi)");
    root.remove();
  });
});

describe("Roadmap — import JSON", () => {
  beforeEach(() => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
  });

  function chooseFile(root: HTMLElement, content: string): void {
    const input = root.querySelector<HTMLInputElement>("[data-import-file]")!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File([content], "plan.json", { type: "application/json" })] });
    input.dispatchEvent(new Event("change"));
  }

  it("un plan exporté se réimporte : remplacement du plan et confirmation", async () => {
    const source = createFixtureRoadmapDataSource();
    const exported = serializeRoadmapDocument(roadmapToDocument((await source.load(roadmapFixtureProjectIds.active))!));
    const replaceDocument = vi.spyOn(source, "replaceDocument");
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmapFixtureProjectIds.active, projectName: "P" });
    chooseFile(root, exported);
    await vi.waitFor(() => expect(document.body.textContent).toContain("Plan importé."));
    expect(replaceDocument).toHaveBeenCalledWith(roadmapFixtureProjectIds.active, parseRoadmapDocument(exported));
  });

  it("un fichier invalide : message français, rien n'est remplacé", async () => {
    const source = createFixtureRoadmapDataSource();
    const replaceDocument = vi.spyOn(source, "replaceDocument");
    const root = document.getElementById("root") as HTMLElement;
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmapFixtureProjectIds.active, projectName: "P" });
    chooseFile(root, "{ pas du json");
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain("Import impossible."));
    expect(root.querySelector("[role=alert]")?.textContent).toContain("Le fichier n'est pas un JSON valide.");
    expect(root.querySelector("[role=alert]")?.textContent).not.toMatch(/Invalid|malformed/i);
    expect(replaceDocument).not.toHaveBeenCalled();
  });
});

describe("Étape actuelle d'un plan actif", () => {
  const roadmap = {
    id: "r1", project_id: "p1", title: "Plan", status: "active", revision_no: 1, current_step_key: "s1",
    phases: [{ key: "a", title: "Phase", objective: null, steps: [{
      key: "s1", title: "Étape", state: "not_started", available: true,
      acceptance_criteria: ["Validé"], criteria_checked: [],
      tasks: [{ hydration_key: "h1", title: "Dessiner", description: null }],
      linked_tasks: [{ task_id: "t1", hydration_key: "h1" }],
    }] }],
  } as unknown as Parameters<typeof roadmapExecutionHtml>[0];

  it("montre la tâche créée une seule fois, jamais « Prévue »", () => {
    const html = roadmapCurrentStepHtml(roadmap, null);
    expect(html).toContain('href="#/taches/t1"><strong>Dessiner</strong>');
    expect(html).not.toContain("Sera créée");
    expect(html).not.toContain("Prévue");
    expect(html).not.toContain("Tâche liée au plan");
  });

  it("annonce le compte de critères une seule fois à l'écran", () => {
    const root = document.createElement("div");
    root.innerHTML = roadmapCurrentStepHtml(roadmap, null);
    root.querySelectorAll("progress").forEach((bar) => bar.remove());
    expect(root.textContent?.match(/0 critère sur 1/g)).toHaveLength(1);
  });

  it("ne cumule pas « Peut démarrer » et « À venir »", () => {
    const html = roadmapPlanHtml(roadmap, null);
    expect(html).toContain("Peut démarrer");
    expect(html).not.toContain("À venir");
  });
});

describe("Plan proposé et état vide", () => {
  const proposed = {
    id: "r1", project_id: "p1", title: "Plan", status: "proposed", revision_no: 1,
    phases: [{ key: "a", title: "Phase", objective: null, steps: [{ key: "s1", title: "Étape", state: "not_started", available: true }] }],
  } as unknown as Parameters<typeof roadmapExecutionHtml>[0];

  it("ne présente pas un plan proposé comme en cours", () => {
    const html = roadmapShellHtml(proposed, "execution", "s1");
    expect(html).toContain("Contenu proposé, pas encore validé");
    for (const absent of ['data-mode="execution"', "Étape actuelle", "du plan terminé", "Peut démarrer", "À venir", "<progress", "Enregistrer au format PDF"]) {
      expect(html.slice(html.indexOf('class="roadmap-header"'))).not.toContain(absent);
    }
  });

  it("permet d'importer un plan depuis l'état vide", async () => {
    document.body.innerHTML = `<div id="ds-toast-region"></div><main id="root"></main>`;
    const root = document.getElementById("root") as HTMLElement;
    const replaceDocument = vi.fn().mockRejectedValue(new Error("refus"));
    const dataSource = { ...createFixtureRoadmapDataSource(), replaceDocument };
    await renderRoadmapInto(root, { dataSource, projectId: roadmapFixtureProjectIds.noRoadmap, projectName: "Projet" });
    const input = root.querySelector<HTMLInputElement>("[data-import-file]")!;
    const source = (await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active))!;
    const file = new File([serializeRoadmapDocument(roadmapToDocument(source))], "plan.json", { type: "application/json" });
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(root.textContent).toContain("Import impossible."));
  });
});

describe("Liste de tous les plans", () => {
  const items = [
    { id: "a", title: "Autre", status: "active", assignee_user_id: "you", progress: { done: 1, total: 4, skipped: 0, ratio: 0.25 } },
    { id: "b", title: "Mien", status: "active", assignee_user_id: "me" },
    { id: "p", title: "Idée", status: "proposed" },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `d${i}`, title: `Fini ${i}`, status: "completed", progress: { done: 4, total: 4, skipped: 0, ratio: 1 } })),
    { id: "x", title: "Vieux", status: "archived" },
  ] as unknown as RoadmapListItem[];
  const state = { projectId: "p1", roadmaps: items, details: new Map(), revisions: new Set<string>(), people: { members: [{ id: "you", name: "Léa" }], currentUserId: "me" }, canWrite: true, canLaunch: true };
  const dom = (html: string): HTMLElement => { const root = document.createElement("div"); root.innerHTML = html; return root; };

  it("liste les miens d'abord, sans limite sur les terminés", () => {
    const root = dom(planListHtml(state));
    expect([...root.querySelectorAll("[data-plan] h3")].map((title) => title.textContent)).toEqual(["Mien", "Autre"]);
    expect(root.textContent).toContain("2 plans actifs · 1 proposition à examiner");
    expect(root.textContent).toContain("Attribué à vous");
    expect(root.textContent).toContain("Attribué à Léa");
    expect(root.textContent).toContain("Proposition à examiner : Idée");
    expect(root.querySelectorAll('[data-fold="completed"] li')).toHaveLength(8);
    expect(root.querySelector('[data-fold="completed"]')?.hasAttribute("open")).toBe(false);
    expect(root.querySelectorAll("[data-retry-plan]")).toHaveLength(2);
  });

  it("n'offre ni création ni lancement en lecture seule, et ouvre les terminés sans plan actif", () => {
    const root = dom(planListHtml({ ...state, roadmaps: items.slice(3), canWrite: false, canLaunch: false }));
    expect(root.querySelector("[data-create-roadmap], [data-launch-plan]")).toBeNull();
    expect(root.textContent).toContain("lecture seule");
    expect(root.textContent).toContain("Aucun plan actif");
    expect(root.querySelector('[data-fold="completed"]')?.hasAttribute("open")).toBe(true);
  });

  it("sans plan choisi, affiche la liste avec l'étape de chaque plan actif", async () => {
    const fixture = createFixtureRoadmapDataSource();
    const roadmap = (await fixture.load(roadmapFixtureProjectIds.active))!;
    const source: RoadmapDataSource = { ...fixture, load: async () => roadmap, listRoadmaps: async () => [{ id: roadmap.id, title: roadmap.title, status: "active" }] };
    const root = document.createElement("div");
    await renderRoadmapInto(root, { dataSource: source, projectId: roadmap.project_id, projectName: "P" });
    expect(root.textContent).toContain("1 plan actif");
    expect(root.textContent).toContain("Étape actuelle");
    expect(root.querySelector(".roadmap-title-line")).toBeNull();
    // `.roadmap-view` masquerait la liste à l'impression.
    expect(root.querySelector(".roadmap-view")).toBeNull();
  });

  async function renderList(extra: Partial<RoadmapDataSource> = {}): Promise<{ root: HTMLElement; id: string }> {
    window.location.hash = "";
    const fixture = createFixtureRoadmapDataSource();
    const roadmap = (await fixture.load(roadmapFixtureProjectIds.active))!;
    const source: RoadmapDataSource = { ...fixture, load: async () => roadmap, listRoadmaps: async () => [{ id: roadmap.id, title: roadmap.title, status: "active" }], ...extra };
    const root = document.createElement("div");
    await renderRoadmapInto(root, {
      dataSource: source, projectId: roadmap.project_id, projectName: "P", canManageLifecycle: true,
      client: {} as never, members: [{ id: "me", name: "Moi" }], currentUserId: "me",
    });
    return { root, id: roadmap.id };
  }

  it("réessaie un plan en erreur, puis signale sa révision proposée", async () => {
    const roadmap = (await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active))!;
    let calls = 0;
    const { root } = await renderList({
      load: async () => { calls += 1; if (calls === 1) throw new Error("réseau"); return roadmap; },
      loadPendingProposal: async () => ({}) as never,
    });
    root.querySelector<HTMLButtonElement>("[data-retry-plan]")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Étape actuelle :"));
    expect(root.querySelector("[data-retry-plan]")).toBeNull();
    expect(root.textContent).toContain(`Proposition à examiner : révision de ${roadmap.title}`);
  });

  it("lance les tâches prêtes en ouvrant le plan", async () => {
    const { root, id } = await renderList();
    root.querySelector<HTMLButtonElement>("[data-launch-plan]")!.click();
    expect(window.location.hash).toContain(`/plan/${id}`);
  });

  it("propose l'attribution à la création et ouvre le plan importé", async () => {
    const roadmap = (await createFixtureRoadmapDataSource().load(roadmapFixtureProjectIds.active))!;
    const { root } = await renderList({ assignRoadmap: async (plan) => plan, replaceDocument: async () => ({ ...roadmap, id: "nouveau" }) });
    root.querySelector<HTMLButtonElement>("[data-create-roadmap]")!.click();
    expect(root.querySelector("[data-editor-assignee]")).not.toBeNull();
    const input = root.querySelector<HTMLInputElement>("[data-import-file]")!;
    const file = { text: async () => JSON.stringify({ title: "Importé", phases: [] }) };
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(window.location.hash).toContain("/plan/nouveau"));
  });
});
