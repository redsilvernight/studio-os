/** Un poste synchronisé, tel que le daemon le décrit : une réponse par commande, à surcharger par test. */
import type {
  LibraryHooksListResult,
  LibraryHookSummary,
  SkillsSyncStatus,
  SyncItem,
  SyncMigrationPreview,
  SyncOverview,
  SyncPending,
  SyncProject,
} from "../platform/generated/local-contracts.generated";

/** Contrôle récent : au-delà d'un jour, les écrans disent qu'il est ancien. */
const AT = new Date(Date.now() - 5 * 60_000).toISOString();
export const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

export const syncItem = (stable_key: string, over: Partial<SyncItem> = {}): SyncItem => ({
  kind: "skill",
  stable_key,
  title: stable_key,
  origin: "studio",
  version: 3,
  state: "current",
  tools: ["claude", "codex"],
  mode: "link",
  ...over,
});

export const syncProject = (over: Partial<SyncProject> = {}): SyncProject => ({
  workspace_id: PROJECT_ID,
  project_id: "22222222-2222-4222-8222-222222222222",
  name: "Boutique",
  items: [
    { kind: "rule", stable_key: "conventions" },
    { kind: "skill", stable_key: "relire", installed_as: "relire-boutique", replaces_common: true },
  ],
  checkouts: [
    { name: "boutique", main: true, protected: true, current: true },
    { name: "menu", main: false, protected: true, current: true },
  ],
  files: [
    { path: ".claude/rules/conventions.md", kind: "rule", state: "current", checkouts: ["boutique", "menu"] },
    { path: ".agents/skills/relire-boutique/SKILL.md", kind: "skill", state: "current", checkouts: ["boutique", "menu"] },
  ],
  ignored: [],
  notices: [],
  ...over,
});

export const syncHook = (stable_key: string, over: Partial<LibraryHookSummary> = {}): LibraryHookSummary => ({
  stable_key,
  origin: "studio",
  title: stable_key,
  description: "Empêche une IA d'effacer du travail partagé.",
  version: 2,
  trigger: "pre_tool",
  state: "enabled",
  installed: true,
  fingerprint: "f".repeat(64),
  approved_version: 2,
  ...over,
});

export const syncStatus = (over: Partial<SkillsSyncStatus> = {}): SkillsSyncStatus => ({
  state: "up_to_date",
  last_check: AT,
  last_successful_sync: AT,
  auto_sync_enabled: true,
  ...over,
});

export const syncState = (over: Partial<SyncOverview> = {}): SyncOverview => ({
  auto_link: true,
  auto_sync: true,
  checked_at: AT,
  items: [
    syncItem("core", { kind: "rule", title: "Règles de base", origin: "platform" }),
    syncItem("relire", { title: "Relire un texte" }),
    syncItem("ton", { title: "Mon ton", origin: "user", replaces: "studio" }),
  ],
  projects: [syncProject()],
  backups: [{ backup_id: "b1", created_at: AT, files: ["skills/relire/SKILL.md"] }],
  changes: [],
  ...over,
});

export const syncPreview = (over: Partial<SyncMigrationPreview> = {}): SyncMigrationPreview => ({
  fingerprint: "a".repeat(64),
  steps: [
    { folder: "boutique", path: ".agents/skills/relire/SKILL.md", action: "create" },
    { folder: "boutique", path: ".claude/skills/relire", action: "remove", reason: "fourni par le poste" },
    { folder: null, path: ".claude/rules/core.md", action: "replace" },
    { folder: "boutique", path: ".claude/rules/maison.md", action: "keep", reason: "modifié, ou jamais écrit par Studi'OS" },
    { folder: "boutique", path: ".claude/rules/git-flow.md", action: "keep", reason: "suivi par Git : il doit d'abord sortir de l'index" },
  ],
  total: 5,
  writes: 3,
  entry_files: ["AGENTS.md"],
  findings: [],
  undo_available: false,
  ...over,
});

export interface SyncAnswers {
  "sync.overview": SyncOverview;
  "skills.status": SkillsSyncStatus;
  "library_hooks.list": LibraryHooksListResult;
  "sync.pending": SyncPending;
  [command: string]: unknown;
}

/** Une réponse `{ error: code }` est rendue comme un refus du daemon. */
export const syncAnswers = (over: Partial<SyncAnswers> = {}): SyncAnswers => ({
  "sync.overview": syncState(),
  "skills.status": syncStatus(),
  "library_hooks.list": { hooks: [syncHook("gardien", { title: "Gardien des branches" })], errors: [], checked_at: AT },
  "sync.pending": { waiting: 0, failed: 0, sendings: [], other_accounts: 0, legacy: 0 },
  ...over,
});
