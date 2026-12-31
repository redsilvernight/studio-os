/** Réglages › Synchronisation › Envois (S6) : ce que cet ordinateur doit encore transmettre au studio. */
import { getDesktopShell } from "../desktopShell";
import { dsNotify } from "../ds/ds";
import { formatDateTime, plural } from "../format";
import { getPlatform, type Platform } from "../platform";
import type { SyncPending, SyncPendingActionRequest, SyncSending } from "../platform/generated/local-contracts.generated";
import { showSyncFacts } from "../skillsSync";
import { legacyAction, pendingAction, syncErrorMessage, syncPending } from "../syncApi";
import { loadSyncFacts } from "../syncFacts";
import { esc } from "../ui";
import { reconnect, syncConfirm, syncDialog } from "./syncDialogs";
import {
  banner,
  card,
  hero,
  loading,
  mountPage,
  rows,
  subHeader,
  webOnly,
  type Action,
  type Badge,
  type Row,
} from "./syncParts";

/** Mot attendu par le daemon avant d'effacer d'anciens envois. */
const LEGACY_WORD = "supprimer";

/** L'accès de l'ordinateur est refusé, pas l'envoi. */
const ACCESS_REFUSED = new Set(["secret_absent", "secret_revoked"]);

/** Le daemon ne connaît que le type technique d'un envoi : l'écran dit ce que c'est. */
export const sendingTitle = (item: SyncSending): string => {
  if (item.kind === "note") return `Note « ${item.title ?? item.label} »`;
  if (item.kind === "file") return item.label.replace(/ : \d+ % envoyés$/, "");
  return { event: "Compte-rendu d'activité", mutation: "Changement fait sur cet ordinateur", marker: "Suivi de lecture" }[item.kind];
};

function waitingRow(item: SyncSending): Row {
  const progress = /(\d+) % envoyés$/.exec(item.label)?.[1];
  return {
    title: sendingTitle(item),
    sub:
      item.kind === "file"
        ? `${progress ?? 0} % envoyés · reprend où il s'était arrêté`
        : `Écrit le ${formatDateTime(item.created_at)}${item.attempts ? ` · ${plural(item.attempts, "essai")}` : ""}`,
    badges: [["En attente", "neutral"]],
    actions: item.kind === "file" ? [{ label: "Voir dans Fichiers", href: "#/fichiers" }] : [],
  };
}

const FAILURES: Record<NonNullable<SyncSending["reason"]>, { text: string; badge: Badge }> = {
  secret: { text: "Un mot de passe ou une clé s'y trouve. Retirez-le, puis renvoyez.", badge: ["Refusé", "danger"] },
  conflict: { text: "Le texte a changé au studio entre-temps.", badge: ["À décider", "warning"] },
  access: { text: "Vous n'avez plus accès à ce projet. Demandez l'accès à un administrateur, ou supprimez l'envoi.", badge: ["Accès retiré", "danger"] },
  other: { text: "Le studio l'a refusé. Réessayez ; si le message revient, envoyez le diagnostic à votre administrateur.", badge: ["Refusé", "danger"] },
};

function failedRow(item: SyncSending): Row {
  const { text, badge } = FAILURES[item.reason ?? "other"];
  const discard: Action = { label: "Supprimer…", act: "discard", arg: item.id };
  const editable = item.kind === "note" && Boolean(item.content);
  const fix: Action[] =
    item.reason === "secret" && editable
      ? [{ label: "Corriger la note", act: "fix", arg: item.id, variant: "primary" }]
      : item.reason === "conflict" && item.kind === "note"
        ? [{ label: "Choisir", act: "choose", arg: item.id }]
        : item.reason === "secret"
          ? []
          : [{ label: "Réessayer", act: "retry", arg: item.id }];
  const unfixable = item.reason === "secret" && !editable ? " Il ne peut pas être corrigé ici : supprimez-le, puis refaites-le sans le mot de passe." : "";
  return { title: sendingTitle(item), sub: text + unfixable, badges: [badge], actions: [...fix, discard] };
}

