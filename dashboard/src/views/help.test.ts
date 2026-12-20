// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { ReleaseNoteEntry } from "../releaseNotes";
import { LEXICON, newsSummary, renderHelp } from "./help";

const NOTES: ReleaseNoteEntry[] = [
  { version: "1.2.0", markdown: "# Version 1.2.0\n\nUne première phrase de présentation.\n\n- Un détail." },
  { version: "1.3.0", markdown: "# Version 1.3.0\n\nLa dernière version en une phrase.\n\n- Un autre détail." },
];

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("help (fiche E7)", () => {
  it("shows the page title, the subtitle and the discovery panel", () => {
    const view = document.createElement("div");
    renderHelp(view, { notes: async () => NOTES, schedule: (run) => run() });
    expect(view.innerHTML).toContain("Aide");
    expect(view.innerHTML).toContain("Prise en main, lexique et nouveautés.");
    expect(view.innerHTML).toContain("Découvrir Studi’OS");
    expect(view.innerHTML).toContain("Trois intentions : suivre, déléguer, retrouver.");
    expect(view.innerHTML).toContain("Relancer les premiers pas");
    expect(view.innerHTML).toContain("Cette page reste accessible dans tous les états");
  });

  it("gives every lexicon term a one-sentence definition and a technical equivalent", () => {
    expect(LEXICON.length).toBeGreaterThan(0);
    for (const entry of LEXICON) {
      expect(entry.term.trim()).not.toBe("");
      expect(entry.definition.endsWith(".")).toBe(true);
      expect(entry.definition.slice(0, -1)).not.toMatch(/\./);
      expect(entry.technical.trim()).not.toBe("");
    }
    const view = document.createElement("div");
    renderHelp(view, { notes: async () => NOTES, schedule: (run) => run() });
    for (const entry of LEXICON) {
      expect(view.innerHTML).toContain(entry.definition);
      expect(view.innerHTML).toContain(`>${entry.technical}<`);
    }
  });

  it("hides the technical equivalent outside Expert mode", () => {
    const css = readFileSync("src/views/help.css", "utf8");
    expect(css).toContain(".help-term-tech");
    expect(css).toContain('[data-ui-mode="expert"] .help-term-tech');
    expect(css).toContain("display: none");
  });

  it("filters the lexicon and explains a search without result", () => {
    const view = document.createElement("div");
    renderHelp(view, { notes: async () => NOTES, schedule: (run) => run() });
    const input = view.querySelector<HTMLInputElement>("#help-lexicon-search");
    expect(input).not.toBeNull();
    const empty = view.querySelector<HTMLElement>("[data-testid=help-lexicon-empty]");
    expect(empty).not.toBeNull();

    if (input === null || empty === null) return;
    input.value = "moteur";
    input.dispatchEvent(new Event("input"));
    const visible = Array.from(view.querySelectorAll<HTMLElement>("[data-help-term]")).filter((row) => !row.hidden);
    expect(visible.map((row) => row.dataset["helpTerm"])).toEqual(["Moteur IA"]);

    input.value = "sauvegardes";
    input.dispatchEvent(new Event("input"));
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain("« sauvegardes »");
    expect(view.querySelectorAll<HTMLElement>("[data-help-term]:not([hidden])").length).toBe(0);

    view.querySelector("[data-action=help-lexicon-reset]")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(empty.hidden).toBe(true);
    expect(input.value).toBe("");
    expect(view.querySelectorAll<HTMLElement>("[data-help-term]:not([hidden])").length).toBe(LEXICON.length);
  });

  it("renders the real notes with their version and first sentence", async () => {
    const view = document.createElement("div");
    renderHelp(view, { notes: async () => NOTES, schedule: (run) => run() });
    await flush();
    expect(view.innerHTML).toContain("Version 1.3.0");
    expect(view.innerHTML).toContain("La dernière version en une phrase.");
    expect(view.innerHTML).toContain("Toutes les versions");
    expect(view.innerHTML).not.toContain("Nouveautés indisponibles");
    expect(newsSummary(NOTES[1] as ReleaseNoteEntry).intro).toBe("La dernière version en une phrase.");
  });

  it("shows a loading state while the notes are read", () => {
    const view = document.createElement("div");
    renderHelp(view, { notes: () => new Promise(() => undefined), schedule: (run) => run() });
    expect(view.innerHTML).toContain("Chargement en cours");
  });

  it("shows « Nouveautés indisponibles » and retries without leaving the page", async () => {
    let calls = 0;
    const view = document.createElement("div");
    renderHelp(view, {
      notes: async () => {
        calls += 1;
        if (calls === 1) throw new Error("Notes illisibles");
        return NOTES;
      },
      schedule: (run) => run(),
    });
    await flush();
    expect(view.innerHTML).toContain("Nouveautés indisponibles");
    expect(view.innerHTML).toContain("Notes illisibles");
    view.querySelector("#help-news-retry")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(view.innerHTML).toContain("Version 1.3.0");
    expect(calls).toBe(2);
  });

  it("restarts the first steps through the injected action", () => {
    const restart = vi.fn();
    const view = document.createElement("div");
    renderHelp(view, { notes: async () => NOTES, schedule: (run) => run(), restartOnboarding: restart });
    view.querySelector("#help-restart")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(restart).toHaveBeenCalledTimes(1);
  });
});
