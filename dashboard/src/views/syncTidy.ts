/**
 * Réglages › Synchronisation › un projet › rangement (S5) : aperçu, application, vérification, retour
 * arrière. Le daemon appelle `library migrate` ; cette page montre sa liste et n'en refait aucune règle.
 */
import { dsNotify } from "../ds/ds";
import { plural } from "../format";
import { getPlatform, type Platform } from "../platform";
import type { SyncChangeResult, SyncMigrationPreview, SyncMigrationStep } from "../platform/generated/local-contracts.generated";
import { showSyncFacts } from "../skillsSync";
import { isStale, migrationApply, migrationPreview, migrationUndo, syncErrorMessage } from "../syncApi";
import { loadSyncFacts } from "../syncFacts";
import { esc } from "../ui";
import { syncConfirm } from "./syncDialogs";
import {
  banner,
  bullets,
  card,
  copyMessage,
  failure,
  fold,
  hero,
  loading,
  messageHtml,
  mountPage,
  plainWords,
  projectHref,
  rows,
  subHeader,
  SYNC_HREF,
  webOnly,
  type Action,
  type Row,
} from "./syncParts";

type Outcome = { kind: "done" | "part" | "back"; result: SyncChangeResult } | { kind: "stopped"; message: string };

const UNDO: Action = { label: "Remettre comme avant…", act: "undo" };

/** Seul motif que l'écran doit reconnaître : la personne a une action à faire dans Git. */
const isTracked = (step: SyncMigrationStep): boolean => step.action === "keep" && (step.reason ?? "").includes("suivi par Git");

export function groups(steps: readonly SyncMigrationStep[]) {
  const seen = new Set<string>();
  const tracked = steps.filter((step) => isTracked(step) && !seen.has(step.path) && seen.add(step.path));
  return {
    leaving: steps.filter((step) => step.folder && step.action === "remove"),
    placed: steps.filter((step) => step.folder && ["create", "replace", "link", "update"].includes(step.action)),
    account: steps.filter((step) => !step.folder && ["create", "replace", "link", "update", "remove"].includes(step.action)),
    kept: steps.filter((step) => step.action === "keep" && !isTracked(step)),
    tracked,
    notes: steps.filter((step) => step.action === "duplicate" || step.action === "report"),
  };
}

const stepRows = (steps: readonly SyncMigrationStep[]): string =>
  rows(steps.map((step) => ({ title: step.path, sub: [step.folder ? `« ${step.folder} »` : "Votre compte sur cet ordinateur", step.reason ? plainWords(step.reason) : ""].filter(Boolean).join(" · ") })));

const files = (count: number): string => plural(count, "fichier");
const agreed = (list: readonly unknown[], one: string, many = `${one}s`): string => (list.length > 1 ? many : one);

function changesHtml(preview: SyncMigrationPreview): string {
  const { leaving, placed, account, kept } = groups(preview.steps ?? []);
  const lines: (Row | false)[] = [
    leaving.length > 0 && { title: files(leaving.length), sub: `À retirer du projet : le studio ${agreed(leaving, "le")} fournit déjà, pour tous vos projets.`, badges: [[`${agreed(leaving, "Retiré")} du projet`, "info"]] },
    placed.length > 0 && { title: files(placed.length), sub: "À mettre en place dans le projet, sans partage avec son code.", badges: [[agreed(placed, "Rangé"), "info"]] },
    account.length > 0 && { title: files(account.length), sub: "À mettre à jour sur votre compte, pour tous vos projets.", badges: [["Sur l'ordinateur", "info"]] },
    kept.length > 0 && { title: files(kept.length), sub: agreed(kept, "Écrit à la main, modifié ou inconnu : rien ne bouge.", "Écrits à la main, modifiés ou inconnus : rien ne bouge."), badges: [[agreed(kept, "Inchangé"), "neutral"]] },
  ];
  const listed = [...leaving, ...placed, ...account];
  return card(
    "Ce qui change",
    rows(lines.filter((line): line is Row => line !== false)) +
      `<div class="sync-actions"><button type="button" class="ds-btn ds-btn--primary" data-act="apply" data-arg="">Appliquer…</button><a class="ds-btn" href="${SYNC_HREF}">Plus tard</a></div>` +
      `<details><summary>${preview.writes > 1 ? `Voir la liste des ${files(preview.writes)}` : "Voir le fichier"}</summary>${stepRows(listed)}</details>` +
      (kept.length ? `<details><summary>Voir ce qui ne change pas</summary>${stepRows(kept)}</details>` : ""),
    {
      intro:
        "Aujourd'hui, les fichiers de Studi'OS sont mélangés au code du projet. Après, chaque ordinateur les reçoit par la synchronisation, et le projet ne garde que les siens.",
    },
  );
}

