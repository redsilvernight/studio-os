/**
 * Caller identity (DEC-0110 / DEC-0121): `GET /auth/me` replaces the `email`
 * and `role` claims the dashboard JWT no longer carries. The role is a UI
 * hint only (which buttons to show); the server re-checks it on every write.
 * Cached per token, so a new login or a token change refetches it.
 */
import type { StudioClient } from "./api";
import { getToken } from "./auth";
import type { components } from "./openapi-schema";
import { resolveActiveStudioId } from "./studioContext";

export type AuthIdentity = components["schemas"]["AuthIdentity"];

let cached: { token: string; identity: Promise<AuthIdentity | null> } | null = null;

export function fetchIdentity(client: StudioClient): Promise<AuthIdentity | null> {
  const token = getToken();
  if (token === null) return Promise.resolve(null);
  if (cached !== null && cached.token === token) return cached.identity;
  const identity = client
    .GET("/api/v1/auth/me")
    .then((result) => (result.response.ok && result.data !== undefined ? result.data : null))
    .catch(() => null);
  cached = { token, identity };
  // Un échec n'est pas mis en cache : l'appel suivant relit l'identité.
  void identity.then((value) => {
    if (value === null && cached?.identity === identity) cached = null;
  });
  return identity;
}

export async function isAdminIdentity(client: StudioClient): Promise<boolean> {
  return (await fetchIdentity(client))?.role === "admin";
}

export const INTERNAL_STUDIO_ID = "00000000-0000-0000-0000-000000000001";

/** UI hint mirroring `authz.can_provision`: owner/admin of the active studio, or non-viewer account developer inside the internal studio only. A suspended studio is left to the server's 409. */
export async function canProvisionProjects(client: StudioClient): Promise<boolean> {
  const role = (await fetchIdentity(client))?.role;
  try {
    const { data } = await client.GET("/api/v1/studios");
    const activeId = resolveActiveStudioId(data ?? []);
    const active = data?.find((studio) => studio.id === activeId);
    if (role === "developer" && active?.id === INTERNAL_STUDIO_ID && active.role !== "viewer") return true;
    return active?.role === "owner" || active?.role === "admin";
  } catch {
    return false;
  }
}

export function resetIdentityCache(): void {
  cached = null;
}
