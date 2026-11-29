/**
 * Fiche 16 — « En attente d'accès » : un compte actif (typiquement
 * auto-inscrit, DEC-0109 : readonly, sans appartenance) qui ne voit encore
 * aucun projet. Écran centré de la maquette Atelier : la demande d'accès est
 * l'action principale, « Vérifier à nouveau » interroge le serveur (seule
 * vérité, aucun drapeau local).
 *
 * L'API n'expose pas d'envoi de demande : « Demander l'accès » ouvre donc un
 * dialogue qui nomme les administrateurs du studio (GET /studios +
 * /studios/{id}/members) et permet de leur écrire réellement — jamais un
 * « demande envoyée » qui ne serait pas vrai.
 */
import type { StudioClient } from "../api";
import { dsModalHtml, dsNotify, dsSkeleton, dsSystemState, openDsDialog } from "../ds/ds";
import { esc } from "../ui";
import { fetchIdentity } from "../identityApi";

export type ProjectAccess = "granted" | "none" | "unknown";

const ACCESS_DIALOG_ID = "awaiting-access-dialog";

/** "unknown" (no identity, network or server error) never blocks a view. */
export async function probeProjectAccess(client: StudioClient): Promise<ProjectAccess> {
  const identity = await fetchIdentity(client);
  if (identity === null || typeof identity.role !== "string") return "unknown";
  if (identity.role === "admin") return "granted";
  try {
    const result = await client.GET("/api/v1/projects");
    if (!result.response.ok || result.data === undefined) return "unknown";
    if (result.data.length > 0) return "granted";
    // Owner/admin of a studio provisions its first project themselves (S2):
    // the "ask an administrator" screen would be wrong for them.
    const studios = await client.GET("/api/v1/studios");
    if (studios.response.ok && studios.data?.some((s) => s.role === "owner" || s.role === "admin")) return "granted";
    return "none";
  } catch {
    return "unknown";
  }
}

export function awaitingAccessHtml(): string {
  return dsSystemState({
    tone: "info",
    title: "En attente d'accès",
    message:
      "Votre compte est actif, mais aucun projet ne vous est encore attribué. " +
      "Les administrateurs de votre studio peuvent vous ajouter.",
    primary: { label: "Demander l'accès", id: "awaiting-access-request" },
    secondary: { label: "Vérifier à nouveau", id: "awaiting-access-recheck" },
    heading: "h1",
    testId: "awaiting-access",
  });
}

interface AdminContact {
  name: string;
  email: string;
}

/** Administrateurs joignables du premier studio du compte (jamais inventés). */
async function loadAdminContacts(client: StudioClient): Promise<AdminContact[]> {
  try {
    const studios = await client.GET("/api/v1/studios");
    const studio = studios.data?.[0];
    if (!studios.response.ok || studio === undefined) return [];
    const members = await client.GET("/api/v1/studios/{studio_id}/members", {
      params: { path: { studio_id: studio.id } },
    });
    if (!members.response.ok || members.data === undefined) return [];
    return members.data
      .filter((member) => member.role === "owner" || member.role === "admin")
      .map((member) => ({
        name: member.display_name ?? member.email ?? "Un administrateur",
        email: member.email ?? "",
      }))
      .filter((contact) => contact.email !== "");
  } catch {
    return [];
  }
}

function adminContactsHtml(contacts: AdminContact[]): string {
  if (contacts.length === 0) {
    return (
      `<p>Votre demande doit être vue par un administrateur. Si vous ne connaissez ` +
      `personne dans ce studio, choisissez-en un ou créez le vôtre.</p>` +
      `<div class="ds-statecard-actions"><a class="ds-btn ds-btn--primary" href="#/studios">Choisir un studio</a>` +
      `<button class="ds-btn" type="button" data-ds-close>Fermer</button></div>`
    );
  }
  const subject = encodeURIComponent("Demande d'accès à un projet Studi'OS");
  const rows = contacts
    .map(
      (contact) =>
        `<li class="ds-list-item"><div class="grow"><div class="ds-list-title">${esc(contact.name)}</div>` +
        `<div class="ds-list-sub">${esc(contact.email)}</div></div>` +
        `<a class="ds-btn ds-btn--sm ds-btn--primary" href="mailto:${esc(contact.email)}?subject=${subject}">Écrire</a></li>`,
    )
    .join("");
  return (
    `<p>Écrivez à un administrateur de votre studio pour qu'il vous ajoute à un projet :</p>` +
    `<ul class="ds-list">${rows}</ul>` +
    `<div class="ds-statecard-actions"><button class="ds-btn" type="button" data-ds-close>Fermer</button></div>`
  );
}

function accessDialogHtml(): string {
  return dsModalHtml({
    id: ACCESS_DIALOG_ID,
    title: "Demander l'accès",
    body: `<div data-admin-contacts>${dsSkeleton(2)}</div>`,
    actions: [],
  });
}

export function renderAwaitingAccess(view: HTMLElement, onRecheck: () => void, client?: StudioClient): void {
  view.innerHTML = `${awaitingAccessHtml()}${accessDialogHtml()}`;
  const button = view.querySelector<HTMLButtonElement>("#awaiting-access-recheck");
  button?.addEventListener("click", () => {
    button.disabled = true;
    button.textContent = "Vérification…";
    onRecheck();
  });
  const request = view.querySelector<HTMLButtonElement>("#awaiting-access-request");
  request?.addEventListener("click", () => {
    const dialog = view.querySelector(`#${ACCESS_DIALOG_ID}`);
    if (dialog === null) return;
    const body = view.querySelector("[data-admin-contacts]");
    openDsDialog(view, ACCESS_DIALOG_ID, request);
    if (client === undefined || body === null) {
      if (body !== null) body.innerHTML = adminContactsHtml([]);
      return;
    }
    void loadAdminContacts(client).then(
      (contacts) => {
        if (view.querySelector(`#${ACCESS_DIALOG_ID}`) === null) return;
        body.innerHTML = adminContactsHtml(contacts);
      },
      () => {
        if (body === null) return;
        body.innerHTML = adminContactsHtml([]);
        dsNotify("Les administrateurs n'ont pas pu être lus. Réessayez dans un instant.", "warning");
      },
    );
  });
}
