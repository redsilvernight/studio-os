/**
 * Synchronisation de cet ordinateur : appels du pont local et textes d'erreur.
 * Aucun chemin, code technique ni message brut du démon n'atteint l'écran.
 */
import type { Platform } from "./platform";
import type {
  LocalError,
  ProjectProjectionsApplyResult,
  SyncAutoLinkRequest,
  SyncChangeResult,
  SyncComparison,
  SyncHookDecisionRequest,
  SyncLegacyActionRequest,
  SyncMigrationPreview,
  SyncOverview,
  SyncPending,
  SyncPendingActionRequest,
  SyncResolveRequest,
  SyncState,
  SyncTarget,
} from "./platform/generated/local-contracts.generated";
import { call, harnessErrorMessage, type HarnessOutcome } from "./harnessApi";

type Kind = "skill" | "rule" | "agent";
type Outcome<T> = Promise<HarnessOutcome<T>>;

export const syncOverview = (platform: Platform): Outcome<SyncOverview> => call(platform, "sync.overview", {});
export const syncCompare = (platform: Platform, target: SyncTarget): Outcome<SyncComparison> =>
  call(platform, "sync.compare", { target });
export const syncResolve = (
  platform: Platform,
  target: SyncTarget,
  choice: SyncResolveRequest["choice"],
  previewHash: string,
): Outcome<SyncChangeResult> =>
  call(platform, "sync.resolve", { target, choice, preview_hash: previewHash, confirmed: true });
export const syncRevert = (platform: Platform, kind: Kind, stableKey: string, previewHash: string): Outcome<SyncChangeResult> =>
  call(platform, "sync.revert", { kind, stable_key: stableKey, preview_hash: previewHash, confirmed: true });
export const syncRestore = (platform: Platform, backupId: string): Outcome<SyncChangeResult> =>
  call(platform, "sync.restore", { backup_id: backupId, confirmed: true });
export const migrationPreview = (platform: Platform, workspaceId: string): Outcome<SyncMigrationPreview> =>
  call(platform, "sync.migration_preview", { workspace_id: workspaceId });
export const migrationApply = (platform: Platform, workspaceId: string, fingerprint: string): Outcome<SyncChangeResult> =>
  call(platform, "sync.migration_apply", { workspace_id: workspaceId, fingerprint, confirmed: true });
export const migrationUndo = (platform: Platform, workspaceId: string): Outcome<SyncChangeResult> =>
  call(platform, "sync.migration_undo", { workspace_id: workspaceId, confirmed: true });
export const syncPending = (platform: Platform): Outcome<SyncPending> => call(platform, "sync.pending", {});
export const pendingAction = (
  platform: Platform,
  request: Omit<SyncPendingActionRequest, "confirmed">,
): Outcome<SyncPending> => call(platform, "sync.pending_action", { ...request, confirmed: true });
export const legacyAction = (platform: Platform, request: SyncLegacyActionRequest): Outcome<SyncChangeResult> =>
  call(platform, "sync.legacy_action", { ...request });
export const setAutoLink = (platform: Platform, enabled: boolean): Outcome<SyncAutoLinkRequest> =>
  call(platform, "sync.auto_link", { enabled });
export const hookDecision = (platform: Platform, request: SyncHookDecisionRequest): Outcome<SyncChangeResult> =>
  call(platform, "sync.hook_decision", { ...request });

const REASONS: Record<string, string> = {
  refused: "Cette action n'est plus possible : l'élément a changé depuis. Vérifiez de nouveau, puis recommencez.",
  preview_changed: "Quelque chose a changé depuis l'affichage. Rien n'a été modifié : relisez, puis recommencez.",
  copies_differ: "Vos copies de cet élément sont différentes entre elles. Rendez-les identiques, puis recommencez. Rien n'a été modifié.",
  file_not_utf8: "L'application n'arrive pas à lire le texte d'un de vos fichiers. Ouvrez-le dans votre éditeur, réenregistrez-le en texte simple, puis recommencez. Rien n'a été modifié.",
  project_paused:
    "Les mises à jour de ce projet sont en pause. Rien n'a été publié ni modifié : reprenez-les depuis la page du projet, puis recommencez.",
  content_too_long: "Votre version est trop longue pour être publiée. Raccourcissez-la, puis recommencez. Rien n'a été modifié.",
  changed_since: "Des fichiers ont été modifiés depuis cette copie de sécurité. Rien n'a été restauré, pour ne pas écraser ce travail.",
  migration_refused: "L'opération s'est arrêtée avant la fin. Les fichiers déjà changés ont une copie de sécurité : relisez l'aperçu, à jour, puis recommencez.",
};

export function syncErrorMessage(error: LocalError | null | undefined): string {
  const reason = error?.details?.["reason"];
  return (typeof reason === "string" ? REASONS[reason] : undefined) ?? harnessErrorMessage(error);
}

/** Refus « périmé » : l'écran relit et repose la question au lieu d'échouer. */
export const isStale = (error: LocalError): boolean => error.details?.["reason"] === "preview_changed";

export const KIND_LABELS: Record<string, string> = {
  skill: "Savoir-faire",
  rule: "Règle",
  agent: "Agent",
  hook: "Protection",
  other: "Fichier",
};

/** Refus d'un projet en pause : la reprise se fait depuis sa page. */
export const isPaused = (error: LocalError): boolean => error.details?.["reason"] === "project_paused";

/** Un état qui demande une réponse de la personne. */
export const needsChoice = (state: SyncState): boolean =>
  state === "modified" || state === "unknown" || state === "unreadable";
export const isPendingInstall = (state: SyncState): boolean => state === "missing" || state === "outdated";

/** Installe ce qui attend dans un projet dont la mise à jour automatique est arrêtée. */
export const applyProject = (platform: Platform, workspaceId: string): Outcome<ProjectProjectionsApplyResult> =>
  call(platform, "project_projections.apply", { workspace_id: workspaceId, confirmed: true });
