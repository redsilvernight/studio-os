/**
 * Équipe et accès (fiches 52/53, maquette E4).
 *
 * Deux niveaux, servis par le même écran :
 * - l'équipe du studio actif (GET /studios/{id}/members) : membres, rôles,
 *   invitations en attente et retrait. Les invitations réutilisent le
 *   dialogue de la fiche N2 (studioInvitations.ts) ; le serveur reste la
 *   vérité (403/409 affichés tels quels).
 * - l'annuaire de l'instance (GET /users), réservé à l'administrateur
 *   d'instance : désactivation, réactivation, déconnexion de partout et
 *   accès aux projets. Jamais sur son propre compte.
 *
 * Toute désactivation, révocation ou changement de rôle passe par la modale
 * accessible maison (`confirmDs`), jamais par `window.confirm`.
 */
import { ApiError, type StudioClient } from "../api";
import { applyAccountAction, listUserMemberships, type AccountAction } from "../accountsApi";
import { confirmDs } from "../ds/confirm";
import {
  dsAvatar,
  dsBadge,
  dsEmptyState,
  dsField,
  dsNotify,
  dsTechDetails,
  focusDsErrorBox,
  type DsTone,
} from "../ds/ds";
import { fetchIdentity } from "../identityApi";
import { directoryPage, type DirectoryPage, type DirectoryUser, type ProjectMember } from "../membersApi";
import { describeError, esc } from "../ui";
import { projectLabel } from "../actorNames";
import { UI_LABEL } from "../language";
import { getActiveStudio, setStudios } from "../studioStore";
import { listStudios, SINGLE_STUDIO_FALLBACK, studioRoleLabel, type StudiosClient } from "../studiosApi";
import {
  listStudioInvitations,
  listStudioMembers,
  removeStudioMember,
  transferStudioOwnership,
  updateStudioMemberRole,
  type MemberRole,
  type StudioInvitation,
  type StudioMember,
  type StudioRole,
} from "../studioLifecycleApi";
import { INVITABLE_ROLES, studioSeatLimit } from "../studioLifecycleFormat";
import { inviteDialogHtml, pendingInvitationsHtml, wireInvitationSection, type InvitePageState } from "./studioInvitations";
import { canManageTeam, settingsPageHeader } from "./settings";

export interface AccountsContext {
  client: StudioClient;
  baseUrl: string;
  authed: boolean;
}

export const CONFIRM_DISABLE_ACCOUNT =
  "Désactiver ce compte ? Ses sessions sont révoquées immédiatement et ses appareils sont refusés jusqu'à réactivation.";
export const CONFIRM_REVOKE_SESSIONS =
  "Déconnecter ce compte de partout ? Il devra se reconnecter ; ses appareils ne sont pas touchés.";

const STATUS_LABEL: Record<string, { label: string; tone: DsTone }> = {
  active: { label: UI_LABEL.active, tone: "success" },
  pending: { label: "En attente de vérification", tone: "warning" },
  disabled: { label: "Désactivé", tone: "danger" },
};

// Fiche E4 : vocabulaire du mode Simple — le rôle serveur « developer » se lit
// « Membre », jamais « Développeur » (celui-ci n'apparaît qu'en mode Expert).
const ROLE_LABEL: Record<string, string> = {
  admin: "Administrateur",
  developer: "Membre",
  agent: UI_LABEL.agent,
  readonly: UI_LABEL.readOnly,
};

function statusBadge(status: string | undefined): string {
  const entry = STATUS_LABEL[status ?? "active"] ?? { label: status ?? "", tone: "neutral" };
  return dsBadge(entry.label, entry.tone);
}

