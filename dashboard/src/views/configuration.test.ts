import { describe, expect, it } from "vitest";
import type { RuntimeRegistration, RuntimeStatus } from "../runtimesApi";
import type { RuntimeBinding } from "../bindingsApi";
import type { RuntimeCapabilities, RuntimeTarget } from "../libraryFormat";
import { resetActorNames, setActorNames } from "../actorNames";
import {
  bindingCardHtml,
  bindingScopeLabel,
  bindingScopeDescription,
  bindingTargetHtml,
  capabilitySummary,
  configTabsHtml,
  createBindingFormHtml,
  createRuntimeFormHtml,
  profileChoices,
  runtimeBindingsTableHtml,
  filterBindings,
  capabilitySentences,
  filterRuntimes,
  initialBindingsState,
  initialRuntimesState,
  isBindingsDefaultState,
  isRuntimesDefaultState,
  runtimeHumanTitle,
  runtimeStatusFr,
  runtimeStatusTone,
  runtimeTargetSummary,
  runtimeDetailHtml,
  safeMetadataEntries,
  runtimesPageHtml,
  runtimeVocabularyHtml,
  runtimeOptionLabel,
  updateRuntimeFormHtml,
  capabilityGapsNoticeHtml,
} from "./configuration";

const caps = (overrides: Partial<RuntimeCapabilities> = {}): RuntimeCapabilities => ({
  coding: false,
  tools: [],
  local: false,
  ...overrides,
});

const target = (overrides: Partial<RuntimeTarget>): RuntimeTarget =>
  ({ capabilities: caps(), ...overrides }) as RuntimeTarget;

const runtime = (overrides: Partial<RuntimeRegistration> = {}): RuntimeRegistration =>
  ({
    id: "rt-1",
    owner_user_id: "owner-1",
    machine_id: null,
    harness_ref: "harness-a",
    provider_ref: "provider-a",
    model_ref: "model-a",
    capabilities: caps(),
    capability_source: "declared",
    runtime_metadata: {},
    status: "active" as RuntimeStatus,
    version: 1,
    created_at: "2026-09-01T10:00:00Z",
    updated_at: null,
    ...overrides,
  }) as RuntimeRegistration;

const binding = (overrides: Partial<RuntimeBinding> = {}): RuntimeBinding =>
  ({
    id: "bind-1",
    level: "user",
    owner_user_id: "owner-1",
    project_id: null,
    target_kind: "agent_definition",
    target_stable_key: "review-helper",
    target: target({ runtime_id: "rt-1" }),
    created_at: "2026-09-01T10:00:00Z",
    ...overrides,
  }) as RuntimeBinding;

describe("configTabsHtml", () => {
  it("ne répète pas « Moteurs IA » ni « Application », déjà dans la barre de Réglages", () => {
    const html = configTabsHtml("runtimes");
    expect(html).not.toContain(">Moteurs IA<");
    expect(html).not.toContain(">Application<");
    expect(html).not.toContain('href="#/reglages/application"');
  });

  it("liste les domaines réels (Moteurs IA / Affectations / Projet) en français", () => {
    const html = configTabsHtml("bindings");
    expect(html).toContain("#/reglages/moteurs/affectations");
    expect(html).toContain("#/reglages/avance/projet");
    expect(html).toContain("Affectations");
    expect(html).toContain("Projet");
    expect(html).toMatch(/class="tab active" href="#\/reglages\/moteurs\/affectations"/);
    expect(html).toContain('aria-current="page"');
  });

  it("ne fabrique aucune surface inexistante (pas de Compte / Notifications / API Keys)", () => {
    const html = configTabsHtml("runtimes");
    expect(html).not.toMatch(/notifications|api keys|appearance|security|profile/i);
  });
});

describe("runtimeTargetSummary", () => {
  it("affiche la référence registre et les ancres ouvertes", () => {
    const html = runtimeTargetSummary(
      target({ runtime_id: "rt1", harness_ref: "any-harness", provider_ref: "any-provider", model_ref: "any-model" }),
    );
    expect(html).toContain("rt1");
    expect(html).toContain("any-harness");
    expect(html).toContain("any-provider");
    expect(html).toContain("any-model");
  });

  it("affiche un tiret sans ancre", () => {
    expect(runtimeTargetSummary(target({}))).toContain("—");
  });

  it("nomme l'appareil et n'affiche jamais son identifiant (UUID)", () => {
    const machineUuid = "9a8b7c6d-1111-4222-8333-444455556666";
    setActorNames([{ id: machineUuid, display_name: "Atelier" }], null);
    try {
      const named = runtimeTargetSummary(target({ machine_id: machineUuid }));
      expect(named).toContain("Atelier");
      expect(named).not.toContain(machineUuid);
    } finally {
      resetActorNames();
    }
    const unknown = runtimeTargetSummary(target({ machine_id: machineUuid }));
    expect(unknown).toContain("Appareil sans nom");
    expect(unknown).not.toContain(machineUuid);
  });
});

