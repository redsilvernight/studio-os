/** Suivi du savoir-faire sur ce poste (`skills.*` du pont) : lecture, passe de synchronisation, réglage. */
import type { Platform } from "./platform";
import type {
  SkillsApplyResult,
  SkillsCheckResult,
  SkillsSyncStatus,
} from "./platform/generated/local-contracts.generated";
import { call, type HarnessOutcome } from "./harnessApi";

export type { SkillsSyncStatus };

export function checkSkills(platform: Platform): Promise<HarnessOutcome<SkillsCheckResult>> {
  return call(platform, "skills.check", {});
}

export function getSkillsSyncStatus(platform: Platform): Promise<HarnessOutcome<SkillsSyncStatus>> {
  return call(platform, "skills.status", {});
}

/** Installe ce qui manque ou a vieilli ; un fichier modifié à la main n'est jamais écrasé. */
export function applySkills(platform: Platform): Promise<HarnessOutcome<SkillsApplyResult>> {
  return call(platform, "skills.apply", { confirm: true });
}

export function configureSkillsSync(platform: Platform, autoSync: boolean): Promise<HarnessOutcome<SkillsSyncStatus>> {
  return call(platform, "skills.configure", { auto_sync: autoSync });
}