function actionsHtml(user: DirectoryUser, selfId: string | null): string {
  if (user.id === selfId) return `<span class="ds-list-sub">Votre compte</span>`;
  const name = esc(user.display_name);
  const toggle =
    user.status === "disabled"
      ? `<button type="button" class="ds-btn ds-btn--sm" data-account-action="enable" data-user="${esc(user.id)}" aria-label="Réactiver ${name}">Réactiver</button>`
      : `<button type="button" class="ds-btn ds-btn--sm ds-btn--danger" data-account-action="disable" data-user="${esc(user.id)}" aria-label="Désactiver ${name}">Désactiver</button>`;
  return (
    toggle +
    ` <button type="button" class="ds-btn ds-btn--sm" data-account-action="revoke-sessions" data-user="${esc(user.id)}" aria-label="Déconnecter ${name} de partout">Déconnecter de partout</button>` +
    ` <button type="button" class="ds-btn ds-btn--sm" data-access="${esc(user.id)}" aria-expanded="false" aria-label="Voir les accès de ${name}">Accès</button>`
  );
}

const DIRECTORY_PAGE_SIZE = 50;

export function directoryPagerHtml(offset: number, shown: number, total: number): string {
  if (total <= shown && offset === 0) return "";
  const first = shown === 0 ? 0 : offset + 1;
  const prev = offset > 0 ? "" : " disabled";
  const next = offset + shown < total ? "" : " disabled";
  return (
    `<nav class="settings-actions" aria-label="Pages des comptes"><span class="ds-list-sub">Comptes ${first}–${offset + shown} sur ${total}</span>` +
    `<button type="button" class="ds-btn ds-btn--sm" data-directory-page="${Math.max(0, offset - DIRECTORY_PAGE_SIZE)}"${prev}>Précédents</button>` +
    `<button type="button" class="ds-btn ds-btn--sm" data-directory-page="${offset + DIRECTORY_PAGE_SIZE}"${next}>Suivants</button></nav>`
  );
}

export function accountsTableHtml(users: DirectoryUser[], selfId: string | null): string {
  if (users.length === 0) return dsEmptyState("Aucun compte trouvé", "Modifiez la recherche pour élargir les résultats.");
  const rows = users
    .map(
      (u) =>
        `<tr data-account-row="${esc(u.id)}"><td><strong>${esc(u.display_name)}</strong><div class="ds-list-sub">${esc(u.email)}</div></td>` +
        `<td>${esc(ROLE_LABEL[u.role] ?? u.role)}</td><td>${statusBadge(u.status)}</td>` +
        `<td class="actions">${actionsHtml(u, selfId)}</td></tr>` +
        `<tr hidden data-access-row="${esc(u.id)}"><td colspan="4"><div data-access-body="${esc(u.id)}"></div></td></tr>`,
    )
    .join("");
  return `<div class="ds-table-wrap"><table class="ds-table"><caption class="ds-sr-only">Comptes</caption><thead><tr><th scope="col">Compte</th><th scope="col">Rôle</th><th scope="col">État</th><th scope="col">Actions</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function membershipsHtml(memberships: ProjectMember[]): string {
  if (memberships.length === 0) {
    return `<p class="ds-list-sub">Aucun projet accessible. Un compte actif sans accès se connecte et voit des listes vides ; donnez-lui accès depuis l'onglet Membres d'un projet.</p>`;
  }
  const items = memberships
    .map((m) => `<li><a href="#/projets/${esc(m.project_id)}/equipe">${esc(projectLabel(m.project_id))}</a></li>`)
    .join("");
  return `<ul class="ds-list" aria-label="Projets accessibles">${items}</ul>`;
}

export function pageHtml(body: string, studioName: string | undefined = ""): string {
  return settingsPageHeader("Équipe et accès", `Qui peut faire quoi dans ${studioName || "ce studio"}.`, "team") + body;
}

/** Fiche E4 « Chargement » : squelette peint avant tout appel réseau. */
export function accountsLoadingHtml(): string {
  const bars = [
    `<div class="ds-skeleton-bar ds-skeleton-bar--title"></div>`,
    `<div class="ds-skeleton-bar"></div>`,
    `<div class="ds-skeleton-bar"></div>`,
    `<div class="ds-skeleton-bar ds-skeleton-bar--short"></div>`,
  ].join("");
  return (
    `<section class="ds-card" role="status" aria-busy="true" aria-label="Chargement">` +
    `<span class="ds-sr-only">Chargement en cours…</span>` +
    `<div class="ds-skeleton" aria-hidden="true">${bars}</div></section>`
  );
}

/** Détail technique du bandeau d'erreur (statut HTTP, code métier). */
function technicalDetail(error: unknown): string {
  if (error instanceof ApiError) {
    const parts = [`HTTP ${error.status}`];
    if (error.errorCode !== null) parts.push(error.errorCode);
    else if (error.message !== "" && error.message !== `HTTP ${error.status}`) parts.push(error.message);
    return parts.join(" · ");
  }
  return error instanceof Error ? error.message : String(error);
}

/** Fiche E4 « Erreur » : phrase humaine, relance, détail replié. */
export function teamLoadErrorHtml(error: unknown): string {
  return (
    `<div class="ds-notice ds-notice--danger" role="alert">` +
    `<strong>Impossible de charger cette page</strong>` +
    `<p>La liste des membres n'a pas pu être lue.</p>` +
    `<div class="settings-actions"><button type="button" class="ds-btn" data-accounts-retry>Réessayer</button></div></div>` +
    dsTechDetails([{ label: "Erreur", value: technicalDetail(error), mono: true }], "Voir le détail")
  );
}

