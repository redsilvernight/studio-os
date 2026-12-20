import { describe, expect, it } from "vitest";
import { ApiError, parseErrorBody } from "../api";
import { resolutionErrorView, type ResolvedAgentDefinition } from "../resolutionApi";
import {
  buildResolutionRequest,
  compatibilityComparisonHtml,
  modelProfileHtml,
  provenanceReasonsHtml,
  resolutionFailureHtml,
  resolutionResultHtml,
  rulesTableHtml,
  runtimeHtml,
  inspectorFormHtml,
  identityHtml,
  skillsTableHtml,
  rawJsonHtml,
  safeResponseJson,
} from "./inspector";
import { dsEmptyState, dsSkeleton } from "../ds/ds";

/** Canonical fixture from the roadmap gate (P12 spec §69). */
const resolved = (): ResolvedAgentDefinition =>
  ({
    agent: {
      resource_id: "a1",
      kind: "agent_definition",
      stable_key: "review-helper",
      scope: "studio",
      version: 4,
      version_origin: "lock",
      deprecated: false,
      title: "Review helper",
      content: {},
      provenance: { source: "project_lock", version: 4, scope: "studio", version_origin: "lock", locked: true },
    },
    rules: [
      {
        resource_id: "r1",
        stable_key: "coding-standard",
        scope: "studio",
        version: 3,
        version_origin: "pin",
        deprecated: false,
        title: "",
        content: {},
        paths: [{ relation: "applies_rule", via_kind: "agent_definition", via_resource_id: "a1", via_stable_key: "review-helper", via_version: 4 }],
      },
    ],
    skills: [
      {
        resource_id: "s1",
        stable_key: "code-review",
        scope: "studio",
        version: 5,
        version_origin: "pin",
        deprecated: false,
        title: "",
        content: {},
        provenance: { source: "version_pin", version: 5, relation: "uses_skill", via: "agent_definition:review-helper" },
      },
    ],
    model_profile: {
      resource_id: "m1",
      stable_key: "review-profile",
      scope: "studio",
      version: 2,
      version_origin: "pin",
      deprecated: false,
      title: "",
      requirements: { coding: true },
      provenance: { source: "version_pin", version: 2, relation: "requires_model_profile", via: "agent_definition:review-helper" },
    },
    requirements: { coding: true },
    composed_agents: [],
    workflows: [],
    runtime: {
      target: { runtime_id: "rt1", harness_ref: "opencode", provider_ref: "provider_a", model_ref: "model_a", capabilities: { coding: true, tools: [], local: false } },
      level: "project_override",
      matched_kind: "agent_definition",
      matched_stable_key: "review-helper",
      compatible: true,
      unsatisfied: [],
      provenance: { source: "runtime_binding", binding_level: "project_override", via: "agent_definition:review-helper" },
    },
  }) as unknown as ResolvedAgentDefinition;

const overrideFixture = { targetKind: "agent_definition", stableKey: "", runtimeId: "", machineId: "", harnessRef: "", providerRef: "", modelRef: "" };

