/**
 * Application shell (UI-2, DEC-0079).
 *
 * AppShell : sidebar bleu nuit + topbar minimale + contenu principal.
 * Le shell est construit UNE fois (mountShell) ; render() ne remplace
 * que #view et synchronise l'état actif — jamais de reconstruction qui
 * fermerait le drawer ou perdrait le focus.
 *
 * Anti-race (arbitrage UI-2) : chaque render() prend un jeton
 * (renderGuard) et peint dans un nœud détaché ; seul le rendu encore
 * courant est attaché. Une ancienne route ne repeint jamais la courante.
 *
 * Routes : voir src/router.ts. #/reglages/avance/design-system = démo interne (aucune
 * entrée nav). Activity/Worklogs sortis de la nav (Activité reviendra
 * comme onglet projet en UI-4). Token : mémoire seule, déconnexion =
 * retour à l'écran de connexion.
 */
import { apiBaseUrl, createApiClient } from "./api";
import { checkUpdateAtStart, paintUpdateBanner, startPeriodicUpdateChecks } from "./updateAtStart";
import { loadActorNames, resetActorNames } from "./actorNames";
import { resolveApiUrl } from "./config";
import { clearToken, getToken, hasToken, setToken } from "./auth";
import { selectProject, subscribe, uiState } from "./store";
import { loadOnboardingState, onboardingRedirect } from "./onboarding/state";
import { loginOverlayHtml, renderLogin } from "./login";
import { PUBLIC_HASH, invitationHash, invitationNotice, publicHashScreen, readAccountLink, scrubbedPath } from "./accountLink";
import { renderPublicAccount, setInvitedEmail, type PublicScreen } from "./views/publicAccount";
import { probeProjectAccess, renderAwaitingAccess, type ProjectAccess } from "./views/awaitingAccess";
import { lazyView, renderViewLoadError, ViewLoadError } from "./lazyView";
import { forgetLocalIdentity } from "./localIdentity";
import { getPlatform } from "./platform";
import { getDesktopShell, paintShellStatus, prepareDesktop, setDesktopHooks } from "./desktopShell";
import { parseRoute } from "./router";
import { canonicalHash } from "./routeAliases";
import { bindShortcut, closePalette, isPaletteOpen, mountPalette, paletteEntries } from "./commandPalette";
import { applyUiMode, loadUiMode, switchUiMode, toggledUiMode, watchExpertMode } from "./uiMode";
import { applyThemeMode, loadThemeMode } from "./theme";
import { paintAccount, paintConnection, paintReviewCount, shellHtml, syncAuthState, syncNav, syncStudioSelector } from "./shell";
import { listStudios, probeServer, type StudiosClient } from "./studiosApi";
import {
  STUDIO_CHANGE_EVENT,
  activeStudioRole,
  getActiveStudio,
  selectStudio,
  setStudios,
  forgetStudioChoice,
} from "./studioStore";
import { dsSkeleton } from "./ds/ds";
import { createRenderGuard } from "./renderGuard";
import { syncSuspendedBanner } from "./studioSuspendedBanner";
import { LIVE_CHANGE_EVENT, startRealtimeConnection, whenVisible, type RealtimeConnection } from "./realtime";
import type { LiveState } from "./views/mission";
import { API_WRITE_EVENT, invalidateApiCache, setApiObserver } from "./apiEvents";
import { getActiveStudioId, STUDIO_STALE_EVENT } from "./studioContext";
import { fetchIdentity, resetIdentityCache } from "./identityApi";
import { SESSION_ENDED_NOTICE, createSessionEndHandler } from "./session";
import { configurePersistentSession, endPersistentSession, refreshSession, resumeSession } from "./persistentSession";
import type { components } from "./openapi-schema";
import "./ds/fonts.css";
import "./ds/tokens.css";
import "./ds/components.css";
import "./ds/lot1.css";
import "./shell.css";
import "./views/overview.css";
import "./views/projects.css";
import "./views/library.css";
import "./views/vault.css";
import "./views/admin.css";
import "./views/workspace.css";
import "./views/roadmap.css";
import "./views/decisions.css";
import "./styles.css";

type EventEnvelope = components["schemas"]["EventEnvelope"];

let fixtureRoadmapDataSource: ReturnType<typeof import("./roadmapData").createFixtureRoadmapDataSource> | undefined;

const renderGuard = createRenderGuard();
let shellListenersMounted = false;

// Only a granted access is remembered (per token): « none » is re-asked on
// every landing render so a newly added membership shows up at once.
let grantedForToken: string | null = null;

async function projectAccess(client: ReturnType<typeof createApiClient>): Promise<ProjectAccess> {
  const token = getToken();
  if (token !== null && token === grantedForToken) return "granted";
  const access = await probeProjectAccess(client);
  if (access === "granted") grantedForToken = token;
  return access;
}

type Route = ReturnType<typeof parseRoute>;
type LoadView = <T>(importer: () => Promise<T>) => Promise<T>;

/** Thrown once a render is obsolete (newer navigation or session ended) while its chunk was loading. */
class StaleRender extends Error {}

/**
 * Une vue = un chunk chargé à la demande (`lazyView`) : le chunk d'entrée ne
 * contient que le shell, le routeur et la connexion. Les URL (`#/…`, deep
 * links) et les rendus sont inchangés ; seul le moment du chargement du code
 * diffère. Les sources de roadmap (API ou fixture) ne servent qu'à la route
 * projet et suivent donc le même chunk.
 */
