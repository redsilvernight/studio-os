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
import { activeStudioRole, getActiveStudio } from "./studioStore";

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

type AccountRole = Pick<AuthIdentity, "role">;

/* Indices UI miroirs de `services/api` (`authz.py`) : le rôle décisif est celui du studio actif ; le rôle de compte ne donne aucun droit de gestion (DEC-0382). */

/** `is_studio_manager` : owner/admin du studio actif (rôle inconnu : non). */
export function isStudioManager(): boolean {
  const role = activeStudioRole();
  return role === "owner" || role === "admin";
}

/** `ensure_can_write` : ni compte `readonly`, ni `viewer` du studio. */
export function canWriteStudio(identity: AccountRole | null | undefined): boolean {
  const role = activeStudioRole();
  return identity !== null && identity !== undefined && identity.role !== "readonly" && role !== null && role !== "viewer";
}

/** `can_provision` : owner/admin, ou compte developer non `viewer` du studio interne. */
export function canProvisionStudio(identity: AccountRole | null | undefined): boolean {
  const role = activeStudioRole();
  return isStudioManager() ||
    (identity?.role === "developer" && role !== null && role !== "viewer" && getActiveStudio()?.id === INTERNAL_STUDIO_ID);
}

/** Décisions et définitions de portée Studio : écriture + gestion du studio. */
export async function isAdminIdentity(client: StudioClient): Promise<boolean> {
  return canWriteStudio(await fetchIdentity(client)) && isStudioManager();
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
