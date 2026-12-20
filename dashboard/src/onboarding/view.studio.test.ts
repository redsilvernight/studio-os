// @vitest-environment happy-dom
/** R3 — étapes Studio et Inviter de l'assistant, et reprise d'un état persisté. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeAnswer } from "../platform/contracts";
import { ApiError } from "../api";
import { fakeDesktop } from "../testSupport/fakeDesktop";
import { ONBOARDING_STORAGE_KEY } from "./state";
import { emptySession, parseInviteEmails, renderOnboarding } from "./view";

const lifecycle = vi.hoisted(() => ({
  listStudios: vi.fn(),
  createStudio: vi.fn(),
  createStudioInvitation: vi.fn(),
}));
vi.mock("../studioLifecycleApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../studioLifecycleApi")>()),
  ...lifecycle,
}));

const STUDIO = { id: "s1", slug: "atelier", name: "Atelier", plan: "free", status: "active", role: "owner" } as const;
const refused = (): BridgeAnswer =>
  ({ ok: false, error: { code: "not_supported", component: "workspace", message: "x", retryable: false, correlation_id: null, details: {} } }) as unknown as BridgeAnswer;
const platform = () => fakeDesktop({ request: (async () => refused()) as never });
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function mount(): HTMLElement {
  const root = document.createElement("main");
  document.body.append(root);
  return root;
}

beforeEach(() => {
  globalThis.localStorage.clear();
  lifecycle.listStudios.mockResolvedValue([]);
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("parseInviteEmails", () => {
  it("splits on newline, comma, semicolon and space, without duplicates", () => {
    expect(parseInviteEmails("a@x.fr, b@x.fr;a@x.fr\nc@x.fr  ")).toEqual(["a@x.fr", "b@x.fr", "c@x.fr"]);
    expect(parseInviteEmails("  ")).toEqual([]);
  });
});

describe("studio step", () => {
  const open = async (): Promise<HTMLElement> => {
    const root = mount();
    await renderOnboarding(root, platform(), emptySession({ schema: 1, status: "in_progress", current: "studio" }));
    return root;
  };
  const submit = async (root: HTMLElement, name: string): Promise<void> => {
    root.querySelector<HTMLInputElement>("#studio-name-input")!.value = name;
    root.querySelector("[data-testid=studio-form]")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    await tick();
  };

  it("creates the studio, remembers it and moves on to the invitations", async () => {
    lifecycle.createStudio.mockResolvedValue(STUDIO);
    const root = await open();
    await submit(root, "Atelier");
    expect(lifecycle.createStudio).toHaveBeenCalledWith(expect.any(String), "Atelier");
    expect(root.querySelector("[data-testid=onboarding-step]")?.getAttribute("data-step")).toBe("inviter");
    expect(JSON.parse(globalThis.localStorage.getItem(ONBOARDING_STORAGE_KEY)!)).toMatchObject({
      current: "inviter",
      studioId: "s1",
      studioName: "Atelier",
    });
  });

  it("refuses an empty name and a name already used, without calling the server", async () => {
    lifecycle.listStudios.mockResolvedValue([STUDIO]);
    const root = await open();
    await submit(root, "   ");
    expect(root.querySelector("[data-testid=studio-feedback]")?.textContent).not.toBe("");
    await submit(root, "atelier");
    expect(root.querySelector("[data-testid=studio-feedback]")?.textContent).toContain("déjà un studio");
    expect(lifecycle.createStudio).not.toHaveBeenCalled();
  });

  it("explains the plan limit and links to the subscription", async () => {
    lifecycle.createStudio.mockRejectedValue(
      new ApiError({
        status: 402,
        message: "limit",
        errorCode: "plan_limit_reached",
        serverVersion: null,
        details: { limit: "studios", current: 1, max_value: 1 },
      }),
    );
    const root = await open();
    await submit(root, "Second");
    expect(root.querySelector("[data-testid=studio-limit]")?.textContent).toContain("1 studios sur 1");
    expect(root.querySelector('a[href="#/abonnement"]')).not.toBeNull();
  });

  it("lets a user who already has a studio skip creation", async () => {
    lifecycle.listStudios.mockResolvedValue([STUDIO]);
    const root = await open();
    root.querySelector<HTMLButtonElement>("[data-action=skip-studio]")!.click();
    await tick();
    expect(root.querySelector("[data-testid=onboarding-step]")?.getAttribute("data-step")).toBe("inviter");
  });
});

describe("invite step", () => {
  const open = async (): Promise<HTMLElement> => {
    const root = mount();
    await renderOnboarding(
      root,
      platform(),
      emptySession({ schema: 1, status: "in_progress", current: "inviter", studioId: "s1", studioName: "Atelier" }),
    );
    return root;
  };
  const send = async (root: HTMLElement, emails: string): Promise<void> => {
    root.querySelector<HTMLTextAreaElement>("#invite-emails")!.value = emails;
    root.querySelector("[data-testid=invite-form]")!.dispatchEvent(new Event("submit", { cancelable: true }));
    for (let i = 0; i < 6; i += 1) await tick();
  };

  it("is skippable with « Plus tard »", async () => {
    const root = await open();
    root.querySelector<HTMLButtonElement>("[data-action=later]")!.click();
    await tick();
    expect(root.querySelector("[data-testid=onboarding-step]")?.getAttribute("data-step")).toBe("final");
    expect(lifecycle.createStudioInvitation).not.toHaveBeenCalled();
  });

  it("rejects an invalid address before any call", async () => {
    const root = await open();
    await send(root, "ok@x.fr, pas-un-mail");
    expect(root.querySelector("[data-testid=invite-feedback]")?.textContent).toContain("pas-un-mail");
    expect(lifecycle.createStudioInvitation).not.toHaveBeenCalled();
  });

  it("sends each invitation then moves on", async () => {
    lifecycle.createStudioInvitation.mockResolvedValue({});
    const root = await open();
    await send(root, "a@x.fr\nb@x.fr");
    expect(lifecycle.createStudioInvitation).toHaveBeenCalledTimes(2);
    expect(root.querySelector("[data-testid=onboarding-step]")?.getAttribute("data-step")).toBe("final");
  });

  it("keeps only the failed addresses for a retry", async () => {
    lifecycle.createStudioInvitation.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("boom"));
    const root = await open();
    await send(root, "a@x.fr b@x.fr");
    expect(root.querySelector<HTMLTextAreaElement>("#invite-emails")!.value).toBe("b@x.fr");
    expect(root.querySelector("[data-testid=invite-feedback]")?.textContent).toContain("1 invitation non envoyée");
  });
});

describe("final step links", () => {
  it("completes the wizard before following a link, so the app does not redirect back", async () => {
    const root = mount();
    await renderOnboarding(root, platform(), emptySession({ schema: 1, status: "in_progress", current: "final" }));
    const link = root.querySelector<HTMLAnchorElement>("[data-testid=onboarding-to-projects]")!;
    link.addEventListener("click", (event) => event.preventDefault());
    link.click();
    expect(JSON.parse(globalThis.localStorage.getItem(ONBOARDING_STORAGE_KEY)!)).toMatchObject({ status: "completed" });
  });
});

describe("persisted state", () => {
  it("resumes a state saved before R3 (legacy step) on the final screen", async () => {
    globalThis.localStorage.setItem(
      ONBOARDING_STORAGE_KEY,
      JSON.stringify({ schema: 1, status: "in_progress", current: "assistant" }),
    );
    const root = mount();
    await renderOnboarding(root, platform());
    expect(root.querySelector("[data-testid=onboarding-step]")?.getAttribute("data-step")).toBe("final");
    expect(root.querySelector("[data-testid=onboarding-error]")).toBeNull();
  });

  it("« Explorer d'abord » leaves the wizard without server or folder", async () => {
    const root = mount();
    await renderOnboarding(root, platform(), emptySession({ schema: 1, status: "not_started", current: "bienvenue" }));
    root.querySelector<HTMLButtonElement>("[data-action=explore]")!.click();
    expect(location.hash).toBe("#/");
    expect(JSON.parse(globalThis.localStorage.getItem(ONBOARDING_STORAGE_KEY)!)).toMatchObject({ status: "skipped" });
  });
});