async function renderRoute(
  staging: HTMLElement,
  route: Route,
  ctx: { client: ReturnType<typeof createApiClient>; baseUrl: string; authed: boolean; load: LoadView },
): Promise<void> {
  const { client, baseUrl, authed, load } = ctx;
  switch (route.name) {
    case "projects":
      await (await load(() => import("./views/projects"))).renderProjects(staging, { client, authed });
      break;
    case "project": {
      const [{ renderProjectDetail, holdProjectTabs }, { createApiRoadmapDataSource }, { createFixtureRoadmapDataSource }] = await load(() =>
        Promise.all([import("./views/projectDetail"), import("./roadmapApi"), import("./roadmapData")]),
      );
      holdTabs = holdProjectTabs;
      // Authenticated sessions read the canonical P3 API; anonymous or
      // development sessions keep the session-local fixture (tests, offline).
      fixtureRoadmapDataSource ??= createFixtureRoadmapDataSource();
      await renderProjectDetail(
        staging,
        {
          client,
          authed,
          roadmapDataSource: authed ? createApiRoadmapDataSource(client) : fixtureRoadmapDataSource,
          live: () => liveState,
        },
        route.id,
        route.tab,
        route.roadmapId,
      );
      break;
    }
    case "tasks": {
      const { renderTasksInto } = await load(() => import("./views/tasks"));
      // Le périmètre projet se choisit dans le filtre visible de la page
      // (fiche 25) : plus de projet « sélectionné » caché.
      await renderTasksInto(staging, {
        client,
        authed,
        scopeLabel: "Tous les projets",
      });
      break;
    }
    case "task":
      await (await load(() => import("./views/taskDetail"))).renderTaskDetail(staging, { client, authed }, route.id);
      break;
    case "agents":
      await (await load(() => import("./views/agents"))).renderAgents(staging, { client, authed });
      break;
    case "agent":
      await (await load(() => import("./views/agents"))).renderAgentDetail(staging, { client, authed }, route.id);
      break;
    case "machines":
      await (await load(() => import("./views/machines"))).renderMachines(staging, { client, baseUrl, authed });
      break;
    case "accounts":
      await (await load(() => import("./views/accounts"))).renderAccounts(staging, { client, baseUrl, authed });
      break;
    case "account":
      await (await load(() => import("./views/myAccount"))).renderMyAccount(staging, { client, authed });
      break;
    case "usage":
      (await load(() => import("./views/subscription"))).renderSubscription(staging, activeStudioRole() ?? "member", {
        baseUrl,
        initialTab: "usage",
      });
      break;
    case "privacy":
      await (await load(() => import("./views/studioData"))).renderPrivacySettings(staging, { baseUrl, client, authed });
      break;
    case "admin":
      await (await load(() => import("./views/admin"))).renderAdmin(staging, { client, authed });
      break;
    case "adminMeasures":
      await (await load(() => import("./views/infraMeasures"))).renderInfraMeasures(staging, { client, authed });
      break;
    case "decisions":
      await (await load(() => import("./views/decisionsV2"))).renderDecisionsV2(staging, { client, authed });
      break;
    case "suggestions":
      await (await load(() => import("./views/suggestions"))).renderSuggestions(staging, { client, authed, platform: getPlatform() });
      break;
    case "transfers":
      await (await load(() => import("./views/transfers"))).renderTransfers(staging, { client, authed });
      break;
    case "vault":
      await (await load(() => import("./views/vault"))).renderVault(staging, { client, authed });
      break;
    case "vaultDetail":
      await (await load(() => import("./views/vault"))).renderVaultDetail(staging, { client, authed }, route.id);
      break;
    case "vaultAtlas":
      await (await load(() => import("./views/vaultAtlas"))).renderVaultAtlas(staging, { client, authed });
      break;
    case "library":
      await (await load(() => import("./views/library"))).renderLibrary(staging, { client, authed }, route.kind);
      break;
    case "libraryDetail":
      await (await load(() => import("./views/library"))).renderLibraryDetail(staging, { client, authed }, route.kind, route.id);
      break;
    case "configRuntimes":
      await (await load(() => import("./views/configuration"))).renderRuntimes(staging, { client, authed }, route.create === true);
      break;
    case "configRuntime":
      await (await load(() => import("./views/configuration"))).renderRuntimeDetail(staging, { client, authed }, route.id);
      break;
    case "configBindings":
      await (await load(() => import("./views/configuration"))).renderBindings(staging, { client, authed });
      break;
    case "configApplication":
      await (await load(() => import("./views/application"))).renderApplication(staging);
      break;
    case "configIntegrations":
      await (await load(() => import("./views/integrations"))).renderIntegrations(staging, route.workspaceId);
      break;
    case "workspaces":
      await (await load(() => import("./views/workspacesPage"))).renderWorkspaces(staging, getPlatform(), { client, authed });
      break;
    case "subscription":
      (await load(() => import("./views/subscription"))).renderSubscription(staging, getActiveStudio()?.role ?? "member", { baseUrl });
      break;
    case "help":
      (await load(() => import("./views/help"))).renderHelp(staging);
      break;
    case "studios":
      (await load(() => import("./views/studioPicker"))).renderStudioPicker(staging, { baseUrl, authed }, route.create === true);
      break;
    case "studioInvitations":
      await (await load(() => import("./views/studioInvitations"))).renderStudioInvitations(staging, { client, baseUrl, authed });
      break;
    case "invitationAccept":
      await (await load(() => import("./views/studioInvitations"))).renderInvitationAccept(staging, { baseUrl }, route);
      break;
    case "studioSuspended":
      await (await load(() => import("./views/studioSuspended"))).renderStudioSuspended(staging, { baseUrl, authed }, route.id);
      break;
    case "studioData":
      await (await load(() => import("./views/studioData"))).renderStudioData(staging, { baseUrl, client, authed }, route.id);
      break;
    case "onboarding":
      await (await load(() => import("./onboarding/view"))).renderOnboarding(staging, getPlatform());
      break;
    case "sync":
      if (route.page === "protections") await (await load(() => import("./views/syncProtections"))).renderSyncProtections(staging);
      else if (route.page === "project") await (await load(() => import("./views/syncProject"))).renderSyncProject(staging, route.id ?? "");
      else if (route.page === "tidy") await (await load(() => import("./views/syncTidy"))).renderSyncTidy(staging, route.id ?? "");
      else if (route.page === "pending") await (await load(() => import("./views/syncPending"))).renderSyncPending(staging);
      else await (await load(() => import("./views/sync"))).renderSyncHome(staging);
      break;
    case "configProject":
      await (await load(() => import("./views/configuration"))).renderProjectConfig(staging, { client, authed }, route.tab);
      break;
    case "inspector":
      await (await load(() => import("./views/inspector"))).renderInspector(staging, { client, authed, stableKey: route.stableKey });
      break;
    case "designSystem":
      (await load(() => import("./views/designSystem"))).renderDesignSystem(staging);
      break;
    case "notFound":
      (await load(() => import("./views/notFound"))).renderNotFound(staging, route.hash);
      break;
    case "dashboard":
    default:
      await (await load(() => import("./views/overview"))).renderOverview(staging, { client, baseUrl, authed });
      break;
  }
}