describe("buildResolutionRequest", () => {
  it("requires an AgentDefinition stable key", () => {
    expect(buildResolutionRequest({ stableKey: "  ", projectId: "", enableOverride: false, override: overrideFixture })).toEqual({
      ok: false,
      error: "Choisissez un profil d'agent.",
    });
  });

  it("builds a plain request with no ephemeral override", () => {
    const built = buildResolutionRequest({ stableKey: "review-helper", projectId: "", enableOverride: false, override: overrideFixture });
    expect(built).toEqual({ ok: true, value: { stable_key: "review-helper", session_overrides: [] } });
  });

  it("adds a temporary session override without any persistence field", () => {
    const built = buildResolutionRequest({
      stableKey: "review-helper",
      projectId: "p1",
      enableOverride: true,
      override: { ...overrideFixture, targetKind: "model_profile", stableKey: "review-profile", runtimeId: "rt1" },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.project_id).toBe("p1");
    expect(built.value.session_overrides).toHaveLength(1);
    expect(built.value.session_overrides[0]).toMatchObject({ target_kind: "model_profile", target_stable_key: "review-profile" });
    expect(built.value.session_overrides[0]?.target.runtime_id).toBe("rt1");
  });

  it("rejects an override with no anchor", () => {
    const built = buildResolutionRequest({
      stableKey: "review-helper",
      projectId: "",
      enableOverride: true,
      override: { ...overrideFixture, stableKey: "review-helper" },
    });
    expect(built).toEqual({ ok: false, error: "Choisissez un moteur pour l'essai, ou renseignez au moins un détail technique." });
  });

  it("rejects an invalid target kind", () => {
    const built = buildResolutionRequest({
      stableKey: "review-helper",
      projectId: "",
      enableOverride: true,
      override: { ...overrideFixture, targetKind: "invalid_kind", stableKey: "review-profile", runtimeId: "rt1" },
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.error).toContain("profil de modèle");
  });
});

describe("inspectorFormHtml", () => {
  it("lists agent profiles in a select, keeps an unknown prefilled key selectable", () => {
    const agents = [{ key: "review-helper", label: "review-helper" }, { key: "other-agent", label: "Autre <agent>" }];
    const html = inspectorFormHtml("review-helper", "p1", agents);
    expect(html).toContain('<select name="stable_key" required>');
    expect(html).toContain('value="review-helper" selected>');
    expect(html).toContain("Autre &lt;agent&gt;");
    expect(html).not.toContain('<input name="stable_key"');
    expect(inspectorFormHtml("from-url", null, agents)).toContain('value="from-url" selected>from-url');
  });

  it("lists registered engines for the trial", () => {
    const runtimes = [{ id: "rt9", harness_ref: "opencode", model_ref: "model_b", machine_id: null }] as Parameters<typeof inspectorFormHtml>[4];
    const html = inspectorFormHtml(null, null, [], [], runtimes);
    expect(html).toContain('<select name="override_runtime_id">');
    expect(html).toContain('value="rt9">opencode · model_b');
    expect(inspectorFormHtml(null, null, [])).toContain("Aucun moteur enregistré");
  });

  it("selects the accessible current project by name", () => {
    const html = inspectorFormHtml(null, "p1", [], [{ id: "p1", name: "Premier <projet>" }, { id: "p2", name: "Second" }] as Parameters<typeof inspectorFormHtml>[3]);
    expect(html).toContain('<select name="project_id">');
    expect(html).toContain('value="p1" selected>Premier &lt;projet&gt;');
    expect(html).toContain('value="p2">Second');
    expect(html).not.toContain('<input name="project_id"');
  });

  it("does not submit an inaccessible current project and explains empty access", () => {
    const html = inspectorFormHtml(null, "inaccessible", []);
    expect(html).not.toContain('value="inaccessible"');
    expect(html).toContain("Aucun projet accessible");
    expect(html).toContain('value="">Aucun projet en particulier');
  });

  it("renders the ephemeral session override section collapsed, with contract fields only", () => {
    const html = inspectorFormHtml(null, null, []);
    expect(html).toContain("<details");
    expect(html).toContain("Essayer avec un autre moteur (sans rien enregistrer)");
    expect(html).toContain('<details class="ds-tech"><summary>Détails techniques');
    for (const field of ["override_target_kind", "override_stable_key", "override_runtime_id", "override_machine_id", "override_harness_ref", "override_provider_ref", "override_model_ref"]) {
      expect(html).toContain(`name="${field}"`);
    }
    expect(html).not.toContain("session_overrides");
  });

  it("uses French labels and keeps technical ids canonical", () => {
    const html = inspectorFormHtml(null, null, []);
    expect(html).toContain("Pour quel profil d'agent ?");
    expect(html).toContain("Dans quel projet ?");
    expect(html).toContain("Lancer le diagnostic");
    expect(html).not.toContain("POST /resolutions");
  });

  it("has no inline styles or event handlers (CSP)", () => {
    const html = inspectorFormHtml(null, null, []);
    expect(html).not.toMatch(/style\s*=/i);
    expect(html).not.toMatch(/on\w+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
  });
});

describe("resolutionResultHtml", () => {
  it("renders identity, rules, skills, profile, runtime and provenance", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).toContain("review-helper");
    expect(html).toContain("v4");
    expect(html).toContain("coding-standard");
    expect(html).toContain("code-review");
    expect(html).toContain("review-profile");
    expect(html).toContain("rt1");
    expect(html).toContain("opencode");
    expect(html).toContain("provider_a");
    expect(html).toContain("model_a");
    expect(html).toContain("Compatible");
    expect(html).toContain("Pourquoi cette version");
    expect(html).toContain("Quelle affectation a été retenue");
  });

  it("cross-links rules/skills/profile to Library and the runtime to Settings", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).toContain("#/connaissances/savoir-faire/rules/r1");
    expect(html).toContain("#/connaissances/savoir-faire/skills/s1");
    expect(html).toContain("#/connaissances/savoir-faire/model-profiles/m1");
    expect(html).toContain("#/reglages/moteurs/rt1");
  });

  it("prints the server's winner even when local data would suggest otherwise", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).toContain("choisi pour ce projet");
    expect(html).not.toMatch(/\buser\b/i);
  });

  it("wraps sections in ds-panel with stable accessible headings", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).toContain('class="ds-panel inspector-section"');
    for (const id of ["inspector-identity", "inspector-model-profile", "inspector-runtime", "inspector-compatibility", "inspector-provenance", "inspector-rules", "inspector-skills"]) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  it("keeps raw JSON secondary inside a details element", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).toContain("<details");
    expect(html).toContain("Détails bruts");
    expect(html).toContain('<pre class="code">');
  });
});

