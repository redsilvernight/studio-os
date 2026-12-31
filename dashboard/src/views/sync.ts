/** Réglages › Synchronisation (S1) : l'état de cet ordinateur, ce qui attend une réponse, ce qui est installé. */
import { apiBaseUrl, createApiClient } from "../api";
import { resolveApiUrl } from "../config";
import { dsNotify } from "../ds/ds";
import { getDesktopShell } from "../desktopShell";
import { formatDateTime, formatRelative, plural } from "../format";
import { HARNESS_DISPLAY_NAMES } from "../harnessApi";
import { getPlatform, type Platform } from "../platform";
import type { SyncBackup, SyncItem, SyncOverview, SyncProject } from "../platform/generated/local-contracts.generated";
import { previewSetup } from "../setupApi";
import { applySkills, checkSkills, configureSkillsSync } from "../skillsApi";
import { skillContentHref } from "../skillsContent";
import { showSyncFacts } from "../skillsSync";
import { getActiveStudio } from "../studioStore";
import {
  isPendingInstall,
  isStale,
  KIND_LABELS,
  needsChoice,
  setAutoLink,
  syncCompare,
  syncErrorMessage,
  syncRestore,
  syncRevert,
} from "../syncApi";
import {
  awaitingInstall,
  decisions,
  fileTarget,
  hookState,
  HOOK_TO_DECIDE,
  itemTarget,
  lastCheck,
  loadSyncFacts,
  pausedCheckouts,
  projectElement,
  projectQuestions,
  toRetry,
  toSettle,
  trackedCount,
  verdictOf,
  type Decision,
  type SyncFacts,
  type Unsettled,
  type Verdict,
} from "../syncFacts";
import { esc } from "../ui";
import { loadUiMode } from "../uiMode";
import { installUpdateOnce, updateErrorMessage } from "../updateInstaller";
import { settingsPageHeader } from "./settings";
import { chooseVersion, installProject } from "./syncChoice";
import { syncConfirm, syncDialog } from "./syncDialogs";
import {
  action,
  banner,
  bullets,
  card,
  failure,
  fold,
  hero,
  loading,
  mountPage,
  PENDING_HREF,
  plainWords,
  projectHref,
  PROTECTIONS_HREF,
  rows,
  tidyHref,
  webOnly,
  type Action,
  type Badge,
  type Row,
} from "./syncParts";

const HEADER = (): string =>
  settingsPageHeader(
    "Synchronisation",
    "Les règles, les savoir-faire et les protections que Studi'OS installe pour vos outils IA.",
    "sync",
  );
const CHECK: Action = { label: "Vérifier maintenant", act: "check" };
const TOOL_NAMES: Record<string, string> = { claude: "Claude Code", assistant: "Claude Code", codex: "Codex", agents: "Codex" };
const elements = (count: number): string => plural(count, "élément");
const things = (count: number): string => plural(count, "nouveauté");

const itemTitle = (item: { title?: string; stable_key: string }): string => item.title || item.stable_key;
const tools = (item: SyncItem): string => [...new Set((item.tools ?? []).map((tool) => TOOL_NAMES[tool] ?? tool))].join(" et ");

/* -- État général -------------------------------------------------------------- */

