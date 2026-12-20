import { describe, expect, it } from "vitest";
import { nextStep, ONBOARDING_STEPS, previousStep, stepById, STEP_GROUPS, STEP_ORDER } from "./steps";

describe("onboarding steps", () => {
  it("covers the studio-creation journey in order", () => {
    expect(STEP_ORDER).toEqual([
      "bienvenue",
      "connexion",
      "verification",
      "studio",
      "inviter",
      "final",
      "termine",
    ]);
  });

  it("shows four visible steps and only the invitation can be skipped, no project or folder", () => {
    expect(STEP_GROUPS).toEqual(["Bienvenue", "Créer votre studio", "Inviter", "Prêt"]);
    expect(new Set(ONBOARDING_STEPS.map((step) => step.group))).toEqual(new Set(STEP_GROUPS));
    const optional = ONBOARDING_STEPS.filter((step) => !step.required).map((step) => step.id);
    expect(optional).toEqual(["inviter"]);
    for (const id of ["projet", "dossier", "memoire", "environnement", "assistant"] as const) {
      expect(() => stepById(id as never)).toThrow("unknown onboarding step");
    }
  });

  it("steps use user words, never product internals", () => {
    const banned = ["MCP", "démon", "daemon", "Graphify", "Vault", "token", "UUID", "sidecar", "keyring"];
    for (const step of ONBOARDING_STEPS) {
      for (const word of banned) {
        expect(`${step.title} ${step.heading} ${step.intro}`).not.toContain(word);
      }
      expect(step.heading.length).toBeGreaterThan(0);
      expect(step.intro.length).toBeGreaterThan(0);
    }
  });

  it("the ready screen offers project, folder and AI tools later, without requiring them", () => {
    expect(stepById("final").intro).toContain("créer un projet");
  });

  it("walks forward and backward within bounds", () => {
    expect(nextStep("bienvenue")).toBe("connexion");
    expect(nextStep("verification")).toBe("studio");
    expect(nextStep("studio")).toBe("inviter");
    expect(nextStep("inviter")).toBe("final");
    expect(nextStep("termine")).toBeNull();
    expect(previousStep("bienvenue")).toBeNull();
    expect(previousStep("final")).toBe("inviter");
  });
});