describe("runtimeHtml / modelProfileHtml", () => {
  it("distinguishes 'no binding selected' from a failure", () => {
    const html = runtimeHtml(null);
    expect(html).toContain("Aucune affectation de moteur sélectionnée");
    expect(html).toContain("résultat valide");
  });

  it("says a missing ModelProfile means no capability requirement", () => {
    expect(modelProfileHtml(null)).toContain("Aucun profil de modèle lié");
    expect(modelProfileHtml(null)).toContain("n'exprime aucune exigence");
  });

  it("renders runtime refs, declared capabilities and a Settings link", () => {
    const html = runtimeHtml(resolved().runtime);
    expect(html).toContain("choisi pour ce projet");
    expect(html).toContain("rt1");
    expect(html).toContain("opencode");
    expect(html).toContain("provider_a");
    expect(html).toContain("model_a");
    expect(html).toContain("#/reglages/moteurs/rt1");
  });

  it("shows a machine identity and links to Machines (no machine detail route)", () => {
    const fixture = resolved();
    fixture.runtime!.target.machine_id = "m-1234567890abcdef";
    const html = runtimeHtml(fixture.runtime);
    expect(html).toContain("Appareil :");
    expect(html).toContain("#/reglages/appareils");
    expect(html).not.toContain("#/reglages/appareils/");
  });

  it("renders inline anchors when no runtime registry id", () => {
    const fixture = resolved();
    fixture.runtime!.target = { ...fixture.runtime!.target, runtime_id: null, harness_ref: "custom-harness", provider_ref: "custom-provider", model_ref: "custom-model" };
    const html = runtimeHtml(fixture.runtime);
    expect(html).not.toContain("#/reglages/moteurs/");
    expect(html).toContain("custom-harness");
    expect(html).toContain("custom-provider");
    expect(html).toContain("custom-model");
  });
});

describe("compatibilityComparisonHtml", () => {
  it("reports the canonical Compatible verdict with requirements and capabilities", () => {
    const html = compatibilityComparisonHtml(resolved());
    expect(html).toContain("Ce que le profil demande");
    expect(html).toContain("Ce que le moteur offre");
    expect(html).toContain("Compatible");
    expect(html).toContain("status ok");
  });

  it("prints the server's unsatisfied list as Incompatible", () => {
    const fixture = resolved();
    fixture.runtime!.compatible = false;
    fixture.runtime!.unsatisfied = ["capability_x", "capability_y"];
    const html = compatibilityComparisonHtml(fixture);
    expect(html).toContain("Incompatible");
    expect(html).toContain("capability_x");
    expect(html).toContain("capability_y");
    expect(html).toContain("status bad");
  });

  it("does not evaluate compatibility without a runtime", () => {
    const fixture = resolved();
    fixture.runtime = null;
    expect(compatibilityComparisonHtml(fixture)).toContain("n'est pas évaluée");
  });

  it("unknown is never shown as Compatible", () => {
    const fixture = resolved();
    fixture.runtime = null;
    const html = compatibilityComparisonHtml(fixture);
    expect(html).not.toContain("Compatible");
    expect(html).not.toContain("status ok");
  });

  it("never invents a numeric score", () => {
    const html = compatibilityComparisonHtml(resolved());
    expect(html).not.toMatch(/\d+%/);
    expect(html).not.toContain("score");
  });
});

