/** Réglages › Synchronisation › un projet (S4) : ce que Studi'OS installe dans ses dossiers. */
import { apiBaseUrl, createApiClient, type StudioClient } from "../api";
import { resolveApiUrl } from "../config";
import { dsNotify } from "../ds/ds";
import { formatRelative, plural } from "../format";
import { listAllLibraryResources, listLibraryLocks } from "../libraryApi";
import { libraryKindHref } from "../libraryFormat";
import { getPlatform, type Platform } from "../platform";
import type { SyncProject, SyncProjectItem } from "../platform/generated/local-contracts.generated";
import { checkSkills } from "../skillsApi";
import { showSyncFacts } from "../skillsSync";
import { isPendingInstall, KIND_LABELS, syncErrorMessage } from "../syncApi";
import {
  fileTarget,
  HOOK_TO_DECIDE,
  hookState,
  isOldCheck,
  loadSyncFacts,
  pausedCheckouts,
  projectElement,
  projectQuestions,
  trackedCount,
  type SyncFacts,
} from "../syncFacts";
import { esc } from "../ui";
import { loadUiMode } from "../uiMode";
import { listWorkspaces } from "../workspaces/api";
import { chooseVersion, installProject } from "./syncChoice";
import {
  banner,
  bullets,
  card,
  copyMessage,
  failure,
  fold,
  hero,
  loading,
  mountPage,
  plainWords,
  PROTECTIONS_HREF,
  rows,
  subHeader,
  tidyHref,
  webOnly,
  type Action,
  type Badge,
  type Row,
} from "./syncParts";

const FOLDERS_HREF = "#/reglages/dossiers";
const LOCKS_HREF = "#/reglages/avance/projet/locks";

interface Lock {
  title: string;
  version: number;
}
interface View {
  facts: SyncFacts;
  project: SyncProject;
  /** Dossier principal, connu de la page Dossiers. */
  path: string | null;
  /** `null` : la bibliothèque n'a pas répondu. */
  locks: Lock[] | null;
  expert: boolean;
}

const command = (item: SyncProjectItem): string => `/${item.installed_as ?? item.stable_key}`;
const renamed = (project: SyncProject): SyncProjectItem[] =>
  (project.items ?? []).filter((item) => item.kind === "skill" && item.installed_as && item.installed_as !== item.stable_key);

