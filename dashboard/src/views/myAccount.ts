/**
 * Réglages › Mon compte (fiche 52, maquette Atelier).
 *
 * Lecture seule de l'identité réelle (`GET /auth/me`) et du studio actif.
 * Aucune donnée inventée : sans session, l'écran le dit et ne propose rien.
 * La déconnexion réutilise le mécanisme existant de la coque (`#token-clear`,
 * jeton en mémoire seulement) — aucun nouvel endpoint.
 */
import { chooseTheme, loadThemeMode, THEME_LABELS, THEME_MODES, type ThemeMode } from "../theme";
import type { StudioClient } from "../api";
import { dsEmptyState } from "../ds/ds";
import { fetchIdentity, type AuthIdentity } from "../identityApi";
import { UI_LABEL } from "../language";
import { getActiveStudio } from "../studioStore";
import type { Studio } from "../studiosApi";
import { SINGLE_STUDIO_FALLBACK, studioRoleLabel } from "../studiosApi";
import { esc } from "../ui";
import { planLabel, settingsPageHeader } from "./settings";

export interface MyAccountContext {
  client: StudioClient;
  authed: boolean;
}

const INSTANCE_ROLE_LABEL: Record<string, string> = {
  admin: "Administrateur de l'instance",
  developer: "Développeur",
  agent: UI_LABEL.agent,
  readonly: UI_LABEL.readOnly,
};

function roleLabel(role: string): string {
  return INSTANCE_ROLE_LABEL[role] ?? role;
}

function studioCardHtml(studio: Studio | null): string {
  if (studio === null) {
    return (
      `<section class="ds-card" aria-label="Studio actif"><h2>Studio actif</h2>` +
      `<p class="ds-list-sub">Aucun studio n'est sélectionné. Choisissez-en un dans la barre latérale pour voir votre rôle.</p></section>`
    );
  }
  return (
    `<section class="ds-card" aria-label="Studio actif"><h2>${esc(studio.name)}</h2>` +
    `<p class="ds-list-sub">Votre rôle : <strong>${esc(studioRoleLabel(studio.role))}</strong> · Formule ${esc(planLabel(studio.plan))}.</p>` +
    `<p class="ds-list-sub">Votre rôle décide de ce que vous pouvez modifier ; le serveur le vérifie à chaque action.</p>` +
    `<div class="settings-actions"><a class="ds-btn" href="#/reglages/equipe-acces">Voir l'équipe et les accès</a></div></section>`
  );
}

function appearanceCardHtml(current: ThemeMode): string {
  const options = THEME_MODES.map(
    (value) => `<option value="${value}"${value === current ? " selected" : ""}>${esc(THEME_LABELS[value])}</option>`,
  ).join("");
  return (
    `<section class="ds-card" aria-label="Apparence"><h2>Apparence</h2>` +
    `<label class="ds-field"><span>Thème</span><select class="ds-select" id="theme-select" data-testid="theme-select">${options}</select></label></section>`
  );
}

function securityCardHtml(): string {
  return (
    `<section class="ds-card" aria-label="Sécurité de la session"><h2>Sécurité</h2>` +
    `<p class="ds-list-sub">Votre session est gardée en mémoire sur cet appareil ; elle n'est jamais écrite dans le stockage du navigateur. Se déconnecter la supprime immédiatement.</p>` +
    `<div class="settings-actions"><button class="ds-btn ds-btn--danger" type="button" data-my-account-logout>Se déconnecter de cet appareil</button></div></section>`
  );
}

export function myAccountHtml(identity: AuthIdentity, studio: Studio | null): string {
  const name = identity.display_name;
  return (
    `<div class="admin">` +
    settingsPageHeader("Mon compte", "Votre identité et votre session sur cet appareil.", "account") +
    `<section class="ds-card" aria-label="Votre profil">` +
    `<div class="admin-indicator-head"><h2>${esc(name)}</h2></div>` +
    `<p class="ds-list-sub">${esc(identity.email)}</p>` +
    `<p class="ds-list-sub">Rôle sur l'instance : <strong>${esc(roleLabel(identity.role))}</strong>.</p>` +
    `</section>` +
    studioCardHtml(studio) +
    appearanceCardHtml(loadThemeMode()) +
    securityCardHtml() +
    `<section class="ds-card" aria-label="Raccourcis"><h2>Aller plus loin</h2>` +
    `<ul class="ds-list">` +
    `<li class="ds-list-item"><div class="grow"><div class="ds-list-title"><a href="#/reglages/appareils">Vos appareils</a></div><div class="ds-list-sub">Voir les appareils qui exécutent le travail.</div></div></li>` +
    `<li class="ds-list-item"><div class="grow"><div class="ds-list-title"><a href="#/abonnement">Votre abonnement</a></div><div class="ds-list-sub">Formule, facturation et limites du studio.</div></div></li>` +
    `<li class="ds-list-item"><div class="grow"><div class="ds-list-title"><a href="#/reglages/confidentialite">Confidentialité</a></div><div class="ds-list-sub">Journal d'accès, export et suppression.</div></div></li>` +
    `</ul></section></div>`
  );
}

export async function renderMyAccount(root: HTMLElement, ctx: MyAccountContext): Promise<void> {
  if (!ctx.authed) {
    root.innerHTML =
      settingsPageHeader("Mon compte", "", "account") +
      dsEmptyState(UI_LABEL.signIn, "Connectez-vous pour consulter votre compte et votre rôle.");
    return;
  }
  const identity = await fetchIdentity(ctx.client);
  if (identity === null) {
    root.innerHTML =
      settingsPageHeader("Mon compte", "", "account") +
      dsEmptyState("Compte indisponible", "Votre identité n'a pas pu être lue. Rechargez la page ou reconnectez-vous.") +
      appearanceCardHtml(loadThemeMode()) +
      securityCardHtml();
    wireAccountActions(root);
    return;
  }
  // Le studio de repli local n'est pas un vrai studio : pas de rôle à afficher.
  const active = getActiveStudio();
  root.innerHTML = myAccountHtml(identity, active?.id === SINGLE_STUDIO_FALLBACK.id ? null : active);
  wireAccountActions(root);
}

/** Thème et déconnexion restent utilisables même sans identité lisible. */
function wireAccountActions(root: HTMLElement): void {
  const theme = root.querySelector<HTMLSelectElement>("#theme-select");
  theme?.addEventListener("change", () => chooseTheme(theme.value));
  root.querySelector("[data-my-account-logout]")?.addEventListener("click", () => {
    const existing = document.getElementById("token-clear");
    if (existing instanceof HTMLElement) existing.click();
    else location.reload();
  });
}