function heroHtml(verdict: Verdict, facts: SyncFacts, now: number): string {
  const waiting = facts.pending?.waiting ?? 0;
  const news = awaitingInstall(facts);
  const checked = formatRelative(lastCheck(facts), now);
  const unsettled = toSettle(facts);
  switch (verdict) {
    case "update":
      return hero({
        badge: ["À mettre à jour", "warning"],
        title: "Mettez l'application à jour",
        body: "Cette version ne sait pas lire les nouveautés du studio. Ce qui est installé fonctionne toujours ; la synchronisation reprendra seule après la mise à jour.",
        actions: [{ label: "Mettre à jour et redémarrer", act: "update", variant: "primary" }],
      });
    case "paused":
      return hero({
        badge: ["À régler", "warning"],
        title: "La synchronisation est en pause",
        body: "Ce qui est installé fonctionne toujours, protections comprises. Elle reprendra seule une fois ces points réglés.",
      });
    case "offline":
      return hero({
        badge: ["Hors ligne", "warning"],
        title: "Vous êtes hors ligne",
        body: `Vous pouvez continuer à travailler : tout ce qui est installé fonctionne. Au retour de la connexion, les nouveautés arriveront${waiting ? ` et ${waiting === 1 ? "votre envoi partira" : `vos ${waiting} envois partiront`}` : ""} sans rien faire.`,
        actions: [{ label: "Voir les envois", href: PENDING_HREF }],
      });
    case "failed":
      return facts.overview === null
        ? failure("La synchronisation s'est arrêtée", facts.overviewError)
        : hero({
            badge: ["Erreur", "danger"],
            title: "La synchronisation s'est arrêtée",
            body: "La dernière vérification n'a pas pu se terminer. Ce qui est déjà installé continue de fonctionner. L'application réessaiera seule.",
            actions: [
              { label: "Réessayer", act: "install", variant: "primary" },
              { label: "Voir le diagnostic", href: "#/reglages/application" },
            ],
          });
    case "decide": {
      const count = decisions(facts).length;
      return hero({
        badge: [`${plural(count, "chose")} à décider`, "danger"],
        title: "Votre avis est nécessaire",
        body: `${unsettled.length || news || toRetry(facts) ? "" : "Le reste est à jour. "}Rien ne change tant que vous n'avez pas choisi.`,
        actions: [CHECK],
      });
    }
    case "settle": {
      const again: Action = { ...CHECK, label: "Vérifier de nouveau" };
      const [only] = unsettled;
      const place = only && unsettledAction(only);
      return only && unsettled.length === 1
        ? hero({
            badge: ["À régler", "warning"],
            title: only.title,
            body: only.text,
            actions: place ? [{ ...place, variant: "primary" }, again] : [{ ...again, variant: "primary" }],
          })
        : hero({
            badge: [`${unsettled.length} points à régler`, "warning"],
            title: "La synchronisation n'est pas complète",
            body: "Ce qui est installé fonctionne toujours. Les points ci-dessous ne se régleront pas seuls.",
            actions: [again],
          });
    }
    case "retry": {
      const count = toRetry(facts);
      return hero({
        badge: ["À réessayer", "warning"],
        title: count > 1 ? `${count} fichiers sont ouverts dans un autre programme` : "1 fichier est ouvert dans un autre programme",
        body: "L'application réessaiera seule. Pour aller plus vite, fermez le fichier puis réessayez.",
        actions: [{ label: "Réessayer maintenant", act: "install", variant: "primary" }],
      });
    }
    case "stopped":
      return hero({
        badge: ["Arrêtée", "warning"],
        title: "La synchronisation automatique est arrêtée",
        body: `${news ? `${things(news)} ${news > 1 ? "attendent" : "attend"}. ` : ""}Ce qui est installé continue de fonctionner.`,
        actions: [
          { label: "Réactiver", act: "start", variant: "primary" },
          ...(news ? [{ label: `Installer une fois ${news > 1 ? `les ${news} nouveautés` : "la nouveauté"}`, act: "install" }] : []),
          CHECK,
        ],
      });
    case "running":
      return hero({
        badge: ["En cours", "info"],
        title: "Installation des nouveautés…",
        body: news ? `${things(news)} à installer. Vous n'avez rien à faire.` : "Vous n'avez rien à faire.",
        actions: [CHECK],
      });
    case "stale":
      return hero({
        badge: ["À vérifier", "warning"],
        title: "La dernière vérification est ancienne",
        body: `Faite ${checked} : des nouveautés ont pu arriver depuis.`,
        actions: [{ ...CHECK, variant: "primary" }],
      });
    case "ok":
      return hero({
        badge: ["À jour", "success"],
        title: "Tout est à jour",
        body: `${checked ? `Vérifié ${checked}. ` : ""}Vous n'avez rien à faire.`,
        actions: [CHECK],
      });
  }
}

function unsettledAction({ place }: Unsettled): Action | null {
  if (place === undefined) return null;
  if (place === "protections") return { label: "Voir les protections", href: PROTECTIONS_HREF };
  if (place === "pending") return { label: "Voir les envois", href: PENDING_HREF };
  return { label: "Ouvrir le projet", href: projectHref(place.workspace_id) };
}

/** Un seul point est déjà dit en tête de page : la liste ne sert qu'à partir de deux, ou sous un autre verdict. */
function unsettledHtml(list: Unsettled[], verdict: Verdict): string {
  if (list.length === 0 || (verdict === "settle" && list.length === 1)) return "";
  return card(
    "À régler",
    rows(
      list.map((entry) => {
        const place = unsettledAction(entry);
        return { title: entry.title, sub: entry.text, ...(place ? { actions: [place] } : {}) };
      }),
    ),
    { testid: "sync-settle" },
  );
}