/** L'application ne touche jamais à ce qui est partagé avec l'équipe : elle prépare la demande. */
function trackedHtml(preview: SyncMigrationPreview): string {
  const { tracked } = groups(preview.steps ?? []);
  if (!tracked.length) return "";
  const list = tracked.map((step) => step.path);
  return card(
    `${agreed(list, "Encore partagé", "Encore partagés")} avec le code du projet · ${files(list.length)}`,
    messageHtml(
      "Demande à envoyer à votre IA ou à la personne qui gère le code",
      `Dans ce projet, retire ${agreed(list, "ce fichier", "ces fichiers")} de Studi'OS du suivi Git en ${agreed(list, "le")} gardant sur le disque (git rm --cached), puis enregistre et partage ce changement avec l'équipe : ${list.join(", ")}`,
    ) + `<p class="sync-muted">Quand c'est fait, revenez ici : l'aperçu se mettra à jour.</p>`,
    { intro: "L'application ne retire jamais un fichier partagé avec l'équipe. Tant qu'il l'est, il ne se met plus à jour seul." },
  );
}

function checksHtml(preview: SyncMigrationPreview): string {
  const found = preview.findings ?? [];
  return card(
    "Contrôle des fichiers partagés",
    found.length
      ? rows([{ title: "Un mot de passe ou un chemin personnel semble partagé", sub: "Vérifiez ces lignes avant de partager le projet.", badges: [["À vérifier", "warning"]] }]) + bullets(found)
      : rows([{ title: "Aucun mot de passe ni chemin personnel dans les fichiers partagés", badges: [["Vérifié", "success"]] }]),
  );
}

function outcomeHtml(outcome: Outcome, writes: number): string {
  if (outcome.kind === "stopped")
    return banner("L'opération s'est arrêtée", outcome.message, [{ label: "Vérifier de nouveau", act: "reload", variant: "primary" }, { label: "Voir le diagnostic", href: "#/reglages/application" }], "danger");
  const { result } = outcome;
  const left = [...(result.left ?? []), ...(result.notices ?? [])];
  const details = left.length ? card("Ce qui n'a pas changé", bullets(left)) : "";
  const count = (result.files ?? []).length;
  if (outcome.kind === "back")
    return (
      hero({
        badge: ["Comme avant", "info"],
        title: "Les fichiers sont remis comme avant",
        body: `${plural(count, "fichier a repris sa place", "fichiers ont repris leur place")}. Les mises à jour de ce projet sont en pause : reprenez-les depuis la page du projet.`,
        actions: [{ label: "Voir l'aperçu de nouveau", act: "reload" }],
      }) + details
    );
  return outcome.kind === "part"
    ? banner("Le rangement n'est pas complet", "Certains fichiers n'ont pas pu être rangés : ils ont changé entre-temps ou sont ouverts dans un autre programme. Les autres sont prêts.", [
        ...(writes ? [{ label: "Vérifier de nouveau", act: "reload", variant: "primary" as const }] : []),
        UNDO,
      ]) + details
    : hero({
        badge: ["Terminé", "success"],
        title: "Les fichiers sont rangés",
        body: `${plural(count, "fichier rangé et vérifié", "fichiers rangés et vérifiés")}, protections comprises.`,
        actions: [UNDO],
      });
}

export function tidyHtml(preview: SyncMigrationPreview, outcome: Outcome | null): string {
  const { tracked, notes } = groups(preview.steps ?? []);
  const entries = preview.entry_files ?? [];
  const idle = preview.writes === 0;
  const head = outcome
    ? outcomeHtml(outcome, preview.writes)
    : idle
      ? hero({
          title: tracked.length ? "Il reste des fichiers à retirer du code partagé" : "Les fichiers de ce projet sont déjà rangés",
          body: tracked.length ? "L'application a fait sa part. La suite se passe dans le code du projet." : "Vous n'avez rien à faire.",
          actions: [{ label: "Retour à la synchronisation", href: SYNC_HREF }, ...(preview.undo_available ? [UNDO] : [])],
        })
      : "";
  return (
    `<p class="sync-muted">${outcome && outcome.kind !== "back" ? "Étape 3 sur 3 · Vérification" : "Étape 1 sur 3 · Aperçu"}</p>`.repeat(idle && !outcome ? 0 : 1) +
    head +
    (idle || outcome?.kind === "back" ? "" : changesHtml(preview)) +
    trackedHtml(preview) +
    (entries.length && !idle
      ? card(
          "À part : les textes d'accueil",
          rows([{ title: entries.join(" et "), sub: "Seul le passage écrit par Studi'OS est raccourci par le rangement ; vos textes restent." }]),
        )
      : "") +
    checksHtml(preview) +
    (notes.length ? fold("À savoir", stepRows(notes), { id: "notes" }) : "") +
    (!idle && !outcome && preview.undo_available ? card("Un rangement a déjà été fait", `<div class="sync-actions"><button type="button" class="ds-btn" data-act="undo" data-arg="">Remettre comme avant…</button></div>`) : "")
  );
}