function banners({ facts, project }: View): string {
  const out: string[] = [];
  if (facts.offline)
    out.push(banner("Hors ligne", "Ce projet garde ses règles et ses protections. Les nouveautés arriveront seules au retour de la connexion.", [], "info"));
  if (project.missing)
    out.push(
      banner(
        "Le dossier principal est introuvable",
        "Il a été déplacé, renommé, ou son disque est débranché. Rebranchez le disque ou indiquez le nouvel emplacement.",
        [{ label: "Choisir le dossier", href: FOLDERS_HREF, variant: "primary" }, { label: "Réessayer", act: "reload" }],
        "danger",
      ),
    );
  else if (project.error)
    out.push(banner("Ce projet n'a pas pu être vérifié", plainWords(project.error), [{ label: "Réessayer", act: "reload", variant: "primary" }], "danger"));

  for (const checkout of (project.checkouts ?? []).filter((item) => item.protected === false))
    out.push(
      banner(
        `« ${checkout.name} » n'a pas ses protections`,
        "N'y lancez pas d'IA avant la fin de l'installation, qui prend moins d'une minute.",
        [{ label: "Installer maintenant", act: "install", variant: "primary", name: `Installer maintenant : ${checkout.name}` }],
        "danger",
      ),
    );

  const paused = pausedCheckouts(project);
  if (paused.length)
    out.push(
      banner(
        "Les mises à jour de ce projet sont en pause",
        `Depuis votre retour en arrière, rien n'est installé automatiquement dans ${paused.map((name) => `« ${name} »`).join(", ")}.`,
        [{ label: "Reprendre les mises à jour", act: "install", arg: "resume", variant: "primary" }],
      ),
    );

  const hooks = (facts.hooks?.hooks ?? []).filter((hook) => hook.workspace_id === project.workspace_id);
  const states = hooks.map((hook) => hookState(hook, facts));
  const waiting = states.filter((state) => HOOK_TO_DECIDE.has(state)).length;
  const inactive = states.filter((state) => state === "inactive").length;
  const see: Action[] = [{ label: "Voir les protections", href: PROTECTIONS_HREF }];
  if (waiting)
    out.push(banner(`${plural(waiting, "protection attend", "protections attendent")} votre réponse`, "Une protection de ce projet ne s'exécute pas sans votre accord.", see));
  if (inactive)
    out.push(
      banner(
        `${plural(inactive, "protection du projet n'est pas active", "protections du projet ne sont pas actives")}`,
        "Une protection commune du même nom reste en service sur cet ordinateur : celle du projet ne s'exécute pas.",
        see,
      ),
    );

  const tracked = trackedCount(project);
  if (tracked)
    out.push(
      banner(
        "Des fichiers de Studi'OS sont à ranger dans ce projet",
        `${plural(tracked, "fichier de Studi'OS est partagé", "fichiers de Studi'OS sont partagés")} avec le code du projet. L'application n'y touche pas, et la mise à jour automatique s'arrête là.`,
        [{ label: "Voir l'aperçu du rangement", href: tidyHref(project.workspace_id), variant: "primary" }],
      ),
    );
  for (const item of renamed(project))
    out.push(
      banner(
        `Dans ce projet, tapez ${command(item)}`,
        `Ce projet a sa propre version de « ${item.stable_key} ». Elle porte un autre nom, et /${item.stable_key} ne répond pas ici. Dans vos autres projets, /${item.stable_key} marche comme avant.`,
        [],
        "info",
      ),
    );
  return out.join("");
}

const questions = (project: SyncProject): Row[] =>
  projectQuestions(project).map((file, index) => ({
    title: `« ${projectElement(file.path)} » ${file.state === "unreadable" ? "ne peut pas être lu" : "a été modifié dans ce dossier"}`,
    sub: (file.checkouts ?? []).map((name) => `« ${name} »`).join(", "),
    badges: [["À décider", "warning"]],
    actions: [{ label: "Choisir", act: "choose", arg: String(index), variant: "primary" }],
  }));

function replacements(project: SyncProject): Row[] {
  return (project.items ?? [])
    .filter((item) => item.replaces_common || renamed(project).includes(item))
    .map((item) =>
      item.kind === "skill" && item.installed_as && item.installed_as !== item.stable_key
        ? { title: `Commun : /${item.stable_key} → ici : ${command(item)}`, sub: "Savoir-faire", badges: [["Renommé", "info"]] }
        : { title: item.stable_key, sub: `${KIND_LABELS[item.kind]} : la version du projet remplace la version commune.`, badges: [["Remplacé", "info"]] },
    );
}

const folders = (project: SyncProject): Row[] =>
  (project.checkouts ?? []).map((checkout) => {
    const badges: Badge[] = [];
    if (checkout.protected === false) badges.push(["Sans protection", "danger"]);
    if (checkout.paused) badges.push(["En pause", "warning"]);
    if (!badges.length) badges.push(checkout.current === false ? ["En attente", "neutral"] : ["À jour", "success"]);
    return {
      title: checkout.main ? "Dossier principal" : `Copie de travail « ${checkout.name} »`,
      sub: checkout.main ? "À la racine du projet" : "Un second dossier du même projet",
      badges,
    };
  });

