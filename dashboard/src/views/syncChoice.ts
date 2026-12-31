/** « Quelle version garder ? » : la même fenêtre pour un élément du compte et un fichier de projet. */
import type { Platform } from "../platform";
import type { SyncComparison, SyncProject, SyncResolveRequest, SyncTarget } from "../platform/generated/local-contracts.generated";
import { dsNotify } from "../ds/ds";
import { activeStudioRole } from "../studioStore";
import { applyProject, isPaused, isStale, needsChoice, syncCompare, syncErrorMessage, syncResolve } from "../syncApi";
import { projectElement } from "../syncFacts";
import { esc } from "../ui";
import { canManageTeam } from "./settings";
import { syncConfirm, syncDialog, type SyncDialogAction } from "./syncDialogs";
import { diffHtml, plainWords, projectHref } from "./syncParts";

type Choice = SyncResolveRequest["choice"];
type Option = readonly [value: Choice, label: string, hint: string];

export interface ChoiceContext {
  title: string;
  /** Nom du projet quand le fichier est dans son dossier. */
  project?: string;
  origin?: "platform" | "studio" | "user";
  retired?: boolean;
}

const KEEP_HERE: Option = [
  "here",
  "Garder la mienne sur cet ordinateur",
  "Rien n'est publié et votre fichier reste tel quel. La question reviendra à la prochaine version.",
];

function owner(context: ChoiceContext): string {
  if (context.project) return "du projet";
  return { platform: "de Studi'OS", studio: "du studio", user: "enregistrée sur votre compte" }[context.origin ?? "studio"];
}

function intro(seen: SyncComparison, context: ChoiceContext): string {
  const name = `« ${context.title} »`;
  if (context.retired) return `Le studio a retiré ${name}, mais vous l'avez modifié ici : votre fichier est resté en place. Rien n'est supprimé sans vous.`;
  const author = context.project ? "le projet" : context.origin === "platform" ? "Studi'OS" : "le studio";
  if (seen.state === "unknown")
    return `Un fichier du même nom que ${name}, qui ne vient pas de Studi'OS, est déjà à cette place.`;
  const place = context.project ? `dans le dossier de « ${context.project} »` : "sur cet ordinateur";
  if (seen.state === "unreadable")
    return `${name} a été modifié ${place}, mais l'application ne peut pas lire votre version : la comparaison est impossible.`;
  return context.origin === "user"
    ? `${name} a été modifié ${place} : ce texte diffère de votre version enregistrée.`
    : `${name} a été modifié ${place}, et ${author} propose un autre texte.`;
}

function choiceOptions(seen: SyncComparison, context: ChoiceContext): Option[] {
  if (context.retired) return [["here", "Garder mon fichier", "Il reste sur cet ordinateur et ne vous sera plus signalé."]];
  const saved = "Votre version est gardée dans les copies de sécurité.";
  const shared: Option = ["shared", context.origin === "user" ? "Reprendre ma version enregistrée" : `Prendre celle ${owner(context)}`, saved];
  if (seen.state === "unknown")
    return [
      ["here", "Garder mon fichier", `Rien ne change. La version ${owner(context)} n'est pas installée.`],
      ["shared", `Installer celui ${owner(context)}`, "Votre fichier est d'abord gardé dans les copies de sécurité."],
    ];
  const mine: Option[] = seen.publishable
    ? [
        [
          "mine",
          "Garder la mienne, pour moi seul",
          `Utilisée par vous seul, dans tous vos projets${context.project ? ", à la place de la version de ce projet" : ""}. Un administrateur du studio peut la consulter.`,
        ],
      ]
    : [];
  return [shared, ...mine, KEEP_HERE];
}

function body(seen: SyncComparison, context: ChoiceContext, options: Option[], changed: boolean): string {
  const name = `sync-choice`;
  return (
    (changed
      ? `<div class="sync-banner sync-banner--warning" role="alert"><strong>Une autre version vient d'arriver</strong><p>Votre choix n'a pas été appliqué. Relisez, puis choisissez de nouveau.</p></div>`
      : "") +
    `<p>${esc(intro(seen, context))}</p>` +
    (seen.state === "unreadable"
      ? `<div class="sync-banner sync-banner--info"><strong>Pour comparer les deux</strong><p>Ouvrez le fichier dans votre éditeur, réenregistrez-le en texte simple, puis vérifiez de nouveau.</p></div>`
      : "") +
    (seen.copies_differ
      ? `<p class="sync-muted">Les copies de ce fichier ne sont pas identiques. Pour publier la vôtre, rendez-les d'abord identiques.</p>`
      : "") +
    (seen.diff
      ? `<details class="sync-compare"><summary>Comparer les deux textes</summary><p class="sync-muted">Les lignes « - » disparaissent, les lignes « + » arrivent si vous prenez la version proposée.</p>${diffHtml(seen.diff, "Différences entre les deux textes")}</details>`
      : "") +
    `<fieldset class="sync-options"><legend>Votre choix</legend>${options
      .map(
        ([value, label, hint]) =>
          `<label class="sync-option"><input type="radio" name="${name}" value="${value}"><span><strong>${esc(label)}</strong><span>${esc(hint)}</span></span></label>`,
      )
      .join("")}</fieldset>`
  );
}

