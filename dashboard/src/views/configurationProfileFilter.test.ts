// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { bindProfileKindFilter, createBindingFormHtml } from "./configuration";

describe("liste « Profil » filtrée par « Pour » (fiche 56)", () => {
  it("ne garde que les profils du type choisi et vide un choix devenu invalide", () => {
    const root = document.createElement("div");
    root.innerHTML = createBindingFormHtml(
      [],
      [
        { kind: "agent_definition", stableKey: "worker" },
        { kind: "model_profile", stableKey: "rapide" },
      ],
      null,
    );
    const form = root.querySelector<HTMLFormElement>("form[data-binding-create]")!;
    bindProfileKindFilter(form);
    const kind = form.querySelector<HTMLSelectElement>("select[name=target_kind]")!;
    const profile = form.querySelector<HTMLSelectElement>("select[name=target_stable_key]")!;
    const option = (value: string) => Array.from(profile.options).find((o) => o.value === value)!;

    expect(kind.value).toBe("agent_definition");
    expect(option("rapide").disabled).toBe(true);
    profile.value = "worker";

    kind.value = "model_profile";
    kind.dispatchEvent(new Event("change"));
    expect(option("worker").hidden && option("worker").disabled).toBe(true);
    expect(option("rapide").hidden || option("rapide").disabled).toBe(false);
    expect(profile.value).toBe("");
  });
});
