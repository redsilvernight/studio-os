// @vitest-environment happy-dom
import { beforeEach, expect, test, vi } from "vitest";
import { mountPage, type Page } from "./syncParts";

const root = (): HTMLElement => document.querySelector("main")!;
const live = (): HTMLElement => root().querySelector<HTMLElement>('p[role="status"]')!;
const HTML = `<h1>Page</h1><button data-act="go">Aller</button><a href="#/x">Ouvrir</a><details><summary>Projets</summary><p>…</p></details>`;
let page: Page;
let finish: () => void;

beforeEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "<main></main>";
  page = mountPage(root(), { go: () => new Promise<void>((resolve) => (finish = resolve)) });
  page.paint(HTML);
});

test("après un nouveau rendu, un lien ou un repli garde le focus, et le repli son ouverture", () => {
  for (const selector of ["a", "summary", "button"]) {
    root().querySelector<HTMLElement>(selector)!.focus();
    root().querySelector("details")!.open = true;
    page.paint(HTML);
    expect(document.activeElement).toBe(root().querySelector(selector));
    expect(root().querySelector("details")!.open).toBe(true);
  }
});

test("une attente est annoncée dans une zone déjà présente, puis effacée", async () => {
  vi.useFakeTimers();
  const zone = live();
  expect(zone.textContent).toBe("");
  root().querySelector<HTMLElement>("button")!.click();
  await vi.advanceTimersByTimeAsync(400);
  expect(zone.textContent).toBe("Un instant…");
  page.wait("Installation en cours");
  page.paint(HTML);
  expect(live()).toBe(zone);
  expect(zone.textContent).toBe("Installation en cours");
  finish();
  await vi.advanceTimersByTimeAsync(400);
  expect(zone.textContent).toBe("");
});

test("pendant qu'une fenêtre attend la personne, rien n'est annoncé", async () => {
  vi.useFakeTimers();
  root().querySelector<HTMLElement>("button")!.click();
  document.body.insertAdjacentHTML("beforeend", '<div class="sync-dialog"></div>');
  await vi.advanceTimersByTimeAsync(400);
  expect(live().textContent).toBe("");
});