function pauseHtml(facts: SyncFacts): string {
  const list: Row[] = [];
  if (facts.assistantStopped)
    list.push({
      title: "L'assistant de Studi'OS est arrêté",
      sub: "C'est lui qui installe les fichiers sur cet ordinateur. Il redémarre avec l'application.",
      badges: [["Arrêté", "danger"]],
      actions: [{ label: "Redémarrer l'application", act: "restart", variant: "primary" }],
    });
  if (facts.sessionExpired)
    list.push({
      title: "Votre session a expiré",
      sub: "Cet ordinateur n'a plus accès au studio. Reconnectez-vous avec votre compte.",
      badges: [["Expirée", "danger"]],
      actions: [{ label: "Se reconnecter", act: "reconnect", variant: "primary" }],
    });
  return card("À régler", rows(list), { testid: "sync-settle" });
}

/* -- À décider ----------------------------------------------------------------- */

function decisionRow(decision: Decision, index: number): Row {
  switch (decision.type) {
    case "item":
      return {
        title:
          decision.item.state === "unknown"
            ? `Un fichier à vous occupe la place de « ${itemTitle(decision.item)} »`
            : `« ${itemTitle(decision.item)} » existe en deux versions`,
        sub:
          decision.item.state === "unknown"
            ? "Il ne vient pas de Studi'OS. Rien n'est remplacé sans votre accord."
            : decision.item.state === "unreadable"
              ? "Vous l'avez modifié ici, et l'application ne peut pas lire votre version."
              : "Votre version, sur cet ordinateur, diffère de celle qui est proposée.",
        actions: [{ label: "Choisir", act: "choose", arg: String(index) }],
      };
    case "retired":
      return {
        title: `« ${decision.retired.stable_key} » a été retiré par le studio`,
        sub: "Vous l'aviez modifié : votre fichier est resté en place.",
        actions: [{ label: "Choisir", act: "choose", arg: String(index) }],
      };
    case "file":
      return {
        title: `« ${projectElement(decision.file.path)} » existe en deux versions`,
        sub: `Dans le dossier du projet « ${decision.project.name} ».`,
        actions: [{ label: "Choisir", act: "choose", arg: String(index) }],
      };
    case "hook": {
      const title = decision.hook.title || decision.hook.stable_key;
      return {
        title: decision.state === "update" ? `Nouvelle version de la protection « ${title} »` : `Nouvelle protection : « ${title} »`,
        sub: decision.state === "update" ? "Celle que vous avez approuvée reste active en attendant." : "Elle attend votre accord.",
        actions: [{ label: "Examiner", href: PROTECTIONS_HREF }],
      };
    }
    case "tidy":
      return {
        title: `Ranger les fichiers de Studi'OS dans « ${decision.project.name} »`,
        sub: "Une seule fois, avec aperçu et retour possible.",
        actions: [{ label: "Voir l'aperçu", href: tidyHref(decision.project.workspace_id) }],
      };
  }
}

function decisionsHtml(list: Decision[]): string {
  if (list.length === 0) return "";
  const alerts = list.flatMap((entry) => {
    if (entry.type !== "hook" || (entry.state !== "changed" && entry.state !== "missing")) return [];
    const title = entry.hook.title || entry.hook.stable_key;
    const examine: Action = { label: "Examiner", href: PROTECTIONS_HREF, variant: "primary", name: `Examiner : ${title}` };
    return entry.state === "changed"
      ? banner("Une protection a été changée sans votre accord", `« ${title} » s'exécute avec un script que vous n'avez pas approuvé.`, [examine], "danger")
      : banner("Une protection approuvée a disparu", `« ${title} » ne s'exécute plus : son script n'est plus sur cet ordinateur.`, [examine], "danger");
  });
  const others = list.flatMap((entry, index) =>
    entry.type === "hook" && (entry.state === "changed" || entry.state === "missing") ? [] : [decisionRow(entry, index)],
  );
  return card("À décider", alerts.join("") + (others.length ? rows(others) : ""), { testid: "sync-decisions" });
}

/* -- Ce qui est installé -------------------------------------------------------- */