/** Ni administrateur ni gestionnaire : une note explicite, aucun appel voué au refus. */
export function teamRestrictedHtml(): string {
  return pageHtml(
    `<p class="ds-list-sub" role="note">La gestion de l'équipe est réservée aux administrateurs du studio. Demandez au propriétaire ou à un administrateur de modifier les rôles et les invitations.</p>`,
  );
}

function searchFormHtml(query: string): string {
  return (
    `<form data-account-search class="members-form" role="search">` +
    dsField(
      "account-search",
      "Rechercher un compte",
      `<input class="ds-input" id="FIELD" name="q" type="search" maxlength="200" placeholder="Nom ou e-mail" autocomplete="off" spellcheck="false" value="${esc(query)}" />`,
      "Laisser vide pour lister les premiers comptes.",
    ) +
    `<button type="submit" class="ds-btn ds-btn--primary">Rechercher un compte</button></form>`
  );
}

const ACTION_DONE: Record<AccountAction, string> = {
  disable: "Compte désactivé : sessions révoquées, appareils refusés.",
  enable: "Compte réactivé : ses appareils fonctionnent de nouveau ; il doit se reconnecter.",
  "revoke-sessions": "Compte déconnecté de partout : il devra se reconnecter.",
};

/* ------------------------------------------------------------------ */
/* Équipe du studio                                                    */
/* ------------------------------------------------------------------ */

export interface StudioTeamOptions {
  selfId: string | null;
  canManage: boolean;
  /** Propriétaire : seul rôle qui peut transférer la propriété (fiche E4). */
  isOwner?: boolean;
  /** Rôle du demandeur : sert la note « vous voyez l'équipe, sans la gérer ». */
  role?: StudioRole;
  studioName: string;
  seatsTotal: number;
}

/** Phrase du mode lecture seule (fiche E4, état « Membre »). */
export function readonlyTeamNote(role: StudioRole | undefined): string {
  if (role === "viewer") return "Vous êtes en lecture seule : vous voyez l'équipe, sans pouvoir la gérer.";
  return "Vous êtes Membre : vous voyez l'équipe, sans pouvoir la gérer.";
}

