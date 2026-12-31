/**
 * Commandes de la palette (R2-recherche) : sections, actions, studios et
 * recherche par nom (projets, tâches). La palette elle-même reste dans
 * commandPalette.ts ; ici on ne fait que décrire des entrées.
 */
import type { createApiClient } from "./api";
import type { PaletteEntry } from "./commandPalette";
import { fetchIdentity, INTERNAL_STUDIO_ID } from "./identityApi";
import type { StudioRole, Studio } from "./studiosApi";
import { getActiveStudio, getStudios, selectStudio } from "./studioStore";
import { chooseTheme, THEME_LABELS, THEME_MODES, type ThemeMode } from "./theme";

const SECTIONS: ReadonlyArray<readonly [href: string, label: string, icon: string]> = [
  ["#/connaissances/notes", "Notes", "book"],
  ["#/connaissances/carte", "Carte des notes", "book"],
  ["#/reglages/appareils", "Appareils", "settings"],
  ["#/reglages/equipe-acces", "Équipe et accès", "settings"],
  ["#/reglages/moteurs", "Moteurs", "settings"],
  ["#/reglages/moteurs/affectations", "Affectations des moteurs", "settings"],
  ["#/reglages/connexions-ia", "Connexions IA", "settings"],
  ["#/reglages/synchronisation", "Synchronisation", "settings"],
  ["#/reglages/synchronisation/protections", "Protections", "settings"],
  ["#/reglages/synchronisation/envois", "Envois", "settings"],
  ["#/reglages/application", "Application", "settings"],
  ["#/reglages/dossiers", "Dossiers", "folder"],
  ["#/reglages/avance/inspecteur", "Inspecteur", "agents"],
  ["#/reglages/avance/projet", "Ressources de projet", "folder"],
  ["#/studios", "Vos studios", "folder"],
  ["#/studios/invitations", "Invitations", "folder"],
];

/** Cible à atteindre après la navigation : cliquer un bouton ou y poser le focus. */
export interface PaletteTarget {
  href: string;
  selector: string;
  act: "click" | "focus";
}

export interface CommandContext {
  authed: boolean;
  role: StudioRole;
  accountRole?: string | null;
  theme?: (mode: ThemeMode) => void;
  open?: (target: PaletteTarget) => void;
  studios: Studio[];
  activeStudioId: string | null;
  chooseStudio: (id: string) => void;
}

export function commandEntries(ctx: CommandContext): PaletteEntry[] {
  const action = (label: string, run: () => void, icon: string, keywords = ""): PaletteEntry => ({ href: "", label, group: "Faire", icon, run, keywords });
  const open = (href: string, selector: string, act: PaletteTarget["act"] = "click") => () => (ctx.open ?? openTarget)({ href, selector, act });
  const click = (id: string) => () => document.getElementById(id)?.click();

  const entries: PaletteEntry[] = SECTIONS.map(([href, label, icon]) => ({ href, label, group: "Section", icon, searchOnly: true }));

  if (ctx.authed && ctx.role !== "viewer") {
    // Miroir de `authz.can_provision` (le serveur tranche).
    if (ctx.role === "owner" || ctx.role === "admin" || (ctx.activeStudioId === INTERNAL_STUDIO_ID && ctx.accountRole === "developer")) {
      entries.push(action("Créer un projet", open("#/projets", "#project-new"), "folder", "nouveau"));
    }
    entries.push(
      action("Créer une tâche", open("#/taches", "#task-new"), "tasks", "nouvelle"),
      { ...action("Confier une tâche à un agent", () => {}, "agents", "lancer ia"), prefill: "Confier à un agent " },
      action("Valider un travail", open("#/a-valider", "#view", "focus"), "decision", "approuver relire"),
      action("Envoyer un fichier", open("#/fichiers", "[data-transfer-upload-open], #transfer-upload-open"), "file", "transfert partager"),
      action("Inviter une personne", open("#/reglages/equipe-acces", "#view", "focus"), "agents", "membre"),
    );
  }
  entries.push(action("Créer un studio", open("#/studios/create", "#view", "focus"), "folder", "nouveau"));
  entries.push(
    ctx.authed
      ? action("Changer de compte (se déconnecter)", click("token-clear"), "logout", "se connecter connexion")
      : action("Se connecter", () => (document.getElementById("token-input") ?? document.getElementById("shell-login"))?.focus(), "logout", "connexion code appareil"),
  );
  for (const mode of THEME_MODES) {
    entries.push({ href: "", label: `Thème : ${THEME_LABELS[mode]}`, group: "Affichage", icon: "settings", run: () => (ctx.theme ?? selectTheme)(mode) });
  }
  for (const studio of ctx.studios) {
    if (studio.id === ctx.activeStudioId) continue;
    entries.push({ href: "", label: studio.name, group: "Changer de studio", icon: "folder", run: () => ctx.chooseStudio(studio.id) });
  }
  return entries;
}