export function pendingHtml(pending: SyncPending, offline: boolean): string {
  const sendings = pending.sendings ?? [];
  const failed = sendings.filter((item) => item.status === "failed");
  const waiting = sendings.filter((item) => item.status === "waiting" && item.kind !== "file");
  const uploads = sendings.filter((item) => item.status === "waiting" && item.kind === "file");
  const more = pending.waiting + pending.failed - sendings.length;
  const others = pending.other_accounts ?? 0;
  const legacy = pending.legacy ?? 0;
  const head = offline
    ? banner("Hors ligne", "Votre travail est gardé sur cet ordinateur. Il partira seul, dans l'ordre, au retour de la connexion.", [], "info")
    : pending.access_expired
      ? banner(
          "Cet ordinateur doit être reconnecté",
          "Le studio refuse son accès : il a expiré ou il a été retiré. Vos envois sont gardés ici. Ils partiront si vous reprenez la même machine.",
          [
            { label: "Se reconnecter", act: "reconnect-device", variant: "primary" },
            { label: "Réessayer d'envoyer", act: "send" },
          ],
        )
      : pending.sending
        ? banner("Envoi en cours", "Le reste part en arrière-plan. Vous pouvez quitter cette page.", [{ label: "Actualiser", act: "reload" }], "info")
        : pending.waiting
          ? banner(
              "Envoi en cours",
              `${plural(pending.waiting, "envoi part", "envois partent")} tout seuls.`.replace("part tout seuls", "part tout seul"),
              [{ label: "Envoyer maintenant", act: "send" }],
              "info",
            )
          : pending.failed || others || legacy
            ? ""
            : hero({ badge: ["À jour", "success"], title: "Tout est transmis", body: "Le studio a reçu tout le travail de cet ordinateur. Vous n'avez rien à faire." });
  return (
    head +
    (failed.length
      ? card(`À régler · ${pending.failed}`, rows(failed.map(failedRow)) + (pending.access_expired ? "" : `<p class="sync-muted">Le reste est transmis normalement : ces envois ne bloquent rien.</p>`))
      : "") +
    (waiting.length ? card(`En attente · ${waiting.length}`, rows(waiting.map(waitingRow))) : "") +
    (uploads.length ? card("Fichiers", rows(uploads.map(waitingRow))) : "") +
    (more > 0 ? `<p class="sync-muted">Et ${plural(more, "autre envoi, affiché", "autres envois, affichés")} quand ceux-ci seront partis.</p>` : "") +
    (others
      ? banner(
          `${plural(others, "envoi appartient", "envois appartiennent")} à un autre compte ou à une ancienne machine`,
          "Ils sont gardés ici, mais ne partent pas. S'ils viennent d'un autre compte, reconnectez-vous avec lui. S'ils viennent d'une ancienne machine, changer de compte ne suffit pas.",
          [{ label: "Changer de compte", act: "reconnect" }],
        )
      : "") +
    (legacy
      ? card(
          `Anciens envois · ${legacy}`,
          `<div class="sync-actions"><button type="button" class="ds-btn" data-act="export" data-arg="">Enregistrer dans un fichier</button><button type="button" class="ds-btn" data-act="discard-legacy" data-arg="">Supprimer…</button></div>`,
          {
            intro:
              "Une ancienne version de l'application avait gardé ces envois. On ne sait plus à quel compte ils appartiennent : ils sont mis de côté et ne partiront pas.",
          },
        )
      : "")
  );
}