describe("capabilitySummary", () => {
  it("résume les capacités déclarées sans score ni déduction", () => {
    const html = capabilitySummary(caps({ coding: true, context_window: 128000, tools: ["shell"] }));
    expect(html).toContain("Code = oui");
    expect(html).toContain("Mémoire (jetons) = 128000");
    expect(html).not.toMatch(/puissance|\/100|score/i);
  });

  it("dit honnêtement qu'aucune capacité n'est déclarée", () => {
    expect(capabilitySummary(caps())).toContain("Aucune capacité déclarée");
  });
});

describe("runtimeHumanTitle", () => {
  it("privilégie les références humaines", () => {
    expect(runtimeHumanTitle(runtime())).toBe("harness-a · provider-a · model-a");
  });

  it("ne fabrique jamais un titre à partir d'un UUID seul", () => {
    const title = runtimeHumanTitle(runtime({ harness_ref: null, provider_ref: null, model_ref: null, machine_id: "m-1" }));
    expect(title).toBe("Moteur rattaché à un appareil");
    expect(title).not.toContain("m-1");
  });

  it("signale un moteur IA sans référence", () => {
    expect(runtimeHumanTitle(runtime({ harness_ref: null, provider_ref: null, model_ref: null, machine_id: null }))).toBe(
      "Moteur sans appareil déclaré",
    );
  });
});

describe("runtimeStatusFr / tone", () => {
  it("traduit les états canoniques sans en inventer", () => {
    expect(runtimeStatusFr("active")).toBe("Actif");
    expect(runtimeStatusFr("revoked")).toBe("Révoqué");
    expect(runtimeStatusTone("active")).toBe("success");
    expect(runtimeStatusTone("revoked")).toBe("neutral");
  });
});

describe("safeMetadataEntries", () => {
  it("filtre défensivement toute clé ressemblant à un secret", () => {
    const entries = safeMetadataEntries({
      region: "eu-west",
      api_key: "should-never-render",
      Authorization: "Bearer x",
      my_token: "secret",
      password: "p",
      note: 42,
    });
    const keys = entries.map((entry) => entry.key);
    expect(keys).toEqual(["note", "region"]);
    expect(JSON.stringify(entries)).not.toMatch(/should-never-render|Bearer x/);
  });

  it("masque les valeurs structurées et trie les clés", () => {
    const entries = safeMetadataEntries({ b: { nested: true }, a: "flat" });
    expect(entries.map((entry) => entry.key)).toEqual(["a", "b"]);
    expect(entries[1]?.value).toBe("[valeur structurée masquée]");
  });
});

describe("filterRuntimes", () => {
  const runtimes = [
    runtime({ id: "r1", provider_ref: "provider-a", model_ref: "model-big", machine_id: "m1" }),
    runtime({ id: "r2", provider_ref: "provider-b", model_ref: "model-small", machine_id: null }),
    runtime({ id: "r3", provider_ref: "provider-a", model_ref: null, harness_ref: null, status: "revoked" }),
  ];

  it("recherche dans harness/provider/model/identifiant", () => {
    expect(filterRuntimes(runtimes, { ...initialRuntimesState(), query: "model-big" }).map((r) => r.id)).toEqual(["r1"]);
    expect(filterRuntimes(runtimes, { ...initialRuntimesState(), query: "provider-a" }).map((r) => r.id)).toEqual([
      "r1",
      "r3",
    ]);
    expect(filterRuntimes(runtimes, { ...initialRuntimesState(), query: "r2" }).map((r) => r.id)).toEqual(["r2"]);
  });

  it("filtre par provider, machine et statut", () => {
    expect(filterRuntimes(runtimes, { ...initialRuntimesState(), provider: "provider-a" }).map((r) => r.id)).toEqual([
      "r1",
      "r3",
    ]);
    expect(filterRuntimes(runtimes, { ...initialRuntimesState(), machine: "m1" }).map((r) => r.id)).toEqual(["r1"]);
    expect(filterRuntimes(runtimes, { ...initialRuntimesState(), status: "revoked" }).map((r) => r.id)).toEqual(["r3"]);
  });

  it("détecte l'état par défaut et le réinitialise", () => {
    expect(isRuntimesDefaultState(initialRuntimesState())).toBe(true);
    expect(isRuntimesDefaultState({ ...initialRuntimesState(), query: "x" })).toBe(false);
    expect(isRuntimesDefaultState({ ...initialRuntimesState(), includeRevoked: true })).toBe(false);
  });
});