const STATE_BADGES: Partial<Record<SyncItem["state"], Badge>> = {
  missing: ["Non installé", "warning"],
  outdated: ["Nouvelle version", "warning"],
  modified: ["À décider", "danger"],
  unknown: ["À décider", "danger"],
  unreadable: ["À décider", "danger"],
  kept: ["Votre version gardée", "neutral"],
  retry: ["À réessayer", "warning"],
  redirected: ["À régler", "warning"],
};

const REPLACED = { studio: "du studio", platform: "de Studi'OS" } as const;

function itemRow(item: SyncItem, failed: boolean): Row {
  const parts = [KIND_LABELS[item.kind] ?? "Fichier", tools(item)].filter(Boolean);
  // Une seule ligne par élément : la version qui sert, et celle qu'elle remplace.
  if (item.replaces) parts.push(`remplace la version ${REPLACED[item.replaces]}`);
  else if (item.origin === "user") parts.push("créé par vous");
  const state = failed && item.state === "outdated" ? (["Non mis à jour", "danger"] as const) : STATE_BADGES[item.state];
  const arg = `${item.kind}:${item.stable_key}`;
  return {
    title: itemTitle(item),
    sub: parts.join(" · "),
    badges: [...(state ? [state] : []), ...(item.mode === "copy" ? [["Copie", "neutral"] as const] : [])],
    actions: [
      { label: "Voir le contenu", act: "content", arg },
      ...(item.origin === "user" && item.replaces ? [{ label: `Revenir à la version ${REPLACED[item.replaces]}`, act: "revert", arg }] : []),
    ],
    ...(loadUiMode() === "expert" ? { mono: `${item.stable_key} · version ${item.version}` } : {}),
  };
}

function groupBadge(items: readonly SyncItem[]): Badge {
  const count = (test: (state: SyncItem["state"]) => boolean): number => items.filter((item) => test(item.state)).length;
  const decide = count(needsChoice);
  if (decide) return [`${decide} à décider`, "danger"];
  const settle = count((state) => state === "redirected");
  if (settle) return [`${settle} à régler`, "warning"];
  const retry = count((state) => state === "retry");
  if (retry) return [`${retry} à réessayer`, "warning"];
  const waiting = count(isPendingInstall);
  if (waiting) return [`${waiting} en attente`, "warning"];
  return ["À jour", "success"];
}

function projectBadge(project: SyncProject): Badge {
  if (project.missing) return ["Dossier introuvable", "danger"];
  if (project.error) return ["À vérifier", "warning"];
  if ((project.checkouts ?? []).some((checkout) => checkout.protected === false)) return ["Sans protection", "danger"];
  const decide = projectQuestions(project).length;
  if (decide) return [`${decide} à décider`, "danger"];
  if (trackedCount(project)) return ["À ranger", "warning"];
  if (pausedCheckouts(project).length) return ["En pause", "warning"];
  if ((project.files ?? []).some((file) => isPendingInstall(file.state) || file.state === "retry")) return ["En attente", "warning"];
  return ["À jour", "success"];
}

function projectRow(project: SyncProject): Row {
  const copies = (project.checkouts ?? []).filter((checkout) => !checkout.main).length;
  return {
    title: project.name,
    sub: `${elements((project.items ?? []).length)} · dossier principal${copies ? ` et ${plural(copies, "copie")} de travail` : ""}`,
    badges: [projectBadge(project)],
    actions: [{ label: "Ouvrir", href: projectHref(project.workspace_id) }],
  };
}