function memberControlsHtml(member: StudioMember, options: StudioTeamOptions): string {
  if (!options.canManage) return "";
  // Fiche E4 : le rôle du propriétaire est déjà dans sa ligne — pas de doublon
  // ici, et aucun contrôle (le sien ne se modifie pas depuis cette page).
  if (member.role === "owner") return "";
  if (member.user_id === options.selfId) return `<span class="ds-list-sub">Vous</span>`;
  const roleOptions = INVITABLE_ROLES.map(
    (role) =>
      `<option value="${esc(role)}"${role === member.role ? " selected" : ""}>${esc(studioRoleLabel(role))}</option>`,
  ).join("");
  // Transfert de propriété : action du propriétaire sur un administrateur,
  // avec double confirmation (fiche E4). Le serveur redescend le cédant en
  // administrateur dans le même commit.
  const transfer =
    options.isOwner === true && member.role === "admin"
      ? ` <button type="button" class="ds-btn ds-btn--sm" data-member-transfer="${esc(member.user_id)}" aria-label="Transférer la propriété à ${esc(member.display_name)}">Transférer la propriété</button>`
      : "";
  return (
    `<select class="ds-select" data-member-role="${esc(member.user_id)}" data-current-role="${esc(member.role)}" aria-label="Rôle de ${esc(member.display_name)}">${roleOptions}</select>` +
    transfer +
    ` <button type="button" class="ds-btn ds-btn--sm ds-btn--danger" data-member-remove="${esc(member.user_id)}" aria-label="Retirer ${esc(member.display_name)} du studio">Retirer</button>`
  );
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count > 1 ? "s" : ""}`;
}

export function memberActivityText(member: StudioMember): string {
  const sessions = member.active_session_count;
  const devices = member.device_count;
  if (sessions === null || sessions === undefined || devices === null || devices === undefined) return "";
  return ` · ${plural(sessions, "session")} en cours · ${plural(devices, "appareil")}`;
}

/** Carte « Membres du studio » + invitations en attente + dialogue d'invitation. */
export function studioTeamHtml(
  members: StudioMember[],
  invitations: StudioInvitation[],
  options: StudioTeamOptions,
): string {
  const count = `${members.length} sur ${options.seatsTotal} place${options.seatsTotal > 1 ? "s" : ""}`;
  const invite =
    options.canManage === false
      ? ""
      : `<div class="settings-actions"><button type="button" class="ds-btn ds-btn--primary" id="invite-open">Inviter quelqu'un</button></div>`;
  // Fiche E4 « Vide · vous êtes seul(e) » : le propriétaire présent dans la
  // liste ne compte pas comme quelqu'un d'autre. Un lecteur ne reçoit jamais
  // l'invitation à inviter, qu'il ne peut pas envoyer.
  const alone = members.every((member) => member.user_id === options.selfId);
  const emptyText =
    options.canManage === false
      ? "Personne d'autre n'est encore membre de ce studio."
      : "Invitez une personne par e-mail : elle choisit son mot de passe et rejoint vos projets avec le rôle que vous donnez.";
  const list = alone
    ? dsEmptyState("Vous êtes seul(e) dans ce studio", emptyText)
    : `<ul class="ds-list" aria-label="Membres du studio">` +
      members
        .map(
          (member) =>
            `<li class="ds-list-item">${dsAvatar(member.display_name)}` +
            `<div class="grow"><div class="ds-list-title">${esc(member.display_name)}${member.user_id === options.selfId ? " (vous)" : ""}</div>` +
            `<div class="ds-list-sub">${esc(member.email)} · ${esc(studioRoleLabel(member.role))}${memberActivityText(member)}</div>` +
            (member.status === "pending" ? statusBadge(member.status) : "") +
            `</div>` +
            `<div class="settings-actions">${memberControlsHtml(member, options)}</div></li>`,
        )
        .join("") +
      `</ul>`;
  const readonlyNote =
    options.canManage === false
      ? `<p class="ds-list-sub" role="note">${esc(readonlyTeamNote(options.role))}</p>`
      : "";
  return (
    readonlyNote +
    `<section class="ds-card" aria-label="Membres du studio">` +
    `<header class="admin-indicator-head"><h2>Membres du studio</h2><span class="ds-list-sub">${esc(count)}</span>${invite}</header>` +
    list +
    `</section>` +
    (options.canManage === false
      ? ""
      : pendingInvitationsHtml(invitations) +
        `<div data-capacity-limit></div>` +
        inviteDialogHtml({ studioName: options.studioName, seatsUsed: members.length, seatsTotal: options.seatsTotal }))
  );
}

/* ------------------------------------------------------------------ */
/* Rendu                                                               */
/* ------------------------------------------------------------------ */