describe("filterBindings", () => {
  const bindings = [
    binding({ id: "b1", level: "user", target_stable_key: "review-helper" }),
    binding({ id: "b2", level: "project_default", project_id: "p1", target_stable_key: "build-helper" }),
    binding({ id: "b3", level: "studio_default", target_stable_key: "ops" }),
  ];

  it("filtre par niveau et par clé logique", () => {
    expect(filterBindings(bindings, { ...initialBindingsState(), scope: "user" }).map((b) => b.id)).toEqual(["b1"]);
    expect(filterBindings(bindings, { ...initialBindingsState(), query: "build" }).map((b) => b.id)).toEqual(["b2"]);
  });

  it("détecte l'état par défaut", () => {
    expect(isBindingsDefaultState(initialBindingsState())).toBe(true);
    expect(isBindingsDefaultState({ ...initialBindingsState(), scope: "user" })).toBe(false);
  });
});

describe("bindingScopeLabel / description", () => {
  it("nomme françaisement les quatre niveaux stockés, session compris", () => {
    expect(bindingScopeLabel("user")).toContain("Pour moi");
    expect(bindingScopeLabel("project_override")).toContain("Pour ce projet");
    expect(bindingScopeLabel("project_default")).toContain("Pour ce projet");
    expect(bindingScopeLabel("studio_default")).toContain("Pour tout le studio");
    expect(bindingScopeLabel("session")).toContain("session");
    for (const level of ["user", "project_override", "project_default", "studio_default"] as const) {
      expect(bindingScopeDescription(level)).not.toBe("");
    }
  });

  it("marque explicitement la confidentialité du niveau personnel", () => {
    expect(bindingScopeDescription("user")).toContain("Privé");
  });
});

describe("bindingTargetHtml", () => {
  it("résout un runtime_id du registre en titre humain", () => {
    const map = new Map([["rt-1", runtime()]]);
    const html = bindingTargetHtml(binding(), map);
    expect(html).toContain("harness-a · provider-a · model-a");
    expect(html).not.toContain("rt-1"); // aucun identifiant exposé (C2)
  });

  it("retombe sur un libellé honnête si le runtime n'est pas chargé", () => {
    const html = bindingTargetHtml(binding(), new Map());
    expect(html).toContain("Moteur sans nom");
    expect(html).not.toContain("rt-1");
  });

  it("carte d'affectation : une phrase, aucun identifiant technique (UUID) affiché", () => {
    const machineUuid = "9a8b7c6d-1111-4222-8333-444455556666";
    const anchor = binding({
      target: target({ runtime_id: null, machine_id: machineUuid, harness_ref: "claude-code", provider_ref: null, model_ref: null }),
    });
    const card = bindingCardHtml(anchor, new Map());
    expect(card).toContain("Pour review-helper, utiliser");
    expect(card).not.toContain(machineUuid);
  });
});

describe("runtimesPageHtml (rendu)", () => {
  it("rend une page Configuration française, sans table SQL, avec lien Inspecteur", () => {
    const html = runtimesPageHtml([runtime()]);
    expect(html).toContain('aria-label="Réglages"');
    expect(html).toContain("Moteurs IA");
    expect(html).toContain("fait tourner un modèle");
    expect(html).toContain("#/reglages/avance/inspecteur");
    expect(html).toContain("#/reglages/moteurs/rt-1");
    expect(html).not.toContain("<table");
    expect(html).not.toMatch(/JSON\.stringify|puissance/i);
  });

  it("distingue empty / aucun résultat", () => {
    expect(runtimesPageHtml([])).toContain("Aucun moteur IA pour l'instant");
    const filtered = runtimesPageHtml([runtime()]);
    expect(filtered).not.toContain("Aucun moteur IA ne correspond");
  });

  it("liste vide : aucun filtre ; bouton principal d'ajout en en-tête (fiche 55)", () => {
    const empty = runtimesPageHtml([]);
    expect(empty).not.toContain("settings-toolbar");
    expect(empty).not.toContain("settings-runtimes-search");
    expect(empty).toMatch(/<button class="ds-btn ds-btn--primary" type="button" id="settings-runtimes-add">Ajouter un moteur<\/button>/);
    expect(runtimesPageHtml([runtime()])).toContain("settings-runtimes-search");
  });

  it("ne fuite aucun secret et n'expose pas de style/handler inline (CSP)", () => {
    const html = runtimesPageHtml([runtime()]);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });
});

