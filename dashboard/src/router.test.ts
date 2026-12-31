import { describe, expect, it } from "vitest";
import { canonicalHash } from "./routeAliases";
import { parseRoute } from "./router";

describe("parseRoute", () => {
  it("defaults to the dashboard", () => {
    expect(parseRoute("")).toEqual({ name: "dashboard" });
    expect(parseRoute("#/")).toEqual({ name: "dashboard" });
  });

  it("routes unknown hashes to notFound, no longer silently to the dashboard (UI-2, DEC-0079)", () => {
    expect(parseRoute("#/unknown")).toEqual({ name: "notFound", hash: "#/unknown" });
  });

  it("parses projects and project tabs", () => {
    expect(parseRoute("#/projects")).toEqual({ name: "projects" });
    expect(parseRoute("#/projects/abc")).toEqual({ name: "project", id: "abc", tab: "overview" });
    expect(parseRoute("#/projects/abc/tasks")).toEqual({ name: "project", id: "abc", tab: "tasks" });
    expect(parseRoute("#/projects/abc/claims")).toEqual({ name: "project", id: "abc", tab: "claims" });
    expect(parseRoute("#/projects/abc/roadmap")).toEqual({ name: "project", id: "abc", tab: "roadmap" });
  });

  it("parses a targeted roadmap and rejects deeper roadmap paths", () => {
    expect(parseRoute("#/projects/abc/roadmap/r1")).toEqual({ name: "project", id: "abc", tab: "roadmap", roadmapId: "r1" });
    expect(parseRoute("#/projects/abc/roadmap/r%201")).toEqual({ name: "project", id: "abc", tab: "roadmap", roadmapId: "r 1" });
    expect(parseRoute("#/projects/abc/roadmap/r1/extra")).toEqual({ name: "notFound", hash: "#/projects/abc/roadmap/r1/extra" });
    expect(parseRoute("#/projects/abc/tasks/r1")).toEqual({ name: "project", id: "abc", tab: "tasks" });
  });

  it("parses the UI-4 workspace tabs and falls back to overview otherwise", () => {
    expect(parseRoute("#/projects/abc/activity")).toEqual({ name: "project", id: "abc", tab: "activity" });
    expect(parseRoute("#/projects/abc/history")).toEqual({ name: "project", id: "abc", tab: "history" });
    expect(parseRoute("#/projects/abc/decisions")).toEqual({ name: "project", id: "abc", tab: "decisions" });
    expect(parseRoute("#/projects/abc/members")).toEqual({ name: "project", id: "abc", tab: "members" });
    expect(parseRoute("#/projects/abc/ai-integration")).toEqual({
      name: "project",
      id: "abc",
      tab: "ai-integration",
    });
    expect(parseRoute("#/projects/abc/unknown")).toEqual({ name: "project", id: "abc", tab: "overview" });
  });

  it("parses tasks and task detail", () => {
    expect(parseRoute("#/tasks")).toEqual({ name: "tasks" });
    expect(parseRoute("#/tasks/t-1")).toEqual({ name: "task", id: "t-1" });
  });

  it("parses the DASH-4/DASH-5 screens", () => {
    expect(parseRoute("#/machines")).toEqual({ name: "machines" });
    expect(parseRoute("#/decisions")).toEqual({ name: "decisions" });
    expect(parseRoute("#/transfers")).toEqual({ name: "transfers" });
    expect(parseRoute("#/machines/extra")).toEqual({ name: "notFound", hash: "#/machines/extra" });
  });

  it("parses the UI-6 Agents routes (detail utiles, pas de détail vide)", () => {
    expect(parseRoute("#/agents")).toEqual({ name: "agents" });
    expect(parseRoute("#/agents/a-1")).toEqual({ name: "agent", id: "a-1" });
    expect(parseRoute("#/agents/a%2Fb")).toEqual({ name: "agent", id: "a/b" });
    expect(parseRoute("#/agents/a/b")).toEqual({ name: "notFound", hash: "#/agents/a/b" });
  });

  it("parses the P14 Vault routes (liste + détail, rien de plus)", () => {
    expect(parseRoute("#/vault")).toEqual({ name: "vault" });
    expect(parseRoute("#/vault/n1")).toEqual({ name: "vaultDetail", id: "n1" });
    expect(parseRoute("#/vault/n%201")).toEqual({ name: "vaultDetail", id: "n 1" });
    expect(parseRoute("#/vault/n1/extra")).toEqual({ name: "notFound", hash: "#/vault/n1/extra" });
    expect(parseRoute("#/vault/atlas")).toEqual({ name: "vaultAtlas" });
    expect(parseRoute("#/graphs")).toEqual({ name: "vaultAtlas" });
    expect(parseRoute("#/graphs/abc")).toEqual({ name: "vaultAtlas" });
  });

  it("parses the P12 Library routes", () => {
    expect(parseRoute("#/library")).toEqual({ name: "library", kind: null });
    expect(parseRoute("#/library/rules")).toEqual({ name: "library", kind: "rules" });
    expect(parseRoute("#/library/skills")).toEqual({ name: "library", kind: "skills" });
    expect(parseRoute("#/library/agent-definitions")).toEqual({ name: "library", kind: "agent-definitions" });
    expect(parseRoute("#/library/workflows")).toEqual({ name: "library", kind: "workflows" });
    expect(parseRoute("#/library/model-profiles")).toEqual({ name: "library", kind: "model-profiles" });
    expect(parseRoute("#/library/rules/abc")).toEqual({ name: "libraryDetail", kind: "rules", id: "abc" });
    expect(parseRoute("#/library/nope")).toEqual({ name: "notFound", hash: "#/library/nope" });
  });

  it("parses the P12 Configuration routes", () => {
    expect(parseRoute("#/configuration")).toEqual({ name: "configRuntimes" });
    expect(parseRoute("#/configuration/runtimes")).toEqual({ name: "configRuntimes" });
    expect(parseRoute("#/configuration/runtimes/nouveau")).toEqual({ name: "configRuntimes", create: true });
    expect(parseRoute("#/configuration/runtimes/rt1")).toEqual({ name: "configRuntime", id: "rt1" });
    expect(parseRoute("#/configuration/bindings")).toEqual({ name: "configBindings" });
    expect(parseRoute("#/configuration/application")).toEqual({ name: "configApplication" });
    expect(parseRoute("#/configuration/integrations")).toEqual({ name: "configIntegrations" });
    expect(parseRoute("#/configuration/integrations/11111111-2222-4333-8444-555555555555")).toEqual({
      name: "configIntegrations",
      workspaceId: "11111111-2222-4333-8444-555555555555",
    });
    expect(parseRoute("#/configuration/project")).toEqual({ name: "configProject", tab: "resources" });
    expect(parseRoute("#/configuration/project/locks")).toEqual({ name: "configProject", tab: "locks" });
    expect(parseRoute("#/configuration/project/overrides")).toEqual({ name: "configProject", tab: "overrides" });
  });

  it("parses the Resolution Inspector routes", () => {
    expect(parseRoute("#/inspector")).toEqual({ name: "inspector", stableKey: null });
    expect(parseRoute("#/inspector/review-helper")).toEqual({ name: "inspector", stableKey: "review-helper" });
    expect(parseRoute("#/inspector/a%2Fb")).toEqual({ name: "inspector", stableKey: "a/b" });
  });

  it("parses the internal UI-1 Design System route (DEC-0078, no nav entry)", () => {
    expect(parseRoute("#/design-system")).toEqual({ name: "designSystem" });
    expect(parseRoute("#/design-system/extra")).toEqual({ name: "notFound", hash: "#/design-system/extra" });
  });

  it("parses the P11 first-run assistant route (desktop only, no nav entry)", () => {
    expect(parseRoute("#/bienvenue")).toEqual({ name: "onboarding" });
    expect(parseRoute("#/bienvenue/extra")).toEqual({ name: "notFound", hash: "#/bienvenue/extra" });
  });
});

