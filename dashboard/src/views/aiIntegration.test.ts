/**
 * Intégration IA — onglet du workspace. DOM-free : assertions sur les chaînes
 * produites. L'UI n'affirme que ce que le poste a rapporté ; l'action reste
 * une commande locale à copier.
 */
import { describe, expect, it } from "vitest";
import type { AiIntegrationStatus, ReportedMachineIntegration } from "../aiIntegrationApi";
import {
  aiIntegrationHtml,
  desiredHtml,
  machineItemHtml,
  machineVerdict,
} from "./aiIntegration";

const MID = "11111111-2222-4333-8444-555555555555";

function machine(overrides: Partial<ReportedMachineIntegration>): ReportedMachineIntegration {
  return {
    machine_id: MID,
    display_name: "flo-laptop",
    status: "online",
    freshness: "fresh",
    reported_at: "2026-09-30T21:00:00Z",
    project_registered: true,
    harnesses: [],
    ...overrides,
  };
}

const inSync = (value: boolean) => ({
  checked_at: "2026-09-30T20:00:00Z",
  in_sync: value,
  summary: { absent: 0, obsolete: 0, modified: 0, incompatible: 0, up_to_date: 7 },
});

describe("machineVerdict", () => {
  it("jamais rapporté : rien n'est supposé, action proposée", () => {
    const v = machineVerdict(machine({ freshness: "never_reported", reported_at: null, project_registered: null }));
    expect(v.label).toBe("Pas encore configuré");
    expect(v.needsAction).toBe(true);
  });

  it("projet non enregistré, bundle en dérive et rapport ancien demandent une action", () => {
    expect(machineVerdict(machine({ project_registered: false })).label).toBe("Projet non enregistré");
    expect(machineVerdict(machine({ bootstrap: inSync(false) })).label).toBe("À mettre à jour");
    expect(machineVerdict(machine({ freshness: "stale" })).label).toBe("Rapport ancien");
  });

  it("à jour seulement si l'appareil l'a rapporté", () => {
    expect(machineVerdict(machine({ bootstrap: inSync(true) }))).toMatchObject({ label: "À jour", needsAction: false });
    expect(machineVerdict(machine({})).label).toBe("Rapport reçu");
  });
});

describe("desiredHtml", () => {
  it("résume en une ligne, sans liste ni empreinte", () => {
    const html = desiredHtml(
      { plan_hash: "abcdef0123456789", agent_keys: ["a", "b"], artifact_counts: { rule: 3, skill: 2 } },
      null,
    );
    expect(html).toContain("2 agents");
    expect(html).toContain("5 éléments");
    expect(html).not.toContain("abcdef01");
    expect(html).not.toContain("<ul");
  });

  it("affiche l'erreur publique, ou rien", () => {
    expect(desiredHtml(null, "bootstrap_plan_unavailable")).toContain("bootstrap_plan_unavailable");
    expect(desiredHtml(null, null)).toBe("");
  });

  it("rien d'attendu : aucune ligne « 0 agent et 0 élément »", () => {
    expect(desiredHtml({ plan_hash: "x", agent_keys: [], artifact_counts: {} }, null)).toBe("");
  });

  it("l'identité web « dashboard » n'est pas listée comme appareil", () => {
    const html = aiIntegrationHtml({ project_id: "p", machines: [machine({ display_name: "dashboard" })] });
    expect(html).not.toContain("data-machine");
    expect(html).toContain("Aucun appareil");
  });
});

describe("machineItemHtml", () => {
  it("appareil à jour : verdict et outils détectés, pas de bouton", () => {
    const html = machineItemHtml(
      machine({
        bootstrap: inSync(true),
        harnesses: [
          { harness_id: "claude-code", version: "1.2.3", detected: true, configured: true },
          { harness_id: "opencode", detected: false, configured: false },
        ],
      }),
    );
    expect(html).toContain("En ligne");
    expect(html).toContain("Prêt");
    expect(html).not.toContain("Voir comment");
    expect(html).toContain("Claude Code");
    expect(html).not.toContain("claude-code");
    expect(html).not.toContain("OpenCode");
    expect(html).not.toContain("data-resync");
  });

  it("appareil hors ligne au rapport ancien : constat seul, aucune action manuelle", () => {
    const html = machineItemHtml(machine({ status: "offline", freshness: "stale" }));
    expect(html).not.toContain("Jamais vu");
    expect(html).toContain("À mettre à jour");
    expect(html).toContain("Voir comment");
    expect(html).toContain("Détail : Rapport ancien");
    expect(html).not.toContain("data-resync");
    expect(html).not.toContain("studio-client");
    expect(html).not.toContain("<button");
  });

  it("jamais rapporté : « Aucun rapport » et pas d'outil affiché", () => {
    const html = machineItemHtml(machine({ freshness: "never_reported", reported_at: null, project_registered: null }));
    expect(html).toContain("Détail : Pas encore configuré");
    expect(html).toContain("Aucun signe de vie");
    expect(html).not.toContain("Outils IA détectés");
  });

  it("n'expose plus le jargon technique", () => {
    const html = machineItemHtml(machine({ bootstrap: inSync(false) }));
    expect(html).not.toMatch(/bundle|bootstrap|harnais|Resynchroniser/i);
  });
});

describe("aiIntegrationHtml", () => {
  it("résumé, configuration attendue et un appareil par ligne", () => {
    const status: AiIntegrationStatus = {
      project_id: MID,
      desired: { plan_hash: "deadbeef", agent_keys: ["a"], artifact_counts: { rule: 1 } },
      desired_error: null,
      machines: [machine({ bootstrap: inSync(true) }), machine({ machine_id: "x", display_name: "pc-2" })],
    };
    const html = aiIntegrationHtml(status);
    expect(html).toContain("1 appareil sur 2</strong> est prêt");
    expect(html).toContain("1 agent ");
    expect(html).toContain("flo-laptop");
    expect(html).toContain("pc-2");
    expect(html).not.toContain("État désiré");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });

  it("aucun appareil : état vide explicite", () => {
    const html = aiIntegrationHtml({ project_id: MID, desired: null, desired_error: null, machines: [] });
    expect(html).toContain("Aucun appareil n'a encore donné de nouvelles");
    expect(html).not.toContain("appareil sur");
  });
});