/** Le droit de publier est contrôlé par le serveur ; le rôle évite seulement de le proposer à tort. */
const mayPublish = (seen: SyncComparison, context: ChoiceContext): boolean =>
  seen.publishable === true && seen.state === "modified" && !context.retired && canManageTeam(activeStudioRole());

/** Vrai quand un choix a été appliqué : l'appelant relit alors l'état. */
export async function chooseVersion(platform: Platform, target: SyncTarget, context: ChoiceContext): Promise<boolean> {
  let changed = false;
  for (;;) {
    const read = await syncCompare(platform, target);
    if (!read.ok) {
      dsNotify(syncErrorMessage(read.error), "danger");
      return false;
    }
    const seen = read.value;
    const options = choiceOptions(seen, context);
    const everyone = context.project ? "tout le projet" : "tout le studio";
    const actions: SyncDialogAction[] = [{ id: "later", label: "Décider plus tard" }];
    if (seen.state === "unreadable") actions.push({ id: "again", label: "Vérifier de nouveau" });
    if (mayPublish(seen, context)) actions.push({ id: "publish", label: `Publier pour ${everyone}…` });
    actions.push({ id: "apply", label: "Valider ce choix", variant: "primary" });
    const answer = await syncDialog<Choice | null>({
      title: seen.state === "unknown" ? "Un fichier à vous occupe déjà cette place" : "Quelle version garder ?",
      body: body(seen, context, options, changed),
      actions,
      bind: (root, button) => {
        button("apply").disabled = true;
        root.addEventListener("change", () => (button("apply").disabled = false));
      },
      read: (root) => (root.querySelector<HTMLInputElement>("input[name=sync-choice]:checked")?.value ?? null) as Choice | null,
    });
    changed = false;
    if (answer === null || answer.action === "later") return false;
    if (answer.action === "again") continue;
    let choice = answer.value;
    if (answer.action === "publish") {
      const sure = await syncConfirm(
        `Publier pour ${everyone} ?`,
        `<p><strong>Remplace la version de tous les membres${context.project ? " du projet" : ""}.</strong></p><p>Votre version de « ${esc(context.title)} » s'installera seule sur leurs ordinateurs. L'ancienne reste dans l'historique.</p>`,
        `Publier pour ${everyone}`,
        { cancel: "Revenir au choix" },
      );
      if (!sure) continue;
      choice = context.project ? "project" : "studio";
    }
    if (choice === null) return false;
    const done = await syncResolve(platform, target, choice, seen.preview_hash);
    if (done.ok) {
      const left = done.value.left?.length ?? 0;
      dsNotify(
        [
          left ? "Votre choix est enregistré, mais une copie du fichier a changé entre-temps et reste à décider." : "Votre choix est appliqué.",
          ...(done.value.notices ?? []).map(plainWords),
        ].join(" "),
        left ? "warning" : "success",
      );
      return true;
    }
    if (isPaused(done.error) && target.workspace_id) {
      const open = await syncConfirm("Les mises à jour de ce projet sont en pause", `<p>${esc(syncErrorMessage(done.error))}</p>`, "Ouvrir le projet", { cancel: "Fermer" });
      if (open) location.hash = projectHref(target.workspace_id);
      return false;
    }
    if (!isStale(done.error)) {
      dsNotify(syncErrorMessage(done.error), "danger");
      return false;
    }
    changed = true;
  }
}

/**
 * Installe ce qui attend dans un projet. Le daemon y remplace aussi les fichiers modifiés
 * (copie de sécurité faite) : la personne les voit et accepte avant. `null` = abandon.
 */
export async function installProject(platform: Platform, project: SyncProject): Promise<Awaited<ReturnType<typeof applyProject>> | null> {
  const edited = [...new Set((project.files ?? []).filter((file) => needsChoice(file.state)).map((file) => projectElement(file.path)))];
  const sure =
    edited.length === 0 ||
    (await syncConfirm(
      `Remplacer aussi vos changements dans « ${project.name} » ?`,
      `<p>L'installation remet la version du projet à la place de ces éléments, modifiés dans ce dossier :</p><ul>${edited.map((name) => `<li>${esc(name)}</li>`).join("")}</ul>` +
        `<p>Une copie de sécurité est faite. Pour garder votre version, annulez, puis choisissez une version pour chacun.</p>`,
      "Remplacer et installer",
    ));
  return sure ? applyProject(platform, project.workspace_id) : null;
}