function installedHtml(overview: SyncOverview, facts: SyncFacts): string {
  const failed = facts.status?.state === "not_synced";
  const items = overview.items ?? [];
  const studio = getActiveStudio()?.name;
  const groups: [SyncItem["origin"], string, string][] = [
    ["platform", "Fourni par Studi'OS", "Sur cet ordinateur, pour tous vos projets. Mis à jour avec Studi'OS."],
    ["studio", studio ? `Studio ${studio}` : "Studio", "Sur cet ordinateur, pour tous vos projets. Choisis par votre studio."],
    ["user", "Personnel", "Sur cet ordinateur, pour tous vos projets. Versions utilisées par vous seul. Un administrateur du studio peut les consulter. Elles passent avant toutes les autres."],
  ];
  const body = groups.map(([origin, label, intro]) => {
    const own = items.filter((item) => item.origin === origin);
    if (own.length === 0) return "";
    return fold(`${label} · ${elements(own.length)}`, rows(own.map((item) => itemRow(item, failed))), { id: origin, intro, badge: groupBadge(own) });
  });
  const projects = overview.projects ?? [];
  if (projects.length)
    body.push(
      fold(`Projets · ${projects.length}`, rows(projects.map(projectRow)), {
        id: "projects",
        intro: "Dans le dossier de chaque projet, et seulement là.",
        badge: projects.every((project) => projectBadge(project)[1] === "success") ? ["À jour", "success"] : ["À voir", "warning"],
      }),
    );
  if ((overview.invalid ?? []).length)
    body.push(
      banner(
        "Des éléments de la bibliothèque sont illisibles",
        `Ils n'ont pas été installés : ${(overview.invalid ?? []).join(", ")}. Un administrateur du studio doit les corriger dans Connaissances.`,
      ),
    );
  if (items.some((item) => item.mode === "copy"))
    body.push(
      `<details class="ds-card sync-fold" data-fold="copy"><summary><span>Pourquoi « copie » ?</span></summary><p class="sync-muted">D'habitude, un seul fichier sert à tous vos outils IA. Ici, le disque ne le permet pas : l'application garde deux copies identiques et les met à jour ensemble. Vous n'avez rien à faire.</p></details>`,
    );
  return `<h2 class="sync-title">Ce qui est installé</h2>${body.join("") || `<p class="sync-muted">Rien n'est encore installé sur cet ordinateur.</p>`}`;
}

/* -- Pages voisines, outils, changements, réglages ------------------------------- */

function linksHtml(facts: SyncFacts): string {
  const hooks = (facts.hooks?.hooks ?? []).map((hook) => hookState(hook, facts));
  const decide = hooks.filter((state) => HOOK_TO_DECIDE.has(state)).length;
  const active = hooks.filter((state) => state === "active" || state === "update").length;
  const { waiting = 0, failed = 0 } = facts.pending ?? {};
  const protections: Badge = facts.hooks === null || (facts.hooks.errors ?? []).length
    ? ["À vérifier", "warning"]
    : decide
      ? [`${decide} à vérifier`, "danger"]
      : [`${active} active${active > 1 ? "s" : ""}`, active ? "success" : "neutral"];
  const sendings: Badge = facts.pending === null
    ? ["À vérifier", "warning"]
    : failed
      ? [`${failed} à régler`, "danger"]
      : waiting
        ? [`${waiting} en attente`, "warning"]
        : ["Rien en attente", "success"];
  return `<section class="ds-card sync-card" aria-label="Protections et envois">${rows([
    { title: "Protections", sub: "Petits scripts qui surveillent le travail des IA", badges: [protections], actions: [{ label: "Ouvrir", href: PROTECTIONS_HREF }] },
    { title: "Envois", sub: "Ce que cet ordinateur doit encore transmettre au studio", badges: [sendings], actions: [{ label: "Ouvrir", href: PENDING_HREF }] },
  ])}</section>`;
}

const TOOL_TEXTS: Record<string, string> = {
  "claude-code": "Reçoit tout : règles, savoir-faire, agents et protections.",
  codex: "Reçoit les règles, les savoir-faire et les agents.",
  opencode: "Studi'OS ne met plus rien à jour pour cet outil. Ses fichiers restent en place. Rien à faire.",
};

export function toolsHtml(detected: readonly string[]): string {
  if (detected.length === 0) return "";
  return fold(
    `Outils IA sur cet ordinateur · ${detected.length}`,
    rows(
      detected.map((tool) => ({
        title: HARNESS_DISPLAY_NAMES[tool] ?? tool,
        sub: TOOL_TEXTS[tool] ?? "",
        badges: [tool === "opencode" ? (["Non pris en charge", "neutral"] as const) : (["Connecté", "success"] as const)],
      })),
    ) + `<div class="sync-actions">${action({ label: "Gérer les outils", href: "#/reglages/connexions-ia" }, true)}</div>`,
    { id: "tools" },
  );
}

