/**
 * Réglages › Synchronisation › Protections : les scripts qui surveillent les IA.
 * Une protection est du code exécutable : rien ne s'active sans un accord donné
 * devant le script complet, lié à l'empreinte de ce qui est affiché.
 */
import { getPlatform, type Platform } from "../platform";
import type {
  LibraryHookChange,
  LibraryHookChangeResult,
  LibraryHookDetail,
  LibraryHookSummary,
  LocalError,
} from "../platform/generated/local-contracts.generated";
import { dsNotify } from "../ds/ds";
import { plural } from "../format";
import { call } from "../harnessApi";
import { previewSetup } from "../setupApi";
import { showSyncFacts } from "../skillsSync";
import { hookDecision, syncErrorMessage } from "../syncApi";
import { HOOK_TO_DECIDE, hookState, joinSyncFacts, loadSyncFacts, type HookState, type SyncFacts } from "../syncFacts";
import { esc } from "../ui";
import { loadUiMode } from "../uiMode";
import { OPTION_LABELS } from "./hookForms";
import { syncConfirm, syncDialog } from "./syncDialogs";
import {
  banner,
  card,
  copyMessage,
  diffHtml,
  failure,
  fold,
  hero,
  loading,
  messageHtml,
  mountPage,
  projectHref,
  rows,
  subHeader,
  tidyHref,
  webOnly,
  type Badge,
  type Row,
} from "./syncParts";