describe("affectation sans saisie d'identifiant (fiche 56)", () => {
  it("propose les profils de la Library dans une liste, la saisie libre reste en Expert", () => {
    const profiles = profileChoices([
      { kind: "agent_definition", stable_key: "worker" },
      { kind: "agent_definition", stable_key: "worker" },
      { kind: "model_profile", stable_key: "rapide" },
      { kind: "rule", stable_key: "style" },
    ] as never);
    expect(profiles).toEqual([
      { kind: "model_profile", stableKey: "rapide" },
      { kind: "agent_definition", stableKey: "worker" },
    ]);
    const html = createBindingFormHtml([], profiles, null);
    expect(html).toContain('<select name="target_stable_key">');
    expect(html).not.toContain('<input name="target_stable_key"');
    expect(html.match(/<option value="(rapide|worker)"/g)).toEqual(['<option value="rapide"', '<option value="worker"']);
    const expert = html.slice(html.indexOf("Expert : ancres directes"));
    expect(expert).toContain('name="target_stable_key_other"');
  });

  it("le détail d'un moteur nomme le profil sans « Clé logique » ni code brut", () => {
    const html = runtimeBindingsTableHtml([binding({ target_stable_key: "worker" })]);
    expect(html).not.toContain("Clé logique");
    expect(html).not.toContain('<code class="mono">worker</code>');
    expect(html).toContain("<td>worker</td>");
  });
});

describe("runtimeDetailHtml", () => {
  it("présente les capacités en phrases, clé = valeur seulement en technique (fiche 55)", () => {
    const html = runtimeDetailHtml(runtime({ capabilities: caps({ coding: true }) }), [], null);
    const [human, technical] = html.split("Informations techniques");
    expect(human).toContain("Peut écrire du code");
    expect(human).not.toContain(" = ");
    expect(technical).toContain("Code = oui");
  });

  it("hiérarchise les informations humaines, technique replié, liens réels", () => {
    const html = runtimeDetailHtml(runtime({ machine_id: "m-1", runtime_metadata: { region: "eu" } }), [], null);
    expect(html).toContain("Réglages du moteur IA");
    expect(html).toContain("Informations techniques");
    expect(html).toContain('href="#/reglages/appareils"');
    expect(html).toContain('href="#/reglages/avance/inspecteur"');
    expect(html).toContain("Capacités déclarées");
    expect(html).toContain("<details");
  });

  it("n'expose jamais un secret ni un JSON massif par défaut", () => {
    const html = runtimeDetailHtml(
      runtime({ runtime_metadata: { api_key: "never", authorization: "Bearer never", region: "eu" } }),
      null,
      "bindings indisponibles",
    );
    expect(html).not.toContain("never");
    expect(html).not.toContain('"region"');
    expect(html).toContain("region");
  });

  it("dégrade partiellement : le moteur reste consultable si les bindings échouent", () => {
    const html = runtimeDetailHtml(runtime(), null, "HTTP 503 · indisponible");
    expect(html).toContain("Réglages du moteur IA");
    expect(html).toContain("Affectations indisponibles");
    expect(html).toContain("le moteur reste consultable");
  });

  it("liste les bindings qui visent ce moteur IA avec leur niveau", () => {
    const html = runtimeDetailHtml(runtime(), [binding()], null);
    expect(html).toContain("Pour moi");
    expect(html).toContain("review-helper");
  });
});

describe("createRuntimeFormHtml", () => {
  it("décrit la création réelle mais garde les refs ouvertes", () => {
    const html = createRuntimeFormHtml();
    expect(html).toContain("Ajouter un moteur");
    expect(html).toContain("Aucun mot de passe ni clé");
    expect(html).toContain("Un envoi répété ne crée pas de doublon.");
    expect(html).not.toContain("POST /runtimes");
    expect(html).not.toMatch(/anthropic|openai|ollama|gemini|mistral|gpt-4/i);
  });
});

describe("runtimeVocabularyHtml", () => {
  it("explique Appareil / Agent / Moteur IA / Profil d agent / Affectation sans identifiant interne", () => {
    const html = runtimeVocabularyHtml(false);
    expect(html).toContain("Comment ça s'articule");
    for (const term of ["Appareil", "Agent", "Moteur IA", "Profil d'agent", "Affectation"]) expect(html).toContain(`<dt>${term}</dt>`);
    expect(html).toContain('href="#/connaissances/savoir-faire/');
    expect(html).not.toMatch(/_ref|_id|uuid/);
    expect(html).not.toContain(" open");
  });

  it("s'ouvre sur la page Moteurs IA quand aucun runtime n'existe", () => {
    expect(runtimesPageHtml([])).toMatch(/<details class="settings-howto" open>/);
    expect(runtimesPageHtml([runtime()])).toMatch(/<details class="settings-howto">/);
  });
});