export async function renderAccounts(
  root: HTMLElement,
  ctx: AccountsContext,
  query = "",
  notice = "",
  offset = 0,
): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML =
      settingsPageHeader("Équipe et accès", "", "team") +
      dsEmptyState(UI_LABEL.signIn, "Connectez-vous pour consulter votre équipe et vos accès.");
    return;
  }
  // Fiche E4 « Chargement » : le squelette occupe la page avant l'identité et
  // les listes — jamais un écran vide le temps des appels réseau.
  root.innerHTML = pageHtml(accountsLoadingHtml());
  // Le routeur rend dans un <main> détaché échangé après coup : peindre aussi la page visible.
  const live = document.getElementById("view");
  if (live !== null && live !== root) live.innerHTML = root.innerHTML;
  const identity = await fetchIdentity(ctx.client);
  if (identity === null) {
    root.innerHTML =
      settingsPageHeader("Équipe et accès", "", "team") +
      dsEmptyState(UI_LABEL.signIn, "Connectez-vous pour consulter votre équipe et vos accès.");
    return;
  }
  // Le studio de repli local (serveur sans studios) ne donne aucun droit d'équipe.
  const active = getActiveStudio();
  const studio = active?.id === SINGLE_STUDIO_FALLBACK.id ? null : active;
  const isInstanceAdmin = identity.role === "admin";
  const studioManager = studio !== null && canManageTeam(studio.role);
  // Fiche E4 : tout membre lit l'équipe (y compris Lecture seule) ; seuls
  // Propriétaire et Administrateur la gèrent. Sans studio, l'annuaire
  // d'instance reste la seule voie.
  if (!isInstanceAdmin && studio === null) {
    root.innerHTML = teamRestrictedHtml();
    return;
  }

  let members: StudioMember[] = [];
  let invitations: StudioInvitation[] = [];
  let teamFailure: unknown = null;
  if (studio !== null) {
    const [membersResult, invitationsResult] = await Promise.allSettled([
      listStudioMembers(ctx.baseUrl, studio.id),
      // Invitations : réservées aux gestionnaires (403 sinon, ne pas sonder).
      studioManager ? listStudioInvitations(ctx.baseUrl, studio.id) : Promise.resolve([]),
    ]);
    if (membersResult.status === "fulfilled") members = membersResult.value;
    else teamFailure = membersResult.reason;
    if (invitationsResult.status === "fulfilled") invitations = invitationsResult.value;
  }

  let page: DirectoryPage | null = null;
  let usersError: string | null = null;
  if (isInstanceAdmin) {
    try {
      page = await directoryPage(ctx.client, query, DIRECTORY_PAGE_SIZE, offset);
      // Page devenue vide (comptes retirés entre deux chargements) : revenir à la dernière page.
      if (page.users.length === 0 && offset > 0 && page.total > 0) {
        offset = Math.floor((page.total - 1) / DIRECTORY_PAGE_SIZE) * DIRECTORY_PAGE_SIZE;
        page = await directoryPage(ctx.client, query, DIRECTORY_PAGE_SIZE, offset);
      }
    } catch (error) {
      usersError = describeError(error);
    }
  }

  const plan = studio !== null && studio.plan.trim().toLowerCase().startsWith("pro") ? "pro" : "free";
  const team =
    studio === null
      ? `<p class="ds-list-sub" role="note">${
          active?.id === SINGLE_STUDIO_FALLBACK.id
            ? "Ce serveur n'a pas de studio d'équipe : l'équipe se gère depuis l'annuaire des comptes."
            : "Aucun studio actif : choisissez un studio pour gérer son équipe."
        }</p>`
      : teamFailure !== null
        ? teamLoadErrorHtml(teamFailure)
        : studioTeamHtml(members, invitations, {
            selfId: identity.user_id,
            canManage: studioManager,
            isOwner: studio.role === "owner",
            role: studio.role,
            studioName: studio.name,
            seatsTotal: studioSeatLimit(plan),
          });

  const accounts =
    isInstanceAdmin === false
      ? ""
      : `<section class="ds-card" aria-label="Comptes de l'instance"><header class="admin-indicator-head"><h2>Comptes de l'instance</h2><span class="ds-list-sub">Tous les comptes, tous studios confondus.</span></header>` +
        searchFormHtml(query) +
        `<div data-msg class="ds-list-sub" role="status">${esc(notice)}</div>` +
        (usersError !== null
          ? `<div class="ds-notice ds-notice--danger" role="alert"><strong>Comptes indisponibles.</strong> ${esc(usersError)}</div>`
          : page === null
            ? ""
            : accountsTableHtml(page.users, identity.user_id) + directoryPagerHtml(offset, page.users.length, page.total)) +
        `</section>`;

  root.innerHTML = pageHtml(team + accounts, studio?.name);
  // Fiche E4 « Erreur » : « Réessayer » relance tout le chargement.
  root.querySelectorAll<HTMLButtonElement>("[data-accounts-retry]").forEach((button) => {
    button.addEventListener("click", () => {
      button.disabled = true;
      void renderAccounts(root, ctx, query);
    });
  });

  if (studio !== null && teamFailure === null) {
    const state: InvitePageState = {
      studioId: studio.id,
      studioName: studio.name,
      seatsUsed: members.length,
      seatsTotal: studioSeatLimit(plan),
      invitations,
    };
    bindTeam(root, ctx, query, members, state, studioManager, studio.id);
  }
  if (isInstanceAdmin) bindAccounts(root, ctx, query, offset);
}

