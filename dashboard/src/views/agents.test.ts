/**
 * Équipe IA (maquette Atelier) : phrase de synthèse, cartes par projet,
 * fiche lisible (comptes rendus en phrases, Moteur IA, Expert replié).
 * Aucune fonction experte perdue : identifiants et notes d'identité
 * dorment dans la fiche, en Expert.
 *
 * DOM-free (vitest, node) : assertions sur les chaînes produites +
 * lecture statique de agents.css pour le responsive.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  activityAgoText,
  activitySinceText,
  agentAvailabilityGroup,
  agentCardFacts,
  agentCardHtml,
  agentDisplayName,
  agentEngineCardHtml,
  agentHeroHtml,
  agentHeroTarget,
  agentIdentityNote,
  isLegacyAgentIdentity,
  agentNotFoundHtml,
  agentPrimaryProject,
  agentRoleLabel,
  agentSignalHtml,
  agentSkillsCardHtml,
  agentsListHtml,
  agentsLoadingHtml,
  agentDetailHtml,
  agentsSummaryText,
  buildAgentNames,
  reportStatus,
  reportTitle,
  reportRowHtml,
  AGENT_GROUP_LABEL,
} from "./agents";
import type { AgentActivity } from "../agentsApi";

const A1 = "aaaaaaaa-0000-4111-8111-000000000001";
const M1 = "bbbbbbbb-0000-4111-8111-000000000001";
const T1 = "cccccccc-0000-4111-8111-000000000001";
const P1 = "11111111-2222-4333-8444-555555555555";

const NOW = Date.parse("2026-09-18T12:00:00Z");

const agentOf = (extra: Record<string, unknown> = {}) =>
  ({
    id: A1,
    machine_id: M1,
    display_name: "Claude Atlas",
    agent_kind: "code",
    agent_profile: "Revue et correction",
    harness: "opencode",
    provider: "anthropic",
    model: "claude-test",
    created_at: "2026-09-01T10:00:00Z",
    updated_at: "2026-09-17T10:00:00Z",
    version: 2,
    ...extra,
  }) as never;

const taskOf = (extra: Record<string, unknown> = {}) =>
  ({
    id: T1,
    project_id: P1,
    readable_id: "T-9",
    title: "Corriger l'authentification",
    description: null,
    status: "in_progress",
    claimed_by_machine_id: M1,
    claimed_by_agent_id: A1,
    created_at: "2026-09-10T10:00:00Z",
    updated_at: "2026-09-17T11:00:00Z",
    version: 3,
    ...extra,
  }) as never;

const projectOf = () =>
  ({
    id: P1,
    slug: "phare",
    name: "Jeu Phare",
    description: null,
    archived: false,
    created_at: "2026-09-01T10:00:00Z",
    updated_at: "2026-09-10T10:00:00Z",
    version: 7,
  }) as never;

const names = buildAgentNames([taskOf()], [projectOf()]);

const activityOf = (signal: AgentActivity["signal"], extra: Partial<AgentActivity> = {}): AgentActivity => ({
  signal,
  openSession: null,
  lastActivityAt: "2026-09-18T11:55:00Z",
  lastActivitySource: "ai-work",
  workCount: 1,
  sessionCount: 0,
  ...extra,
});

const openSession = () =>
  ({
    id: "s1",
    task_id: T1,
    machine_id: M1,
    agent_id: A1,
    started_at: "2026-09-18T11:00:00Z",
    ended_at: null,
  }) as never;

const workOf = (extra: Record<string, unknown> = {}) =>
  ({
    id: "w1",
    task_id: T1,
    project_id: P1,
    agent_id: A1,
    machine_id: M1,
    summary: "Corriger l'authentification",
    status: "started",
    changed_files: [],
    tests_run: [],
    started_at: "2026-09-18T11:50:00Z",
    ended_at: null,
    agent_profile: null,
    harness: null,
    provider: null,
    model: null,
    ...extra,
  }) as never;

function visibleText(html: string): string {
  return html
    .replace(/<details[\s>][\s\S]*?<\/details>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("agentSignalHtml (DERIVED, vocabulaire honnête)", () => {
  it("ne présente jamais une présence calculée comme canonique", () => {
    for (const signal of ["open-session", "recent", "past", "none", "unknown"] as const) {
      const html = agentSignalHtml(activityOf(signal));
      expect(html).not.toMatch(/>\s*En ligne\s*</);
      expect(html).not.toContain("En ligne");
    }
  });

  it("explicite chaque état en français, couleur jamais seul signal", () => {
    expect(agentSignalHtml(activityOf("open-session"))).toContain("Session de travail ouverte");
    expect(agentSignalHtml(activityOf("open-session"))).toContain("pas une preuve de connexion");
    expect(agentSignalHtml(activityOf("recent"))).toContain("Actif récemment");
    expect(agentSignalHtml(activityOf("recent"))).toContain("pas une présence garantie");
    expect(agentSignalHtml(activityOf("past"))).toContain("Dernière activité");
    expect(agentSignalHtml(activityOf("none"))).toContain("Aucune activité observée");
    expect(agentSignalHtml(activityOf("unknown"))).toContain("Activité inconnue");
  });
});

describe("agentDisplayName / agentRoleLabel (C2 : humain d'abord)", () => {
  it("nom humain, repli générique sans identifiant", () => {
    expect(agentDisplayName(agentOf())).toBe("Claude Atlas");
    expect(agentDisplayName(agentOf({ display_name: "   " }))).toBe("Agent sans nom");
  });

  it("rôle déclaré ou null, jamais fabriqué", () => {
    expect(agentRoleLabel(agentOf())).toBe("code");
    expect(agentRoleLabel(agentOf({ agent_kind: "   " }))).toBeNull();
  });
});

describe("agentAvailabilityGroup (5 signaux → Au travail / Disponible / Endormi)", () => {
  it("session ouverte et récent restent distingués, le reste est endormi", () => {
    expect(agentAvailabilityGroup("open-session")).toBe("working");
    expect(agentAvailabilityGroup("recent")).toBe("available");
    expect(agentAvailabilityGroup("past")).toBe("asleep");
    expect(agentAvailabilityGroup("none")).toBe("asleep");
    expect(agentAvailabilityGroup("unknown")).toBe("asleep");
    expect(AGENT_GROUP_LABEL.working).toBe("Au travail");
    expect(AGENT_GROUP_LABEL.available).toBe("Disponible");
    expect(AGENT_GROUP_LABEL.asleep).toBe("Endormi");
  });
});

describe("agentsSummaryText (phrase de synthèse lisible en 5 s)", () => {
  it("compte chaque état en français", () => {
    expect(agentsSummaryText({ working: 1, available: 1, asleep: 1 })).toBe(
      "1 agent au travail, 1 disponible, 1 endormi.",
    );
    expect(agentsSummaryText({ working: 2, available: 0, asleep: 3 })).toBe(
      "2 agents au travail, 0 disponible, 3 endormis.",
    );
  });
});

describe("activitySinceText / activityAgoText (phrases relatives honnêtes)", () => {
  it("session ouverte : « depuis 12 min »", () => {
    expect(activitySinceText("2026-09-18T11:48:00Z", NOW)).toBe("depuis 12 min");
    expect(activitySinceText("2026-09-18T09:00:00Z", NOW)).toBe("depuis 3 h");
  });

  it("dernier travail : « il y a 3 h »", () => {
    expect(activityAgoText("2026-09-18T09:00:00Z", NOW)).toBe("il y a 3 h");
    expect(activityAgoText(null, NOW)).toBeNull();
  });
});

describe("agentPrimaryProject (même ordre honnête que le résumé)", () => {
  it("session ouverte d'abord, puis dernier travail, puis tâche prise", () => {
    const viaSession = agentPrimaryProject(
      agentOf(), activityOf("open-session", { openSession: openSession() }), [], [taskOf()], names,
    );
    expect(viaSession).toEqual({ id: P1, name: "Jeu Phare" });
    const viaWork = agentPrimaryProject(agentOf(), activityOf("recent"), [workOf()], [], names);
    expect(viaWork).toEqual({ id: P1, name: "Jeu Phare" });
    const viaClaim = agentPrimaryProject(agentOf(), activityOf("none"), [], [taskOf()], names);
    expect(viaClaim).toEqual({ id: P1, name: "Jeu Phare" });
  });

  it("rien affirmé sans preuve", () => {
    expect(agentPrimaryProject(agentOf(), activityOf("none"), [], [], names)).toBeNull();
  });
});

describe("agentCardFacts / agentCardHtml (cartes Atelier)", () => {
  it("au travail : phrase avec tâche et durée", () => {
    const activity = activityOf("open-session", { openSession: openSession() });
    const facts = agentCardFacts(agentOf(), activity, [openSession()], [], [taskOf()], names, NOW);
    expect(facts.sentence).toContain("Travaille sur");
    expect(facts.sentence).toContain("depuis");
    const html = agentCardHtml(agentOf(), activity, facts, false);
    expect(html).toContain("Claude Atlas");
    expect(html).toContain(`#/equipe-ia/${A1}`);
    expect(html).toContain("Au travail");
    expect(html).toContain("code");
  });

  it("rôle manquant : « Rôle à préciser », technique et identifiants absents", () => {
    const facts = agentCardFacts(
      agentOf({ display_name: "  ", agent_kind: "  " }), activityOf("none"), [], [], [], names, NOW,
    );
    const html = agentCardHtml(agentOf({ display_name: "  ", agent_kind: "  " }), activityOf("none"), facts, false);
    expect(html).toContain("Agent sans nom");
    expect(html).toContain("Rôle à préciser");
    expect(html).not.toContain("claude-test");
    expect(html).not.toContain("anthropic");
    expect(html).not.toContain("opencode");
    expect(html).not.toContain(M1);
    expect(html).toContain("Endormi");
    expect(html.replace(/href="[^"]*"/g, "")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("mode Par état : le projet s'affiche dans la carte", () => {
    const activity = activityOf("recent");
    const facts = agentCardFacts(agentOf(), activity, [], [workOf()], [], names, NOW);
    const html = agentCardHtml(agentOf(), activity, { ...facts, project: { id: P1, name: "Jeu Phare" } }, true);
    expect(html).toContain("Jeu Phare");
    expect(html).toContain("Disponible");
  });

  it("contient ni style ni handler inline (CSP)", () => {
    const activity = activityOf("open-session", { openSession: openSession() });
    const facts = agentCardFacts(agentOf(), activity, [openSession()], [], [taskOf()], names, NOW);
    const html = agentCardHtml(agentOf(), activity, facts, false);
    expect(html).not.toMatch(/<[^>]*\sstyle\s*=/i);
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  });
});

describe("agentHeroTarget / agentHeroHtml (héros violet, une seule action)", () => {
  it("session ouverte : titre = tâche, action unique vers la tâche", () => {
    const target = agentHeroTarget(
      agentOf(), activityOf("open-session", { openSession: openSession() }), [openSession()], [], [taskOf()], names, NOW,
    );
    expect(target.title).toBe("Corriger l'authentification");
    expect(target.body).toContain("depuis");
    expect(target.taskId).toBe(T1);
    const html = agentHeroHtml(target);
    expect(html).toContain("Travail actuel");
    expect(html).toContain(`href="#/taches/${T1}"`);
    expect(html).toContain("Ouvrir la tâche");
    expect(html.match(/ds-btn--primary|agent-hero-btn/g)).not.toBeNull();
    expect(html).not.toContain("#/projets/");
  });

  it("repli sur le dernier travail observé, jamais inventé", () => {
    const target = agentHeroTarget(agentOf(), activityOf("recent"), [], [workOf()], [], names, NOW);
    expect(target.title).toBe("Corriger l'authentification");
    expect(target.taskId).toBe(T1);
  });

  it("dégrade honnêtement quand les secondaires sont indisponibles", () => {
    const target = agentHeroTarget(agentOf(), activityOf("unknown"), [], [], [], names, NOW);
    expect(target.title).toContain("Travail inconnu");
    expect(agentHeroHtml(target)).not.toContain("#/taches/");
  });

  it("n'affirme rien sans preuve quand tout est chargé", () => {
    const target = agentHeroTarget(agentOf(), activityOf("none"), [], [], [], names, NOW);
    expect(target.title).toContain("Aucun travail observé");
    expect(agentHeroHtml(target)).not.toContain("#/taches/");
  });

  it("contient ni style ni handler inline (CSP)", () => {
    const target = agentHeroTarget(
      agentOf(), activityOf("open-session", { openSession: openSession() }), [openSession()], [], [taskOf()], names, NOW,
    );
    const html = agentHeroHtml(target);
    expect(html).not.toMatch(/<[^>]*\sstyle\s*=/i);
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  });
});

describe("reportStatus / reportTitle (comptes rendus en phrases)", () => {
  it("pastilles lisibles : Terminé, À corriger, Abandonné, En cours", () => {
    expect(reportStatus("completed")).toEqual({ label: "Terminé", tone: "success" });
    expect(reportStatus("approved")).toEqual({ label: "Terminé", tone: "success" });
    expect(reportStatus("changes_requested")).toEqual({ label: "À corriger", tone: "warning" });
    expect(reportStatus("review_requested")).toEqual({ label: "À corriger", tone: "warning" });
    expect(reportStatus("failed")).toEqual({ label: "Abandonné", tone: "danger" });
    expect(reportStatus("started")).toEqual({ label: "En cours", tone: "info" });
  });

  it("le brut technique devient une phrase, sans clé=valeur", () => {
    expect(reportTitle("COMPLETION kind=code ready=true\nRefonte de l'écran titre : code livré, prêt à relire")).toBe(
      "Refonte de l'écran titre : code livré, prêt à relire",
    );
    expect(reportTitle("COMPLETION_EVIDENCE {\"a\": 1}")).toBe("Compte rendu sans titre lisible");
    expect(reportTitle("court")).toBe("court");
  });

  it("ligne complète : phrase, date relative, projet, pastille, contrôle", () => {
    const html = reportRowHtml(workOf({ status: "changes_requested", summary: "Lier les dépôts Git au projet" }), names, NOW);
    expect(html).toContain("Lier les dépôts Git au projet");
    expect(html).toContain("À corriger");
    expect(html).toContain("Jeu Phare");
    expect(html).toContain('href="#/a-valider"');
    expect(html).toContain("Voir le détail du contrôle");
    expect(html).not.toMatch(/COMPLETION|\skind=|\sready=/);
  });

  it("texte d'origine replié quand il diffère du titre", () => {
    const html = reportRowHtml(workOf({ summary: "Fait COMPLETION_EVIDENCE {\"a\": 1}" }), names, NOW);
    expect(html).toContain("<details");
    expect(html).toContain("texte d'origine");
  });
});

describe("agentsListHtml (synthèse, recherche, Par projet / Par état)", () => {
  const activities = new Map([[A1, activityOf("open-session", { openSession: openSession() })]]);

  it("en-tête : synthèse + Ajouter un agent + recherche + bascule", () => {
    const html = agentsListHtml([agentOf()], activities, { sessions: [openSession()], aiWork: [], tasks: [taskOf()] }, names, "", true, { now: NOW });
    expect(html).toContain("<h1>Équipe IA</h1>");
    expect(html).toContain("1 agent au travail, 0 disponible, 0 endormi.");
    expect(html).toContain("+ Ajouter un agent");
    expect(html).toContain('id="agents-search"');
    expect(html).toContain("Par projet");
    expect(html).toContain("Par état");
    expect(html).toContain("Ajouter un agent");
    expect(html).toContain("Voir les appareils");
  });

  it("Par projet : sections avec cartes et « Un autre agent ? »", () => {
    const html = agentsListHtml([agentOf()], activities, { sessions: [openSession()], aiWork: [], tasks: [taskOf()] }, names, "", true, { now: NOW });
    expect(html).toContain("Jeu Phare");
    expect(html).toContain("agent-card");
    expect(html).toContain("Un autre agent ?");
    expect(html).toContain("depuis l'appareil où il travaille");
    expect(html).toContain("Au travail");
  });

  it("Par état : sections Au travail / Disponible / Endormi", () => {
    const html = agentsListHtml([agentOf()], activities, { sessions: [openSession()], aiWork: [], tasks: [taskOf()] }, names, "", true, { grouping: "state", now: NOW });
    expect(html).toContain("Au travail");
    expect(html).toContain("Jeu Phare");
  });

  it("technique, identité et identifiants absents de la liste", () => {
    const html = agentsListHtml([agentOf()], activities, { sessions: [openSession()], aiWork: [], tasks: [taskOf()] }, names, "", true, { now: NOW });
    expect(html).not.toContain("claude-test");
    expect(html).not.toContain("Ancienne identité");
    expect(html).not.toContain("Modèle déclaré");
    expect(html).not.toContain(M1);
  });

  it("empty state explique l'enregistrement, sans bouton de création fictif", () => {
    const html = agentsListHtml([], new Map(), { sessions: [], aiWork: [], tasks: [] }, names, "", true);
    expect(html).toContain("Aucun agent enregistré");
    expect(html).toContain("identité de travail");
    expect(html).not.toContain("Créer un agent");
    expect(html).not.toContain("Nouvel agent");
    expect(html).toContain("#/reglages/appareils");
  });

  it("source secondaire en échec : liste sans activité affirmée", () => {
    const html = agentsListHtml([agentOf()], new Map(), { sessions: [], aiWork: [], tasks: [] }, names, "", false);
    expect(html).toContain("Activité inconnue");
    expect(html).toContain("n'affirme aucune activité");
    expect(html).not.toContain("Aucune activité observée");
  });

  it("recherche sans résultat : état dédié, pas de page vide", () => {
    const html = agentsListHtml([agentOf()], activities, { sessions: [], aiWork: [], tasks: [] }, names, "zzz", true, { now: NOW });
    expect(html).toContain("Aucun résultat pour cette recherche");
    expect(html).not.toContain("Claude Atlas");
  });

  it("français partout, CSP respectée", () => {
    const html = agentsListHtml([agentOf()], activities, { sessions: [], aiWork: [], tasks: [] }, names, "", true, { now: NOW });
    expect(html).not.toMatch(/<[^>]*\sstyle\s*=/i);
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  });

  it("lexique Simple : aucun terme de l'ancienne colonne", () => {
    const html = agentsListHtml([agentOf()], activities, { sessions: [openSession()], aiWork: [workOf()], tasks: [taskOf()] }, names, "", true, { now: NOW });
    const text = visibleText(html).toLowerCase();
    for (const term of ["agents ia", "harnais", "runtime", "liaison", "binding", "jeton machine", "heartbeat", "daemon", "mcp", "configuration", "administration"]) {
      expect(text).not.toContain(term);
    }
  });
});

describe("agentsLoadingHtml", () => {
  it("squelette DS avec en-tête, sans contenu fictif", () => {
    const html = agentsLoadingHtml();
    expect(html).toContain("<h1>Équipe IA</h1>");
    expect(html).toContain("Chargement");
  });
});

describe("agentEngineCardHtml / agentSkillsCardHtml (colonne droite)", () => {
  it("Moteur IA : valeurs déclarées, jamais de clé=valeur brute", () => {
    const html = agentEngineCardHtml(agentOf());
    expect(html).toContain("<h2>Moteur IA</h2>");
    expect(html).toContain("claude-test");
    expect(html).toContain("Anthropic");
    expect(html).toContain("OpenCode");
    expect(html).toContain("Gérer sur l'appareil");
    expect(html).not.toMatch(/COMPLETION|\skind=|\sready=/);
  });

  it("Moteur IA et rôle : noms lisibles, jamais les codes bruts", () => {
    const html = agentEngineCardHtml(agentOf({ model: "claude-sonnet-5-5", harness: "claude-code" }));
    expect(html).toContain("<dd>Claude Sonnet 5.5</dd>");
    expect(html).toContain("<dd>Claude Code</dd>");
    expect(agentRoleLabel(agentOf({ agent_kind: "ai" }))).toBe("Assistant IA");
  });

  it("Compétences : carte conservée, sans donnée inventée", () => {
    const html = agentSkillsCardHtml();
    expect(html).toContain("<h2>Compétences</h2>");
    expect(html).toContain("Aucune compétence renseignée");
  });
});

describe("agentDetailHtml (héros violet + comptes rendus + colonne latérale)", () => {
  const html = agentDetailHtml(agentOf(), activityOf("open-session", { openSession: openSession() }), [openSession()], [workOf()], names, { now: NOW, all: [agentOf()] });

  it("répond qui / travail actuel / comptes rendus, une seule action primaire", () => {
    expect(html).toContain("Claude Atlas");
    expect(html).toContain("Travail actuel");
    expect(html).toContain("Corriger l");
    expect(html).toContain(`href="#/taches/${T1}"`);
    expect(html).toContain("Ouvrir la tâche");
    expect(html).toContain("<h2>Comptes rendus</h2>");
    expect(html).toContain("<h2>Sessions</h2>");
    expect(html).toContain("<h2>Moteur IA</h2>");
    expect(html).toContain("<h2>Compétences</h2>");
    expect(html).not.toContain("<h2>Travail réalisé</h2>");
    expect(html).not.toContain("<h2>Environnement</h2>");
    expect(html).not.toContain("<h2>Administration</h2>");
  });

  it("une seule mention de prudence sur la présence", () => {
    expect(html.match(/pas une preuve de connexion/g)?.length).toBe(1);
  });

  it("comptes rendus lisibles : phrase + pastille, contrôle lié vers À valider", () => {
    const review = agentDetailHtml(agentOf(), activityOf("recent"), [], [workOf({ status: "changes_requested", summary: "Relire" })], names, { now: NOW });
    expect(review).toContain("À corriger");
    expect(review).toContain('href="#/a-valider"');
  });

  it("modèle, permissions et IDs repliés dans l'Expert", () => {
    expect(html).toContain("<details");
    expect(html).toContain("Expert");
    expect(html).toContain("Modèle déclaré");
    expect(html).toContain("claude-test");
    expect(html).toContain("Permissions");
    expect(html).toContain("Définition liée");
    expect(html).toContain("ds-tech");
    expect(html).toContain(A1);
  });

  it("aucune clé=valeur ni identifiant hors Expert", () => {
    expect(visibleText(html)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(visibleText(html)).not.toMatch(/[A-Za-z_]+=[^ ]/);
  });

  it("technique CSP respectée", () => {
    expect(html).not.toMatch(/<[^>]*\sstyle\s*=/i);
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  });
});

describe("agentNotFoundHtml", () => {
  it("état explicite avec retour, sans fuite d'ID brut", () => {
    const html = agentNotFoundHtml(A1);
    expect(html).toContain("Agent introuvable");
    expect(html).toContain('href="#/equipe-ia"');
    expect(html).not.toContain(A1.slice(0, 8));
  });
});

describe("agents.css (cartes Atelier, pas de remplissage artificiel)", () => {
  const css = readFileSync(join(__dirname, "agents.css"), "utf8");

  it("colonne aérée, cartes et grille fiche, empilement mobile, reduced-motion", () => {
    expect(css).toContain("max-width: 1120px");
    expect(css).toContain(".agent-card");
    expect(css).toContain(".agents-cards");
    expect(css).toContain(".agent-grid");
    expect(css).toContain(".agent-hero--current");
    expect(css).toContain("@media (max-width: 640px)");
    expect(css).toContain("prefers-reduced-motion");
  });

  it("aucun tableau technique, aucun remplissage viewport", () => {
    expect(css).not.toContain("<table");
    expect(css).not.toMatch(/100vh|100vw/);
  });
});

describe("identité par modèle et par appareil (DEC-0225)", () => {
  const M2 = "bbbbbbbb-0000-4111-8111-000000000002";
  const canonical = agentOf({
    id: "a-canon",
    display_name: "claude-opus-5-5",
    harness: null,
    model: "claude-opus-5-5",
    stable_key: "agent-model:anthropic/claude-opus-5-5",
  });
  const legacy = agentOf({
    id: "a-legacy",
    display_name: "studio-claude-code",
    harness: "claude-code",
    model: "claude-opus-5-5",
    stable_key: "agents-ensure-claude-code:anthropic/claude-opus-5-5",
  });
  const otherPc = agentOf({
    id: "a-pc2",
    machine_id: M2,
    display_name: "claude-opus-5-5",
    harness: null,
    model: "claude-opus-5-5",
    stable_key: "agent-model:anthropic/claude-opus-5-5",
  });

  it("marque l'ancienne identité et compte les fiches du même modèle sur le même appareil", () => {
    expect(isLegacyAgentIdentity(legacy)).toBe(true);
    expect(isLegacyAgentIdentity(canonical)).toBe(true);
    const all = [canonical, legacy, otherPc];
    expect(agentIdentityNote(legacy, all)).toBe("Ancienne identité · 1 autre fiche de ce modèle sur cet appareil");
    expect(agentIdentityNote(canonical, all)).toBe("Ancienne identité · 1 autre fiche de ce modèle sur cet appareil");
    expect(agentIdentityNote(otherPc, all)).toBe("Ancienne identité");
  });

  it("distingue une identité durable de sa machine d'enregistrement", () => {
    const durable = agentOf({ owner_user_id: "user-one", harness: "codex", stable_key: "canonical-model-v1:key", model: "gpt-6.1-sol" });
    expect(isLegacyAgentIdentity(durable)).toBe(false);
    expect(agentIdentityNote(durable, [durable])).toBe("Identité durable · codex");
  });

  it("signale explicitement le modèle inconnu", () => {
    const harnessOnly = agentOf({ id: "a-h", model: null, harness: "codex", stable_key: "agents-ensure-codex" });
    expect(agentIdentityNote(harnessOnly, [harnessOnly])).toBe("Modèle inconnu");
  });

  it("la note vit en Expert, jamais dans la liste", () => {
    const all = [canonical, legacy];
    const list = agentsListHtml(
      [canonical, legacy],
      new Map(),
      { sessions: [], aiWork: [], tasks: [] },
      buildAgentNames([], []),
      "",
      true,
      { now: NOW },
    );
    expect(visibleText(list)).not.toContain("Ancienne identité");
    const detail = agentDetailHtml(legacy, activityOf("none"), [], [], buildAgentNames([], []), { now: NOW, all });
    expect(detail).toContain("Ancienne identité");
    expect(visibleText(detail)).not.toContain("Ancienne identité");
  });
});
