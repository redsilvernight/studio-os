/**
 * P12 — canonical Library client (P7/DEC-0071).
 *
 * Thin wrappers over the canonical HTTP routes; no business logic here. Every
 * replayable write sends a fresh client-generated `Idempotency-Key` (one per
 * logical attempt, never reused) and callers refetch after a mutation — the
 * server stays the only truth.
 */
import type { StudioClient } from "./api";
import { ApiError, parseErrorBody } from "./api";
import { newIdempotencyKey } from "./claimsApi";
import type { components } from "./openapi-schema";
import type { LibraryKind } from "./libraryFormat";

export type LibraryResource = components["schemas"]["LibraryResource"];
export type LibraryResourceCreate = components["schemas"]["LibraryResourceCreate"];
export type LibraryVersion = components["schemas"]["LibraryVersion"];
export type LibraryVersionCreate = components["schemas"]["LibraryVersionCreate"];
export type LibraryMergePreview = components["schemas"]["LibraryMergePreview"];
export type LibraryMergeApply = components["schemas"]["LibraryMergeApply"];
export type DependencyUpdates = components["schemas"]["DependencyUpdates"];
export type WorkProfilePackPreview = components["schemas"]["WorkProfilePackPreview"];
export type WorkProfilePackRequest = components["schemas"]["WorkProfilePackRequest"];
export type LibraryActivate = components["schemas"]["LibraryActivate"];
export type LibraryDeprecate = components["schemas"]["LibraryDeprecate"];
export type LibraryProjectLock = components["schemas"]["LibraryProjectLock"];
export type LibraryLockCreate = components["schemas"]["LibraryLockCreate"];

async function unwrap<T>(promise: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const result = await promise;
  if (result.response.ok) {
    if (result.data !== undefined) return result.data;
    throw new ApiError(parseErrorBody(result.response.status, result.error));
  }
  throw new ApiError(parseErrorBody(result.response.status, result.error));
}

export interface LibraryListQuery {
  kind?: LibraryKind;
  scope?: components["schemas"]["LibraryScope"];
  projectId?: string;
  limit?: number;
  offset?: number;
}

export function listLibraryResources(client: StudioClient, query: LibraryListQuery = {}): Promise<LibraryResource[]> {
  const params: { kind?: string; scope?: string; project_id?: string; limit?: number; offset?: number } = {};
  if (query.kind !== undefined) params.kind = query.kind;
  if (query.scope !== undefined) params.scope = query.scope;
  if (query.projectId !== undefined) params.project_id = query.projectId;
  if (query.limit !== undefined) params.limit = query.limit;
  if (query.offset !== undefined) params.offset = query.offset;
  return unwrap(client.GET("/api/v1/library", { params: { query: params } }));
}

/** Toutes les pages de `listLibraryResources` (pages de 100). */
export async function listAllLibraryResources(
  client: StudioClient,
  query: Omit<LibraryListQuery, "limit" | "offset"> = {},
): Promise<LibraryResource[]> {
  const all: LibraryResource[] = [];
  for (;;) {
    const page = await listLibraryResources(client, { ...query, limit: 100, offset: all.length });
    all.push(...page);
    if (page.length < 100) return all;
  }
}

export function getLibraryResource(client: StudioClient, resourceId: string): Promise<LibraryResource> {
  return unwrap(client.GET("/api/v1/library/{resource_id}", { params: { path: { resource_id: resourceId } } }));
}

export function listLibraryVersions(client: StudioClient, resourceId: string): Promise<LibraryVersion[]> {
  return unwrap(
    client.GET("/api/v1/library/{resource_id}/versions", { params: { path: { resource_id: resourceId } } }),
  );
}

/** Server cap per batch-get call (`LibraryVersionBatchGet`). */
const VERSION_BATCH_MAX = 500;

/**
 * Exact `(resource_id, version)` reads in one call per 500 pairs, instead of
 * one versions listing per resource. Map key: `${resource_id}:${version}`;
 * an absent key means `not_found`.
 */
