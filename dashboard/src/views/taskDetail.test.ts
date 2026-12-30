/**
 * UI-5 / P04-task-detail — Fiche action-first FR : héros à action primaire
 * unique, prochaine action, blocages/validation/coordination prioritaires,
 * sessions / journaux / automatisations repliés, propriétés en latéral, PATCH
 * versionné 409, prise distinguée des Claims, compléments best-effort jamais
 * bloquants.
 *
 * DOM-free (vitest, environnement node) : assertions sur les chaînes produites.
 */
import { describe, expect, it } from "vitest";
import { resetActorNames, setActorNames } from "../actorNames";
import { useStudioRole } from "../testSupport/studioRole";
import type { CoordinationItem } from "../coordination";
import {
  abandonSuccessNotice,
  aiWorkStatusLabel,
  aiWorkStatusTone,
  canAbandonTask,
  canReleaseTask,
  launchSectionHtml,
  nextActionText,
  releaseTaskConfirmText,
  sessionStateLabel,
  taskAbandonDialogHtml,
  taskAbandonRefusedNotice,
  taskConflictNotice,
  taskDetailErrorHtml,
  taskDetailHtml,
  taskDetailLoadingHtml,
  taskDetailStatusState,
  taskEditFormHtml,
  type SessionRow,
  type TaskDetailData,
  type WorkRow,
} from "./taskDetail";

const P1 = "11111111-2222-4333-8444-555555555555";

const baseTask = {
  id: "t1",
  project_id: P1,
  readable_id: "T-001",
  title: "Optimiser les éclairages",
  description: "Revoir les sampler densities.",
  status: "in_progress",
  claimed_by_machine_id: null,
  claimed_by_agent_id: null,
  created_at: "2026-09-10T10:00:00Z",
  updated_at: "2026-09-11T10:00:00Z",
  version: 4,
} as never;

const sessionOpen: SessionRow = {
  id: "s1",
  machine_id: "abcdef12-3456-7890-abcd-ef1234567890",
  agent_id: null,
  started_at: "2026-09-11T09:00:00Z",
  ended_at: null,
};

const sessionClosed: SessionRow = {
  id: "s2",
  machine_id: "m2",
  agent_id: "a1",
  started_at: "2026-09-10T09:00:00Z",
  ended_at: "2026-09-10T11:30:00Z",
};

const work: WorkRow = {
  id: "w1",
  summary: "Réécriture du sampler avec tests",
  status: "review_requested",
  started_at: "2026-09-11T10:00:00Z",
  agent_profile: "dev-front",
  model: "muse-spark",
  changed_files: ["a.ts", "b.ts"],
  tests_run: ["vitest run"],
};

const data = (overrides: Partial<TaskDetailData> = {}): TaskDetailData => ({
  task: baseTask,
  sessions: [sessionOpen, sessionClosed],
  worklogs: [work],
  taskClaims: 2,
  coordination: [],
  notice: "",
  authed: true,
  ...overrides,
});

/**
 * Ce que l'on lit sans cliquer : les blocs <details> sont repliés fermés par
 * défaut, leur contenu est donc retiré avant de contrôler le texte visible.
 */
const unfoldedText = (markup: string): string =>
  markup
    .replace(/<div class="task-manage"[\s\S]*?(?=<div data-msg)/, "")
    .replace(/<details\b[\s\S]*?<\/details>/g, "")
    .replace(/<[^>]*>/g, " ");

