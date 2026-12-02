// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { setWritesBlocked, suspendedShellBannerHtml } from "./studioSuspendedBanner";

describe("N5 · bandeau persistant du shell", () => {
  it("nomme le studio, explique la lecture seule et mène à l'écran dédié", () => {
    const html = suspendedShellBannerHtml("s 1", "Atelier <Phare>");
    expect(html).toContain("Atelier &lt;Phare&gt; est suspendu");
    expect(html).toContain("Lecture seule");
    expect(html).toContain('href="#/studios/s%201/suspended"');
  });
});

describe("N5 · écritures désactivées", () => {
  it("désactive les déclencheurs, couvre les rendus tardifs puis les rétablit", async () => {
    document.body.innerHTML = `<button id="task-new"></button><button id="invite-open" disabled></button><a id="export"></a>`;
    setWritesBlocked(true);
    expect(document.querySelector("#task-new")?.hasAttribute("disabled")).toBe(true);
    expect(document.querySelector("#export")?.hasAttribute("disabled")).toBe(false);
    document.body.insertAdjacentHTML("beforeend", `<button id="project-new"></button>`);
    await Promise.resolve();
    expect(document.querySelector("#project-new")?.hasAttribute("disabled")).toBe(true);
    setWritesBlocked(false);
    expect(document.querySelector("#task-new")?.hasAttribute("disabled")).toBe(false);
    expect(document.querySelector("#invite-open")?.hasAttribute("disabled")).toBe(true);
  });
});