describe("adresses et redirections (R2-adresses, DEC-0394)", () => {
  const redirects: Array<[old: string, next: string]> = [
    ["#/projects", "#/projets"],
    ["#/projects/p1", "#/projets/p1"],
    ["#/projects/p1/roadmap/r1", "#/projets/p1/plan/r1"],
    ["#/projects/p1/mission", "#/projets/p1/executions"],
    ["#/projects/p1/tasks", "#/projets/p1/taches"],
    ["#/projects/p1/claims", "#/projets/p1/reservations"],
    ["#/projects/p1/activity", "#/projets/p1/activite"],
    ["#/projects/p1/history", "#/projets/p1/historique"],
    ["#/projects/p1/decisions", "#/projets/p1/decisions"],
    ["#/projects/p1/members", "#/projets/p1/equipe"],
    ["#/projects/p1/ai-integration", "#/projets/p1/integration-ia"],
    ["#/tasks", "#/taches"],
    ["#/tasks/t1", "#/taches/t1"],
    ["#/decisions", "#/a-valider"],
    ["#/agents", "#/equipe-ia"],
    ["#/agents/a1", "#/equipe-ia/a1"],
    ["#/library", "#/connaissances/savoir-faire"],
    ["#/vault", "#/connaissances/notes"],
    ["#/vault/n1", "#/connaissances/notes/n1"],
    ["#/vault/atlas", "#/connaissances/carte"],
    ["#/graphs", "#/connaissances/carte"],
    ["#/graphs/abc", "#/connaissances/carte"],
    ["#/inspector/a%2Fb", "#/reglages/avance/inspecteur/a%2Fb"],
    ["#/transfers", "#/fichiers"],
    ["#/administration", "#/reglages"],
    ["#/admin", "#/reglages"],
    ["#/administration/mesures", "#/reglages/mesures"],
    ["#/admin/mesures", "#/reglages/mesures"],
    ["#/accounts", "#/reglages/equipe-acces"],
    ["#/machines", "#/reglages/appareils"],
    ["#/configuration", "#/reglages/moteurs"],
    ["#/configuration/runtimes", "#/reglages/moteurs"],
    ["#/configuration/runtimes/rt1", "#/reglages/moteurs/rt1"],
    ["#/configuration/bindings", "#/reglages/moteurs/affectations"],
    ["#/configuration/integrations?workspace=w1", "#/reglages/connexions-ia?workspace=w1"],
    ["#/configuration/application", "#/reglages/application"],
    ["#/configuration/project", "#/reglages/avance/projet"],
    ["#/reglages/automatismes", "#/reglages/synchronisation/protections"],
    ["#/configuration/hooks", "#/reglages/synchronisation/protections"],
    ["#/design-system", "#/reglages/avance/design-system"],
    ["#/workspaces", "#/reglages/dossiers"],
  ];

  it.each(redirects)("%s redirige vers %s, qui ouvre la même page", (old, next) => {
    expect(canonicalHash(old)).toBe(next);
    expect(canonicalHash(next)).toBe(next);
    expect(parseRoute(next)).toEqual(parseRoute(old));
    expect(parseRoute(next).name).not.toBe("notFound");
  });

  it("laisse intact le lien d'invitation envoyé par e-mail", () => {
    const link = "#/invitations/accept/tok";
    expect(canonicalHash(link)).toBe(link);
    expect(parseRoute(link)).toEqual({ name: "invitationAccept", token: "tok" });
  });

  it("garde en 404 une ancienne adresse inconnue", () => {
    expect(parseRoute("#/configuration/nope").name).toBe("notFound");
  });
});