/** Route dont le contenu est affiché ; `null` tant qu'un squelette tient la place. */
let paintedRoute: string | null = null;

/** Fourni par la page projet, une fois son chunk chargé. */
let holdTabs: typeof import("./views/projectDetail").holdProjectTabs | undefined;

/**
 * Retour immédiat d'une navigation : navigation active et squelette. Nœud neuf,
 * pour que l'ancienne vue n'écrive plus à l'écran ; un squelette déjà en place
 * reste (ni clignotement, ni seconde annonce). D'un onglet à l'autre d'un même
 * projet, l'en-tête et les onglets restent : seul le panneau attend.
 */
function showSkeleton(route: Route): void {
  paintedRoute = null;
  paintNav(route);
  const old = document.getElementById("view");
  if (old === null) return;
  const held = route.name === "project" && holdTabs?.(old, route.id, route.tab);
  if (old.hasAttribute("aria-busy") && (held || !old.querySelector(".workspace"))) return;
  const pending = document.createElement("main");
  pending.id = "view";
  pending.tabIndex = -1;
  pending.setAttribute("aria-busy", "true");
  if (held) pending.append(...old.childNodes);
  else pending.innerHTML = dsSkeleton(4);
  old.replaceWith(pending);
}

async function render(): Promise<void> {
  const my = renderGuard.next();
  // Ancienne adresse (lien partagé, favori) : réécrite sans entrée d'historique.
  if (publicHashScreen(location.hash) !== null) history.replaceState(null, "", "#/");
  const canonical = canonicalHash(location.hash);
  if (canonical !== location.hash && parseRoute(location.hash).name !== "notFound") history.replaceState(null, "", canonical);
  const route = parseRoute(location.hash);
  // Le flux temps réel (et l'état « direct perdu » de Mission Control) suit le
  // projet affiché, sans toucher à la sélection globale.
  displayedProjectId = route.name === "project" ? route.id : null;
  syncRealtimeConnection();
  // Premier lancement (Desktop seul) : l'assistant de configuration est
  // prioritaire tant qu'il n'est pas terminé ; la reprise revalide l'état
  // réel au lieu de supposer l'étape mémorisée encore valide.
  if (getDesktopShell() !== null) {
    const redirect = onboardingRedirect(
      loadOnboardingState().status,
      route.name === "onboarding",
    );
    if (redirect !== null) {
      location.hash = redirect;
      return;
    }
  }
  // Route nouvelle seulement : un re-rendu de la page affichée garde son contenu.
  const routeKey = JSON.stringify(route);
  const navigating = routeKey !== paintedRoute;
  if (navigating) showSkeleton(route);
  const baseUrl = resolveApiUrl(apiBaseUrl());
  const client = createApiClient(baseUrl);
  const authed = hasToken();
  const staging = document.createElement("main");
  try {
    // Le choix de studio n'attend rien : son squelette doit apparaître tout de suite.
    const needsContext = authed && route.name !== "studios";
    if (needsContext) await loadActorNames(client);
    // Studio pas encore connu : la vue attend la liste plutôt que de se peindre
    // sans lui (« Aucun studio », droits d'un autre rôle) puis d'être repeinte.
    if (needsContext && getActiveStudio() === null) await studiosLoaded;
    if (!renderGuard.isCurrent(my)) return;
    // A5 : un compte actif sans aucun projet voit « En attente d'accès » à
    // l'Accueil plutôt qu'un tableau de bord vide (#/projets garde l'état
    // vide explicite A0).
    const awaiting = authed && route.name === "dashboard" && (await projectAccess(client)) === "none";
    if (awaiting) {
      renderAwaitingAccess(staging, () => void render(), client);
    } else {
      // Le chunk arrive après un délai : une navigation plus récente ou une
      // session terminée entre-temps (401 → écran de connexion) ne doit plus
      // déclencher les appels API de la vue.
      const load: LoadView = async (importer) => {
        const module = await lazyView(importer);
        if (!renderGuard.isCurrent(my) || (authed && !hasToken())) throw new StaleRender();
        return module;
      };
      await renderRoute(staging, route, { client, baseUrl, authed, load });
    }
  } catch (error) {
    if (error instanceof StaleRender) return;
    if (!(error instanceof ViewLoadError)) {
      // Sans contenu à garder, l'erreur remplace le squelette.
      if (!navigating) throw error;
      console.error(error);
    }
    renderViewLoadError(staging, () => location.reload());
  }
  if (!renderGuard.isCurrent(my)) return;
  // Le staging DEVIENT #view : les vues capturent la racine en closure
  // pour leurs requêtes différées (handlers) — déplacer les enfants seuls
  // casserait ces requêtes. Remplacer le nœud préserve les listeners.
  const old = document.getElementById("view");
  if (old === null) return;
  staging.id = "view";
  staging.tabIndex = -1;
  // Un re-rendu temps réel rend le focus au champ qui l'avait (même id).
  const focusedId = old.contains(document.activeElement) ? (document.activeElement?.id ?? "") : "";
  old.replaceWith(staging);
  paintedRoute = routeKey;
  if (focusedId !== "" && focusedId !== "view") document.getElementById(focusedId)?.focus({ preventScroll: true });
  paintNavAndConnection(route, authed);
  paintShellStatus(document);
  void syncSuspendedBanner(baseUrl, authed, route.name === "studioSuspended");
}