function changesHtml(overview: SyncOverview, now: number): string {
  const changes = overview.changes ?? [];
  if (changes.length === 0) return "";
  const known = new Map((overview.items ?? []).map((item) => [`${item.kind}:${item.stable_key}`, item]));
  return fold(
    "Derniers changements",
    rows(
      changes.map((change) => {
        const item = known.get(`${change.kind}:${change.stable_key}`);
        const name = item ? itemTitle(item) : change.stable_key;
        const when = formatRelative(change.at, now) ?? formatDateTime(change.at);
        if (change.change === "removed")
          return {
            title: change.kind === "hook" ? `Protection « ${name} » retirée` : `« ${name} » retiré`,
            sub: `${when} · le studio ne ${change.kind === "hook" ? "la" : "le"} propose plus. L'application l'a enlevé${change.kind === "hook" ? "e" : ""} de cet ordinateur ; une copie de sécurité est gardée. Rien à faire.`,
            badges: [[change.kind === "hook" ? "Retirée" : "Retiré", "neutral"]] as Badge[],
          };
        return {
          title: `« ${name} » ${change.change === "added" ? "installé" : "mis à jour"}`,
          sub: `${when}${item ? ` · version ${item.version}` : ""}`,
        };
      }),
    ),
    { id: "changes", open: changes[0]?.change === "removed" },
  );
}

function settingsHtml(overview: SyncOverview): string {
  const backups = (overview.backups ?? []).length;
  return fold(
    "Réglages et sauvegardes",
    rows([
      overview.auto_sync
        ? { title: "Synchronisation automatique", sub: "Installe les nouveautés dès qu'elles sont publiées.", badges: [["Active", "success"]], actions: [{ label: "Arrêter", act: "stop" }] }
        : { title: "Synchronisation automatique", sub: "Arrêtée : rien ne s'installe seul.", badges: [["Arrêtée", "warning"]], actions: [{ label: "Réactiver", act: "start" }] },
      overview.auto_link
        ? { title: "Suivre les nouveaux dossiers", sub: "Un dossier de projet ouvert par une IA est ajouté tout seul.", badges: [["Autorisé", "success"]], actions: [{ label: "Retirer l'accord", act: "unlink" }] }
        : { title: "Suivre les nouveaux dossiers", sub: "Vous ajoutez vous-même les dossiers, dans Réglages › Dossiers.", badges: [["Non autorisé", "neutral"]], actions: [{ label: "Autoriser", act: "link" }] },
      {
        title: "Copies de sécurité",
        sub: `Faites avant chaque remplacement. ${backups ? `${backups} disponible${backups > 1 ? "s" : ""}.` : "Aucune pour l'instant."}`,
        ...(backups ? { actions: [{ label: "Restaurer…", act: "restore" }] } : {}),
      },
    ]),
    { id: "settings" },
  );
}

/* -- Page ----------------------------------------------------------------------- */

export function syncHtml(facts: SyncFacts, detected: readonly string[] | null, now: number): string {
  const verdict = verdictOf(facts, now);
  const overview = facts.overview;
  const readable = overview !== null && verdict !== "update" && verdict !== "paused" && verdict !== "offline";
  const empty = overview !== null && detected?.length === 0 && (overview.items ?? []).length === 0 && verdict === "ok";
  if (empty)
    return hero({
      title: "Rien à synchroniser pour l'instant",
      body: "Aucun outil IA n'est connecté sur cet ordinateur. Dès qu'un outil l'est, les règles et savoir-faire du studio s'y installent seuls.",
      actions: [{ label: "Connecter un outil IA", href: "#/reglages/connexions-ia", variant: "primary" }],
    });
  return [
    heroHtml(verdict, facts, now),
    verdict === "paused" ? pauseHtml(facts) : "",
    readable ? decisionsHtml(decisions(facts)) : "",
    readable ? unsettledHtml(toSettle(facts), verdict) : "",
    overview?.notices?.length ? card("À savoir", bullets(overview.notices)) : "",
    overview ? changesHtml(overview, now) : "",
    overview ? settingsHtml(overview) : "",
    overview ? installedHtml(overview, facts) : "",
    linksHtml(facts),
    toolsHtml(detected ?? []),
  ].join("");
}