describe("taskDetailLoadingHtml / taskDetailErrorHtml", () => {
  it("chargement : squelette DS, identifiant tronqué", () => {
    const html = taskDetailLoadingHtml("t1");
    expect(html).toContain("Chargement en cours");
    expect(html).not.toMatch(/GET \//);
  });

  it("erreur : message humain, pas de page blanche", () => {
    const html = taskDetailErrorHtml("t1", "HTTP 404 · task not found");
    expect(html).toContain("Tâche indisponible");
    expect(html).toContain("HTTP 404");
  });
});

describe("taskDetailHtml nominal", () => {
  const html = taskDetailHtml(data());
  /** Partie après la carte héros : ordre réel des blocs de la fiche. */
  const body = html.slice(html.indexOf("</section>") + "</section>".length);

  it("héros : titre h1, point de statut DS, responsable, action primaire unique", () => {
    expect(html).toContain("<h1>Optimiser les éclairages</h1>");
    expect(html).toContain("T-001");
    expect(html).toContain("ds-status");
    expect(html).toContain("En cours");
    expect(html).toContain("Disponible");
    expect(html).toContain("Ouvrir le projet");
    expect(html).toContain("Prendre cette tâche");
    // UNE action primaire dans le héros (C1), le secondaire reste un lien.
    const [hero] = html.split("</section>");
    expect(hero?.match(/ds-btn--primary/g)).toHaveLength(1);
    expect(hero).toContain('id="task-head-take"');
    expect(hero).toContain('id="task-head-edit">Modifier</button>');
  });

  it("tête sans défilement : objectif mis en forme, prochaine action et boutons dans le héros", () => {
    const heroEnd = html.indexOf("</section>");
    for (const marker of ["Objectif", "Revoir les sampler densities.", "Prochaine action", "Faire la relecture"]) {
      expect(html.indexOf(marker)).toBeGreaterThan(-1);
      expect(html.indexOf(marker)).toBeLessThan(heroEnd);
    }
    // Description rendue en Markdown échappé (pas de texte brut), avec un
    // seule prise en charge portée par « Prochaine action ».
    expect(html).toContain("ds-prose");
    expect(html.slice(0, heroEnd).match(/Prendre cette tâche<\/button>/g)).toHaveLength(1);
  });

  it("deux colonnes : blocages, validation et agent à gauche ; échanges et technique à droite", () => {
    expect(body).toContain("Blocages");
    expect(body).toContain("Aucun blocage");
    expect(body).toContain("Réécriture du sampler");
    expect(taskDetailHtml(data({ worklogs: [] }))).toContain("Rien à valider");
    const order = ["Blocages", "Validation", "Confier à un agent", "Modifier la tâche", "Prise en charge", "task-detail-side", "Coordination", "Sessions et journaux"];
    let last = -1;
    for (const marker of order) {
      const at = body.indexOf(marker);
      expect(at).toBeGreaterThan(last);
      last = at;
    }
  });

  it("fonctions conservées : modification, prise, sessions/IA, agent, propriétés", () => {
    expect(html).toContain("Modifier la tâche");
    expect(html).toContain("Prise en charge");
    expect(html).toContain("data-claim");
    expect(html).toContain("data-release");
    expect(html).toContain("id=\"task-edit-form\"");
    expect(html).toContain("Sessions (2)");
    expect(html).toContain("Travail IA (1)");
    expect(html).toContain("Confier à un agent");
    expect(html).not.toContain("Automatisations");
    expect(html).toContain('id="task-launch-panel"');
    expect(html).toContain("Propriétés");
    expect(html).toContain("Prise par");
  });

  it("divulgation progressive : sessions, journaux et technique repliés fermés", () => {
    // Deux blocs repliés (la gestion de la tâche reste masquée derrière « ⋯ »), aucun ouvert, et les ancres du panneau de
    // lancement pointent toujours vers leurs sections.
    expect(html.match(/<details/g)).toHaveLength(2);
    expect(html).toContain('<div class="task-manage" id="task-manage" hidden>');
    expect(html).not.toMatch(/<details[^>]*open/);
    expect(html).toContain('<details class="ds-tech task-detail-fold" id="task-mecanique">');
    expect(html).toContain('id="task-sessions"');
    expect(html).toContain('id="task-ai-work"');
    expect(html).toContain("Détails techniques");
  });

  it("distingue prise de tâche et fichiers occupés", () => {
    expect(html).toContain("À ne pas confondre avec les fichiers occupés");
    expect(html).toContain("Libérer garde le statut tel quel");
  });

  it("technique repliée : UUID, version interne et dates ISO hors du premier plan", () => {
    expect(html).toContain("t1");
    expect(html).toContain("Statut interne");
    const text = unfoldedText(html);
    // Aucun identifiant ni date brute tant que le bloc reste fermé.
    expect(text).not.toContain("11111111-2222");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    // La protection de version vit dans le formulaire, lui aussi replié.
    expect(text).not.toContain("version 4");
    expect(html.match(/version 4/g)?.length).toBeGreaterThan(0);
  });

  it("compteur de réservations best-effort : lien vers l'onglet Fichiers occupés", () => {
    expect(html).toContain("Fichiers occupés liés : 2");
    expect(html).toContain(`#/projets/${P1}/reservations`);
  });

  it("CSP : aucun handler inline ni style", () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });
});