function locksHtml(locks: Lock[] | null): string {
  const settle: Action = { label: "Régler dans Avancé", href: LOCKS_HREF };
  const intro = "Une version fixée ne suit plus les nouveautés. Un responsable du projet la choisit dans Réglages › Avancé.";
  if (locks === null) return card("Versions fixées", rows([{ title: "La liste n'a pas pu être lue", sub: "La bibliothèque du studio ne répond pas.", actions: [settle] }]), { intro });
  return locks.length === 0
    ? ""
    : card("Versions fixées", rows(locks.map((lock) => ({ title: lock.title, sub: `Version ${lock.version}`, badges: [["Version fixée", "neutral"]], actions: [settle] }))), { intro });
}

export function projectHtml(view: View, now = Date.now()): string {
  const { facts, project, path, expert } = view;
  const alerts = banners(view);
  const asked = questions(project);
  const checkouts = project.checkouts ?? [];
  const items = project.items ?? [];
  const waiting = (project.files ?? []).some((file) => isPendingInstall(file.state) || file.state === "retry");
  const checked = facts.overview!.checked_at;
  const calm = !alerts && !asked.length;
  return (
    (calm && !waiting
      ? isOldCheck(checked, now)
        ? hero({
            badge: ["À vérifier", "warning"],
            title: "La dernière vérification est ancienne",
            body: `Faite ${formatRelative(checked, now)} : ce projet a pu changer depuis.`,
            actions: [{ label: "Vérifier maintenant", act: "check", variant: "primary" }],
          })
        : hero({
            badge: ["À jour", "success"],
            title: "Ce projet est à jour",
            body: `${plural(checkouts.length, "dossier vérifié", "dossiers vérifiés")} ${formatRelative(checked, now) ?? ""}. Vous n'avez rien à faire.`,
          })
      : "") +
    (waiting && !pausedCheckouts(project).length
      ? banner("Des fichiers attendent leur installation", "Ils arrivent seuls à la prochaine vérification.", [{ label: "Installer maintenant", act: "install" }], "info")
      : "") +
    alerts +
    (asked.length ? card("À décider", rows(asked)) : "") +
    (checkouts.length
      ? card(
          "Dossiers sur cet ordinateur",
          rows(folders(project)) +
            `<p class="sync-muted">Ouvrez toujours votre IA à la racine du projet : dans un sous-dossier, elle ne voit pas les règles et les protections du projet.</p>` +
            (path ? `<div class="sync-actions">${actionCopy(path)}</div>` : ""),
        )
      : "") +
    (replacements(project).length ? card("Remplacements dans ce projet", rows(replacements(project))) : "") +
    locksHtml(view.locks) +
    ((project.notices ?? []).length ? card("À savoir", bullets(project.notices!)) : "") +
    (items.length
      ? fold(
          `Installé dans ce projet · ${plural(items.length, "élément")}`,
          rows(
            items.map((item, index) => ({
              title: item.stable_key,
              sub: `${KIND_LABELS[item.kind]} du projet${item.kind === "skill" ? ` · commande ${command(item)}` : ""}`,
              actions: [{ label: "Voir le contenu", act: "content", arg: String(index) }],
            })),
          ),
          { id: "items" },
        )
      : "") +
    (expert ? technical(project, path) : "")
  );
}

const actionCopy = (path: string): string =>
  `<button type="button" class="ds-btn ds-btn--sm" data-act="copy" data-arg="${esc(path)}">Copier le chemin à ouvrir</button>`;

const technical = (project: SyncProject, path: string | null): string =>
  fold(
    "Détails techniques",
    (path ? rows([{ title: "Dossier principal", mono: path }]) : "") +
      `<p class="sync-muted">Fichiers réels dans .agents/, liés ou copiés dans .claude/. Protections dans .claude/settings.local.json. Seuls les fichiers non suivis par Git sont écrits.</p>` +
      ((project.files ?? []).length
        ? rows(project.files!.map((file) => ({ title: file.state, mono: file.path, sub: (file.checkouts ?? []).join(", ") })))
        : "") +
      ((project.ignored ?? []).length ? `<h3>Exclus de Git par info/exclude</h3>${rows(project.ignored!.map((item) => ({ title: "Exclu", mono: item })))}` : ""),
    { id: "technical" },
  );