// Caractères de contrôle, de format (bidirectionnels, sans chasse) et séparateurs
// de ligne Unicode, et tout ce qui se dessine vide (sauf le style d'un emoji) :
// ils peuvent faire lire autre chose que ce qui s'exécute.
const HIDDEN = /\p{Extended_Pictographic}\uFE0F|(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const styled = (match: string): boolean => match.length > 1 && match.endsWith("\uFE0F");
export const showHidden = (html: string): string =>
  html.replace(HIDDEN, (match) => (styled(match) ? match : `<mark>⟨U+${match.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩</mark>`));

const CHANGE_LABELS: Record<LibraryHookChange, string> = {
  trigger: "Quand elle agit",
  matcher: "Ce qu'elle surveille",
  mode: "Ce qu'elle peut faire",
  timeout: "Durée maximale",
  script: "Le script",
  description: "Sa description",
  other_platforms: "Ses scripts pour d'autres systèmes",
};

const HEADER = (): string =>
  subHeader(
    "Protections",
    "Les protections sont de petits scripts qui surveillent le travail des IA. Aucune ne s'installe sans votre accord.",
  );

const titleOf = (hook: LibraryHookSummary): string => hook.title || hook.stable_key;
const keyOf = (hook: LibraryHookSummary): string => `${hook.stable_key}@${hook.workspace_id ?? ""}`;
const target = (hook: LibraryHookSummary): { stable_key: string; workspace_id?: string } => ({
  stable_key: hook.stable_key,
  ...(hook.workspace_id ? { workspace_id: hook.workspace_id } : {}),
});
const neverApproved = (hook: LibraryHookSummary): boolean => hook.approved_version == null;

const projectName = (facts: SyncFacts, workspaceId: string | null | undefined): string | null =>
  workspaceId
    ? (facts.overview?.projects?.find((project) => project.workspace_id === workspaceId)?.name ?? "un projet")
    : null;

function scope(hook: LibraryHookSummary, facts: SyncFacts): string {
  const project = projectName(facts, hook.workspace_id);
  if (project) return `projet ${project}`;
  return `${{ platform: "Studi'OS", studio: "studio", project: "projet", user: "personnelle" }[hook.origin]}, tous vos projets`;
}

function triggerText(trigger: string, matcher: string | null | undefined): string {
  return `${OPTION_LABELS[trigger] ?? trigger}${matcher ? ` (${matcher})` : ""}`;
}

const modeText = (mode: string | null | undefined, seconds: number | null | undefined): string =>
  (mode === "blocking" ? "oui, elle arrête l'action de l'IA" : "non, elle informe seulement") +
  (seconds ? `. Elle dispose de ${plural(seconds, "seconde")} au plus à chaque fois` : "") +
  ".";

/* -- Fenêtre d'accord ----------------------------------------------------------- */

function codeHtml(label: string, text: string): string {
  // Le saut de ligne après <pre> est absorbé par l'analyseur : le script reste intact.
  return `<p><strong>${esc(label)}</strong></p><pre class="sync-diff mono" tabindex="0" role="region" aria-label="${esc(label)}">\n${showHidden(esc(text))}</pre>`;
}

function changesHtml(detail: LibraryHookDetail): string {
  const { hook, approved } = detail;
  if (!approved) return `<p>La version que vous aviez approuvée n'est plus lisible : relisez le script en entier.</p>`;
  const limit = (seconds: number | null | undefined): string => plural(seconds ?? 0, "seconde");
  const values: Partial<Record<LibraryHookChange, [string, string]>> = {
    trigger: [triggerText(approved.trigger, null), triggerText(hook.trigger, null)],
    matcher: [approved.matcher ?? "tout", hook.matcher ?? "tout"],
    mode: [OPTION_LABELS[approved.mode] ?? approved.mode, OPTION_LABELS[hook.mode ?? ""] ?? hook.mode ?? ""],
    timeout: [limit(approved.timeout_seconds), limit(hook.timeout_seconds)],
    description: [approved.description ?? "aucune", hook.description ?? "aucune"],
  };
  const changes = detail.changes ?? [];
  const kept = (["trigger", "matcher", "mode", "timeout", "script"] as const).filter((change) => !changes.includes(change));
  const list = changes.map((change) => {
    const pair = values[change];
    return `<li data-change="${change}">${esc(CHANGE_LABELS[change])}${pair ? ` : <del>${esc(pair[0])}</del> → <ins>${esc(pair[1])}</ins>` : ""}</li>`;
  });
  return (
    `<div data-testid="hook-changes"><p><strong>Ce qui change</strong></p><ul>${list.join("")}</ul>` +
    (changes.includes("script") && approved.source && detail.source
      ? showHidden(diffHtml(lineDiff(approved.source.body, detail.source.body), "Changements du script"))
      : "") +
    (kept.length ? `<p><strong>Ce qui ne change pas</strong> : ${esc(kept.map((change) => CHANGE_LABELS[change].toLowerCase()).join(", "))}.</p>` : "") +
    `</div>`
  );
}

/** Le passage qui diffère, entre le début et la fin communs. */
// shortcut: un seul bloc de changement, passer à un vrai diff si des scripts longs changent en plusieurs endroits.
export function lineDiff(before: string, after: string): string {
  const [a, b] = [before.split("\n"), after.split("\n")];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return [
    ...a.slice(Math.max(0, start - 2), start).map((line) => ` ${line}`),
    ...a.slice(start, a.length - end).map((line) => `-${line}`),
    ...b.slice(start, b.length - end).map((line) => `+${line}`),
    ...a.slice(a.length - end, a.length - end + 2).map((line) => ` ${line}`),
  ].join("\n");
}

export function consentHtml(detail: LibraryHookDetail, facts: SyncFacts, state: HookState, note = ""): string {
  const { hook, source, installed_source: installed } = detail;
  const update = hook.state === "needs_reconsent";
  const commands = (detail.installed_commands ?? []).join("\n");
  const shown = [source?.body, installed?.body, commands, hook.description, hook.matcher].join("");
  const hidden = shown.match(HIDDEN)?.filter((match) => !styled(match)).length ?? 0;
  const project = projectName(facts, hook.workspace_id);
  const by = { platform: "Studi'OS", studio: "votre studio", project: `le projet « ${project} »`, user: "vous" }[hook.origin];
  const facts_: [string, string][] = [
    ["Ce qu'elle fait", hook.description ?? "aucune description"],
    ["Quand", triggerText(hook.trigger, hook.matcher)],
    ["Peut bloquer", modeText(hook.mode, hook.timeout_seconds)],
    ["Où", project ? `dans le projet « ${project} », copies de travail comprises, sur cet ordinateur` : "dans tous vos projets, sur cet ordinateur"],
    ["Proposée par", by],
    ["À partir de", "la prochaine session. Une IA déjà ouverte doit être relancée."],
  ];
  return (
    (note ? `<p role="alert"><strong>${esc(note)}</strong></p>` : "") +
    `<p><strong>${esc(titleOf(hook))}</strong></p>` +
    (state === "changed"
      ? `<p>Ce qui s'exécute aujourd'hui n'a jamais reçu votre accord sur cet ordinateur. « Autoriser » installe la version ci-dessous à la place.</p>`
      : "") +
    (update ? changesHtml(detail) : "") +
    `<ul>${facts_.map(([label, text]) => `<li><strong>${esc(label)}</strong> : ${showHidden(esc(text))}</li>`).join("")}</ul>` +
    (update && hook.installed ? `<p>En attendant : la version que vous avez approuvée reste active.</p>` : "") +
    (project ? `<p>Votre accord vaut pour toutes les copies de travail de « ${esc(project)} » sur cet ordinateur.</p>` : "") +
    (hidden
      ? `<div class="sync-banner sync-banner--danger" role="alert" data-testid="hidden-chars"><strong>${plural(hidden, "caractère")} invisible${hidden > 1 ? "s" : ""} dans ce script</strong><p>Ce que vous lisez peut différer de ce qui s'exécute. Demandez une explication à votre studio avant d'autoriser.</p></div>`
      : "") +
    `<p>À savoir : ce script s'exécute sur votre ordinateur, avec vos droits. N'acceptez que si vous faites confiance à ${hook.origin === "platform" ? "Studi'OS" : "votre studio"}.</p>` +
    `<details${hidden || state === "changed" ? " open" : ""}><summary>Voir le script complet et les détails techniques</summary>` +
    (source
      ? codeHtml(`Script proposé, version ${hook.version ?? ""} (${source.interpreter}, ${source.os})`, source.body)
      : `<p>Aucun script pour ce système.</p>`) +
    (commands ? codeHtml("Commandes exécutées aujourd'hui", commands) : "") +
    (installed && installed.body !== source?.body ? codeHtml("Script installé aujourd'hui", installed.body) : "") +
    `</details>`
  );
}

/* -- Page ------------------------------------------------------------------------ */

const STATE_BADGES: Record<HookState, Badge[]> = {
  new: [["Accord demandé", "warning"]],
  update: [["Accord demandé", "warning"]],
  changed: [["Script modifié", "danger"]],
  missing: [["Absente", "danger"]],
  refused: [["Refusée", "neutral"]],
  inactive: [["Inactive", "warning"]],
  unsupported: [["Non disponible", "neutral"]],
  retired: [["Retirée", "neutral"]],
  active: [["Active", "success"]],
};

const GUARD_BADGES: Record<NonNullable<View["guard"]>, Badge> = {
  current: ["Installée", "success"],
  missing: ["Non installée", "neutral"],
  differs: ["À vérifier", "warning"],
};

interface View {
  facts: SyncFacts;
  /** Détail des protections changées : la différence s'affiche sans clic. */
  details: ReadonlyMap<string, LibraryHookDetail>;
  codex: boolean;
  guard: "current" | "missing" | "differs" | null;
}

function alertHtml(hook: LibraryHookSummary, state: HookState, detail: LibraryHookDetail | undefined): string {
  const name = titleOf(hook);
  const arg = keyOf(hook);
  const off = { label: "Désactiver…", act: "disable", arg, name: `Désactiver : ${name}` };
  if (state === "missing")
    return banner(
      "Une protection approuvée a disparu",
      `« ${name} » ${hook.installed ? "n'est plus installée en entier" : "ne s'exécute plus : son script n'est plus sur cet ordinateur"}. L'application réessaie seule d'installer la version que vous aviez approuvée. Si un de ses fichiers est ouvert dans un autre programme, fermez-le, puis réinstallez.`,
      [{ label: "Réinstaller", act: "restore", arg, variant: "primary", name: `Réinstaller : ${name}` }, off],
      "danger",
    );
  if (neverApproved(hook))
    return banner(
      "Une protection s'exécute sans votre accord",
      `« ${name} » est active sur cet ordinateur, mais vous ne l'avez jamais approuvée ici. Lisez ce qu'elle fait, puis autorisez-la ou désactivez-la.`,
      [{ label: "Examiner", act: "examine", arg, variant: "primary", name: `Examiner : ${name}` }, off],
      "danger",
    );
  const [before, after] = [detail?.approved?.source?.body, detail?.installed_source?.body];
  const diff =
    before != null && after != null && before !== after
      ? showHidden(diffHtml(lineDiff(before, after), `Changements de « ${name} »`))
      : detail?.installed_commands?.length
        ? codeHtml("Commandes exécutées aujourd'hui", detail.installed_commands.join("\n"))
        : "";
  return banner(
    "Une protection a été changée sans votre accord",
    `« ${name} » s'exécute avec un script différent de celui que vous avez approuvé. L'application ne l'a pas retirée. Si ce n'est pas vous, rétablissez la version approuvée.`,
    [{ label: "Rétablir la version approuvée…", act: "restore", arg, variant: "primary", name: `Rétablir la version approuvée : ${name}` }, off],
    "danger",
    diff,
  );
}

function conflictMessage(project: string, title: string): string {
  return `Bonjour, dans le projet « ${project} », la protection « ${title} » ne s'exécute pas : une protection du studio porte le même nom. Pouvez-vous renommer l'une des deux dans Connaissances ? Merci.`;
}

export function protectionsHtml({ facts, details, codex, guard }: View): string {
  if (facts.hooks === null) return failure("Les protections n'ont pas pu être lues", facts.hooksError);
  const all = (facts.hooks.hooks ?? []).map((hook) => ({ hook, state: hookState(hook, facts) }));
  const of = (...states: HookState[]): typeof all => all.filter((entry) => states.includes(entry.state));
  const line = ({ hook, state }: (typeof all)[number], over: Partial<Row> = {}): Row => ({
    title: titleOf(hook),
    sub: [hook.description?.replace(/\.$/, ""), scope(hook, facts)].filter(Boolean).join(" · "),
    badges: STATE_BADGES[state],
    ...(loadUiMode() === "expert" ? { mono: `${hook.stable_key}${hook.version ? ` · version ${hook.version}` : ""}` } : {}),
    ...over,
  });
  const out: string[] = [];
  for (const { hook, state } of of("changed", "missing")) out.push(alertHtml(hook, state, details.get(keyOf(hook))));

  for (const error of facts.hooks.errors ?? []) {
    const project = projectName(facts, error.workspace_id);
    out.push(
      banner(
        project ? "Les protections d'un projet n'ont pas pu être lues" : "Des protections n'ont pas pu être lues",
        `${project ? `Celles de « ${project} » ne sont pas à jour ici : son dossier, ses réglages ou la bibliothèque n'ont pas pu être lus.` : "La bibliothèque ou les réglages de vos outils IA n'ont pas pu être lus."} Les autres protections ne sont pas concernées.`,
        [
          { label: "Réessayer", act: "reload", variant: "primary" },
          ...(error.workspace_id ? [{ label: "Voir le projet", href: projectHref(error.workspace_id) }] : []),
          { label: "Voir le diagnostic", href: "#/reglages/application" },
        ],
      ),
    );
  }

  const waiting = of("new", "update");
  // Des réglages partagés avec le code du projet ne sont jamais modifiés : le rangement passe d'abord.
  for (const project of facts.overview?.projects ?? []) {
    const shared = (project.files ?? []).some((file) => file.kind === "hook" && file.state === "tracked");
    if (shared && waiting.some((entry) => entry.hook.workspace_id === project.workspace_id))
      out.push(
        banner(
          `Une protection de « ${project.name} » attend le rangement des fichiers`,
          "Ses réglages sont partagés avec le code du projet, et l'application ne modifie jamais un fichier partagé. Rangez d'abord les fichiers de Studi'OS : elle s'installera ensuite, avec votre accord.",
          [{ label: "Voir l'aperçu du rangement", href: tidyHref(project.workspace_id), variant: "primary" }],
        ),
      );
  }
  if (waiting.length)
    out.push(
      card(
        "À décider",
        rows(
          waiting.map((entry) => {
            const { hook, state } = entry;
            const project = projectName(facts, hook.workspace_id);
            const by = project ? `le projet « ${project} »` : `${hook.origin === "platform" ? "Studi'OS" : "le studio"} pour tous vos projets`;
            return state === "update"
              ? line(entry, {
                  sub: `Nouvelle version proposée. ${hook.installed ? "Celle que vous avez approuvée reste active." : "L'ancienne n'est plus installée."}`,
                  badges: [["Accord demandé", "warning"], ...(hook.installed ? [["Active", "success"] as const] : [])],
                  actions: [{ label: "Voir ce qui change", act: "examine", arg: keyOf(hook) }],
                })
              : line(entry, {
                  sub: `Proposée par ${by}. Pas encore installée.`,
                  actions: [{ label: "Examiner", act: "examine", arg: keyOf(hook), variant: "primary" }],
                });
          }),
        ),
        { testid: "hooks-decide" },
      ),
    );

  const blocked = of("inactive");
  if (blocked.length)
    out.push(
      card(
        "À signaler",
        blocked
          .map(({ hook, state }) => {
            const project = projectName(facts, hook.workspace_id) ?? "un projet";
            return (
              rows([
                line(
                  { hook, state },
                  {
                    sub: `La version du projet « ${project} » ne s'exécute pas : une protection du studio porte le même nom et reste en service. Vous n'avez rien à choisir ici ; le studio doit renommer l'une des deux.`,
                    actions: [{ label: "Voir le projet", href: projectHref(hook.workspace_id ?? "") }],
                  },
                ),
              ]) + messageHtml("À envoyer à : un administrateur du studio", conflictMessage(project, titleOf(hook)))
            );
          })
          .join(""),
      ),
    );

  const active = of("active");
  const quiet = !all.some((entry) => HOOK_TO_DECIDE.has(entry.state)) && !(facts.hooks.errors ?? []).length;
  if (all.length === 0 && quiet)
    out.push(hero({ title: "Aucune protection proposée", body: "Votre studio n'en a pas publié. Vous n'avez rien à faire." }));
  else if (quiet)
    out.unshift(
      hero({
        badge: ["À jour", "success"],
        title: active.length === 0 ? "Aucune protection active" : `${plural(active.length, "protection")} active${active.length > 1 ? "s" : ""}`,
        body: "Vous n'avez rien à faire.",
      }),
    );

  const other: Row[] = [
    ...of("unsupported").map((entry) => line(entry, { sub: `${scope(entry.hook, facts)} · Son auteur n'a pas prévu de version pour le système de cet ordinateur. Elle n'est pas installée.` })),
    ...of("retired").map((entry) =>
      entry.hook.installed
        ? line(entry, {
            sub: "Le studio l'a retirée de sa bibliothèque, mais elle s'exécute encore ici.",
            actions: [{ label: "Désactiver", act: "disable", arg: keyOf(entry.hook) }],
          })
        : line(entry, { sub: "Le studio l'a retirée de sa bibliothèque. L'application l'a enlevée de cet ordinateur. Rien à faire." }),
    ),
  ];
  if (other.length) out.push(card("À savoir", rows(other)));

  const installed = active.map((entry) =>
    line(entry, {
      actions: [
        ...(entry.hook.state === "needs_reconsent" ? [{ label: "Revoir ma décision", act: "examine", arg: keyOf(entry.hook) }] : []),
        { label: "Désactiver", act: "disable", arg: keyOf(entry.hook) },
      ],
      ...(entry.hook.state === "needs_reconsent" ? { sub: "Vous avez gardé la version approuvée. La nouvelle ne vous sera plus proposée, sauf autre changement." } : {}),
    }),
  );
  if (installed.length) out.push(fold(`Installées · ${active.length}`, rows(installed), { id: "active", open: true }));

  const refused = of("refused");
  if (refused.length)
    out.push(
      fold(
        `Refusées ou désactivées · ${refused.length}`,
        rows(
          refused.map((entry) =>
            line(entry, {
              sub: "Elle n'est pas installée et ne vous sera plus demandée, sauf nouvelle version.",
              actions: [{ label: "Revoir ma décision", act: "examine", arg: keyOf(entry.hook) }],
            }),
          ),
        ),
        { id: "refused" },
      ),
    );
  // En dernier : connu après l'affichage, ou jamais si la demande échoue, rien ici ne déplace un bouton.
  const tools: Row[] = [];
  if (guard)
    tools.push({
      title: "Garde des branches Git",
      sub: "Empêche une IA d'effacer du travail partagé · installée avec vos outils IA",
      badges: [GUARD_BADGES[guard]],
      actions: [{ label: "Voir dans Connexions IA", href: "#/reglages/connexions-ia" }],
    });
  if (codex && active.length)
    tools.push({
      title: "Codex n'est pas surveillé",
      sub: "Les protections installées ci-dessus agissent dans Claude Code. Codex ne sait pas les exécuter : vérifiez vous-même le travail fait avec Codex.",
      badges: [["Non disponible pour Codex", "neutral"]],
    });
  if (tools.length) out.push(card("Avec vos outils IA", rows(tools)));
  return out.join("");
}

export async function renderSyncProtections(root: HTMLElement, platform: Platform = getPlatform()): Promise<void> {
  let facts: SyncFacts | null = null;
  let details = new Map<string, LibraryHookDetail>();
  let codex = false;
  let guard: View["guard"] = null;

  const paint = (): void => {
    if (facts && page.alive()) page.paint(HEADER() + protectionsHtml({ facts, details, codex, guard }));
  };
  const read = (hook: LibraryHookSummary) => call<LibraryHookDetail>(platform, "library_hooks.get", target(hook));
  const show = async (reading: Promise<SyncFacts>): Promise<void> => {
    facts = await reading;
    const current = facts;
    const changed = (facts.hooks?.hooks ?? []).filter((hook) => hookState(hook, current) === "changed" && !neverApproved(hook));
    const read_ = await Promise.all(changed.map(async (hook) => [keyOf(hook), await read(hook)] as const));
    details = new Map(read_.flatMap(([key, answer]) => (answer.ok ? [[key, answer.value] as const] : [])));
    showSyncFacts(facts);
    paint();
  };
  const reload = (): Promise<void> => show(loadSyncFacts(platform));
  const find = (arg: string): LibraryHookSummary | undefined => facts?.hooks?.hooks?.find((hook) => keyOf(hook) === arg);
  const failed = (error: LocalError): void => dsNotify(syncErrorMessage(error), "danger");
  /** « Non » est retenu avec l'empreinte vue : seule une autre version repose la question. */
  const refuse = async (hook: LibraryHookSummary): Promise<boolean> => {
    if (!hook.fingerprint) return true;
    const answer = await hookDecision(platform, { action: "refuse", ...target(hook), fingerprint: hook.fingerprint });
    if (!answer.ok) failed(answer.error);
    return answer.ok;
  };
  const disable = async (hook: LibraryHookSummary): Promise<boolean> => {
    const answer = await call<LibraryHookChangeResult>(platform, "library_hooks.disable", target(hook));
    if (!answer.ok) failed(answer.error);
    return answer.ok && (await refuse(hook));
  };

  const page = mountPage(root, {
    reload,
    copy: copyMessage,
    examine: async (arg) => {
      let note = "";
      for (;;) {
        const hook = find(arg);
        if (!hook || !facts) return;
        const detail = await read(hook);
        if (!detail.ok) return failed(detail.error);
        const state = hookState(hook, facts);
        const update = hook.state === "needs_reconsent";
        const answer = await syncDialog({
          title: update ? "Autoriser la nouvelle version ?" : "Autoriser cette protection ?",
          body: consentHtml(detail.value, facts, state, note),
          actions: [
            { id: "yes", label: update ? "Autoriser la nouvelle version" : "Autoriser", variant: "primary" },
            { id: "no", label: update ? "Garder l'ancienne" : "Refuser" },
            { id: "later", label: "Décider plus tard" },
          ],
          bind: (_root, button) => {
            button("yes").disabled = !detail.value.source || !detail.value.hook.fingerprint;
          },
        });
        if (answer?.action === "no") {
          if (await (state === "changed" ? disable(hook) : refuse(detail.value.hook)))
            dsNotify(update ? "L'ancienne version reste en service." : "Protection refusée. Elle n'est pas installée.", "success");
        } else if (answer?.action === "later" && (state === "refused" || state === "active")) {
          const reopened = await hookDecision(platform, { action: "reopen", ...target(hook) });
          if (!reopened.ok) failed(reopened.error);
        } else if (answer?.action === "yes") {
          const done = await call<LibraryHookChangeResult>(platform, "library_hooks.enable", {
            ...target(hook),
            fingerprint: detail.value.hook.fingerprint ?? "",
            confirmed: true,
          });
          if (!done.ok && done.error.code === "plan_expired") {
            note = "Le script a changé depuis son affichage : relisez-le avant de donner votre accord.";
            await reload();
            continue;
          }
          if (!done.ok) failed(done.error);
          else if (done.value.hook.state === "enabled") dsNotify("Protection installée. Elle agit dès la prochaine session.", "success");
          else dsNotify("Votre accord est noté, mais la protection n'est pas encore installée.", "warning");
        } else return;
        return reload();
      }
    },
    restore: async (arg) => {
      const hook = find(arg);
      if (!hook || !facts) return;
      const absent = hookState(hook, facts) === "missing";
      if (!absent) {
        const sure = await syncConfirm(
          "Rétablir la version approuvée ?",
          `<p>Le script de « ${esc(titleOf(hook))} » a été changé sur cet ordinateur, sans votre accord. Il s'exécute dans sa version modifiée tant que vous ne le rétablissez pas.</p><p>La version modifiée est gardée dans les copies de sécurité.</p>`,
          "Rétablir la version approuvée",
        );
        if (!sure) return;
      }
      const done = await hookDecision(platform, { action: "restore", ...target(hook) });
      await reload();
      if (!done.ok) return failed(done.error);
      const now = find(arg);
      const settled = now && facts && !["changed", "missing"].includes(hookState(now, facts));
      if (settled) dsNotify(absent ? "Protection réinstallée." : "La version approuvée est de retour.", "success");
      else dsNotify("La protection n'a pas pu être réinstallée. Fermez les programmes qui utilisent ses fichiers, puis réessayez.", "danger");
    },
    disable: async (arg) => {
      const hook = find(arg);
      if (!hook) return;
      const place = hook.workspace_id ? `dans le projet « ${projectName(facts!, hook.workspace_id)} »` : "sur cet ordinateur";
      const sure = await syncConfirm(
        "Désactiver cette protection ?",
        `<p>« ${esc(titleOf(hook))} » ne surveillera plus les IA ${esc(place)}. ${hook.mode === "blocking" ? "Une IA pourra faire ce qu'elle empêchait, sans être arrêtée." : "Une IA ne recevra plus ses avertissements."}</p><p>Vous pourrez la réactiver ici.</p>`,
        "Désactiver la protection",
        { cancel: "Garder active", danger: true },
      );
      if (!sure) return;
      if (await disable(hook)) dsNotify("Protection désactivée.", "success");
      await reload();
    },
  });

  if (platform.mode !== "desktop") return page.paint(HEADER() + webOnly());
  page.paint(HEADER() + loading("Lecture des protections…"));
  await show(joinSyncFacts(platform));
  // Le démon traite une demande à la fois : ce contrôle, long, passe après l'affichage.
  void previewSetup(platform)
    .catch(() => null)
    .then((plan) => {
      const setup = plan?.ok ? plan.value : null;
      codex = (setup?.harnesses ?? []).some((tool) => tool.harness === "codex" && tool.detected);
      guard = (setup?.hooks ?? []).find((item) => item.kind === "guard")?.state ?? null;
      page.paintLate(paint);
    });
}
