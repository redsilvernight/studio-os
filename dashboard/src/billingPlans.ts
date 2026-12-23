/**
 * Limites des plans Gratuit et Pro, pour la comparaison de l'écran Abonnement.
 *
 * Aucune route ne publie le catalogue (`GET .../entitlements` ne donne que le
 * plan du studio courant) : ces valeurs recopient `LIMIT_SEED` de la migration
 * 0052, et `billingPlans.test.ts` échoue si elles s'en écartent.
 *
 * shortcut: recopie testée, à remplacer par une route catalogue si les limites
 * deviennent modifiables sans migration.
 */
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** `null` = illimité, comme en base. */
export const PLAN_LIMITS = {
  storage_bytes: [2 * GIB, 25 * GIB],
  file_size_bytes: [100 * MIB, 5 * GIB],
  transfer_retention_days: [14, 90],
  event_retention_days: [30, 365],
  timeline_retention_days: [30, 365],
  usage_retention_days: [30, 365],
  vault_versions_per_note: [10, 200],
  snapshot_retention_days: [14, 90],
  members: [10, 25],
  machines: [5, null],
  projects: [50, null],
  studios_per_account: [2, 10],
  on_demand_backups_per_day: [0, 1],
  backup_daily_retention_days: [0, 30],
  sse_connections: [5, 50],
  requests_per_minute: [60, 600],
} as const satisfies Record<string, readonly [number, number | null]>;