let cancelConflictBannerHide = (): void => {};

function showConflictBanner(event: EventEnvelope): void {
  const banner = document.getElementById("conflict-banner");
  if (banner === null) return;
  const resourcePath = typeof event.payload?.["resource_path"] === "string" ? event.payload["resource_path"] : "ressource inconnue";
  banner.textContent = `Conflit de ressource : ${resourcePath}`;
  banner.hidden = false;
  cancelConflictBannerHide();
  // Les 8 s ne courent que sous les yeux : onglet masqué, la bannière attend.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelWait = whenVisible(() => {
    timer = setTimeout(() => {
      banner.hidden = true;
    }, 8000);
  });
  cancelConflictBannerHide = () => {
    cancelWait();
    clearTimeout(timer);
  };
}

/** 403 on the live stream: no access to the selected project. Stays visible
 * (no timer) — the stream will not retry until the project or token changes. */
function showStreamDeniedBanner(): void {
  const banner = document.getElementById("conflict-banner");
  if (banner === null) return;
  cancelConflictBannerHide();
  banner.innerHTML =
    `<span>Accès à ce projet refusé : les mises à jour en direct sont arrêtées. Demandez l'accès à un administrateur.</span>` +
    `<button type="button" class="ds-btn ds-btn--sm" data-stream-retry>Réessayer</button>`;
  banner.hidden = false;
  streamDeniedShown = true;
}

let streamDeniedShown = false;

function clearStreamDeniedBanner(): void {
  if (!streamDeniedShown) return;
  streamDeniedShown = false;
  const banner = document.getElementById("conflict-banner");
  if (banner !== null) banner.hidden = true;
}

let realtimeConnection: RealtimeConnection | null = null;
let realtimeKey: string | null = null;
let liveState: LiveState = "off";
let displayedProjectId: string | null = null;

/** One live connection per tab, opened/closed as the selected project or
 * token changes — never per-view (the backend has exactly one stream per
 * project, `project` required, DEC-0018). Every live message triggers the
 * same `render()` a manual navigation would (debounced in realtime.ts). */
function syncRealtimeConnection(): void {
  const token = getToken();
  const projectId = displayedProjectId ?? uiState.selectedProjectId;
  const key = token !== null && projectId !== null ? `${getActiveStudioId()}::${projectId}::${token}` : null;
  if (key === realtimeKey) return;
  clearStreamDeniedBanner();
  realtimeConnection?.close();
  realtimeConnection = null;
  realtimeKey = key;
  liveState = "off";
  window.dispatchEvent(new CustomEvent(LIVE_CHANGE_EVENT));
  if (token === null || projectId === null) return;
  const baseUrl = resolveApiUrl(apiBaseUrl());
  realtimeConnection = startRealtimeConnection(
    baseUrl,
    token,
    projectId,
    {
      onRefetch: () => {
        void render();
      },
      onConflict: (event) => {
        showConflictBanner(event);
      },
      onDenied: (status) => {
        // 401 is already handled by the shell (session expired, apiEvents).
        if (status === 403) showStreamDeniedBanner();
      },
      onLiveChange: (live) => {
        // Pas de re-rendu complet (focus, modales) : la vue concernée écoute.
        liveState = live ? "live" : "lost";
        window.dispatchEvent(new CustomEvent(LIVE_CHANGE_EVENT));
      },
    },
  );
}

let followedStudio: string | null | undefined;

/** Changement de studio : rien de l'ancien (noms, sélection, flux) ne survit. */
function followActiveStudio(): boolean {
  const studio = getActiveStudioId();
  if (studio === followedStudio) return false;
  const previous = followedStudio;
  followedStudio = studio;
  if (previous === undefined) return false;
  resetActorNames();
  displayedProjectId = null;
  const route = parseRoute(location.hash).name;
  if (previous !== null && (route === "project" || route === "task")) history.replaceState(null, "", "#/");
  selectProject(null);
  syncRealtimeConnection();
  return true;
}

/**
 * Après un changement de vue, le nœud #view est remplacé : sans reprise de
 * focus, il retombe sur <body> et l'utilisateur clavier/lecteur d'écran perd
 * le point de reprise. On focalise le repère principal (même cible que le
 * skip-link) — jamais un titre de contenu, pour ne pas déplacer le curseur
 * de lecture dans la page. Réservé aux navigations explicites (hashchange) :
 * le rendu initial et les re-rendus temps réel ne volent jamais le focus,
 * pour préserver le premier Tab vers le skip-link (invariant UI-2/UI-13).
 * Une nouvelle page démarre en haut : sans remise à zéro, le défilement de la
 * vue précédente subsiste et le titre reste masqué (sous la barre collante).
 */
function focusView(): void {
  window.scrollTo(0, 0);
  document.getElementById("view")?.focus({ preventScroll: true });
}

/** Bouton qui a ouvert le tiroir (menu du haut ou « Plus » de la barre mobile) : le focus y revient. */
let drawerOpener: HTMLElement | null = null;

function openDrawer(opener: HTMLElement | null = document.getElementById("nav-open")): void {
  const sidebar = document.getElementById("app-sidebar");
  const scrim = document.getElementById("app-scrim");
  if (sidebar === null || scrim === null) return;
  drawerOpener = opener;
  sidebar.classList.add("open");
  scrim.hidden = false;
  opener?.setAttribute("aria-expanded", "true");
  sidebar.querySelector<HTMLAnchorElement>("a.app-navlink")?.focus();
}