describe("taskEditFormHtml (PATCH versionné)", () => {
  it("champs FR, statut traduit, version affichée en secondaire", () => {
    const html = taskEditFormHtml(baseTask, true);
    expect(html).toContain("Titre");
    expect(html).toContain("Description (facultative)");
    expect(html).toContain("Statut");
    expect(html).toContain('<option value="in_progress" selected>En cours</option>');
    expect(html).toContain("version 4");
    expect(html).toContain("Enregistrer");
  });

  it("lecture seule : champs désactivés, mention claire", () => {
    const html = taskEditFormHtml(baseTask, false);
    expect(html).toContain("disabled");
    expect(html).toContain("Lecture seule");
  });
});

describe("cadre de la tâche", () => {
  const framed = { ...(baseTask as object), objective: "Éclairer la salle", acceptance_criteria: ["60 images par seconde"] } as never;

  it("l'objectif ouvre la fiche, le reste suit, la description reste lisible", () => {
    const html = taskDetailHtml(data({ task: framed }));
    expect(html).toContain('<p class="task-detail-objective">Éclairer la salle</p>');
    expect(html).toContain("Revoir les sampler densities.");
    expect(html).toContain("<li>60 images par seconde</li>");
    expect(html.match(/Éclairer la salle<\/p>/g)).toHaveLength(1);
  });

  it("une tâche sans cadre garde sa fiche", () => {
    const html = taskDetailHtml(data());
    expect(html).not.toContain("Cadre de la tâche");
    expect(html).not.toContain("task-detail-objective");
  });

  it("les champs remplis sont proposés à la modification", () => {
    const html = taskEditFormHtml(framed, true);
    expect(html).toContain(">60 images par seconde</textarea>");
    expect(html).toContain("Hors périmètre (facultatif)");
  });
});

describe("taskConflictNotice (409, relecture sans retry)", () => {
  it("explique humainement : changé ailleurs, données rechargées", () => {
    const notice = taskConflictNotice(7);
    expect(notice).toContain("changé ailleurs");
    expect(notice).toContain("version 7");
    expect(notice).toContain("rechargées");
    expect(taskDetailHtml(data({ notice }))).toContain(notice);
  });
});