export async function renderSyncPending(root: HTMLElement, platform: Platform = getPlatform()): Promise<void> {
  let pending: SyncPending | null = null;
  const find = (id: string): SyncSending | undefined => pending?.sendings?.find((item) => item.id === id);

  const act = async (request: Omit<SyncPendingActionRequest, "confirmed">, done: string): Promise<void> => {
    const answer = await pendingAction(platform, request);
    await reload();
    const refused = answer.ok ? answer.value.access_expired && request.action !== "discard" : ACCESS_REFUSED.has(answer.error.code);
    if (refused)
      dsNotify("Rien n'est parti : reconnectez cet ordinateur. Vos envois sont gardés.", "warning");
    else if (answer.ok) dsNotify(answer.value.sending && request.action !== "discard" ? "Envoi en cours : le reste part en arrière-plan." : done, "success");
    else dsNotify(syncErrorMessage(answer.error), "danger");
  };

  const page = mountPage(root, {
    reload: () => reload(),
    send: () => act({ action: "send" }, "Les envois sont relancés."),
    retry: (id) => act({ action: "retry", id }, "L'envoi est relancé."),
    reconnect: () => {
      const shell = getDesktopShell();
      if (shell?.hooks) shell.hooks.authExpired();
      else dsNotify("Déconnectez-vous, puis reconnectez-vous avec l'autre compte.", "warning");
    },
    "reconnect-device": () => reconnect(platform),
    restart: async () => {
      if (!(await platform.restartDesktop())) dsNotify("L'application n'a pas pu redémarrer seule : fermez-la, puis rouvrez-la.", "danger");
    },
    discard: async (id) => {
      const item = find(id);
      if (!item) return;
      const sure = await syncConfirm(
        "Supprimer cet envoi ?",
        `<p>${esc(sendingTitle(item))} n'a pas été transmis au studio. Le supprimer est définitif.</p>`,
        "Supprimer définitivement",
        { cancel: "Garder", danger: true },
      );
      if (sure) await act({ action: "discard", id }, "Envoi supprimé.");
    },
    choose: async (id) => {
      const item = find(id);
      if (!item) return;
      const answer = await syncDialog<string | null>({
        title: "Quel texte garder ?",
        body:
          `<p>Quelqu'un a modifié la note « ${esc(item.title ?? item.label)} » pendant que vous étiez hors ligne.</p>` +
          (item.content ? `<details><summary>Relire mon texte</summary><pre class="sync-diff mono" tabindex="0" role="region" aria-label="Mon texte">${esc(item.content)}</pre></details>` : "") +
          `<fieldset class="sync-options"><legend>Votre choix</legend>` +
          `<label class="sync-option"><input type="radio" name="keep" value="theirs"><span>Garder le texte du studio<span>Le vôtre n'est pas envoyé, et il est supprimé de cet ordinateur.</span></span></label>` +
          `<label class="sync-option"><input type="radio" name="keep" value="mine"><span>Envoyer le mien<span>Il devient la nouvelle version ; l'ancienne reste dans l'historique.</span></span></label></fieldset>`,
        actions: [
          { id: "cancel", label: "Annuler" },
          { id: "ok", label: "Valider", variant: "primary" },
        ],
        bind: (dialog, button) => {
          button("ok").disabled = true;
          dialog.addEventListener("change", () => (button("ok").disabled = false));
        },
        read: (dialog) => dialog.querySelector<HTMLInputElement>("input:checked")?.value ?? null,
      });
      if (answer?.action !== "ok" || !answer.value) return;
      if (answer.value === "mine") await act({ action: "retry", id }, "Votre texte est envoyé.");
      else await act({ action: "discard", id }, "Le texte du studio est gardé.");
    },
    fix: async (id) => {
      const item = find(id);
      if (!item) return;
      const answer = await syncDialog<{ title: string; content: string }>({
        title: "Corriger la note",
        body:
          `<p>Cette note contient un mot de passe ou une clé. Retirez-le, puis renvoyez.</p>` +
          `<label class="ds-field"><span>Titre</span><input id="sync-note-title" class="ds-input" maxlength="2000" value="${esc(item.title ?? "")}"></label>` +
          `<label class="ds-field"><span>Texte</span><textarea id="sync-note-text" class="ds-textarea" rows="10" maxlength="20000">${esc(item.content ?? "")}</textarea></label>`,
        actions: [
          { id: "cancel", label: "Annuler" },
          { id: "ok", label: "Renvoyer", variant: "primary" },
        ],
        bind: (dialog, button) => {
          const title = dialog.querySelector("input")!;
          const text = dialog.querySelector("textarea")!;
          const check = (): void => {
            const changed = title.value !== (item.title ?? "") || text.value !== (item.content ?? "");
            button("ok").disabled = !changed || !title.value.trim() || !text.value.trim();
          };
          dialog.addEventListener("input", check);
          check();
        },
        read: (dialog) => ({ title: dialog.querySelector("input")!.value, content: dialog.querySelector("textarea")!.value }),
      });
      if (answer?.action === "ok") await act({ action: "retry", id, ...answer.value }, "La note corrigée est envoyée.");
    },
    export: async () => {
      const answer = await legacyAction(platform, { action: "export" });
      if (answer.ok) dsNotify(`Enregistré dans le dossier de données de l'application : ${(answer.value.files ?? []).join(", ")}`, "success");
      else dsNotify(syncErrorMessage(answer.error), "danger");
    },
    "discard-legacy": async () => {
      const count = pending?.legacy ?? 0;
      const answer = await syncDialog<string>({
        title: "Supprimer les anciens envois ?",
        body:
          `<p>${esc(plural(count, "envoi d'une ancienne version de l'application n'a", "envois d'une ancienne version de l'application n'ont"))} pas été transmis. Les supprimer est définitif. Vous pouvez d'abord les enregistrer dans un fichier.</p>` +
          `<label class="ds-field"><span>Pour confirmer, écrivez « ${LEGACY_WORD} »</span><input id="sync-legacy-word" class="ds-input" autocomplete="off"></label>`,
        actions: [
          { id: "cancel", label: "Garder" },
          { id: "ok", label: "Supprimer définitivement", variant: "danger" },
        ],
        bind: (dialog, button) => {
          button("ok").disabled = true;
          dialog.addEventListener("input", () => (button("ok").disabled = dialog.querySelector("input")!.value.trim().toLowerCase() !== LEGACY_WORD));
        },
        read: (dialog) => dialog.querySelector("input")!.value,
      });
      if (answer?.action !== "ok") return;
      const done = await legacyAction(platform, { action: "discard", confirmation: answer.value });
      await reload();
      if (done.ok) dsNotify("Anciens envois supprimés.", "success");
      else dsNotify(syncErrorMessage(done.error), "danger");
    },
  });

  const paint = (body: string): void => {
    if (page.alive()) page.paint(subHeader("Envois", "Ce que cet ordinateur doit encore transmettre au studio. Tout part seul.") + body);
  };

  async function reload(): Promise<void> {
    const [facts, answer] = await Promise.all([loadSyncFacts(platform), syncPending(platform)]);
    showSyncFacts(facts);
    pending = answer.ok ? answer.value : null;
    paint(
      answer.ok
        ? pendingHtml(answer.value, facts.offline)
        : hero({
            badge: ["Erreur", "danger"],
            title: "La liste des envois ne peut pas être lue",
            body: "Votre travail n'est pas perdu : il est toujours sur cet ordinateur. Redémarrez l'application. Si le message revient, envoyez le diagnostic à votre administrateur.",
            actions: [
              { label: "Redémarrer l'application", act: "restart", variant: "primary" },
              { label: "Voir le diagnostic", href: "#/reglages/application" },
            ],
          }),
    );
  }

  if (platform.mode !== "desktop") return paint(webOnly());
  paint(loading("Lecture des envois…"));
  void reload();
}
