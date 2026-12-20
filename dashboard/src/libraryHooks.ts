import type { StudioClient } from "./api";
import { batchGetLibraryVersions, listLibraryResources, listLibraryVersions, type LibraryResource, type LibraryVersion } from "./libraryApi";

export interface HookVersionSummary {
  version: number;
  event: string;
  matcher: string | null;
  mode: string;
}

/** Contenu de liste d'une ressource : titre lisible (toutes familles) et résumé d'automatisme. */
export interface HookListContent {
  title: string | null;
  summary: HookVersionSummary | null;
  error?: string;
}

export interface IncomingHookDependency {
  resource: LibraryResource;
  sourceVersion: number;
  hookVersion: number;
}

export function hookVersionSummary(version: LibraryVersion): HookVersionSummary | null {
  const content = version.content;
  const mode = content["mode"] ?? "advisory";
  if (content["content_schema"] !== "studio.library.hook/v1" || typeof content["event"] !== "string" || typeof mode !== "string") return null;
  return {
    version: version.version,
    event: content["event"],
    matcher: typeof content["matcher"] === "string" ? content["matcher"] : null,
    mode,
  };
}

async function readVersions<T>(
  client: StudioClient,
  resources: LibraryResource[],
  convert: (resource: LibraryResource, versions: LibraryVersion[]) => T,
): Promise<{ values: Map<string, T>; errors: Map<string, string> }> {
  const values = new Map<string, T>();
  const errors = new Map<string, string>();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, resources.length) }, async () => {
    while (next < resources.length) {
      const resource = resources[next++]!;
      try {
        values.set(resource.id, convert(resource, await listLibraryVersions(client, resource.id)));
      } catch (error) {
        errors.set(resource.id, error instanceof Error ? error.message : String(error));
      }
    }
  }));
  return { values, errors };
}

type HookListEntry = { title: string | null; summary: HookListContent["summary"] };

const hookListEntry = (selected: LibraryVersion | undefined): HookListEntry =>
  ({ title: selected?.title?.trim() || null, summary: selected === undefined ? null : hookVersionSummary(selected) });

export async function loadHookListContent(client: StudioClient, resources: LibraryResource[]): Promise<Map<string, HookListContent>> {
  // Active hooks: one batch-get for every active version. Drafts have no
  // active pointer, so their latest version still needs a listing each.
  const active = resources.filter((resource) => resource.active_version > 0);
  const drafts = resources.filter((resource) => resource.active_version <= 0);
  const values = new Map<string, HookListEntry>();
  const errors = new Map<string, string>();
  if (active.length > 0) {
    try {
      const found = await batchGetLibraryVersions(client, active.map((resource) => ({ resource_id: resource.id, version: resource.active_version })));
      for (const resource of active) values.set(resource.id, hookListEntry(found.get(`${resource.id}:${resource.active_version}`)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const resource of active) errors.set(resource.id, message);
    }
  }
  const loaded = await readVersions(client, drafts, (_resource, versions) =>
    hookListEntry([...versions].sort((a, b) => b.version - a.version)[0]));
  loaded.values.forEach((value, id) => values.set(id, value));
  loaded.errors.forEach((message, id) => errors.set(id, message));
  return new Map(resources.map((resource) => [resource.id, {
    title: values.get(resource.id)?.title ?? null,
    summary: values.get(resource.id)?.summary ?? null,
    ...(errors.has(resource.id) ? { error: errors.get(resource.id)! } : {}),
  }]));
}

export async function loadIncomingHookDependencies(
  client: StudioClient,
  hook: LibraryResource,
): Promise<{ dependencies: IncomingHookDependency[]; errors: string[] }> {
  const resources: LibraryResource[] = [];
  for (const kind of ["agent_definition", "workflow"] as const) {
    let offset = 0;
    while (true) {
      const page = await listLibraryResources(client, { kind, limit: 100, offset });
      resources.push(...page);
      if (page.length < 100) break;
      offset += page.length;
    }
  }
  const loaded = await readVersions(client, resources, (resource, versions) => versions.flatMap((version) =>
    version.dependencies.filter((pin) => pin.kind === "hook" && pin.stable_key === hook.stable_key && (pin.relation === "uses_hook" || pin.relation == null))
      .map((pin) => ({ resource, sourceVersion: version.version, hookVersion: pin.version })),
  ));
  return { dependencies: [...loaded.values.values()].flat(), errors: [...loaded.errors.values()] };
}