async function restore(platform: Platform, backups: readonly SyncBackup[]): Promise<boolean> {
  const answer = await syncDialog<string | null>({
    title: "Restaurer une copie de sécurité",
    body:
      `<fieldset class="sync-options"><legend>Copie à restaurer</legend>${backups
        .map((backup) => {
          const files = backup.files ?? [];
          const names = [...new Set(files.map(projectElement))];
          return `<label class="sync-option"><input type="radio" name="sync-backup" value="${esc(backup.backup_id)}"><span><strong>${esc(formatDateTime(backup.created_at))}</strong><span>${esc(`${backup.project ? `Projet « ${backup.project} »` : "Cet ordinateur"} · ${plural(files.length, "fichier")}${names.length ? ` : ${names.slice(0, 4).join(", ")}${names.length > 4 ? "…" : ""}` : ""}`)}</span></span></label>`;
        })
        .join("")}</fieldset>` +
      `<p class="sync-muted">Si un de ces fichiers a été modifié depuis, rien n'est écrasé : la restauration s'arrête et vous le dit. Ensuite, la mise à jour automatique est mise en pause pour garder la version restaurée.</p>`,
    actions: [
      { id: "no", label: "Annuler" },
      { id: "yes", label: "Restaurer", variant: "primary" },
    ],
    bind: (root, button) => {
      button("yes").disabled = true;
      root.addEventListener("change", () => (button("yes").disabled = false));
    },
    read: (root) => root.querySelector<HTMLInputElement>("input:checked")?.value ?? null,
  });
  if (answer?.action !== "yes" || !answer.value) return false;
  const done = await syncRestore(platform, answer.value);
  if (done.ok) dsNotify(["Copie de sécurité restaurée.", ...(done.value.notices ?? []).map(plainWords)].join(" "), "success");
  else dsNotify(syncErrorMessage(done.error), "danger");
  return done.ok;
}