describe("prise en charge (claim/release machine)", () => {
  it("tâche prise : nom de machine, aucun identifiant, action Libérer", () => {
    const held = {
      ...(baseTask as unknown as Record<string, unknown>),
      claimed_by_machine_id: "abcdef12-3456",
    } as never;
    const html = taskDetailHtml(data({ task: held }));
    expect(html).toContain("Prise par l'appareil");
    expect(html).not.toContain("abcdef12");
    expect(html).not.toContain("indicatif");
    expect(html).toContain("Libérer");
    setActorNames([{ id: "abcdef12-3456", display_name: "flo-laptop" }], []);
    const named = taskDetailHtml(data({ task: held }));
    expect(named).toContain('<span class="actor-name">flo-laptop</span>');
    expect(named).not.toContain("abcdef12");
    resetActorNames();
  });

  it("confirmation de libération : nomme la machine et l'agent détenteurs", () => {
    const held = {
      ...(baseTask as unknown as Record<string, unknown>),
      claimed_by_machine_id: "abcdef12-3456",
      claimed_by_agent_id: "agent-9876",
    } as never;
    setActorNames([{ id: "abcdef12-3456", display_name: "flo-laptop" }], [{ id: "agent-9876", display_name: "claude-dev" }]);
    const text = releaseTaskConfirmText(held);
    expect(text).toContain("appareil flo-laptop");
    expect(text).toContain("agent claude-dev");
    expect(text).toContain("détenteur ou à un administrateur");
    expect(text).not.toContain("<");
    resetActorNames();
  });

  it("libérer : détenteur ou gestionnaire du studio seulement (indice UI, identité inconnue = actif)", () => {
    const held = {
      ...(baseTask as unknown as Record<string, unknown>),
      claimed_by_machine_id: "abcdef12-3456",
    } as never;
    const me = { user_id: "u1", display_name: "Flo", email: "f@x", role: "developer", machine_id: "abcdef12-3456" };
    useStudioRole("member");
    expect(canReleaseTask(held, true, me)).toBe(true);
    expect(canReleaseTask(held, true, { ...me, machine_id: "other" })).toBe(false);
    // Le rôle de compte `admin` seul n'accorde rien.
    expect(canReleaseTask(held, true, { ...me, machine_id: "other", role: "admin" })).toBe(false);
    useStudioRole("owner");
    expect(canReleaseTask(held, true, { ...me, machine_id: "other" })).toBe(true);
    useStudioRole("viewer");
    expect(canReleaseTask(held, true, me)).toBe(false);
    useStudioRole("member");
    expect(canReleaseTask(held, true, null)).toBe(true);
    expect(canReleaseTask(held, false, me)).toBe(false);
    expect(canReleaseTask(baseTask, true, me)).toBe(false);

    const other = taskDetailHtml(data({ task: held, canRelease: false }));
    expect(other).toContain("data-release disabled");
    expect(other).toContain("ou un administrateur, peut la libérer");
    const admin = taskDetailHtml(data({ task: held, canRelease: true }));
    expect(admin).not.toContain("data-release disabled");
  });

  it("lecture seule : actions désactivées sans disparaître", () => {
    const html = taskDetailHtml(data({ authed: false }));
    expect(html).toContain("disabled");
    expect(html).not.toContain('id="task-head-take"');
    expect(html).toContain("Prise en charge");
    // Sans connexion, aucune action primaire : rien n'est proposé en vain.
    const [hero] = html.split("</section>");
    expect(hero).not.toContain("ds-btn--primary");
    expect(hero).toContain('id="task-head-edit"');
  });
});

describe("abandon (created/in_progress/blocked → abandoned)", () => {
  const withStatus = (status: string) =>
    ({ ...(baseTask as unknown as Record<string, unknown>), status }) as never;

  it("bouton proposé sauf terminée/abandonnée, jamais en lecture seule active", () => {
    for (const status of ["created", "in_progress", "blocked"]) {
      expect(canAbandonTask(withStatus(status), true)).toBe(true);
    }
    expect(canAbandonTask(withStatus("completed"), true)).toBe(false);
    expect(canAbandonTask(withStatus("abandoned"), true)).toBe(false);
    expect(canAbandonTask(baseTask, false)).toBe(false);
  });

  it("section + dialogue : bouton, motif obligatoire, contrat DS, sans handler inline", () => {
    const html = taskDetailHtml(data());
    expect(html).toContain('id="task-abandon-open"');
    expect(html).toContain("Abandonner…");
    expect(html).toContain('id="task-abandon-dialog"');
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    const dialog = taskAbandonDialogHtml(baseTask as never);
    expect(dialog).toContain('role="dialog"');
    expect(dialog).toContain('aria-modal="true"');
    expect(dialog).toContain('id="task-abandon-form"');
    expect(dialog).toContain('name="reason"');
    expect(dialog).toContain("required");
    expect(dialog).toContain("data-ds-close");
    expect(dialog).toContain('role="alert"');
  });

  it("ni section ni dialogue pour une tâche terminée ou déjà abandonnée", () => {
    for (const status of ["completed", "abandoned"]) {
      const html = taskDetailHtml(data({ task: withStatus(status) }));
      expect(html).not.toContain('id="task-abandon-open"');
      expect(html).not.toContain('id="task-abandon-dialog"');
    }
  });

  it("formulaire de modification : option Abandonnée disponible", () => {
    expect(taskEditFormHtml(baseTask, true)).toContain('<option value="abandoned">Abandonnée</option>');
  });

  it("notices : motif rappelé en confirmation, refus 409 expliqué sans jargon", () => {
    expect(abandonSuccessNotice("Doublon avec T-042")).toBe("Tâche abandonnée. Motif : Doublon avec T-042");
    expect(taskAbandonRefusedNotice()).toContain("terminée");
    expect(taskAbandonRefusedNotice()).not.toMatch(/invalid_transition|409/);
  });

  it("prochaine action d'une tâche abandonnée : aucun travail attendu", () => {
    expect(nextActionText(withStatus("abandoned"), 0)).toContain("abandonnée");
  });
});