function bindTeam(
  root: HTMLElement,
  ctx: AccountsContext,
  query: string,
  members: StudioMember[],
  state: InvitePageState,
  canManage: boolean,
  studioId: string,
): void {
  if (!canManage) return;
  root.querySelectorAll<HTMLSelectElement>("[data-member-role]").forEach((select) => {
    const userId = select.dataset["memberRole"] ?? "";
    const previous = (select.dataset["currentRole"] ?? select.value) as MemberRole;
    select.addEventListener("change", async () => {
      const member = members.find((item) => item.user_id === userId);
      if (member === undefined) return;
      const next = select.value as MemberRole;
      const label = studioRoleLabel(next);
      const ok = await confirmDs(
        `${member.display_name} devient ${label}. ` +
          (next === "admin"
            ? "Cette personne pourra gérer les membres et les invitations du studio. Elle ne verra ni l'abonnement ni la suppression du studio."
            : "Ses droits changent immédiatement ; ses contributions restent dans le studio."),
        { title: `Changer le rôle de ${member.display_name}`, confirmLabel: "Confirmer" },
      );
      if (!ok) {
        select.value = previous;
        return;
      }
      select.disabled = true;
      try {
        await updateStudioMemberRole(ctx.baseUrl, studioId, userId, next);
        dsNotify("Rôle mis à jour.", "success");
        await renderAccounts(root, ctx, query);
      } catch (error) {
        select.disabled = false;
        select.value = previous;
        dsNotify(describeError(error), "danger");
      }
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-member-remove]").forEach((button) => {
    const userId = button.dataset["memberRemove"] ?? "";
    const member = members.find((item) => item.user_id === userId);
    if (member === undefined) return;
    button.addEventListener("click", async () => {
      const ok = await confirmDs(
        `Retirer ${member.display_name} du studio ? La personne perd immédiatement l'accès aux projets de ce studio ; ses contributions y restent.`,
        { title: `Retirer ${member.display_name}`, confirmLabel: `Retirer ${member.display_name}`, danger: true },
      );
      if (!ok) return;
      button.disabled = true;
      try {
        await removeStudioMember(ctx.baseUrl, studioId, userId);
        dsNotify("Membre retiré du studio.", "success");
        await renderAccounts(root, ctx, query);
      } catch (error) {
        button.disabled = false;
        dsNotify(describeError(error), "danger");
      }
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-member-transfer]").forEach((button) => {
    const userId = button.dataset["memberTransfer"] ?? "";
    const member = members.find((item) => item.user_id === userId);
    if (member === undefined) return;
    button.addEventListener("click", async () => {
      // Double confirmation (fiche E4) : conséquence, puis confirmation finale.
      const first = await confirmDs(
        `${member.display_name} devient Propriétaire du studio ; vous devenez Administrateur. ` +
          `${member.display_name} pourra gérer l'abonnement et supprimer le studio. Cette action est immédiate et ne peut pas être annulée.`,
        { title: `Transférer la propriété à ${member.display_name}`, confirmLabel: "Continuer" },
      );
      if (!first) return;
      const second = await confirmDs(
        `Confirmer définitivement le transfert de propriété à ${member.display_name} ? Vous ne pourrez plus revenir en arrière sans son accord.`,
        {
          title: "Confirmer le transfert",
          confirmLabel: `Transférer à ${member.display_name}`,
          danger: true,
        },
      );
      if (!second) return;
      button.disabled = true;
      try {
        await transferStudioOwnership(ctx.baseUrl, studioId, userId);
        dsNotify(`${member.display_name} est désormais propriétaire ; vous êtes administrateur.`, "success");
        // Le rôle du studio actif a changé côté serveur : rafraîchir la liste
        // avant de repeindre, sinon la page garderait les droits du cédant.
        const refreshed = await listStudios(ctx.client as unknown as StudiosClient);
        setStudios(refreshed.studios);
        await renderAccounts(root, ctx, query);
      } catch (error) {
        button.disabled = false;
        dsNotify(describeError(error), "danger");
      }
    });
  });
  wireInvitationSection(root, { baseUrl: ctx.baseUrl, client: ctx.client }, state);
}

function bindAccounts(root: HTMLElement, ctx: AccountsContext, query: string, offset: number): void {
  const msg = root.querySelector<HTMLElement>("[data-msg]");
  const fail = (text: string): void => {
    if (msg === null) return;
    msg.textContent = text;
    focusDsErrorBox(msg);
  };
  root.querySelector<HTMLFormElement>("[data-account-search]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    void renderAccounts(root, ctx, String(new FormData(form).get("q") ?? "").trim());
  });
  root.querySelectorAll<HTMLButtonElement>("[data-directory-page]").forEach((button, index) => {
    button.addEventListener("click", () => {
      button.disabled = true;
      // Le rendu remplace la vue : rendre le focus au même bouton du pager (ou à l'autre s'il est désactivé).
      void renderAccounts(root, ctx, query, "", Number(button.dataset["directoryPage"] ?? "0")).then(() => {
        const buttons = [...root.querySelectorAll<HTMLButtonElement>("[data-directory-page]")];
        (buttons[index]?.disabled === false ? buttons[index] : buttons.find((b) => !b.disabled))?.focus();
      });
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-account-action]").forEach((button) => {
    button.addEventListener("click", async () => {
      const action = button.dataset["accountAction"] as AccountAction;
      if (action === "disable" && !(await confirmDs(CONFIRM_DISABLE_ACCOUNT, { title: "Désactiver le compte", confirmLabel: "Désactiver", danger: true }))) return;
      if (action === "revoke-sessions" && !(await confirmDs(CONFIRM_REVOKE_SESSIONS, { title: "Déconnecter de partout", confirmLabel: "Déconnecter" }))) return;
      button.disabled = true;
      applyAccountAction(ctx.client, button.dataset["user"] ?? "", action)
        .then(() => renderAccounts(root, ctx, query, ACTION_DONE[action], offset))
        .catch((error: unknown) => {
          button.disabled = false;
          fail(describeError(error));
        });
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-access]").forEach((button) => {
    button.addEventListener("click", () => {
      const userId = button.dataset["access"] ?? "";
      const row = root.querySelector<HTMLElement>(`[data-access-row="${CSS.escape(userId)}"]`);
      const body = root.querySelector<HTMLElement>(`[data-access-body="${CSS.escape(userId)}"]`);
      if (row === null || body === null) return;
      const open = row.hidden;
      row.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
      if (!open) return;
      body.textContent = "Chargement…";
      listUserMemberships(ctx.client, userId)
        .then((memberships) => {
          body.innerHTML = membershipsHtml(memberships);
        })
        .catch((error: unknown) => {
          body.textContent = describeError(error);
        });
    });
  });
}