function closeDrawer(restoreFocus = true): void {
  const sidebar = document.getElementById("app-sidebar");
  const scrim = document.getElementById("app-scrim");
  const opener = drawerOpener;
  if (sidebar === null || scrim === null) return;
  if (!sidebar.classList.contains("open")) return;
  drawerOpener = null;
  sidebar.classList.remove("open");
  scrim.hidden = true;
  opener?.setAttribute("aria-expanded", "false");
  // Ouvreur masqué entre-temps (viewport élargi) : repli sur le menu du haut.
  const target = opener !== null && opener.offsetParent !== null ? opener : document.getElementById("nav-open");
  if (restoreFocus) target?.focus();
}

export function isDrawerOpen(): boolean {
  return document.getElementById("app-sidebar")?.classList.contains("open") ?? false;
}

/**
 * Coque Atelier (R2, fiche E1) : navigation selon le rôle du studio actif,
 * connexion web prouvée par sonde /healthz (jamais un défaut).
 *
 * `webReachable` : null = sonde en cours (« Connexion… »), true = « Tout est synchronisé »,
 * false = « Serveur injoignable » + Réessayer. Le Desktop garde son propre
 * moniteur (paintShellStatus repeint après nous).
 */
let webReachable: boolean | null = null;

function studioRole(): "owner" | "admin" | "member" | "viewer" {
  return getActiveStudio()?.role ?? "viewer"; // rôle inconnu : le plus restrictif
}

/** Commandes de la palette : rôle inconnu = actions courantes, comme les vues. */
function commandRole(): "owner" | "admin" | "member" | "viewer" {
  return getActiveStudio()?.role ?? "member";
}

function studioPlan(): string {
  return getActiveStudio()?.plan ?? "Gratuit";
}

/** État de connexion côté navigateur : jeton + sonde serveur réelle. */
export function webConnectionView(authed: boolean): Parameters<typeof paintConnection>[0] {
  if (!authed) return { level: "info", label: "Non connecté" };
  if (webReachable === false) {
    return {
      level: "error",
      label: "Serveur injoignable",
      title: "Serveur injoignable — vos modifications sont gardées sur cet appareil et partiront au retour de la connexion.",
      action: { kind: "retry", label: "Réessayer" },
    };
  }
  if (webReachable === null) return { level: "info", label: "Connexion…" };
  return { level: "ok", label: "Tout est synchronisé" };
}

let reviewCountSeq = 0;

/** Compteur « À valider » (barre latérale et barre mobile) ; un échec le masque (jamais un chiffre inventé). */
function refreshReviewCount(authed: boolean): void {
  const seq = ++reviewCountSeq;
  if (!authed) return paintReviewCount(null);
  const paint = (count: number | null): void => {
    if (seq === reviewCountSeq) paintReviewCount(count); // une réponse tardive ne repeint pas un compte périmé
  };
  // Même regroupement que l'Accueil et la page « À valider » : une proposition de plan et sa révision comptent pour un.
  void Promise.all([createApiClient(resolveApiUrl(apiBaseUrl())).GET("/api/v1/review-queue"), import("./views/overview")])
    .then(([result, { groupReviewItems }]) => {
      const items = result.response.ok ? result.data?.items : undefined;
      paint(items ? groupReviewItems(items).length : null);
    })
    .catch(() => paint(null));
}

// Approuver, refuser, valider un plan : le badge suit sans attendre la prochaine navigation.
window.addEventListener(API_WRITE_EVENT, () => refreshReviewCount(getToken() !== null));
// Un bouton (« Actualiser », « Vérifier à nouveau »…) relit toujours le
// serveur ; seule la navigation par lien profite du cache court. En capture :
// avant le gestionnaire du bouton.
document.addEventListener("click", (event) => {
  if ((event.target as Element).closest("button")) invalidateApiCache();
}, true);

function paintNav(route: Route): void {
  syncNav(route, document, getDesktopShell() !== null, loadUiMode(), studioRole(), studioPlan());
  const crumbSlot = document.getElementById("breadcrumb-slot");
  if (crumbSlot !== null) {
    // Route relue à l'arrivée du chunk : une navigation entre-temps l'emporte.
    void import("./breadcrumb").then((m) => (crumbSlot.innerHTML = m.breadcrumbHtml(parseRoute(location.hash))), () => {});
  }
}

function paintNavAndConnection(route: Route, authed: boolean): void {
  paintNav(route);
  refreshReviewCount(authed);
  if (getDesktopShell() === null) {
    paintConnection(webConnectionView(authed), document);
    paintWebOffline();
  } else {
    syncAuthState(authed, document);
  }
}

/**
 * Bandeau hors ligne unique (fiche 16) : même état que l'indicateur, une
 * seule surface persistante, un « Réessayer » qui re-sonde sans recharger.
 * Chargé à part pour ne pas alourdir le chunk d'entrée.
 */
function paintWebOffline(): void {
  if (getDesktopShell() !== null) return;
  const offline = hasToken() && webReachable === false;
  void import("./views/systemStates").then((module) =>
    module.paintOfflineBanner(document, offline, () => {
      void probeWebServer(resolveApiUrl(apiBaseUrl()), hasToken());
    }),
  );
}

/** Sonde /healthz puis repeint l'unique indicateur (web uniquement). `quiet` garde l'état affiché pendant la sonde. */
async function probeWebServer(baseUrl: string, authed: boolean, quiet = false): Promise<void> {
  if (getDesktopShell() !== null || !authed) return;
  if (!quiet) {
    webReachable = null;
    paintConnection(webConnectionView(true), document);
  }
  const up = await probeServer(baseUrl);
  // Rien de changé : ni nœud remplacé ni annonce répétée.
  if (quiet && up === webReachable) return;
  webReachable = up;
  paintConnection(webConnectionView(true), document);
  paintWebOffline();
}

let rechecking = false;
/** Dernier état observé pendant une sonde : le test d'égalité tranche à la fin, pas de sonde inutile. */
let recheckPending: boolean | null = null;

