/** Hash routes (DOM-free so they stay unit-testable). */
import { isLibraryKindSlug, type LibraryKindSlug } from "./libraryFormat";
import { legacyHash } from "./routeAliases";
import type { ProjectTab } from "./views/projectDetail";

type ProjectConfigTab = "resources" | "locks" | "overrides";

export type Route =
  | { name: "dashboard" }
  | { name: "projects" }
  | { name: "project"; id: string; tab: ProjectTab; roadmapId?: string }
  | { name: "tasks" }
  | { name: "task"; id: string }
  | { name: "agents" }
  | { name: "agent"; id: string }
  | { name: "machines" }
  | { name: "accounts" }
  | { name: "account" }
  | { name: "usage" }
  | { name: "privacy" }
  | { name: "admin" }
  | { name: "adminMeasures" }
  | { name: "decisions" }
  | { name: "suggestions" }
  | { name: "transfers" }
  | { name: "vault" }
  | { name: "vaultDetail"; id: string }
  | { name: "vaultAtlas" }
  | { name: "library"; kind: LibraryKindSlug | null }
  | { name: "libraryDetail"; kind: LibraryKindSlug; id: string }
  | { name: "configRuntimes"; create?: boolean }
  | { name: "configRuntime"; id: string }
  | { name: "configBindings" }
  | { name: "configProject"; tab: ProjectConfigTab }
  | { name: "sync"; page: "home" | "protections" | "project" | "tidy" | "pending"; id?: string }
  | { name: "configApplication" }
  | { name: "configIntegrations"; workspaceId?: string }
  | { name: "workspaces" }
  | { name: "subscription" }
  | { name: "help" }
  | { name: "studios"; create?: boolean }
  | { name: "studioInvitations" }
  | { name: "invitationAccept"; token: string | null }
  | { name: "studioSuspended"; id: string }
  | { name: "studioData"; id: string }
  | { name: "onboarding" }
  | { name: "inspector"; stableKey: string | null }
  | { name: "designSystem" }
  | { name: "notFound"; hash: string };

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Hash inconnu → route 404 explicite (UI-2 : plus de repli silencieux). */
function notFound(hash: string): Route {
  return { name: "notFound", hash };
}

