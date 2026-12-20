// @vitest-environment happy-dom
/**
 * Boîte « À traiter » de la page projet : questions et blocages
 * sans réponse, texte d'une autre session toujours échappé, état « indisponible »
 * sans bloquer la page. DOM réel pour le rendu asynchrone (client simulé).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { resetActorNames } from "../actorNames";
import { resetStudioStoreForTests, setStudios } from "../studioStore";
import type { CoordinationItem } from "../coordination";
import {
  projectCoordinationHtml,
  renderAgentsSummaryInto,
  renderProjectCoordinationInto,
} from "./projectDetail";

const TASK_ID = "bbbbbbbb-1111-4222-8333-444444444444";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function item(overrides: Partial<CoordinationItem> = {}): CoordinationItem {
  return {
    eventId: "99999999-0000-4000-8000-000000000001",
    intent: "question",
    text: "Le chemin de sortie est-il déjà validé ?",
    taskId: TASK_ID,
    inReplyTo: null,
    fromSessionId: null,
    actorType: "system",
    actorId: "88888888-0000-4000-8000-000000000001",
    machineId: null,
    at: "2026-09-12T09:00:00Z",
    ...overrides,
  };
}

function fakeClient(reply: { data?: unknown; status: number }): StudioClient {
  const get = vi.fn(async () => ({
    data: reply.data,
    error: undefined,
    response: new Response(null, { status: reply.status }),
  }));
  return { GET: get } as unknown as StudioClient;
}

function mount(): HTMLElement {
  const root = document.createElement("div");
  document.body.append(root);
  return root;
}

afterEach(() => {
  document.body.innerHTML = "";
  resetStudioStoreForTests();
});

describe("projectCoordinationHtml", () => {
  it("item ouvert : intention, texte, heure et lien vers la tâche", () => {
    const html = projectCoordinationHtml([item()]);
    expect(html).toContain("À traiter");
    expect(html).toContain("Question");
    expect(html).toContain("Le chemin de sortie est-il déjà validé ?");
    expect(html).toContain("<time");
    expect(html).toContain(`href="#/taches/${TASK_ID}"`);
    expect(html).toContain('data-coordination-intent="question"');
  });

  it("n'affiche aucun identifiant : ni event, ni session, ni acteur", () => {
    const html = projectCoordinationHtml([item()]);
    const visible = html.slice(0, html.indexOf(`href="#/taches/${TASK_ID}"`));
    expect(visible).not.toMatch(UUID);
    expect(html).not.toContain("in_reply_to");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });

  it("une question répondue disparaît ; seules les questions et blocages ouverts restent", () => {
    const answered = item({ eventId: "e-answered" });
    const reply = item({
      eventId: "e-reply",
      intent: "heads_up",
      inReplyTo: answered.eventId,
      text: "Oui, c'est validé.",
    });
    const html = projectCoordinationHtml([answered, reply, item({ eventId: "e-open", intent: "blocked_by" })]);
    expect(html).toContain("Le chemin de sortie est-il déjà validé ?");
    expect(html).toContain("Blocage");
    expect(html).not.toContain("Oui, c'est validé.");
    expect(html.match(/class="ds-list-item workspace-coordination-item"/g)).toHaveLength(1);
  });

  it("rien à traiter : handoff et information seuls ne demandent aucune action", () => {
    const html = projectCoordinationHtml([
      item({ eventId: "e-handoff", intent: "handoff" }),
      item({ eventId: "e-info", intent: "heads_up" }),
    ]);
    expect(html).toContain("Rien à traiter");
    expect(html).not.toContain("ds-list-item");
  });

  it("liste vide : état vide explicite, jamais une section muette", () => {
    const html = projectCoordinationHtml([]);
    expect(html).toContain("Rien à traiter");
    expect(html).not.toContain("<ul");
  });

  it("texte d'une autre session : échappé, jamais interprété", () => {
    const html = projectCoordinationHtml([item({ text: `<script>alert(1)</script>${"x".repeat(300)}` })]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("signal sans tâche liée : l'heure reste, aucun lien mort", () => {
    const html = projectCoordinationHtml([item({ taskId: null })]);
    expect(html).toContain("Question");
    expect(html).not.toContain('href="#/taches/');
  });

  it("indisponible : la page reste utilisable et l'état est nommé", () => {
    const html = projectCoordinationHtml(null);
    expect(html).toContain("À traiter indisponible");
    expect(html).toContain("data-coordination-unavailable");
    expect(html).not.toContain("role=\"alert\"");
  });
});

describe("renderProjectCoordinationInto", () => {
  it("succès : la boîte est peinte avec les items ouverts", async () => {
    const root = mount();
    await renderProjectCoordinationInto(root, {
      client: fakeClient({ status: 200, data: [{ intent: "question" }] }),
      projectId: "p1",
      authed: true,
    });
    expect(root.innerHTML).toContain("À traiter");
  });

  it("échec réseau ou 403 : « indisponible », jamais bloquant, pas de rejeu", async () => {
    const root = mount();
    const client = fakeClient({ status: 500 });
    await renderProjectCoordinationInto(root, { client, projectId: "p1", authed: true });
    expect(root.innerHTML).toContain("À traiter indisponible");
    expect(root.innerHTML).not.toContain("role=\"alert\"");
    expect(client.GET).toHaveBeenCalledTimes(1);
    expect((client.GET as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
      params: { query: { project: "p1" } },
    });
  });

  it("réponse sur place : POST /coordination/reply puis la boîte est relue", async () => {
    const root = mount();
    const post = vi.fn(async () => ({ data: {}, error: undefined, response: new Response(null, { status: 201 }) }));
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ event_id: "e1", event_type: "coordination.blocked_by", server_timestamp: "2026-09-12T09:00:00Z", payload: { text: "bloqué" } }],
        response: new Response(null, { status: 200 }),
      })
      .mockResolvedValueOnce({ data: [], response: new Response(null, { status: 200 }) });
    const client = { GET: get, POST: post } as unknown as StudioClient;
    await renderProjectCoordinationInto(root, { client, projectId: "p1", authed: true });
    const form = root.querySelector<HTMLFormElement>("form[data-coordination-reply]");
    expect(form?.dataset.coordinationReply).toBe("e1");
    (form?.querySelector("textarea") as HTMLTextAreaElement).value = "Option A";
    form?.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(root.innerHTML).toContain("Rien à traiter."));
    expect(post).toHaveBeenCalledWith("/api/v1/coordination/reply", {
      body: expect.objectContaining({ in_reply_to: "e1", text: "Option A" }),
    });
    expect(root.querySelector("[role=status]")?.textContent).toBe("Réponse envoyée.");
  });

  it("réponse en espaces seuls : message, aucune requête", async () => {
    const root = mount();
    const post = vi.fn();
    const get = vi.fn(async () => ({
      data: [{ event_id: "e1", event_type: "coordination.question", server_timestamp: "2026-09-12T09:00:00Z", payload: { text: "?" } }],
      response: new Response(null, { status: 200 }),
    }));
    const client = { GET: get, POST: post } as unknown as StudioClient;
    await renderProjectCoordinationInto(root, { client, projectId: "p1", authed: true });
    const form = root.querySelector<HTMLFormElement>("form[data-coordination-reply]");
    (form?.querySelector("textarea") as HTMLTextAreaElement).value = "   ";
    form?.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector<HTMLElement>("[data-coordination-reply-error]")?.hidden).toBe(false));
    expect(root.querySelector("[data-coordination-reply-error]")?.textContent).toBe("Saisissez une réponse.");
    expect(post).not.toHaveBeenCalled();
  });

  it("réponse refusée : message d'erreur dans le formulaire, saisie conservée", async () => {
    const root = mount();
    const post = vi.fn(async () => ({ data: undefined, error: { detail: { error_code: "task_closed" } }, response: new Response(null, { status: 409 }) }));
    const get = vi.fn(async () => ({
      data: [{ event_id: "e1", event_type: "coordination.question", server_timestamp: "2026-09-12T09:00:00Z", payload: { text: "?" } }],
      response: new Response(null, { status: 200 }),
    }));
    const client = { GET: get, POST: post } as unknown as StudioClient;
    await renderProjectCoordinationInto(root, { client, projectId: "p1", authed: true });
    const form = root.querySelector<HTMLFormElement>("form[data-coordination-reply]");
    (form?.querySelector("textarea") as HTMLTextAreaElement).value = "Oui";
    form?.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector<HTMLElement>("[data-coordination-reply-error]")?.hidden).toBe(false));
    expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Oui");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("lecteur seul : le signal est listé sans formulaire de réponse", async () => {
    setStudios([{ id: "c", name: "Fork", slug: "fork", plan: "Gratuit", status: "active", role: "viewer" }]);
    const root = mount();
    const get = vi.fn(async () => ({
      data: [{ event_id: "e1", event_type: "coordination.question", server_timestamp: "2026-09-12T09:00:00Z", payload: { text: "?" } }],
      response: new Response(null, { status: 200 }),
    }));
    const client = { GET: get, POST: vi.fn() } as unknown as StudioClient;
    await renderProjectCoordinationInto(root, { client, projectId: "p1", authed: true });
    expect(root.querySelector(".workspace-coordination-item")).not.toBeNull();
    expect(root.querySelector("form[data-coordination-reply]")).toBeNull();
  });

  it("non connecté : rien n'est rendu et aucun appel n'est fait", async () => {
    const root = mount();
    const client = fakeClient({ status: 200, data: [] });
    await renderProjectCoordinationInto(root, { client, projectId: "p1", authed: false });
    expect(root.innerHTML).toBe("");
    expect(client.GET).not.toHaveBeenCalled();
  });

  it("l'emplacement cesse d'être « en chargement » après le rendu", async () => {
    const root = mount();
    root.setAttribute("aria-busy", "true");
    await renderProjectCoordinationInto(root, { client: fakeClient({ status: 200, data: [] }), projectId: "p1", authed: true });
    expect(root.hasAttribute("aria-busy")).toBe(false);
  });
});

describe("actions des signaux de coordination", () => {
  it("question : lien de réponse vers la tâche ; blocage : lien de décision", () => {
    const question = projectCoordinationHtml([item({ intent: "question" })]);
    const blocked = projectCoordinationHtml([item({ eventId: "e2", intent: "blocked_by" })]);
    expect(question).toContain("Répondre");
    expect(question).toContain(`href="#/taches/${TASK_ID}"`);
    expect(blocked).toContain("Décider");
  });
});

describe("renderAgentsSummaryInto", () => {
  it("agents au travail dérivés des tâches, jamais de présence inventée", async () => {
    resetActorNames();
    const get = vi.fn(async (path: string) => ({
      data: path === "/api/v1/agents" ? [{ id: "a1", display_name: "Claude" }] : [],
      error: undefined,
      response: new Response(null, { status: 200 }),
    }));
    const root = mount();
    root.setAttribute("aria-busy", "true");
    await renderAgentsSummaryInto(root, {
      client: { GET: get } as unknown as StudioClient,
      projectId: "p1",
      authed: true,
      state: {
        active_tasks: [{ id: "t1", title: "Intégrer la page contact", status: "in_progress", claimed_by_agent_id: "a1" }],
        active_claims: [],
      } as never,
    });
    expect(root.innerHTML).toContain("Agents au travail");
    expect(root.innerHTML).toContain("Claude");
    expect(root.innerHTML).toContain("Intégrer la page contact");
    expect(root.hasAttribute("aria-busy")).toBe(false);
  });

  it("personne au travail : état explicite, aucun appel réseau superflu", async () => {
    const get = vi.fn(async () => ({ data: [], error: undefined, response: new Response(null, { status: 200 }) }));
    const root = mount();
    await renderAgentsSummaryInto(root, {
      client: { GET: get } as unknown as StudioClient,
      projectId: "p1",
      authed: true,
      state: { active_tasks: [], active_claims: [] } as never,
    });
    expect(root.innerHTML).toContain("Personne au travail pour le moment");
  });
});