/** Un appel API ou le navigateur contredit l'indicateur (coupure, retour) : la sonde tranche. */
function recheckWebServer(observed: boolean): void {
  if (webReachable === null) return;
  // Événement reçu pendant une sonde : la sonde en cours peut dater d'avant, on le rejoue après.
  if (rechecking) {
    recheckPending = observed;
    return;
  }
  if (webReachable === observed) return;
  rechecking = true;
  void probeWebServer(resolveApiUrl(apiBaseUrl()), hasToken(), true).finally(() => {
    rechecking = false;
    const pending = recheckPending;
    recheckPending = null;
    if (pending !== null) recheckWebServer(pending);
  });
}

/** Menu du sélecteur : Entrée/flèches/Échap (E1), choix sans rechargement. */
function setStudioMenu(open: boolean, focusFirst = false): void {
  const button = document.getElementById("studio-button");
  const menu = document.getElementById("studio-menu");
  if (button === null || menu === null) return;
  button.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    menu.hidden = false;
    if (focusFirst) studioOptions()[0]?.focus();
  } else {
    menu.hidden = true;
  }
}

function studioOptions(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("#studio-menu [role^='menuitem']")];
}

function focusStudioOption(current: Element | null, delta: number): void {
  const options = studioOptions();
  if (options.length === 0) return;
  const index = options.findIndex((option) => option === current);
  const next = options[(index + delta + options.length) % options.length];
  next?.focus();
}

// Chargé à part (budget du bundle initial).
const loadCommands = (): Promise<typeof import("./paletteCommands")> => import("./paletteCommands");

/** Palette Ctrl K : pages, sections, actions, studios et recherche par nom. */
function wirePalette(): void {
  mountPalette(
    () => paletteEntries(parseRoute(location.hash), getDesktopShell() !== null, studioRole(), studioPlan(), loadUiMode(), () => switchUiMode(toggledUiMode(loadUiMode()))),
    async () => (await loadCommands()).shellCommands(createApiClient(resolveApiUrl(apiBaseUrl())), hasToken(), commandRole(), mountShell),
    async () => (hasToken() ? (await loadCommands()).findByName(createApiClient(resolveApiUrl(apiBaseUrl())), commandRole()) : []),
  );
}

let chooseStudioAfterLogin = false;

/** Chargement en cours de la liste des studios (réussi ou non). */
let studiosLoaded: Promise<void> = Promise.resolve();