describe("rulesTableHtml / skillsTableHtml", () => {
  it("shows the dependency path provenance and Library link", () => {
    const html = rulesTableHtml(resolved().rules);
    expect(html).toContain("applique la règle");
    expect(html).toContain("review-helper");
    expect(html).toContain("#/connaissances/savoir-faire/rules/r1");
    expect(html).toContain('class="ds-table-wrap"');
  });

  it("renders a French empty state for both", () => {
    expect(rulesTableHtml([])).toContain("Aucune règle résolue");
    expect(skillsTableHtml([])).toContain("Aucune compétence résolue");
    expect(rulesTableHtml([])).toContain("ds-empty");
  });

  it("shows the deprecated badge when applicable", () => {
    const fixture = resolved();
    fixture.rules![0]!.deprecated = true;
    const html = rulesTableHtml(fixture.rules);
    expect(html).toContain("Déprécié");
    expect(html).toContain("status bad");
  });

  it("links skills to the Library with their provenance reason", () => {
    const html = skillsTableHtml(resolved().skills);
    expect(html).toContain("code-review");
    expect(html).toContain("#/connaissances/savoir-faire/skills/s1");
    expect(html).toContain("version figée");
  });
});

describe("provenanceReasonsHtml", () => {
  it("answers why for version, rule, skill, profile and binding", () => {
    const html = provenanceReasonsHtml(resolved());
    expect(html).toContain("Pourquoi cette version");
    expect(html).toContain("Pourquoi la règle coding-standard");
    expect(html).toContain("Pourquoi la compétence code-review");
    expect(html).toContain("Pourquoi ce profil de modèle");
    expect(html).toContain("Quelle affectation a été retenue");
    expect(html).toContain("choisi pour ce projet");
    expect(html).toContain("affectation de moteur");
  });

  it("says no binding won when the server selected none", () => {
    const fixture = resolved();
    fixture.runtime = null;
    expect(provenanceReasonsHtml(fixture)).toContain("pas d'affectation de moteur applicable");
  });

  it("surfaces a session override source", () => {
    const fixture = resolved();
    fixture.runtime!.provenance = { source: "session_override", binding_level: "session", via: "agent_definition:review-helper", locked: false };
    expect(provenanceReasonsHtml(fixture)).toContain("essai ponctuel (non enregistré)");
  });
});