const untracked = (known: boolean): string =>
  hero({
    title: known ? "Ce projet n'est pas suivi sur cet ordinateur" : "Aucun projet suivi sur cet ordinateur",
    body: "Ajoutez le dossier d'un projet pour y installer ses règles et ses protections.",
    actions: [{ label: "Ajouter un dossier", href: FOLDERS_HREF, variant: "primary" }],
  });

const projectResources = async (client: StudioClient, projectId: string) =>
  (await listAllLibraryResources(client)).filter((item) => item.scope === "project" && item.project_id === projectId);

async function readLocks(client: StudioClient, projectId: string): Promise<Lock[] | null> {
  try {
    const locks = await listLibraryLocks(client, projectId);
    if (locks.length === 0) return [];
    const names = new Map((await listAllLibraryResources(client)).map((item) => [item.id, item.stable_key]));
    return locks.map((lock) => ({ title: names.get(lock.resource_id) ?? "Élément non visible avec votre compte", version: lock.locked_version }));
  } catch {
    return null;
  }
}

export async function renderSyncProject(root: HTMLElement, workspaceId: string, platform: Platform = getPlatform()): Promise<void> {
  const client = createApiClient(resolveApiUrl(apiBaseUrl()));
  let view: View | null = null;

  const page = mountPage(root, {
    reload: () => reload(),
    check: async () => {
      const checked = await checkSkills(platform);
      await reload();
      if (checked.ok) dsNotify("Vérification terminée.", "success");
      else dsNotify(syncErrorMessage(checked.error), "danger");
    },
    copy: copyMessage,
    install: async (arg) => {
      if (!view) return;
      const result = await installProject(platform, view.project);
      if (result === null) return;
      await reload();
      if (result.ok) dsNotify(arg === "resume" ? "Les mises à jour ont repris." : "Installation terminée.", "success");
      else dsNotify(syncErrorMessage(result.error), "danger");
    },
    choose: async (arg) => {
      const project = view?.project;
      const file = project && projectQuestions(project)[Number(arg)];
      if (file && (await chooseVersion(platform, fileTarget(project, file), { title: projectElement(file.path), project: project.name }))) await reload();
    },
    content: async (arg) => {
      const item = view?.project.items?.[Number(arg)];
      if (!view || !item) return;
      const kind = item.kind === "agent" ? "agent_definition" : item.kind;
      const found = (await projectResources(client, view.project.project_id).catch(() => [])).find(
        (entry) => entry.kind === kind && entry.stable_key === item.stable_key,
      );
      if (found && page.alive()) location.hash = libraryKindHref(kind, found.id);
      else if (!found) dsNotify("Le contenu n'a pas pu être ouvert. Vérifiez votre connexion, puis réessayez.", "warning");
    },
  });

  const paint = (name: string, body: string): void => {
    if (page.alive()) page.paint(subHeader(name, "Ce que Studi'OS installe dans le dossier de ce projet.") + body);
  };

  async function reload(): Promise<void> {
    const facts = await loadSyncFacts(platform);
    showSyncFacts(facts);
    const project = facts.overview?.projects?.find((item) => item.workspace_id === workspaceId);
    if (!project) {
      view = null;
      paint(
        "Projet",
        facts.overview === null ? failure("Ce projet n'a pas pu être vérifié", facts.overviewError) : untracked((facts.overview.projects ?? []).length > 0),
      );
      return;
    }
    const [spaces, locks] = await Promise.all([listWorkspaces(platform), readLocks(client, project.project_id)]);
    const path = spaces.ok ? spaces.value.find((item) => item.workspace_id === workspaceId)?.config?.roots.workspace_root : undefined;
    view = { facts, project, path: path ?? null, locks, expert: loadUiMode() === "expert" };
    paint(project.name, projectHtml(view));
  }

  if (platform.mode !== "desktop") {
    paint("Projet", webOnly());
    return;
  }
  paint("Projet", loading("Vérification des dossiers…"));
  void reload();
}