/** Charge les studios, peint le sélecteur, câble menu + réessais. */
function mountStudioSelector(client: ReturnType<typeof createApiClient>): void {
  if (!hasToken()) {
    syncStudioSelector(document, { status: "signedOut" });
    studiosLoaded = Promise.resolve();
    return;
  }
  syncStudioSelector(document, { status: "loading" });
  studiosLoaded = listStudios(client as unknown as StudiosClient).then(
    (result) => {
      setStudios(result.studios);
      if (chooseStudioAfterLogin && result.studios.length > 1 && parseRoute(location.hash).name === "dashboard") {
        location.hash = "#/studios";
      }
      chooseStudioAfterLogin = false;
      // Le choix de studio ne dépend pas du studio actif : ne pas effacer la saisie en cours.
      if (followActiveStudio() && parseRoute(location.hash).name !== "studios") void render();
      const active = getActiveStudio();
      if (active === null) {
        syncStudioSelector(document, { status: "error" });
        return;
      }
      syncStudioSelector(document, { status: "ready", studios: result.studios, activeId: active.id });
      // La barre dépend du rôle (Abonnement) et du plan (pastille) : repeint.
      paintNavAndConnection(parseRoute(location.hash), hasToken());
      wirePalette();
    },
    () => {
      syncStudioSelector(document, { status: "error" });
    },
  );

  const slot = document.getElementById("studio-slot");
  if (slot === null || slot.hasAttribute("data-studio-wired")) return;
  slot.setAttribute("data-studio-wired", "true");
  slot.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const button = target?.closest("#studio-button");
    if (button !== null) {
      const menu = document.getElementById("studio-menu");
      setStudioMenu(menu?.hidden ?? false, true);
      return;
    }
    if (target?.closest("#studio-retry") !== null) {
      mountStudioSelector(client);
      void render(); // attend la nouvelle liste
      return;
    }
    if (target?.closest("a[role='menuitem']") !== null) {
      setStudioMenu(false);
      return;
    }
    const option = target?.closest<HTMLButtonElement>("[data-studio-id]");
    if (option !== null) {
      const chosen = selectStudio(option.dataset["studioId"] ?? "");
      if (chosen !== null) {
        // Changement sans rechargement : la barre (rôle/plan) puis la vue.
        mountShell();
        document.getElementById("studio-button")?.focus();
      }
    }
  });
  slot.addEventListener("keydown", (event) => {
    if (!(event instanceof KeyboardEvent)) return;
    const target = event.target as Element | null;
    if (target?.closest("#studio-button") !== null && (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      setStudioMenu(true, true);
      return;
    }
    if (target?.closest("#studio-menu") === null) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setStudioMenu(false);
      document.getElementById("studio-button")?.focus();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      focusStudioOption(target, 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusStudioOption(target, -1);
    } else if (event.key === "Home") {
      event.preventDefault();
      studioOptions()[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      studioOptions().at(-1)?.focus();
    }
  });
  // Clic ailleurs : referme le menu sans voler le focus.
  document.addEventListener("click", (event) => {
    const menu = document.getElementById("studio-menu");
    if (menu === null || menu.hidden) return;
    if ((event.target as Element | null)?.closest("#studio-slot") === null) setStudioMenu(false);
  });
}

function mountShell(): void {
  paintedRoute = null; // coquille neuve : le squelette occupe la zone vide
  const app = document.getElementById("app");
  if (app === null) throw new Error("#app missing");
  applyUiMode(loadUiMode());
  followActiveStudio();
  app.innerHTML = shellHtml(
    parseRoute(location.hash),
    hasToken(),
    getDesktopShell() !== null,
    loadUiMode(),
    studioRole(),
    studioPlan(),
  );
  paintShellStatus(document);
  if (getPlatform().mode === "desktop") void import("./skillsSync").then((module) => module.mountSkillsSync(getPlatform(), hasToken));
  if (getPlatform().mode === "desktop") void import("./ignoredWorkspaces").then((module) => module.watchIgnoredWorkspaces(getPlatform()));
  paintUpdateBanner(document);
  wirePalette();
  const shellClient = createApiClient(resolveApiUrl(apiBaseUrl()));
  mountStudioSelector(shellClient);
  void fetchIdentity(shellClient).then((identity) => paintAccount(identity?.display_name, app));
  if (getDesktopShell() === null && hasToken()) void probeWebServer(resolveApiUrl(apiBaseUrl()), true);

  document.getElementById("nav-open")?.addEventListener("click", (event) => openDrawer(event.currentTarget as HTMLElement));
  document.getElementById("nav-more")?.addEventListener("click", (event) => openDrawer(event.currentTarget as HTMLElement));
  document.getElementById("nav-close")?.addEventListener("click", () => closeDrawer());
  document.getElementById("app-scrim")?.addEventListener("click", () => closeDrawer());
  app.querySelector(".ds-skip-link")?.addEventListener("click", (event) => {
    event.preventDefault();
    document.getElementById("view")?.focus();
  });
  if (!shellListenersMounted) {
    shellListenersMounted = true;
    watchExpertMode(app, loadUiMode);
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !isDrawerOpen()) return;
      if ((event.target as HTMLElement | null)?.closest(".ds-overlay") !== null) return;
      closeDrawer();
    });
    subscribe(() => {
      syncRealtimeConnection();
      void render();
    });
    // « Réessayer » de l'indicateur web : re-sonde le serveur, sans recharger.
    document.addEventListener("click", (event) => {
      const retry = (event.target as Element | null)?.closest('[data-action="retry-status"]');
      if (retry === null || retry === undefined) return;
      if (getDesktopShell() !== null) return;
      void probeWebServer(resolveApiUrl(apiBaseUrl()), hasToken());
    });
    // « Réessayer » du flux refusé (403) : rouvre une connexion, sans recharger.
    document.addEventListener("click", (event) => {
      if ((event.target as Element | null)?.closest("[data-stream-retry]") === null) return;
      realtimeKey = null;
      syncRealtimeConnection();
    });
    // Changement de studio (sélecteur) : repeint la vue courante, sans recharger.
    window.addEventListener(STUDIO_CHANGE_EVENT, () => {
      void render();
    });
    window.addEventListener(STUDIO_STALE_EVENT, () => mountShell());
    window.addEventListener("hashchange", () => {
      // Studio choisi depuis une page (sélecteur, invitation) : coquille repeinte.
      if (getActiveStudioId() !== followedStudio) mountShell();
      if (isDrawerOpen()) closeDrawer(false);
      if (isPaletteOpen()) closePalette(false);
      // Le rendu est asynchrone (chunk de vue + API) : si l'utilisateur a rouvert
      // la palette entre-temps, on ne lui reprend pas le focus.
      void render().then(() => {
        if (isPaletteOpen()) return;
        focusView();
        void loadCommands().then((commands) => commands.runPendingTarget(location.hash));
      });
    });
  }
  const input = document.getElementById("token-input") as HTMLInputElement | null;
  const applyInputToken = (): void => {
    if (input === null) return;
    setToken(input.value);
    input.value = "";
    mountShell();
  };
  document.getElementById("token-set")?.addEventListener("click", applyInputToken);
  document.getElementById("shell-login")?.addEventListener("click", () => mountLogin());
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") applyInputToken();
  });
  document.getElementById("token-clear")?.addEventListener("click", () => {
    void endPersistentSession();
    void forgetLocalIdentity(getPlatform());
    clearToken();
    forgetStudioChoice();
    syncRealtimeConnection();
    getDesktopShell()?.monitor.clearAuthExpired();
    // La reconnexion repart de l'accueil, où le choix du studio est reproposé (fiche N1).
    history.replaceState(null, "", "#/");
    mountLogin();
  });

  syncRealtimeConnection();
  // Rendu initial : focus laissé au navigateur (le premier Tab atteint le
  // skip-link, invariant UI-2/UI-13). Seules les navigations explicites
  // (hashchange) reprennent le focus sur #view, jamais les re-rendus.
  void render();
}

/** Invitation à reprendre au retour d'un écran public (inscription, récupération). */
let pendingInvitationHash: string | null = null;

function mountLogin(notice?: string, sessionEnded = false): void {
  const app = document.getElementById("app");
  if (app === null) throw new Error("#app missing");
  setInvitedEmail(null);
  publicShown = false;
  app.innerHTML = loginOverlayHtml();
  bindShortcut();
  renderLogin(
    app,
    () => {
      const desktop = getDesktopShell();
      if (desktop !== null) {
        desktop.monitor.clearAuthExpired();
        void desktop.monitor.check();
      }
      syncRealtimeConnection();
      // Fiche N1 : le choix n'est demandé que si aucun studio n'est mémorisé.
      chooseStudioAfterLogin = getActiveStudioId() === null;
      mountShell();
    },
    {
      notice,
      sessionEnded,
      desktop: getDesktopShell() !== null,
      onServerChange: () => void mountLogin(),
      onAccountAction: (action) => {
        pendingInvitationHash = parseRoute(location.hash).name === "invitationAccept" ? location.hash : null;
        history.pushState(null, "", PUBLIC_HASH[action]);
        mountPublic({ name: action });
      },
    },
  );
  void announceInvitation(app);
}

