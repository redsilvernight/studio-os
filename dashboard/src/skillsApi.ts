/**
 * Skills Library state on this machine (P1 `skills.check`, read-only).
 *
 * The Dashboard only asks the Desktop which Studio Library skills are current
 * in the two global skill directories; it never reads or writes a skill file.
 */
import type { Platform } from "./platform";
import type {
  SkillHarnessTarget,
  SkillSyncState,
  SkillSyncStatusState,
  SkillsApplyResult,
  SkillsCheckResult,
  SkillsPreviewResult,
  SkillsSyncStatus,
  SkillResolution,
  LocalError,
} from "./platform/generated/local-contracts.generated";
import { call, harnessErrorMessage, type HarnessOutcome } from "./harnessApi";

export type { SkillHarnessTarget, SkillSyncState, SkillsCheckResult };

export function checkSkills(platform: Platform): Promise<HarnessOutcome<SkillsCheckResult>> {
  return call(platform, "skills.check", {});
}

export const SKILL_STATE_LABELS: Record<SkillSyncState, string> = {
  current: "À jour",
  missing: "Absent",
  outdated: "Obsolète",
  locally_modified: "Modifié localement",
};

export const SKILL_STATE_TONES: Record<SkillSyncState, "success" | "warning" | "danger" | "neutral"> = {
  current: "success",
  missing: "neutral",
  outdated: "warning",
  locally_modified: "danger",
};

export const SKILL_TARGET_LABELS: Record<SkillHarnessTarget, string> = {
  agents: "Dossier partagé",
  assistant: "Dossier de l'assistant",
};

export type { SkillsApplyResult, SkillsPreviewResult, SkillsSyncStatus, SkillSyncStatusState, SkillResolution };

export function getSkillsSyncStatus(platform: Platform): Promise<HarnessOutcome<SkillsSyncStatus>> {
  return call(platform, "skills.status", {});
}

export function previewSkills(platform: Platform): Promise<HarnessOutcome<SkillsPreviewResult>> {
  return call(platform, "skills.preview", {});
}

export function skillsPreviewErrorMessage(error: LocalError): string {
  if (error.code === "secret_absent" || error.code === "secret_revoked") {
    return "Impossible de charger les versions : reconnectez cet appareil à Studi'OS.";
  }
  if (error.code === "internal_error") {
    return error.retryable
      ? "Impossible de charger les versions du studio : le serveur est temporairement indisponible ou trop sollicité. Patientez un instant puis réessayez."
      : "Impossible de charger les versions de la Library. Réessayez ; si le problème persiste, consultez les diagnostics de l'assistant local.";
  }
  if (["daemon_unavailable", "capability_missing", "not_supported", "permission_denied"].includes(error.code)) {
    return `Impossible de charger les versions. ${harnessErrorMessage(error)}`;
  }
  return "Impossible de charger les versions. Vérifiez la connexion puis réessayez.";
}

/** A refused apply: what blocked it, on which file, and what to do next. */
export function skillsApplyErrorMessage(error: LocalError): string {
  const { reason, stable_key: key, file, other_file: other, limit } = error.details ?? {};
  switch (reason) {
    case "content_too_long":
      return `« ${key} » n'a pas été publié : ${file ? `le fichier ${file} dépasse` : "ses fichiers annexes dépassent ensemble"} la limite de ${Number(limit).toLocaleString("fr-FR")} caractères. Raccourcissez ${file ? "ce fichier" : "ces fichiers"}, puis refaites vos choix. Rien n'a été modifié.`;
    case "copies_differ":
      return `« ${key} » n'a pas été publié : vos deux copies du même fichier sont différentes (~/${file} et ~/${other}). Rendez-les identiques, puis refaites vos choix. Rien n'a été modifié.`;
    case "file_not_utf8":
      return `« ${key} » n'a pas été publié : le fichier ~/${file} n'est pas un texte UTF-8. Réenregistrez-le en UTF-8 ou prenez la version du studio. Rien n'a été modifié.`;
    case "preview_changed":
      return "Rien n'a été appliqué : des versions ont changé depuis la comparaison. La liste vient d'être relue : comparez de nouveau les versions, puis refaites vos choix.";
  }
  const message = harnessErrorMessage(error);
  return error.code === "invalid_request" ? `${message} La liste vient d'être relue : comparez de nouveau les versions, puis refaites vos choix.` : message;
}