describe("sessions lisibles, jamais de payload", () => {
  it("état, agent, début/fin, machine", () => {
    const html = taskDetailHtml(data());
    expect(html).toContain("En cours");
    expect(html).toContain("Terminée");
    expect(html).toContain("Agent non renseigné");
    expect(html).toContain("Agent <span class=\"actor-name actor-name--unknown\">Agent sans nom</span>");
    expect(html).not.toContain("indicative");
    expect(html).not.toContain("unvalidated");
    expect(html).not.toContain("Machine (unvalidated)");
  });

  it("vide utile vs indisponible : deux messages distincts", () => {
    expect(taskDetailHtml(data({ sessions: [] }))).toContain("Aucune session");
    const down = taskDetailHtml(data({ sessions: null }));
    expect(down).toContain("Sessions indisponibles");
    expect(down).toContain("Sessions (?)");
    expect(down).toContain("Optimiser les éclairages");
  });
});

describe("travail IA lisible, actions existantes préservées", () => {
  it("résumé, statut FR, contexte agent, volumes", () => {
    const html = taskDetailHtml(data());
    expect(html).toContain("Réécriture du sampler");
    expect(html).toContain("En relecture");
    expect(html).toContain("dev-front");
    expect(html).toContain("muse-spark");
    expect(html).toContain("2 fichiers");
    expect(html).toContain("1 test");
  });

  it("vide utile vs indisponible, sans déplacer la logique Review (UI-8)", () => {
    expect(taskDetailHtml(data({ worklogs: [] }))).toContain("Aucun travail IA");
    expect(taskDetailHtml(data({ worklogs: null }))).toContain("Travail IA indisponible");
  });

  it("validation sur la fiche : Approuver / Demander une retouche, motif obligatoire", () => {
    const html = taskDetailHtml(data());
    expect(html).toContain("Approuver");
    expect(html).toContain("Demander une retouche");
    expect(html).toContain('id="task-retouche-dialog"');
    expect(html).toContain('id="task-retouche-form"');
    expect(html).toContain('name="reason"');
    // Lecture seule : décision impossible, mention claire.
    const readonly = taskDetailHtml(data({ authed: false }));
    expect(readonly).not.toContain("Approuver");
    expect(readonly).not.toContain("Demander une retouche");
    expect(readonly).toContain("connectez-vous pour relire");
  });
});

describe("best-effort claims : omis proprement en cas d'échec", () => {
  it("aucune mention bloquante quand le compteur est inconnu", () => {
    const html = taskDetailHtml(data({ sessions: null, worklogs: null, taskClaims: null }));
    expect(html).not.toContain("Fichiers occupés liés");
    expect(html).not.toContain("ds-notice--danger");
    expect(html).toContain("Optimiser les éclairages");
  });
});