describe("resolutionFailureHtml", () => {
  it("renders runtime_incompatible with level, unsatisfied and no fallback", () => {
    const error = new ApiError(
      parseErrorBody(422, {
        detail: {
          error_code: "runtime_incompatible",
          level: "project_override",
          matched_kind: "agent_definition",
          matched_stable_key: "review-helper",
          unsatisfied: ["capability_x"],
        },
      }),
    );
    const html = resolutionFailureHtml(resolutionErrorView(error));
    expect(html).toContain("runtime_incompatible");
    expect(html).toContain("choisi pour ce projet");
    expect(html).toContain("capability_x");
    expect(html).toContain("ne choisit jamais un autre moteur");
    expect(html).toContain('data-inspector-focus="override_runtime_id">Choisir un autre moteur');
    expect(html).toContain('<details class="ds-tech">');
    expect(html).toContain('role="alert"');
  });

  it("escapes server data in the failure message", () => {
    const error = new ApiError(parseErrorBody(422, { detail: { error_code: "runtime_incompatible", unsatisfied: ["<img src=x>"] } }));
    const html = resolutionFailureHtml(resolutionErrorView(error));
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
  });

  it("offers another project on 403 only when a project was chosen", () => {
    const view = resolutionErrorView(new ApiError(parseErrorBody(403, { detail: { error_code: "forbidden", message: "no" } })));
    expect(resolutionFailureHtml(view)).toContain("Choisir un autre projet");
    expect(resolutionFailureHtml(view, null, false)).not.toContain("Choisir un autre projet");
  });

  it("renders a masked 404 without revealing ownership", () => {
    const error = new ApiError(parseErrorBody(404, { detail: { error_code: "definition_not_found" } }));
    const html = resolutionFailureHtml(resolutionErrorView(error));
    expect(html).toContain("Profil introuvable");
    expect(html).toContain('data-inspector-focus="stable_key">Choisir un autre profil');
    expect(html).not.toMatch(/own/i);
    expect(html).not.toMatch(/propriété/i);
  });

  it("renders an invalid_resolution_input reason", () => {
    const error = new ApiError(parseErrorBody(422, { detail: { error_code: "invalid_resolution_input", reason: "duplicate_session_override" } }));
    expect(resolutionFailureHtml(resolutionErrorView(error))).toContain("duplicate_session_override");
  });

  it("renders an auth error with its status", () => {
    const error = new ApiError(parseErrorBody(401, { detail: { error_code: "unauthorized", message: "Invalid token" } }));
    const html = resolutionFailureHtml(resolutionErrorView(error));
    expect(html).toContain("Session expirée");
    expect(html).toContain("Se reconnecter");
    expect(html).toContain("401");
  });

  it("renders a generic server error with code and message", () => {
    const error = new ApiError(parseErrorBody(500, { detail: { error_code: "internal_error", message: "Server error" } }));
    const html = resolutionFailureHtml(resolutionErrorView(error));
    expect(html).toContain("internal_error");
    expect(html).toContain('id="inspector-retry"');
  });

  it("returns empty string on success (resolved provided)", () => {
    const view = resolutionErrorView(new ApiError(parseErrorBody(422, { detail: { error_code: "runtime_incompatible" } })));
    expect(resolutionFailureHtml(view, resolved())).toBe("");
  });
});

describe("identityHtml", () => {
  it("renders identity with version, origin, scope and a Library link", () => {
    const html = identityHtml(resolved());
    expect(html).toContain("review-helper");
    expect(html).toContain("v4");
    expect(html).toContain("figée pour ce projet");
    expect(html).toContain("Pour tout le studio");
    expect(html).toContain("#/connaissances/savoir-faire/agent-definitions/a1");
  });

  it("shows a deprecated badge when applicable", () => {
    const fixture = resolved();
    fixture.agent.deprecated = true;
    expect(identityHtml(fixture)).toContain("status bad");
  });
});

describe("raw data safety (allowlist, no secrets)", () => {
  it("safeResponseJson contains only safe fields", () => {
    const json = safeResponseJson(resolved());
    expect(json).toContain("resource_id");
    expect(json).toContain("stable_key");
    expect(json).toContain("version");
    expect(json).toContain("provenance");
    expect(json).toContain("requirements");
  });

  it("never leaks secrets or credentials, even in raw data", () => {
    const haystacks = [safeResponseJson(resolved()), rawJsonHtml(resolved())].join("\n").toLowerCase();
    for (const forbidden of ["secret", "password", "token", "authorization", "credential", "api_key", "apikey", "bearer"]) {
      expect(haystacks).not.toContain(forbidden);
    }
  });

  it("wraps raw data in a details element", () => {
    const html = rawJsonHtml(resolved());
    expect(html).toContain('<details class="ds-tech inspector-raw">');
    expect(html).toContain("Détails bruts");
    expect(html).toContain('<pre class="code">');
  });
});

describe("French UI / CSP", () => {
  it("user-facing text is in French", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).toContain("Profil d'agent");
    expect(html).toContain("Moteur retenu");
    expect(html).toContain("Compatibilité");
    expect(html).toContain("Pourquoi ce résultat");
  });

  it("keeps technical ids in canonical form", () => {
    const html = resolutionResultHtml(resolved());
    for (const value of ["review-helper", "coding-standard", "code-review", "review-profile", "rt1", "opencode", "provider_a", "model_a", "project_override", "runtime_binding"]) {
      expect(html).toContain(value);
    }
  });

  it("has no inline styles, handlers or javascript: URLs", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).not.toMatch(/style\s*=/i);
    expect(html).not.toMatch(/on\w+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
  });
});