export async function renderSyncHome(root: HTMLElement, platform: Platform = getPlatform()): Promise<void> {
  let facts: SyncFacts | null = null;
  let detected: string[] | null = null;

  const paint = (): void => {
    if (facts && page.alive()) page.paint(HEADER() + syncHtml(facts, detected, Date.now()));
  };
  const reload = async (): Promise<void> => {
    facts = await loadSyncFacts(platform);
    showSyncFacts(facts);
    paint();
  };
  const report = (outcome: { ok: true } | { ok: false; error: Parameters<typeof syncErrorMessage>[0] }, done: string): boolean => {
    dsNotify(outcome.ok ? done : syncErrorMessage(outcome.error), outcome.ok ? "success" : "danger");
    return outcome.ok;
  };
  const findItem = (arg: string): SyncItem | undefined =>
    facts?.overview?.items?.find((item) => `${item.kind}:${item.stable_key}` === arg);
  const setAuto = async (active: boolean): Promise<void> => {
    if (report(await configureSkillsSync(platform, active), active ? "Synchronisation automatique réactivée." : "Synchronisation automatique arrêtée.")) await reload();
  };

  const page = mountPage(root, {
    reload,
    check: async () => {
      const checked = await checkSkills(platform);
      await reload();
      if (!checked.ok) return report(checked, "");
      const verdict = facts && verdictOf(facts);
      dsNotify(verdict === "ok" ? "Vérification terminée. Tout est à jour." : "Vérification terminée.", "success");
      return true;
    },
    install: async () => {
      const applied = await applySkills(platform);
      // Un projet refusé n'arrête pas les autres : le premier refus est dit à la fin.
      const targets = (facts?.overview?.projects ?? []).filter(
        (project) => !pausedCheckouts(project).length && (project.files ?? []).some((file) => isPendingInstall(file.state) || file.state === "retry"),
      );
      const answers: Awaited<ReturnType<typeof installProject | typeof applySkills>>[] = [applied];
      const skipped: string[] = [];
      for (const project of targets) {
        const answer = await installProject(platform, project); // une fenêtre à la fois
        if (answer === null) skipped.push(`« ${project.name} »`);
        else answers.push(answer);
      }
      await reload();
      const refused = answers.find((answer) => answer?.ok === false);
      if (refused) report(refused, "");
      else if (skipped.length) dsNotify(`Rien n'a été installé dans ${skipped.join(", ")} : vous avez annulé. Le reste est installé.`, "info");
      else dsNotify(facts && toRetry(facts) ? "Un fichier est encore ouvert : l'application réessaiera." : "Installation terminée.", "success");
    },
    start: () => setAuto(true),
    stop: async () => {
      const sure = await syncConfirm(
        "Arrêter la synchronisation automatique ?",
        "<p>Les nouveautés du studio ne s'installeront plus seules sur cet ordinateur. Ce qui est installé continue de fonctionner, protections comprises.</p>",
        "Arrêter",
        { cancel: "Garder active" },
      );
      if (sure) await setAuto(false);
    },
    link: async () => {
      const sure = await syncConfirm(
        "Suivre les nouveaux dossiers ?",
        "<p>Quand une IA ouvre le dossier d'un projet du studio, il est ajouté seul et reçoit les règles de ce projet. Vous pourrez retirer cet accord ici.</p>",
        "Autoriser",
      );
      if (sure && report(await setAutoLink(platform, true), "Les nouveaux dossiers seront suivis.")) await reload();
    },
    unlink: async () => {
      const sure = await syncConfirm(
        "Ne plus suivre les nouveaux dossiers ?",
        "<p>Les dossiers déjà suivis le restent. Pour en ajouter un, vous passerez par Réglages › Dossiers.</p>",
        "Retirer l'accord",
      );
      if (sure && report(await setAutoLink(platform, false), "Accord retiré.")) await reload();
    },
    restore: async () => {
      if (await restore(platform, facts?.overview?.backups ?? [])) await reload();
    },
    revert: async (arg) => {
      const item = findItem(arg);
      if (!item) return;
      const version = `la version ${REPLACED[item.replaces ?? "studio"]}`;
      const seen = await syncCompare(platform, itemTarget(item));
      if (!seen.ok) return void report(seen, "");
      const sure = await syncConfirm(
        `Revenir à ${version} ?`,
        `<p>« ${esc(itemTitle(item))} » suivra de nouveau ${esc(version)}, dans tous vos projets. Votre version personnelle est gardée dans les copies de sécurité.</p>`,
        `Revenir à ${version}`,
      );
      if (!sure) return;
      const done = await syncRevert(platform, item.kind, item.stable_key, seen.value.preview_hash);
      if (report(done, "La version commune est de retour.") || (!done.ok && isStale(done.error))) await reload();
    },
    content: async (arg) => {
      const item = findItem(arg);
      if (!item) return;
      const href = await skillContentHref(createApiClient(resolveApiUrl(apiBaseUrl())), item.kind, item.stable_key).catch(() => null);
      if (href && page.alive()) location.hash = href;
      else if (!href) dsNotify("Le contenu n'a pas pu être ouvert. Vérifiez votre connexion, puis réessayez.", "warning");
    },
    choose: async (arg) => {
      const decision = facts && decisions(facts)[Number(arg)];
      if (!decision) return;
      let changed = false;
      if (decision.type === "item")
        changed = await chooseVersion(platform, itemTarget(decision.item), { title: itemTitle(decision.item), origin: decision.item.origin });
      else if (decision.type === "retired")
        changed = await chooseVersion(platform, itemTarget(decision.retired), { title: decision.retired.stable_key, retired: true });
      else if (decision.type === "file")
        changed = await chooseVersion(platform, fileTarget(decision.project, decision.file), {
          title: projectElement(decision.file.path),
          project: decision.project.name,
        });
      if (changed) await reload();
    },
    restart: async () => {
      if (!(await platform.restartDesktop())) dsNotify("L'application n'a pas pu redémarrer seule : fermez-la, puis rouvrez-la.", "danger");
    },
    reconnect: async () => {
      const shell = getDesktopShell();
      if (shell?.hooks) shell.hooks.authExpired();
      else dsNotify("Déconnectez-vous, puis reconnectez-vous avec votre compte.", "warning");
    },
    update: async () => {
      const found = await platform.checkForUpdate();
      if (found.ok && found.status.state === "available") {
        const result = await installUpdateOnce(platform);
        if (!result.ok) dsNotify(updateErrorMessage(result.code), "danger");
      } else dsNotify("Aucune mise à jour n'est encore disponible. Réessayez plus tard.", "warning");
    },
  });

  if (platform.mode !== "desktop") {
    page.paint(HEADER() + webOnly());
    return;
  }
  page.paint(HEADER() + loading("Vérification en cours…"));
  void previewSetup(platform)
    .then((plan) => {
      if (!plan.ok) return;
      detected = (plan.value.harnesses ?? []).filter((tool) => tool.detected).map((tool) => tool.harness);
      paint();
    })
    .catch(() => undefined);
  await reload();
  // Au retour de la connexion ou de l'assistant, l'écran suit sans clic.
  const stop = getDesktopShell()?.monitor.subscribe(() => {
    if (!page.alive()) stop?.();
    else void reload();
  });
}