describe("statuts IA et sessions (unités)", () => {
  it("libellés FR sans clés brutes", () => {
    expect(aiWorkStatusLabel("started")).toBe("Commencé");
    expect(aiWorkStatusLabel("review_requested")).toBe("En relecture");
    expect(aiWorkStatusLabel("changes_requested")).toBe("Modifications demandées");
    expect(aiWorkStatusLabel("mystery")).toBe("mystery");
  });

  it("teintes : échec en danger, relecture en IA", () => {
    expect(aiWorkStatusTone("failed")).toBe("danger");
    expect(aiWorkStatusTone("review_requested")).toBe("ai");
    expect(aiWorkStatusTone("approved")).toBe("success");
    expect(aiWorkStatusTone("started")).toBe("info");
  });

  it("session ouverte vs terminée", () => {
    expect(sessionStateLabel(sessionOpen)).toEqual({ label: "En cours", tone: "info" });
    expect(sessionStateLabel(sessionClosed)).toEqual({ label: "Terminée", tone: "neutral" });
  });
});

describe("héros action-first (P04-task-detail)", () => {
  const asTask = (patch: Record<string, unknown>) =>
    ({ ...(baseTask as unknown as Record<string, unknown>), ...patch }) as never;

  it("point de statut DS par statut métier", () => {
    expect(taskDetailStatusState("in_progress")).toBe("info");
    expect(taskDetailStatusState("blocked")).toBe("warning");
    expect(taskDetailStatusState("completed")).toBe("success");
    expect(taskDetailStatusState("created")).toBe("idle");
  });

  it("prochaine action dérivée de l'état réel, sans checklist inventée", () => {
    expect(nextActionText(baseTask, 1)).toContain("Faire la relecture");
    expect(nextActionText(asTask({ status: "blocked" }), 0)).toContain("Débloquer");
    expect(nextActionText(asTask({ status: "created" }), 0)).toContain("Prendre la tâche");
    expect(nextActionText(asTask({ status: "created", claimed_by_machine_id: "m1" }), 0)).toContain("Démarrer");
    expect(nextActionText(asTask({ status: "completed" }), 0)).toContain("Vérifier");
    expect(nextActionText(asTask({ claimed_by_machine_id: "m1" }), 0)).toContain("Poursuivre");
    // Une tâche bloquée ne peut pas progresser : le blocage passe avant la
    // relecture, même quand un travail attend déjà un avis.
    expect(nextActionText(asTask({ status: "blocked" }), 2)).toContain("Débloquer");
  });

  it("bloquée : alerte prioritaire, pas de vide rassurant", () => {
    const html = taskDetailHtml(data({ task: asTask({ status: "blocked" }) }));
    expect(html).toContain("Tâche bloquée");
    expect(html).not.toContain("Aucun blocage");
  });

  it("relecture en attente : validation prioritaire et prochaine action", () => {
    const html = taskDetailHtml(data());
    expect(html).toContain("Validation");
    expect(html).toContain("Réécriture du sampler");
  });

  it("propriétés latérales, jamais d'UUID lisible par défaut", () => {
    const html = taskDetailHtml(data());
    expect(html).toContain('aria-label="Propriétés"');
    expect(html).toContain("<aside class=\"task-detail-props\"");
    const text = unfoldedText(html);
    expect(text).not.toContain("11111111-2222");
    // Le repli garde la donnée, il la retire seulement de la lecture.
    expect(html).toContain("11111111-2222-4333-8444-555555555555");
  });
});

describe("launchSectionHtml (AIB R4, fiche 26 : « Confier à un agent »)", () => {
  it("rend le panneau « Confier à un agent » avec les appareils éligibles", () => {
    const html = launchSectionHtml(
      data({
        launch: {
          machines: [
            {
              machine_id: "m1",
              display_name: "flo-laptop",
              status: "online",
              eligible: true,
              free_slots: 1,
            } as never,
          ],
          agents: [],
          latest: null,
        },
      }),
    );
    expect(html).toContain('id="task-launch-panel"');
    expect(html).toContain("Confier à un agent");
    expect(html).toContain("flo-laptop");
    expect(html).not.toContain("Lancer sur…");
  });

  it("sans données : indisponibilité affichée, aucun état inventé", () => {
    expect(launchSectionHtml(data())).toContain("Appareils éligibles indisponibles");
  });
});