export function parseRoute(hash: string): Route {
  const parts = legacyHash(hash).replace(/\?.*$/, "").replace(/^#\/?/, "").split("/").filter((p) => p !== "");
  if (parts.length === 0) return { name: "dashboard" };
  if (parts[0] === "projects" && parts.length === 1) return { name: "projects" };
  if (parts[0] === "projects" && parts[1] !== undefined) {
    const tab: ProjectTab =
      parts[2] === "roadmap" ||
      parts[2] === "mission" ||
      parts[2] === "tasks" ||
      parts[2] === "claims" ||
      parts[2] === "activity" ||
      parts[2] === "history" ||
      parts[2] === "decisions" ||
      parts[2] === "members" ||
      parts[2] === "ai-integration"
        ? parts[2]
        : "overview";
    const roadmapId = tab === "roadmap" && parts.length === 4 && parts[3] !== undefined ? decode(parts[3]) : undefined;
    if (tab === "roadmap" && parts.length > 4) return notFound(hash);
    return roadmapId === undefined ? { name: "project", id: parts[1], tab } : { name: "project", id: parts[1], tab, roadmapId };
  }
  if (parts[0] === "tasks" && parts.length === 1) return { name: "tasks" };
  if (parts[0] === "tasks" && parts[1] !== undefined) return { name: "task", id: parts[1] };
  if (parts[0] === "agents" && parts.length === 1) return { name: "agents" };
  if (parts[0] === "agents" && parts.length === 2 && parts[1] !== undefined) {
    return { name: "agent", id: decode(parts[1]) };
  }
  if (parts[0] === "agents") return notFound(hash);
  if (parts[0] === "machines" && parts.length === 1) return { name: "machines" };
  if (parts[0] === "accounts" && parts.length === 1) return { name: "accounts" };
  if (parts[0] === "account" && parts.length === 1) return { name: "account" };
  if (parts[0] === "usage" && parts.length === 1) return { name: "usage" };
  if (parts[0] === "privacy" && parts.length === 1) return { name: "privacy" };
  if ((parts[0] === "administration" || parts[0] === "admin") && parts.length === 2 && parts[1] === "mesures") return { name: "adminMeasures" };
  if ((parts[0] === "administration" || parts[0] === "admin") && parts.length === 1) return { name: "admin" };
  if (parts[0] === "decisions" && parts.length === 1) return { name: "decisions" };
  if (parts[0] === "suggestions" && parts.length === 1) return { name: "suggestions" };
  if (parts[0] === "transfers" && parts.length === 1) return { name: "transfers" };
  if (parts[0] === "vault") {
    if (parts.length === 1) return { name: "vault" };
    if (parts.length === 2 && parts[1] === "atlas") return { name: "vaultAtlas" };
    if (parts.length === 2 && parts[1] !== undefined) return { name: "vaultDetail", id: decode(parts[1]) };
    return notFound(hash);
  }
  if (parts[0] === "library") {
    if (parts.length === 1) return { name: "library", kind: null };
    const kind = parts[1];
    if (kind !== undefined && isLibraryKindSlug(kind)) {
      if (parts.length === 2) return { name: "library", kind };
      if (parts.length === 3 && parts[2] !== undefined) {
        return { name: "libraryDetail", kind, id: decode(parts[2]) };
      }
    }
    return notFound(hash);
  }
  if (parts[0] === "configuration") {
    if (parts.length === 1) return { name: "configRuntimes" };
    if (parts[1] === "runtimes" && parts.length === 2) return { name: "configRuntimes" };
    if (parts[1] === "runtimes" && parts.length === 3 && parts[2] === "nouveau") {
      return { name: "configRuntimes", create: true };
    }
    if (parts[1] === "runtimes" && parts.length === 3 && parts[2] !== undefined) {
      return { name: "configRuntime", id: decode(parts[2]) };
    }
    if (parts[1] === "bindings" && parts.length === 2) return { name: "configBindings" };
    if (parts[1] === "application" && parts.length === 2) return { name: "configApplication" };
    if (parts[1] === "integrations" && parts.length === 2) return { name: "configIntegrations" };
    if (parts[1] === "integrations" && parts.length === 3 && parts[2] !== undefined) {
      return { name: "configIntegrations", workspaceId: decode(parts[2]) };
    }
    if (parts[1] === "sync") {
      if (parts.length === 2) return { name: "sync", page: "home" };
      if (parts.length === 3 && parts[2] === "protections") return { name: "sync", page: "protections" };
      if (parts.length === 3 && parts[2] === "envois") return { name: "sync", page: "pending" };
      if (parts[2] === "projets" && parts[3] !== undefined) {
        if (parts.length === 4) return { name: "sync", page: "project", id: decode(parts[3]) };
        if (parts.length === 5 && parts[4] === "rangement") return { name: "sync", page: "tidy", id: decode(parts[3]) };
      }
      return notFound(hash);
    }
    if (parts[1] === "hooks" && parts.length === 2) return { name: "sync", page: "protections" };
    if (parts[1] === "project" && parts.length <= 3) {
      const tab: ProjectConfigTab =
        parts[2] === "locks" || parts[2] === "overrides" ? parts[2] : "resources";
      return { name: "configProject", tab };
    }
    return notFound(hash);
  }
  if (parts[0] === "inspector") {
    if (parts.length === 1) return { name: "inspector", stableKey: null };
    if (parts.length === 2 && parts[1] !== undefined) {
      return { name: "inspector", stableKey: decode(parts[1]) };
    }
    return notFound(hash);
  }
  if (parts[0] === "workspaces" && parts.length === 1) return { name: "workspaces" };
  if (parts[0] === "abonnement" && parts.length === 1) return { name: "subscription" };
  if (parts[0] === "aide" && parts.length === 1) return { name: "help" };
  if (parts[0] === "studios") {
    if (parts.length === 1) return { name: "studios" };
    if (parts.length === 2 && parts[1] === "create") return { name: "studios", create: true };
    if (parts.length === 2 && parts[1] === "invitations") return { name: "studioInvitations" };
    if (parts.length === 3 && parts[1] !== undefined && parts[2] === "suspended") {
      return { name: "studioSuspended", id: decode(parts[1]) };
    }
    if (parts.length === 3 && parts[1] !== undefined && parts[2] === "data") {
      return { name: "studioData", id: decode(parts[1]) };
    }
    return notFound(hash);
  }
  if (parts[0] === "invitations" && parts[1] === "accept" && parts.length <= 3) {
    // Le lien d'acceptation ne porte que le jeton : tout le reste (studio,
    // invitant, rôle) est lu via POST /invitations/preview.
    return { name: "invitationAccept", token: parts[2] === undefined ? null : decode(parts[2]) };
  }
  if (parts[0] === "bienvenue" && parts.length === 1) return { name: "onboarding" };
  // L'ancien onglet Graph est fusionné dans le Vault : `#/graphs/*` mène à l'atlas.
  if (parts[0] === "graphs") return { name: "vaultAtlas" };
  if (parts[0] === "design-system" && parts.length === 1) return { name: "designSystem" };
  return notFound(hash);
}