export async function batchGetLibraryVersions(
  client: StudioClient,
  refs: { resource_id: string; version: number }[],
): Promise<Map<string, LibraryVersion>> {
  const found = new Map<string, LibraryVersion>();
  for (let start = 0; start < refs.length; start += VERSION_BATCH_MAX) {
    const result = await unwrap(client.POST("/api/v1/library/versions/batch-get", {
      body: { items: refs.slice(start, start + VERSION_BATCH_MAX) },
    }));
    for (const item of result.items) {
      if (item.status === "ok" && item.detail) found.set(`${item.resource_id}:${item.version}`, item.detail);
    }
  }
  return found;
}

export function getLibraryMergePreview(client: StudioClient, resourceId: string): Promise<LibraryMergePreview> {
  return unwrap(client.GET("/api/v1/library/{resource_id}/merge-preview", {
    params: { path: { resource_id: resourceId } },
  }));
}

export function applyLibraryMerge(
  client: StudioClient,
  resourceId: string,
  input: LibraryMergeApply,
  key: string = newIdempotencyKey(),
): Promise<LibraryResource> {
  return unwrap(
    client.POST("/api/v1/library/{resource_id}/merge-apply", {
      params: { path: { resource_id: resourceId }, header: { "Idempotency-Key": key } },
      body: input,
    }),
  );
}

export function previewDependencyUpdates(client: StudioClient, resourceId: string, version: number, offset = 0): Promise<DependencyUpdates> {
  return unwrap(client.GET("/api/v1/library/{resource_id}/versions/{version}/dependency-updates", {
    params: { path: { resource_id: resourceId, version }, query: { limit: 20, offset } },
  }));
}

export function previewWorkProfilePack(client: StudioClient, request: WorkProfilePackRequest): Promise<WorkProfilePackPreview> {
  return unwrap(client.POST("/api/v1/resolutions/work-profile-pack", { body: request }));
}

export function createLibraryResource(
  client: StudioClient,
  input: LibraryResourceCreate,
  key: string = newIdempotencyKey(),
): Promise<LibraryResource> {
  return unwrap(
    client.POST("/api/v1/library", { params: { header: { "Idempotency-Key": key } }, body: input }),
  );
}

export function createLibraryVersion(
  client: StudioClient,
  resourceId: string,
  input: LibraryVersionCreate,
  key: string = newIdempotencyKey(),
): Promise<LibraryVersion> {
  return unwrap(
    client.POST("/api/v1/library/{resource_id}/versions", {
      params: { path: { resource_id: resourceId }, header: { "Idempotency-Key": key } },
      body: input,
    }),
  );
}

export function activateLibraryVersion(
  client: StudioClient,
  resourceId: string,
  input: LibraryActivate,
  key: string = newIdempotencyKey(),
): Promise<LibraryResource> {
  return unwrap(
    client.POST("/api/v1/library/{resource_id}/activate", {
      params: { path: { resource_id: resourceId }, header: { "Idempotency-Key": key } },
      body: input,
    }),
  );
}

export function deprecateLibraryResource(
  client: StudioClient,
  resourceId: string,
  input: LibraryDeprecate,
  key: string = newIdempotencyKey(),
): Promise<LibraryResource> {
  return unwrap(
    client.POST("/api/v1/library/{resource_id}/deprecate", {
      params: { path: { resource_id: resourceId }, header: { "Idempotency-Key": key } },
      body: input,
    }),
  );
}

export function listLibraryLocks(client: StudioClient, projectId?: string): Promise<LibraryProjectLock[]> {
  return unwrap(
    client.GET("/api/v1/library-locks", {
      params: { query: projectId !== undefined ? { project_id: projectId } : {} },
    }),
  );
}

export function createLibraryLock(
  client: StudioClient,
  input: LibraryLockCreate,
  key: string = newIdempotencyKey(),
): Promise<LibraryProjectLock> {
  return unwrap(
    client.POST("/api/v1/library-locks", { params: { header: { "Idempotency-Key": key } }, body: input }),
  );
}

export function releaseLibraryLock(client: StudioClient, lockId: string): Promise<LibraryProjectLock> {
  return unwrap(
    client.DELETE("/api/v1/library-locks/{lock_id}", { params: { path: { lock_id: lockId } } }),
  );
}