describe("Empty / Loading / Error structural states", () => {
  it("empty state explains purpose and offers an action", () => {
    const html = dsEmptyState("Aucune inspection lancée", "Choisissez un champ puis lancez une résolution.", { label: "Nouvelle inspection", href: "#/reglages/avance/inspecteur" });
    expect(html).toContain("Aucune inspection lancée");
    expect(html).toContain("Nouvelle inspection");
  });

  it("loading skeleton announces itself to assistive tech", () => {
    const html = dsSkeleton(4);
    expect(html).toContain('role="status"');
    expect(html).toContain("Chargement en cours");
    expect(html).toContain("ds-sr-only");
  });

  it("errors use role=alert and the danger notice", () => {
    const error = new ApiError(parseErrorBody(422, { detail: { error_code: "runtime_incompatible" } }));
    const html = resolutionFailureHtml(resolutionErrorView(error));
    expect(html).toContain('role="alert"');
    expect(html).toContain("ds-notice--danger");
  });
});

describe("Accessibility and responsive structure", () => {
  it("result sections expose an accessible heading hierarchy", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).toMatch(/<h2[^>]*id="inspector-identity"/);
    expect(html).toMatch(/<h2[^>]*id="inspector-runtime"/);
    expect(html).toMatch(/<h2[^>]*id="inspector-compatibility"/);
    expect(html).toMatch(/<h2[^>]*id="inspector-provenance"/);
  });

  it("compatibility labels are textual, never colour-only", () => {
    const ok = compatibilityComparisonHtml(resolved());
    expect(ok).toContain("Compatible");
    const fixture = resolved();
    fixture.runtime!.unsatisfied = ["capability_x"];
    expect(compatibilityComparisonHtml(fixture)).toContain("Incompatible");
  });

  it("tables are wrapped for local horizontal scroll", () => {
    expect(rulesTableHtml(resolved().rules)).toContain('class="ds-table-wrap"');
    expect(skillsTableHtml(resolved().skills)).toContain('class="ds-table-wrap"');
    expect(compatibilityComparisonHtml(resolved())).toContain('class="ds-table-wrap"');
  });
});

describe("V2 alignment (wireframes/tools.html)", () => {
  it("puts the resolved identity first, verdict included, with one primary action", () => {
    const html = resolutionResultHtml(resolved());
    const hero = html.slice(0, html.indexOf("tool-columns"));
    expect(hero).toContain('class="ds-hero inspector-hero"');
    expect(hero).toContain("opencode · provider_a · model_a fera ce travail");
    expect(hero).toContain("Compatible");
    expect(hero.match(/ds-btn--primary/g) ?? []).toHaveLength(1);
    expect(hero).toContain('data-inspector-jump="inspector-provenance">Pourquoi ?');
    expect(hero).toContain('data-inspector-jump="inspector-compatibility"');
  });

  it("moves provenance and structured failures to the context column, keeps the ids", () => {
    const html = resolutionResultHtml(resolved());
    const aside = html.slice(html.indexOf('class="ds-card tool-context"'));
    expect(aside).toContain('id="inspector-provenance"');
    expect(aside).toContain("Quelle affectation a été retenue");
    expect(aside).not.toContain("Échecs structurés");
    expect(html.indexOf('id="inspector-provenance"')).toBeGreaterThan(html.indexOf("tool-columns"));
  });

  it("folds the resource identifier instead of showing it in the flow", () => {
    const identity = identityHtml(resolved());
    expect(identity).not.toContain("<dt>Ressource</dt>");
    expect(identity).toContain('<details class="ds-tech">');
    expect(identity).toContain(resolved().agent.resource_id);
  });

  it("no inline styles or handlers in the new layout", () => {
    const html = resolutionResultHtml(resolved());
    expect(html).not.toMatch(/style\s*=/i);
    expect(html).not.toMatch(/on\w+\s*=/i);
  });
});