export async function renderSyncTidy(root: HTMLElement, workspaceId: string, platform: Platform = getPlatform()): Promise<void> {
  let name = "Projet";
  let preview: SyncMigrationPreview | null = null;

  const paint = (body: string): void => {
    if (page.alive()) page.paint(subHeader("Ranger les fichiers de Studi'OS", `${name} · à faire une seule fois`, { href: projectHref(workspaceId), label: name }) + body);
  };

  const page = mountPage(root, {
    reload: () => reload(null),
    copy: copyMessage,
    apply: async () => {
      if (!preview) return;
      const sure = await syncConfirm(
        "Ranger les fichiers de Studi'OS ?",
        `<p>${esc(plural(preview.writes, "fichier change", "fichiers changent"))} de place dans « ${esc(name)} » et sur votre compte. L'application installe et vérifie les nouveaux fichiers avant de retirer les anciens : les protections restent actives.</p>` +
          `<ul><li>Vos propres fichiers ne sont pas touchés.</li><li>Une copie de sécurité est faite.</li><li>Rien n'est envoyé à l'équipe sans vous.</li></ul>`,
        "Appliquer",
      );
      if (!sure) return;
      run("Étape 2 sur 3 · Installation en cours", "Les protections restent actives.");
      const answer = await migrationApply(platform, workspaceId, preview.fingerprint);
      if (answer.ok) {
        const partial = Boolean(answer.value.left?.length || answer.value.notices?.length);
        await reload({ kind: partial ? "part" : "done", result: answer.value });
        dsNotify(partial ? "Le rangement n'est pas complet." : "Les fichiers sont rangés.", partial ? "warning" : "success");
      } else {
        await reload({ kind: "stopped", message: isStale(answer.error) ? "La liste a changé depuis l'affichage. Relisez-la, puis recommencez." : syncErrorMessage(answer.error) });
        dsNotify("Le rangement s'est arrêté : lisez le message en haut de la page.", "danger");
      }
    },
    undo: async () => {
      const sure = await syncConfirm(
        "Remettre les fichiers comme avant ?",
        "<p>Les fichiers du dernier rangement reprennent leur place et leur contenu d'avant, dans le dossier principal, les copies de travail et votre compte. Si ce rangement concernait plusieurs projets, tous sont remis.</p>" +
          "<p>Les fichiers que vous avez modifiés depuis ne sont pas touchés : ils vous seront signalés.</p>",
        "Remettre comme avant",
      );
      if (!sure) return;
      run("Remise en place en cours");
      const answer = await migrationUndo(platform, workspaceId);
      await reload(answer.ok ? { kind: "back", result: answer.value } : { kind: "stopped", message: syncErrorMessage(answer.error) });
      if (answer.ok) dsNotify("Les fichiers sont remis comme avant.", "success");
      else dsNotify("La remise en place s'est arrêtée : lisez le message en haut de la page.", "danger");
    },
  });
  /** L'assistant ne traite qu'une demande à la fois : les pages voisines attendent la fin. */
  const run = (title: string, text = ""): void => {
    paint(card(title, `<div class="ds-progress"><progress aria-label="${esc(title)}"></progress></div><p class="sync-muted">${esc(`${text} Vous pouvez quitter cette page ; les autres écrans de synchronisation attendront la fin pour s'afficher.`.trim())}</p>`));
    page.wait(title);
  };

  async function reload(outcome: Outcome | null): Promise<void> {
    const facts = await loadSyncFacts(platform);
    showSyncFacts(facts);
    name = facts.overview?.projects?.find((item) => item.workspace_id === workspaceId)?.name ?? name;
    const answer = await migrationPreview(platform, workspaceId);
    preview = answer.ok ? answer.value : null;
    if (answer.ok) paint(tidyHtml(answer.value, outcome));
    else if (facts.offline && !outcome)
      paint(
        banner(
          "Hors ligne",
          "Le rangement a besoin de la bibliothèque du studio pour vérifier chaque fichier. Vous pourrez commencer au retour de la connexion. Rien n'a changé.",
          [{ label: "Réessayer", act: "reload" }],
          "info",
        ),
      );
    else paint((outcome ? outcomeHtml(outcome, 0) : "") + failure("L'aperçu n'a pas pu être préparé", answer.error));
  }

  if (platform.mode !== "desktop") return paint(webOnly());
  paint(loading("Préparation de l'aperçu…"));
  void reload(null);
}
