/**
 * Réglages (fiches 52/53, maquettes E4/N3/N6/N7) — navigation commune.
 *
 * Une seule liste de sections pilote les onglets de toutes les pages de
 * Réglages. Les sections réservées restent visibles mais sont marquées par un
 * mot (jamais par la couleur seule) : « Administrateurs » pour l'équipe,
 * « Propriétaire » pour l'abonnement. Les liens restent des adresses : le
 * serveur re-vérifie chaque droit, l'onglet n'est qu'une aide visuelle.
 */
import { dsPageHeader, type DsPageAction } from "../ds/ds";
import { activeStudioRole } from "../studioStore";
import { esc } from "../ui";
import { loadUiMode, type UiMode } from "../uiMode";
import "./settings.css";

export type SettingsSection =
  | "overview"
  | "account"
  | "team"
  | "machines"
  | "engines"
  | "sync"
  | "application"
  | "subscription"
  | "usage"
  | "privacy"
  | "advanced"
  /** Sous-page sans onglet propre : les onglets restent affichés, aucun n'est marqué courant. */
  | "workspaces";

export interface SettingsTab {
  id: SettingsSection;
  label: string;
  href: string;
  /** Mention affichée à côté du libellé quand la section est réservée. */
  restricted?: string;
}

/** Le rôle de studio suffit à décider de la mention ; le serveur reste juge. */
export function canManageTeam(studioRole: string | null | undefined): boolean {
  return studioRole === "owner" || studioRole === "admin";
}

/** Libellé français d'une formule : les codes du serveur (« free ») ne s'affichent jamais bruts. */
export function planLabel(plan: string): string {
  const folded = plan.trim().toLowerCase();
  if (folded === "free") return "Gratuit";
  if (folded === "pro") return "Pro";
  return plan;
}

/** « Avancé » (inspecteur) est réservé au mode Expert, sauf sur sa propre page. */
export function settingsTabs(
  studioRole: string | null | undefined,
  mode: UiMode = loadUiMode(),
  active?: SettingsSection,
): SettingsTab[] {
  const teamRestricted = canManageTeam(studioRole) ? undefined : "Administrateurs";
  const subscriptionRestricted = studioRole === "owner" ? undefined : "Propriétaire";
  const tabs: SettingsTab[] = [
    { id: "account", label: "Mon compte", href: "#/reglages/mon-compte" },
    { id: "team", label: "Équipe et accès", href: "#/reglages/equipe-acces", restricted: teamRestricted },
    { id: "machines", label: "Appareils", href: "#/reglages/appareils" },
    { id: "engines", label: "Moteurs IA", href: "#/reglages/moteurs" },
    { id: "sync", label: "Synchronisation", href: "#/reglages/synchronisation" },
    { id: "application", label: "Application", href: "#/reglages/application" },
    { id: "subscription", label: "Abonnement", href: "#/abonnement", restricted: subscriptionRestricted },
    { id: "usage", label: "Usage", href: "#/reglages/usage" },
    { id: "privacy", label: "Confidentialité", href: "#/reglages/confidentialite" },
    { id: "advanced", label: "Avancé", href: "#/reglages/avance/inspecteur" },
  ];
  return tabs.filter((tab) => tab.id !== "advanced" || mode === "expert" || active === "advanced");
}

/** Onglets de navigation : des liens, pas de faux onglets sans destination. */
export function settingsTabsHtml(active: SettingsSection): string {
  const role = activeStudioRole();
  const tabs = settingsTabs(role, loadUiMode(), active)
    .map((tab) => {
      const current = tab.id === active;
      const restricted =
        tab.restricted === undefined ? "" : `<span class="ds-list-sub"> · ${esc(tab.restricted)}</span>`;
      return `<a class="tab${current ? " active" : ""}" href="${esc(tab.href)}"${current ? ' aria-current="page"' : ""}>${esc(tab.label)}${restricted}</a>`;
    })
    .join("");
  const head =
    active === "overview"
      ? ""
      : `<div class="ds-page-header settings-head"><div class="grow"><p class="settings-head-title">Réglages</p><p>Votre compte, votre équipe et vos outils.</p></div></div>`;
  return `${head}<nav class="tabs settings-tabs" aria-label="Réglages">${tabs}</nav>`;
}

/** En-tête de section Réglages : onglets puis titre et actions. */
export function settingsPageHeader(
  title: string,
  description: string,
  active: SettingsSection,
  actions: DsPageAction[] = [],
): string {
  return settingsTabsHtml(active) + dsPageHeader(title, description, actions);
}

/** Réglage d'affichage : Expert ajoute des détails sans retirer ni déplacer rien du mode Simple. */
export function uiModeSettingHtml(mode: UiMode): string {
  return `<section class="ds-panel admin-display" aria-label="Affichage"><header><h2>Affichage</h2></header><div class="body">` +
    `<label class="admin-mode"><input type="checkbox" data-ui-mode-toggle${mode === "expert" ? " checked" : ""}> Mode Expert</label>` +
    `<p class="ds-list-sub">Ajoute les identifiants copiables et les termes techniques. Rien n'est retiré ni déplacé par rapport au mode Simple.</p></div></section>`;
}