describe("libellés guidés", () => {
  it("remplace provider/model/harness par Fournisseur / Modèle / Outil", () => {
    const page = runtimesPageHtml([runtime()]);
    expect(page).toContain("Fournisseur");
    expect(page).toContain("Outil");
    expect(page).not.toMatch(/>(Provider|Model|Harness)\b/);
    const detail = runtimeDetailHtml(runtime(), [], null);
    expect(detail).toContain("<dt>Fournisseur</dt>");
    expect(detail).toContain("<dt>Modèle</dt>");
    expect(detail).toContain("<dt>Outil IA</dt>");
    expect(runtimeTargetSummary(target({ provider_ref: "p", model_ref: "m" }))).toContain("Fournisseur");
  });

  it("propose un choix de appareil au lieu d'un uuid libre à la création", () => {
    const html = createRuntimeFormHtml([{ id: "m-1", label: "Atelier" }]);
    expect(html).toContain('<select name="machine_id"');
    expect(html).toContain("Aucun appareil précis");
    expect(html).toContain("Atelier");
    expect(html).toContain('<select name="harness_ref"');
    expect(html).toContain("1 sur 3");
    expect(html).not.toContain("uuid");
  });
});

describe("updateRuntimeFormHtml", () => {
  it("pré-remplit les valeurs actuelles et range la version dans « Avancé »", () => {
    const html = updateRuntimeFormHtml(
      runtime({ machine_id: "m-1", version: 4, runtime_metadata: { region: "eu" } }),
      [{ id: "m-1", label: "Atelier" }],
    );
    expect(html).toContain('name="provider_ref" value="provider-a"');
    expect(html).toContain('name="model_ref" value="model-a"');
    expect(html).toContain('value="harness-a"');
    expect(html).toContain('<option value="m-1" selected>Atelier</option>');
    expect(html).toContain("region=eu</textarea>");
    expect(html).toMatch(/<summary>Avancé<\/summary><label class="stack">Version attendue <input name="expected_version"[^>]*value="4"/);
    expect(html).not.toContain("detach_machine");
    expect(html).not.toContain("update_capabilities");
  });
});

describe("runtimeDetailHtml — origine du choix", () => {
  it("renvoie vers l'Inspecteur pour l'origine du choix effectif et garde le tableau des liaisons", () => {
    const html = runtimeDetailHtml(runtime(), [binding()], null);
    expect(html).toContain("Origine du choix effectif : voir l'<a href=\"#/reglages/avance/inspecteur\">Inspecteur</a>");
    expect(html).toContain("<table");
  });
});

describe("runtimeOptionLabel", () => {
  it("affiche le titre et l'appareil", () => {
    expect(runtimeOptionLabel(runtime({ machine_id: "m-1" }), new Map([["m-1", "Atelier"]]))).toBe(
      "harness-a · provider-a · model-a — appareil Atelier",
    );
    expect(runtimeOptionLabel(runtime())).toBe("harness-a · provider-a · model-a — sans appareil précis");
  });
});

describe("capabilityGapsNoticeHtml", () => {
  it("liste les écarts de façon indicative, sans bloquer", () => {
    const html = capabilityGapsNoticeHtml([{ key: "coding", label: "Code", required: "requis", declared: "non déclaré" }]);
    expect(html).toContain("Ce moteur ne couvre pas tout");
    expect(html).toContain("le serveur tranche, voir l'<a href=\"#/reglages/avance/inspecteur\">Inspecteur</a>");
    expect(html).toContain("exigé requis, déclaré non déclaré");
    expect(html).not.toContain("role=\"alert\"");
  });

  it("dit qu'aucun écart n'est déclaré", () => {
    expect(capabilityGapsNoticeHtml([])).toContain("Ce moteur couvre ce que demande ce profil");
  });
});
describe("capabilitySentences", () => {
  it("écrit les capacités en phrases, sans clé=valeur", () => {
    const html = capabilitySentences({ reasoning: "high", coding: true, local: true, context_window: 200000 } as never);
    expect(html).toContain("Raisonnement élevé");
    expect(html).toContain("Peut écrire du code");
    expect(html).toContain("Fonctionne en local");
    expect(html).toContain("Grande mémoire");
    expect(html).not.toContain(" = ");
  });
});