export interface NamedProject {
  id: string;
  name: string;
}

export interface NamedTask {
  id: string;
  title: string;
  status: string;
}

/** Entrées « trouver par nom » : visibles seulement quand on tape quelque chose. */
export function searchEntries(
  projects: NamedProject[],
  tasks: NamedTask[],
  role: StudioRole,
  open: (target: PaletteTarget) => void,
): PaletteEntry[] {
  const entries: PaletteEntry[] = projects.map((project) => ({
    href: `#/projets/${project.id}`,
    label: project.name,
    group: "Projet",
    icon: "folder",
    searchOnly: true,
  }));
  for (const task of tasks) {
    const href = `#/taches/${task.id}`;
    entries.push({ href, label: task.title, group: "Tâche", icon: "tasks", searchOnly: true });
    if (role === "viewer" || task.status === "completed" || task.status === "cancelled") continue;
    entries.push({
      href: "",
      label: `Confier à un agent : ${task.title}`,
      group: "Faire",
      icon: "agents",
      searchOnly: true,
      run: () => open({ href, selector: "#task-launch-panel", act: "focus" }),
    });
  }
  return entries;
}

let pending: PaletteTarget | null = null;

/** Attend que la vue ait rendu la cible (chargement asynchrone), puis agit. */
export function runPendingTarget(currentHash: string, tries = 50): void {
  const target = pending;
  if (target === null || target.href !== currentHash) return;
  const node = document.querySelector<HTMLElement>(target.selector);
  if (node !== null) {
    pending = null;
    // La cible peut être dans un repli fermé : on l'ouvre, sinon ni focus ni clic visible.
    for (let fold = node.closest("details"); fold !== null; fold = fold.parentElement?.closest("details") ?? null) fold.open = true;
    if (target.act === "click") {
      node.click();
    } else {
      if (!node.hasAttribute("tabindex")) node.setAttribute("tabindex", "-1");
      node.focus();
    }
  } else if (tries > 0) {
    setTimeout(() => runPendingTarget(location.hash, tries - 1), 100);
  } else {
    pending = null;
  }
}

/** Navigue vers la cible ; main.ts appelle runPendingTarget une fois la vue rendue. */
export function openTarget(target: PaletteTarget): void {
  pending = target;
  if (location.hash === target.href) runPendingTarget(target.href);
  else location.hash = target.href;
}

/** Même logique que « Mon compte » ; le sélecteur affiché suit le choix. */
export function selectTheme(mode: ThemeMode): void {
  chooseTheme(mode);
  const select = document.getElementById("theme-select") as HTMLSelectElement | null;
  if (select !== null) select.value = mode;
}

export async function findByName(client: ReturnType<typeof createApiClient>, role: StudioRole): Promise<PaletteEntry[]> {
  // shortcut: 100 premiers projets et tâches, passer à une recherche serveur au-delà.
  const [projects, tasks] = await Promise.all([
    client.GET("/api/v1/projects"),
    client.GET("/api/v1/tasks", { params: { query: { limit: 100, offset: 0 } } }),
  ]);
  return searchEntries(projects.data ?? [], tasks.data ?? [], role, openTarget);
}

/** Contexte réel de la coquille ; `remount` la repeint après changement de studio. */
export async function shellCommands(
  client: ReturnType<typeof createApiClient>,
  authed: boolean,
  role: StudioRole,
  remount: () => void,
): Promise<PaletteEntry[]> {
  const accountRole = authed ? (await fetchIdentity(client))?.role : null;
  return commandEntries({
    authed,
    role,
    accountRole,
    studios: getStudios(),
    activeStudioId: getActiveStudio()?.id ?? null,
    chooseStudio: (id) => {
      if (selectStudio(id) !== null) remount();
    },
  });
}
