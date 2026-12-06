// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { bindRuntimeCreateWizard, createRuntimeFormHtml } from "./configuration";

describe("assistant d'ajout de moteur", () => {
  it("avance en 3 étapes, refuse l'étape 1 sans outil et résume avant l'envoi", () => {
    document.body.innerHTML = createRuntimeFormHtml([{ id: "m-1", label: "Atelier" }], []);
    const form = document.querySelector<HTMLFormElement>("[data-runtime-create]")!;
    bindRuntimeCreateWizard(form);
    const next = form.querySelector<HTMLButtonElement>("[data-wizard-next]")!;
    next.click();
    expect(form.dataset.step).toBe("1");
    (form.elements.namedItem("harness_ref") as HTMLSelectElement).value = "opencode";
    next.click();
    expect(form.dataset.step).toBe("2");
    next.click();
    expect(form.dataset.step).toBe("3");
    expect(form.querySelector("[data-wizard-summary]")!.textContent).toContain("OpenCode");
    expect(form.querySelector<HTMLElement>("button[type=submit]")!.hidden).toBe(false);
    form.querySelector<HTMLButtonElement>("[data-wizard-back]")!.click();
    expect(form.dataset.step).toBe("2");
  });
});