export function applySkills(platform: Platform, selection: boolean | readonly SkillResolution[] = false): Promise<HarnessOutcome<SkillsApplyResult>> {
  const payload = typeof selection === "boolean"
    ? selection ? { confirm: true, overwrite: true } : { confirm: true }
    : { confirm: true, resolutions: [...selection] };
  return call(platform, "skills.apply", payload);
}

export function configureSkillsSync(platform: Platform, autoSync: boolean): Promise<HarnessOutcome<SkillsSyncStatus>> {
  return call(platform, "skills.configure", { auto_sync: autoSync });
}

export const SYNC_STATE_LABELS: Record<SkillSyncStatusState, string> = {
  in_progress: "Savoir-faire : synchronisation…",
  up_to_date: "Savoir-faire à jour",
  updated: "Savoir-faire mis à jour",
  update_pending: "Savoir-faire : mise à jour disponible",
  conflicts: "Savoir-faire : choix à faire",
  not_synced: "Savoir-faire non synchronisé",
  disabled: "Savoir-faire : synchro désactivée",
};

export const SYNC_STATE_LEVELS: Record<SkillSyncStatusState, "ok" | "info" | "warn" | "error"> = {
  in_progress: "info",
  up_to_date: "ok",
  updated: "ok",
  update_pending: "info",
  conflicts: "warn",
  not_synced: "warn",
  disabled: "info",
};

/** Message fixe : jamais le texte brut du démon (aucun chemin ni contenu de skill). */
export const SYNC_STATE_MESSAGES: Record<SkillSyncStatusState, string> = {
  in_progress: "Le savoir-faire du studio (compétences, règles, profils d'agent) se synchronise.",
  up_to_date: "Les compétences, règles et profils d'agent du studio sont à jour sur cet appareil.",
  updated: "Des compétences, règles ou profils d'agent du studio ont été ajoutés ou mis à jour sur cet appareil.",
  update_pending: "Une nouvelle version du savoir-faire du studio est disponible. Rien n'est écrit sur cet appareil avant votre confirmation.",
  conflicts:
    "Vous avez modifié certaines compétences, règles ou profils d'agent : rien n'a été écrasé. Choisissez la version à garder pour chacun.",
  not_synced:
    "La synchronisation n'a pas abouti (hors ligne, non connecté ou erreur). Elle sera retentée tant que l'application est ouverte.",
  disabled: "La synchronisation automatique est désactivée sur cet appareil.",
};

/** Synchro automatique active : rien à confirmer, la mise à jour attend seulement des fichiers occupés. */
export function awaitsFiles(status: SkillsSyncStatus): boolean {
  return status.state === "update_pending" && status.auto_sync_enabled;
}

/** Textes fixes du démon (`skills_bridge.py`), reconnus pour en choisir la formulation, jamais affichés. */
const FILES_IN_USE = "Some files are in use";
const DAEMON_NOTICES: [string, string][] = [
  ["Some Library items are invalid", "Certains éléments du studio sont mal formés : ils n'ont pas été installés. Les autres ont suivi normalement."],
  ["Some approved hooks are missing", "Un hook approuvé n'apparaît plus dans la réponse du studio : il reste actif sur cet appareil."],
];

export function syncStateMessage(status: SkillsSyncStatus): string {
  if (!awaitsFiles(status)) return SYNC_STATE_MESSAGES[status.state];
  return status.error_message?.startsWith(FILES_IN_USE)
    ? "Une mise à jour du savoir-faire attend que des fichiers utilisés par un autre programme se libèrent. Elle se terminera toute seule."
    : "Une mise à jour du savoir-faire va reprendre : une autre synchronisation était en cours ou un fichier venait de changer. Elle se terminera toute seule.";
}

export function syncNotices(status: SkillsSyncStatus): string[] {
  return DAEMON_NOTICES.filter(([text]) => status.error_message?.includes(text)).map(([, notice]) => notice);
}