/** Arrivée par un lien d'invitation sans session : dire qui invite, et quoi faire. */
async function announceInvitation(app: HTMLElement): Promise<void> {
  const route = parseRoute(location.hash);
  if (route.name !== "invitationAccept") return;
  const box = app.querySelector(".login-box");
  let preview: Parameters<typeof invitationNotice>[0] = { state: "incomplete" };
  if (route.token !== null) {
    const { previewInvitation } = await import("./studioLifecycleApi");
    preview = await previewInvitation(resolveApiUrl(apiBaseUrl()), route.token).catch(() => null);
  }
  const title = box?.querySelector("h1");
  if (box?.isConnected !== true || !title) return;
  const { text, retry } = invitationNotice(preview);
  const notice = document.createElement("p");
  notice.className = "state";
  notice.setAttribute("role", "status");
  notice.dataset["testid"] = "login-invitation";
  notice.textContent = text;
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "login-reveal";
    button.textContent = "Réessayer";
    button.addEventListener("click", () => {
      notice.remove();
      void announceInvitation(app);
    });
    notice.append(" ", button);
  }
  title.after(notice);
  if (preview?.state !== "valid") return;
  const email = preview.email ?? null;
  setInvitedEmail(email);
  const input = app.querySelector<HTMLInputElement>("#login-email");
  if (email !== null && input !== null && input.value === "") input.value = email;
}

/** A5 : écrans publics (inscription, vérification, récupération), sans token. */
let publicShown = false;

function mountPublic(screen: PublicScreen): void {
  const app = document.getElementById("app");
  if (app === null) throw new Error("#app missing");
  publicShown = true;
  renderPublicAccount(app, screen, {
    client: createApiClient(resolveApiUrl(apiBaseUrl())),
    go: mountPublic,
    toLogin: () => {
      if (publicHashScreen(location.hash) !== null) {
        history.replaceState(null, "", location.pathname + (pendingInvitationHash ?? ""));
      }
      mountLogin();
    },
  });
}

/** Emailed link or shareable pre-login address: mounted instead of the login. */
function publicEntry(): PublicScreen | null {
  const link = readAccountLink(location.pathname, location.hash);
  if (link?.kind === "invitation") {
    history.replaceState(null, "", scrubbedPath(location.pathname) + invitationHash(link.token));
    return null;
  }
  if (link !== null) {
    // The secret leaves the address bar and history before anything else.
    history.replaceState(null, "", scrubbedPath(location.pathname));
    if (link.token === null) return { name: "failure", kind: "invalid_or_expired_token", flow: link.kind };
    return link.kind === "verify" ? { name: "verify", token: link.token } : { name: "reset", token: link.token };
  }
  const screen = publicHashScreen(location.hash);
  return screen !== null && !hasToken() ? { name: screen } : null;
}

function start(): void {
  // Retour/avance du navigateur entre la connexion et les écrans publics.
  window.addEventListener("hashchange", () => {
    if (hasToken() || !publicShown && publicHashScreen(location.hash) === null) return;
    const screen = publicHashScreen(location.hash);
    if (screen !== null) mountPublic({ name: screen });
    else mountLogin();
  });
  const entry = publicEntry();
  if (entry !== null) {
    mountPublic(entry);
    return;
  }
  // Sans compte, l'écran de connexion couvre tout — sauf au premier lancement
  // Desktop, où l'assistant embarque sa propre connexion (étape « Connexion »).
  const desktop = getDesktopShell() !== null;
  const onboardingStatus = loadOnboardingState().status;
  if (desktop) {
    const redirect = onboardingRedirect(
      onboardingStatus,
      parseRoute(location.hash).name === "onboarding",
    );
    if (redirect !== null) location.hash = redirect;
  }
  const firstRun = desktop && onboardingStatus !== "completed" && onboardingStatus !== "skipped";
  if (hasToken() || firstRun) {
    mountShell();
  } else {
    mountLogin();
  }
}

export function boot(): void {
  // Thème appliqué avant le premier rendu (le choix stocké prime sur la
  // préférence système, qui reste le défaut).
  applyThemeMode(loadThemeMode());
  const platform = getPlatform();
  if (platform.mode !== "desktop") {
    setApiObserver({
      unauthorized: createSessionEndHandler((notice) => {
        syncRealtimeConnection();
        mountLogin(notice, true);
      }),
      reachable: () => recheckWebServer(true),
      networkError: () => recheckWebServer(false),
      // Web Dashboard: no connection monitor, but the C1 compatibility surfaces
      // must still work (advisory banner, blocking screen on 426).
      // C1 compatibility surfaces chargées à part : l'écran bloquant n'entre
      // pas dans le budget du chunk initial.
      clientUpdate: (latest) => {
        void import("./clientUpgradeUi").then((module) => module.showClientUpdateAdvisory(latest));
      },
      upgradeRequired: (info) => {
        void import("./clientUpgradeUi").then((module) => module.showClientUpgradeRequired(info));
      },
    });
    window.addEventListener("online", () => recheckWebServer(true));
    window.addEventListener("offline", () => recheckWebServer(false));
    start();
    return;
  }
  // Desktop only: learn the server origin before the first API call.
  void prepareDesktop(platform).then(async () => {
    setDesktopHooks({
      rerender: () => void render(),
      authExpired: () => {
        // A persistent session (DEC-0142) renews silently; only a refused or
        // unreachable renewal falls back to the sign-in screen.
        void refreshSession().then((outcome) => {
          const desktop = getDesktopShell();
          if (outcome === "refreshed" && desktop !== null) {
            desktop.monitor.clearAuthExpired();
            void desktop.monitor.check();
            syncRealtimeConnection();
            void render();
            return;
          }
          clearToken();
          resetIdentityCache();
          syncRealtimeConnection();
          mountLogin(SESSION_ENDED_NOTICE, true);
        });
      },
    });
    configurePersistentSession(platform.sessionVault);
    await resumeSession();
    start();
    void checkUpdateAtStart(platform);
    // A release published while the app stays open is offered without a
    // restart; a banner dismissed with « Plus tard » comes back then.
    startPeriodicUpdateChecks(platform);
    // Notes de version (grosses, statiques) hors du chunk initial : elles ne
    // servent qu'après le démarrage, une fois la session reprise.
    void import("./releaseNotes").then((module) => module.checkWhatsNewAtStart(platform));
  });
}

boot();
