import type { StudioClient } from "./api";
import { fetchIdentity } from "./identityApi";
import { listAllLibraryResources, type LibraryResource } from "./libraryApi";
import { libraryKindHref } from "./libraryFormat";
import type { SyncItem } from "./platform/generated/local-contracts.generated";

const SCOPE_ORDER = ["user", "studio", "platform"];

/** Miroir de `_apply_shadowing` du démon, sans portée projet : la synchro globale n'en projette aucune. */
export function effectiveResource(
  rows: readonly LibraryResource[],
  stableKey: string,
  userId: string | null,
): LibraryResource | null {
  let candidates = rows.filter((row) => row.stable_key === stableKey && SCOPE_ORDER.includes(row.scope)
    && (row.scope !== "user" || row.owner_user_id === userId));
  if (candidates.some((row) => row.scope === "platform")) candidates = candidates.filter((row) => row.active_version !== 0);
  const live = candidates.filter((row) => !(row.scope === "user" && row.status === "deprecated"));
  if (live.length) candidates = live;
  return candidates.sort((a, b) => SCOPE_ORDER.indexOf(a.scope) - SCOPE_ORDER.indexOf(b.scope))[0] ?? null;
}

export async function skillContentHref(client: StudioClient, kind: SyncItem["kind"], stableKey: string): Promise<string | null> {
  const libraryKind = kind === "agent" ? "agent_definition" : kind;
  const rows = await listAllLibraryResources(client, { kind: libraryKind });
  const userId = rows.some((row) => row.scope === "user") ? (await fetchIdentity(client))?.user_id : null;
  if (userId === undefined) return null;
  const match = effectiveResource(rows, stableKey, userId);
  return match ? libraryKindHref(libraryKind, match.id) : null;
}