describe("section Coordination (fiche tâche)", () => {
  const signal = (over: Partial<CoordinationItem> = {}): CoordinationItem => ({
    eventId: "e-1",
    intent: "question",
    text: "La densité de sampling reste-t-elle la bonne après le refactor ?",
    taskId: "t1",
    inReplyTo: null,
    fromSessionId: null,
    actorType: "agent",
    actorId: "a1",
    machineId: "m1",
    at: "2026-09-11T09:00:00Z",
    ...over,
  });

  it("fil : question et sa réponse, intention en badge, réponses sous le signal racine", () => {
    const html = taskDetailHtml(
      data({
        coordination: [
          signal(),
          signal({
            eventId: "e-2",
            intent: "heads_up",
            text: "Oui, densité inchangée, tests au vert.",
            inReplyTo: "e-1",
            at: "2026-09-11T10:00:00Z",
          }),
        ],
      }),
    );
    expect(html).toContain('aria-label="Coordination"');
    expect(html).toContain("La densité de sampling reste-t-elle la bonne après le refactor ?");
    expect(html).toContain("Oui, densité inchangée, tests au vert.");
    expect(html).toContain("Question");
    expect(html).toContain("Information");
    // La réponse est imbriquée sous son signal racine, pas dans un fil à plat.
    expect(html).toContain('<ul class="task-coordination-replies">');
  });

  it("le dernier passage de relais est mis en avant", () => {
    const html = taskDetailHtml(
      data({
        coordination: [
          signal({ eventId: "e-1", intent: "handoff", text: "Je reprends la tâche demain matin.", at: "2026-09-11T08:00:00Z" }),
          signal({ eventId: "e-2", intent: "handoff", text: "Relais final : tests lancés, reste la doc.", at: "2026-09-11T18:00:00Z" }),
        ],
      }),
    );
    expect(html).toContain("Dernier passage de relais");
    // C'est bien le plus récent qui est mis en avant, avant le fil.
    expect(html.indexOf("Dernier passage de relais")).toBeLessThan(html.indexOf("Échanges"));
    expect(html.indexOf("Dernier passage de relais")).toBeLessThan(html.indexOf("Relais final"));
    // Le fil reste complet : l'ancien relais n'est pas effacé de l'historique.
    expect(html).toContain("Je reprends la tâche demain matin.");
  });

  it("question sans réponse : à traiter, ton warning", () => {
    const html = taskDetailHtml(data({ coordination: [signal()] }));
    expect(html).toContain("À traiter");
    expect(html).toContain('class="task-coordination-pending"');
    expect(html).toContain("ds-badge ds-badge--warning");
    // Répondue, la question disparaît de « À traiter ».
    const answered = taskDetailHtml(
      data({
        coordination: [signal(), signal({ eventId: "e-2", inReplyTo: "e-1", at: "2026-09-11T10:00:00Z" })],
      }),
    );
    expect(answered).not.toContain("À traiter");
  });

  it("texte d'une autre session : échappé, jamais interprété", () => {
    const html = taskDetailHtml(
      data({ coordination: [signal({ text: "<script>alert('x')</script>" })] }),
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("vide vs indisponible : deux messages distincts, jamais bloquant", () => {
    expect(taskDetailHtml(data({ coordination: [] }))).toContain("Aucun échange de coordination");
    const down = taskDetailHtml(data({ coordination: null }));
    expect(down).toContain("Coordination indisponible");
    // La fiche reste complète : la tâche et les autres sections survivent.
    expect(down).toContain("Optimiser les éclairages");
    expect(down).not.toContain("ds-notice--danger");
  });

  it("jamais d'identifiant de signal lisible, section toujours ouverte", () => {
    const html = taskDetailHtml(data({ coordination: [signal({ eventId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" })] }));
    expect(unfoldedText(html)).not.toContain("aaaaaaaa-bbbb");
    // Ouverte par défaut : elle ne vit pas dans un bloc replié.
    const section = html.slice(html.indexOf('aria-label="Coordination"'));
    expect(section.slice(0, section.indexOf("</section>"))).not.toContain("<details");
    expect(section.slice(0, section.indexOf("</section>"))).not.toContain("<summary");
  });
});
