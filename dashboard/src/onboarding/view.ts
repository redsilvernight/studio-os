/**
 * R3 — premiers pas de Studi'OS Desktop : Bienvenue, création du studio,
 * invitations (passable), Prêt. La connexion au serveur et la vérification
 * du poste ne s'affichent que si le poste n'est pas déjà prêt. Projet,
 * dossier, mémoire et outils IA sont proposés ensuite, en contexte (voir
 * `views/workspaceFolderSetup`).
 * Vocabulaire utilisateur, aucun secret affiché ou stocké.
 */
import { ApiError, apiBaseUrl, createApiClient, type StudioClient } from "../api";
import { createStudio, createStudioInvitation, listStudios, type StudioSummary } from "../studioLifecycleApi";
import { INVITE_EMAIL_INVALID_MESSAGE, studioSlugPreview, validateInviteEmail, validateStudioName } from "../studioLifecycleFormat";
import { setActiveStudioId } from "../studioContext";
import { planLimitFromError } from "../views/systemStates";
import { getToken, hasToken } from "../auth";
import { joinUrl } from "../config";
import { isDashboardIdentity } from "../machinesApi";
import { getDesktopShell, refreshDaemon } from "../desktopShell";
import { daemonLabel } from "../shellStatus";
import { dsBadge, dsPageHeader, dsStateHtml, dsStatus, dsTechDetails } from "../ds/ds";
import { loginOverlayHtml, renderLogin } from "../login";
import { fetchIdentity } from "../identityApi";
import { renderPublicAccount, type PublicAccountDeps, type PublicScreen } from "../views/publicAccount";
import { getPlatform, type Platform } from "../platform";
import type {
  IdentityView,
  LocalError,
} from "../platform/generated/local-contracts.generated";
import { esc, userError } from "../ui";
import { originRefusalMessage } from "../originRefusal";
import { daemonGrantsEnroll } from "./enrollGrant";
import { STEP_GROUPS, nextStep, previousStep, stepById, type OnboardingStep } from "./steps";
import {
  loadOnboardingState,
  saveOnboardingState,
  type OnboardingState,
  type OnboardingStepId,
} from "./state";

export function onboardingWebHtml(): string {
  return (
    dsPageHeader("Assistant de configuration", "Premier lancement de Studi'OS Desktop.") +
    `<section class="settings-domain" data-testid="onboarding-web">` +
    dsStateHtml(
      "empty",
      {
        title: "Disponible dans Studi'OS Desktop",
        message: "La configuration de l'appareil se fait sur l'appareil, depuis l'application Studi'OS Desktop. Ce tableau de bord web reste autonome.",
      },
    ) +
    `</section>`
  );
}

/**
 * Verrouille un bouton pendant une action asynchrone : empêche le double clic
 * et annonce l'attente. Le rendu suivant (`again`) remplace le bouton, ce qui
 * lève le verrou. Faux = une action est déjà en cours.
 */
function lockButton(button: HTMLButtonElement | null | undefined, label: string): boolean {
  if (!button) return true;
  if (button.disabled) return false;
  button.disabled = true;
  button.textContent = label;
  button.setAttribute("aria-busy", "true");
  return true;
}

function utcNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function progressHtml(current: OnboardingStepId): string {
  const at = STEP_GROUPS.indexOf(stepById(current).group);
  const items = STEP_GROUPS.map((group, index) => {
    const state = index === at ? " (étape en cours)" : index < at ? " (terminée)" : "";
    const aria = index === at ? ' aria-current="step"' : "";
    const pill = group === "Inviter" ? dsBadge("facultatif", "info") : "";
    return `<li${aria}>${esc(group)} ${pill}<span class="ds-sr-only">${state}</span></li>`;
  }).join("");
  return `<nav aria-label="Progression de l'assistant"><ol class="onboarding-progress" data-testid="onboarding-progress">${items}</ol></nav>`;
}

/**
 * Contexte : état réel du poste, consignes de repli. Aucune information
 * technique par défaut.
 */
function contextAside(session: SessionData, extra = ""): string {
  const server =
    session.serverProbe === null
      ? dsStatus("idle", "Non vérifié")
      : session.serverProbe.ok
        ? dsStatus("success", "Serveur joint")
        : dsStatus("warning", "Serveur injoignable");
  const rows = (label: string, value: string): string => `<div><dt>${esc(label)}</dt><dd>${value}</dd></div>`;
  return (
    `<aside class="ds-card tool-context" aria-label="Contexte">` +
    `<div><h2>Cet appareil, à l'instant</h2><dl class="context-list">${rows("Serveur", server)}</dl></div>` +
    extra +
    `<div><h2>Sans serveur ?</h2><p>L'application démarre quand même. La suite attend un serveur joint.</p></div>` +
    `<div><h2>Sur le web</h2><p>La configuration de l'appareil se fait dans Studi'OS Desktop, pas ici.</p></div>` +
    `</aside>`
  );
}

function layout(session: SessionData, step: OnboardingStep, current: OnboardingStepId, body: string, context = ""): string {
  return (
    `<p class="ds-eyebrow">Premier lancement · Desktop uniquement</p>` +
    dsPageHeader("Assistant de configuration", "Quatre étapes pour créer votre studio.") +
    progressHtml(current) +
    `<div class="tool-columns"><div class="tool-main"><section class="settings-domain" data-testid="onboarding-step" data-step="${esc(step.id)}">` +
    `<h2 tabindex="-1">${esc(step.heading)}</h2><p class="settings-intro">${esc(step.intro)}</p>${body}</section></div>` +
    contextAside(session, context) +
    `</div>`
  );
}

function navButtons(options: { prev?: OnboardingStepId | null; prevLabel?: string; extra?: string } = {}): string {
  const prev =
    options.prev === undefined || options.prev === null
      ? ""
      : `<button class="ds-btn" type="button" data-action="prev" data-step="${esc(options.prev)}">${esc(options.prevLabel ?? "Précédent")}</button>`;
  return `<div class="settings-actions">${prev}${options.extra ?? ""}</div>`;
}

function errorHtml(message: string | null): string {
  return message ? `<p class="ds-field-error" role="alert" data-testid="onboarding-error">${esc(message)}</p>` : "";
}

function noticeHtml(message: string | null): string {
  return message ? `<p class="settings-notice" role="status" data-testid="onboarding-notice">${esc(message)}</p>` : "";
}

export interface SessionData {
  state: OnboardingState;
  serverProbe: { ok: boolean; detail: string } | null;
  identity: IdentityView | null;
  identityError: string | null;
  error: string | null;
  notice: string | null;
  restartRequired: boolean;
  enrollMode?: string;
}

async function probeServer(): Promise<{ ok: boolean; detail: string }> {
  const base = apiBaseUrl();
  if (!base) return { ok: false, detail: "Aucune adresse configurée." };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await globalThis.fetch(joinUrl(base, "/healthz"), {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.ok) return { ok: true, detail: "Serveur joint." };
    if (response.status === 401 || response.status === 403) return { ok: true, detail: "Serveur joint (connexion requise)." };
    return { ok: false, detail: `Le serveur répond ${response.status}.` };
  } catch {
    return { ok: false, detail: "Impossible de joindre le serveur." };
  } finally {
    clearTimeout(timer);
  }
}

async function readIdentity(platform: Platform): Promise<{ view: IdentityView | null; error: string | null }> {
  const answer = await platform.request("identity.get_view", {});
  if (!answer.ok) return { view: null, error: "État de l'appareil illisible." };
  const view = answer.response.payload as unknown as IdentityView;
  const secret = view.secrets?.[0];
  if (!secret) return { view, error: "État de l'appareil illisible." };
  if (secret.status === "present") return { view, error: null };
  if (secret.status === "absent") return { view, error: "Cet appareil n'est pas encore enregistré." };
  return { view, error: "Le trousseau du système est indisponible." };
}

function persist(data: SessionData): void {
  saveOnboardingState(data.state);
}

function go(data: SessionData, step: OnboardingStepId): void {
  data.state = { ...data.state, status: "in_progress", current: step };
  data.error = null;
  persist(data);
}

/**
 * P3 : le parcours ne retient que le poste ; un état hérité (dossier déjà
 * associé) n'a rien à revalider ici. Conservé pour la reprise après
 * redémarrage : ne détourne plus jamais l'utilisateur.
 */
export async function revalidate(_data: SessionData, _platform: Platform): Promise<void> {
  return undefined;
}

export async function renderOnboarding(
  root: HTMLElement,
  platform: Platform = getPlatform(),
  data: SessionData | null = null,
): Promise<void> {
  if (platform.mode === "web") {
    root.innerHTML = onboardingWebHtml();
    return;
  }
  const session: SessionData = data ?? {
    state: loadOnboardingState(),
    serverProbe: null,
    identity: null,
    identityError: null,
    error: null,
    notice: null,
    restartRequired: false,
  };
  if (data === null && session.state.status === "in_progress") await revalidate(session, platform);
  const again = async (): Promise<void> => {
    const before = root.querySelector("[data-testid=onboarding-step]")?.getAttribute("data-step");
    await renderOnboarding(root, platform, session);
    const area = root.querySelector("[data-testid=onboarding-step]");
    if (area !== null && area.getAttribute("data-step") !== before) area.querySelector<HTMLElement>("h2")?.focus();
  };
  const step = stepById(session.state.current);

  switch (session.state.current) {
    case "bienvenue":
      return paintBienvenue(root, platform, session, again);
    case "connexion":
      return paintConnexion(root, platform, session, again);
    case "verification":
      return paintVerification(root, platform, session, again);
    case "studio":
      return paintStudio(root, platform, session, again);
    case "inviter":
      return paintInviter(root, platform, session, again);
    case "final":
      return paintFinal(root, platform, session, again);
    case "termine":
    default:
      return paintTermine(root, platform, session, again, step);
  }
}

/** Session vierge (les étapes rechargent l'état réel à l'affichage). */
export function emptySession(state: OnboardingState): SessionData {
  return {
    state,
    serverProbe: null,
    identity: null,
    identityError: null,
    error: null,
    notice: null,
    restartRequired: false,
  };
}

/** Poste prêt : serveur joint, compte connecté, machine reconnue. Sinon l'assistant propose Connexion puis Vérification. */
async function posteReady(platform: Platform): Promise<boolean> {
  if (!hasToken() || !(await probeServer()).ok) return false;
  return (await readIdentity(platform)).error === null;
}

async function paintBienvenue(
  root: HTMLElement,
  platform: Platform,
  session: SessionData,
  again: () => Promise<void>,
): Promise<void> {
  const step = stepById("bienvenue");
  const body =
    errorHtml(session.error) +
    `<section class="ds-hero" aria-label="Bienvenue">` +
    `<h2>Un studio, puis c'est parti</h2>` +
    `<p class="ds-hero-body">Studi'OS réunit votre équipe et vos agents IA autour des mêmes projets. En trois minutes : un studio, puis c'est parti.</p>` +
    `<div class="ds-hero-actions">` +
    `<button class="ds-btn ds-btn--primary" type="button" data-action="start">Commencer</button>` +
    `<button class="ds-btn" type="button" data-action="explore">Explorer d'abord</button>` +
    (session.state.status === "in_progress"
      ? `<button class="ds-btn ds-btn--ghost" type="button" data-action="resume">Reprendre où j'en étais</button>`
      : "") +
    `</div><p class="settings-intro">Explorer ne demande ni serveur ni dossier.</p></section>`;
  root.innerHTML = layout(session, step, "bienvenue", body);
  root.querySelector<HTMLButtonElement>("[data-action=start]")?.addEventListener("click", (event) => {
    if (!lockButton(event.currentTarget as HTMLButtonElement, "Vérification…")) return;
    void posteReady(platform)
      .catch(() => false)
      .then((ready) => {
        go(session, ready ? "studio" : "connexion");
        return again();
      });
  });
  root.querySelector("[data-action=explore]")?.addEventListener("click", () => {
    session.state = { ...session.state, status: "skipped" };
    persist(session);
    location.hash = "#/";
  });
  root.querySelector("[data-action=resume]")?.addEventListener("click", () => {
    go(session, session.state.current);
    void again();
  });
}

async function paintConnexion(
  root: HTMLElement,
  platform: Platform,
  session: SessionData,
  again: () => Promise<void>,
): Promise<void> {
  const step = stepById("connexion");
  let origin = null;
  try {
    origin = await platform.serverOrigin();
  } catch {
    origin = null;
  }
  const probe = session.serverProbe ?? (await probeServer());
  session.serverProbe = probe;
  const authed = hasToken();
  const body =
    errorHtml(session.error) +
    noticeHtml(session.notice) +
    (session.restartRequired
      ? `<button class="ds-btn ds-btn--primary" type="button" data-action="restart-desktop">Redémarrer maintenant</button>`
      : "") +
    `<dl class="settings-rows">` +
    `<div class="settings-row"><dt>Serveur</dt><dd data-testid="server-probe">${esc(probe.detail)}</dd></div>` +
    `<div class="settings-row"><dt>Compte</dt><dd>${authed ? "Connecté" : "Non connecté"}</dd></div>` +
    `</dl>` +
    `<form class="settings-server-form" data-testid="server-origin-form" novalidate>` +
    `<label class="settings-field">Adresse du serveur Studi'OS` +
    `<input id="server-origin-input" name="server_origin" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://studio.exemple.com" value="${esc(origin?.configured ?? "")}" /></label>` +
    `<div class="settings-actions"><button class="ds-btn ds-btn--primary" type="submit">Enregistrer</button>` +
    `<button class="ds-btn" type="button" data-action="retry">Réessayer</button></div></form>` +
    dsTechDetails(
      [
        { label: "Adresse appliquée", value: origin?.applied ?? "Non configurée", mono: true },
        { label: "Adresse configurée", value: origin?.configured ?? "Valeur de l'appareil", mono: true },
        { label: "Redémarrage requis", value: origin?.restart_required === true ? "oui" : "non" },
      ],
      "Détails techniques — adresses et origine",
    ) +
    (authed
      ? ""
      : `<div data-testid="onboarding-login">${loginOverlayHtml()}</div>`) +
    navButtons({
      prev: previousStep("connexion"),
      extra:
        `<button class="ds-btn ds-btn--primary" type="button" data-action="next" ${probe.ok && authed ? "" : "disabled"}>Continuer</button>` +
        (probe.ok ? "" : `<span class="settings-intro">La suite nécessite un serveur joint et un compte connecté. L'application reste utilisable hors ligne.</span>`),
    });
  root.innerHTML = layout(session, step, "connexion", body);
  root.querySelector<HTMLFormElement>("[data-testid=server-origin-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (!lockButton(form.querySelector<HTMLButtonElement>("button[type=submit]"), "Enregistrement…")) return;
    const value = root.querySelector<HTMLInputElement>("#server-origin-input")?.value ?? "";
    void platform.setServerOrigin(value).then((result) => {
      if (!result.ok) {
        session.error = originRefusalMessage(result.reason);
        return again();
      }
      session.serverProbe = null;
      session.restartRequired = result.state.restart_required;
      session.notice = result.state.restart_required
        ? "Adresse enregistrée. Redémarrez l'application pour l'utiliser."
        : "Adresse enregistrée.";
      session.error = null;
      return again();
    });
  });
  root.querySelector<HTMLButtonElement>("[data-action=restart-desktop]")?.addEventListener("click", (event) => {
    if (!lockButton(event.currentTarget as HTMLButtonElement, "Redémarrage…")) return;
    void platform.restartDesktop().then((started) => {
      if (!started) {
        session.error = "Le redémarrage n'a pas pu être lancé. Fermez puis rouvrez l'application.";
        void again();
      }
    });
  });
  root.querySelector("[data-action=retry]")?.addEventListener("click", () => {
    session.serverProbe = null;
    session.error = null;
    void again();
  });
  const loginHost = root.querySelector("[data-testid=onboarding-login]");
  if (loginHost && !authed) {
    const host = loginHost as HTMLElement;
    // A5 : création de compte et récupération dans l'assistant, sur l'adresse
    // serveur déjà configurée ci-dessus (apiBaseUrl, aucune seconde saisie).
    const showLogin = (): void =>
      renderLogin(
        host,
        () => {
          session.notice = "Connecté.";
          session.error = null;
          void again();
        },
        { onAccountAction: (action) => showAccount({ name: action }), embedded: true },
      );
    const deps: PublicAccountDeps = {
      client: createApiClient(apiBaseUrl()),
      go: (screen) => showAccount(screen),
      toLogin: showLogin,
      embedded: true,
    };
    const showAccount = (screen: PublicScreen): void => {
      renderPublicAccount(host, screen, deps);
      if (screen.name === "sent" && screen.flow !== "forgot") {
        host.querySelector(".login-box .state")?.insertAdjacentHTML(
          "afterend",
          `<p class="meta" data-testid="onboarding-verify-hint">Ouvrez le lien dans votre navigateur, puis revenez ici pour vous connecter.</p>`,
        );
      }
    };
    showLogin();
  }
  root.querySelector("[data-action=prev]")?.addEventListener("click", () => {
    go(session, previousStep("connexion") ?? "bienvenue");
    void again();
  });
  root.querySelector("[data-action=next]")?.addEventListener("click", () => {
    go(session, nextStep("connexion") ?? "verification");
    void again();
  });
}

/** A5 (DEC-0130) : message fixe pour chaque refus de `identity.enroll`. */
export function enrollErrorMessage(error: LocalError): string {
  const reason = (error.details as Record<string, unknown> | undefined)?.["reason"];
  if (reason === "session_expired") return "Votre session a expiré : reconnectez-vous à l'étape « Connexion », puis réessayez.";
  if (reason === "forbidden") return "Ce compte ne peut pas enregistrer d'appareil. Contactez l'administrateur de votre studio.";
  if (reason === "server_unreachable") return "Serveur injoignable. Vérifiez votre connexion, puis réessayez.";
  if (reason === "credential_not_stored") {
    return "L'appareil a été créé sur le serveur mais son identifiant n'a pas pu être rangé dans le trousseau : révoquez-le depuis « Appareils », puis réessayez.";
  }
  if (error.code === "wrong_profile") {
    return "L'assistant local vise un autre serveur que votre session. Vérifiez l'adresse du serveur, redémarrez l'application puis réessayez.";
  }
  if (error.code === "keyring_unavailable") return "Le trousseau du système est indisponible : l'appareil ne peut pas être enregistré.";
  if (error.code === "capability_missing" || error.code === "not_supported") {
    return ENROLL_UPDATE_MESSAGE;
  }
  return "L'enregistrement de l'appareil a échoué. Réessayez dans quelques instants.";
}

const ENROLL_UPDATE_MESSAGE =
  "L'assistant local de cette version ne sait pas enregistrer l'appareil. Mettez l'application à jour ou demandez à un administrateur.";

export { daemonGrantsEnroll };

const MAX_MACHINE_NAME = 100;

/**
 * Nom proposé à l'enrôlement : le nom d'hôte du poste exposé par le démon
 * (même source que les noms de harnais, DEC-0117). Un démon antérieur ne le
 * fournit pas : repli sur l'ancien libellé.
 */
function defaultMachineName(view: IdentityView | null): string {
  const workstation = view?.workstation_name?.trim();
  if (workstation) return workstation.slice(0, MAX_MACHINE_NAME);
  return `Studi'OS Desktop · ${new Date().toISOString().slice(0, 10)}`;
}

/** `null` = nom acceptable ; sinon le message de refus, borné comme le serveur. */
function machineNameRefusal(name: string): string | null {
  if (!name) return "Indiquez un nom pour cet appareil.";
  if (name.length > MAX_MACHINE_NAME) {
    return `Le nom de l'appareil est limité à ${MAX_MACHINE_NAME} caractères.`;
  }
  return null;
}

interface AdoptableMachine {
  id: string;
  name: string;
}

/**
 * Machines non révoquées de l'utilisateur (`GET /api/v1/machines`, déjà filtré
 * côté serveur) proposées à la reprise. Toute panne (endpoint absent, réseau,
 * réponse inattendue) retombe sur une liste vide : l'enrôlement reste possible
 * en créant une nouvelle machine, jamais bloqué par cette lecture d'agrément.
 */
async function readAdoptableMachines(client: StudioClient): Promise<AdoptableMachine[]> {
  try {
    const result = await client.GET("/api/v1/machines");
    if (result?.response?.ok !== true || !Array.isArray(result.data)) return [];
    return result.data
      .filter((machine) => typeof machine.id === "string" && machine.id !== "" && !isDashboardIdentity(machine.display_name))
      .map((machine) => ({
        id: machine.id,
        name: machine.display_name.trim() === "" ? "Machine sans nom" : machine.display_name,
      }));
  } catch {
    return [];
  }
}

/**
 * Choix « reprendre une machine » / « nouvelle machine ». Absent quand aucune
 * machine connue : le formulaire d'enrôlement garde alors son geste unique.
 * Une seule machine au nom de cet ordinateur : elle est cochée d'avance, la
 * personne valide toujours elle-même. Un choix déjà fait passe avant ce défaut.
 */
function machineChoiceHtml(machines: AdoptableMachine[], view: IdentityView | null, chosen?: string): string {
  if (machines.length === 0) return "";
  const workstation = view?.workstation_name?.trim().slice(0, MAX_MACHINE_NAME);
  const same = machines.filter((machine) => machine.name === workstation);
  const suggested = same.length === 1 ? same[0] : undefined;
  const adopted = chosen === "new" ? undefined : (machines.find((machine) => machine.id === chosen) ?? suggested);
  const options = machines
    .map(
      (machine) =>
        `<label class="ds-radio"><input type="radio" name="enroll-mode" value="${esc(machine.id)}"${machine === adopted ? " checked" : ""} />` +
        `<span>Reprendre la machine « ${esc(machine.name)} »</span></label>`,
    )
    .join("");
  return (
    `<fieldset class="ds-fieldset" data-testid="enroll-machine-choice">` +
    `<legend>Cet appareil est-il déjà enregistré ?</legend>` +
    `<p class="settings-intro">Une machine non révoquée de votre compte existe déjà : reprenez-la pour conserver son identifiant, ou créez une nouvelle machine. Si un autre ordinateur utilise la machine reprise, il devra être reconnecté.</p>` +
    `<label class="ds-radio"><input type="radio" name="enroll-mode" value="new"${adopted ? "" : " checked"} />` +
    `<span>Créer une nouvelle machine</span></label>` +
    options +
    `</fieldset>`
  );
}

async function paintVerification(
  root: HTMLElement,
  platform: Platform,
  session: SessionData,
  again: () => Promise<void>,
): Promise<void> {
  const step = stepById("verification");
  const shell = getDesktopShell();
  if (shell) await refreshDaemon(shell).catch(() => undefined);
  const daemonText = shell ? `Assistant local : ${daemonLabel(shell.daemon)}` : "Assistant local : état inconnu.";
  const { view, error } = await readIdentity(platform);
  session.identity = view;
  session.identityError = error;
  const machineReady = error === null;
  const secretStatus = view?.secrets?.[0]?.status;
  // A5 : sans credential (ou révoqué), le poste s'enregistre lui-même avec la
  // session de l'étape « Connexion » ; aucun admin, aucun jeton affiché.
  const canEnroll =
    view !== null && (secretStatus === "absent" || secretStatus === "revoked") && (await daemonGrantsEnroll(platform));
  const authed = hasToken();
  const machines = canEnroll && authed ? await readAdoptableMachines(createApiClient(apiBaseUrl())) : [];
  const enrollHtml = !canEnroll
    ? view !== null && (secretStatus === "absent" || secretStatus === "revoked")
      ? `<p class="settings-intro" data-testid="enroll-unavailable">${esc(ENROLL_UPDATE_MESSAGE)}</p>`
      : ""
    : authed
      ? `<label class="settings-field">Nom de cet appareil` +
        `<input id="enroll-machine-name" name="machine_name" type="text" autocomplete="off" maxlength="${MAX_MACHINE_NAME}" value="${esc(defaultMachineName(view))}" /></label>` +
        machineChoiceHtml(machines, view, session.enrollMode) +
        `<div class="settings-actions" data-testid="enroll-machine"><button class="ds-btn ds-btn--primary" type="button" data-action="enroll">Enregistrer cet appareil</button></div>`
      : `<p class="settings-intro" data-testid="enroll-needs-login">Connectez-vous à l'étape « Connexion » pour enregistrer cet appareil.</p>`;
  const body =
    errorHtml(session.error) +
    noticeHtml(session.notice) +
    `<dl class="settings-rows">` +
    `<div class="settings-row"><dt>Assistant local</dt><dd>${esc(daemonText)}</dd></div>` +
    `<div class="settings-row"><dt>Cet appareil</dt><dd>${esc(error ?? "Reconnu — prêt à travailler.")}</dd></div>` +
    `</dl>` +
    enrollHtml +
    (machineReady || canEnroll
      ? ""
      : `<p class="settings-intro">Si une action est nécessaire côté serveur, faites-la valider puis revenez ici avec « Revérifier ».</p>`) +
    navButtons({
      prev: previousStep("verification"),
      extra:
        `<button class="ds-btn" type="button" data-action="recheck">Revérifier</button>` +
        `<button class="ds-btn ds-btn--primary" type="button" data-action="next" ${machineReady ? "" : "disabled"}>Continuer</button>`,
    });
  root.innerHTML = layout(session, step, "verification", body);
  session.notice = null;
  root.querySelectorAll<HTMLInputElement>("input[name=enroll-mode]").forEach((input) =>
    input.addEventListener("change", () => {
      session.enrollMode = input.value;
    }),
  );
  root.querySelector<HTMLButtonElement>("[data-action=enroll]")?.addEventListener("click", (event) => {
    const token = getToken();
    if (view === null || token === null) return;
    const machineName = (root.querySelector<HTMLInputElement>("#enroll-machine-name")?.value ?? "").trim();
    const refusal = machineNameRefusal(machineName);
    if (refusal) {
      session.error = refusal;
      void again();
      return;
    }
    const chosen = root.querySelector<HTMLInputElement>("input[name=enroll-mode]:checked")?.value ?? "new";
    const adoptMachineId = chosen !== "new" ? chosen : undefined;
    if (!lockButton(event.currentTarget as HTMLButtonElement, "Enregistrement…")) return;
    void daemonGrantsEnroll(platform)
      .then((granted) => {
        if (!granted) return null;
        return platform.request("identity.enroll", {
          profile: view.profile,
          human_session: token,
          machine_name: machineName,
          replace_existing: secretStatus === "revoked",
          ...(adoptMachineId !== undefined ? { adopt_machine_id: adoptMachineId } : {}),
        });
      })
      .then((answer) => {
        if (answer === null) {
          session.error = ENROLL_UPDATE_MESSAGE;
        } else if (answer.ok) {
          const outcome = (answer.response.payload as { outcome?: string }).outcome;
          session.error = null;
          session.notice = outcome === "already_enrolled" ? "Cet appareil était déjà enregistré." : "Appareil enregistré.";
        } else {
          session.error = enrollErrorMessage(answer.error);
        }
        return again();
      });
  });
  root.querySelector("[data-action=recheck]")?.addEventListener("click", () => {
    session.error = null;
    void again();
  });
  root.querySelector("[data-action=prev]")?.addEventListener("click", () => {
    go(session, previousStep("verification") ?? "connexion");
    void again();
  });
  root.querySelector("[data-action=next]")?.addEventListener("click", () => {
    go(session, nextStep("verification") ?? "final");
    void again();
  });
}

function adoptStudio(session: SessionData, studio: StudioSummary): void {
  setActiveStudioId(studio.id);
  session.state = { ...session.state, studioId: studio.id, studioName: studio.name, studioSlug: studio.slug };
}

/** Un studio existant se reprend tel quel ; seuls propriétaire et administrateur invitent. */
function chooseExistingStudio(session: SessionData, studio: StudioSummary): void {
  adoptStudio(session, studio);
  go(session, studio.role === "owner" || studio.role === "admin" ? "inviter" : "final");
}

function setFeedback(root: HTMLElement, html: string): void {
  const box = root.querySelector<HTMLElement>("#onboarding-feedback");
  if (box) box.innerHTML = html;
}

function restoreButton(button: HTMLButtonElement | null, label: string): void {
  if (!button) return;
  button.disabled = false;
  button.textContent = label;
  button.removeAttribute("aria-busy");
}

async function paintStudio(
  root: HTMLElement,
  _platform: Platform,
  session: SessionData,
  again: () => Promise<void>,
): Promise<void> {
  void _platform;
  const step = stepById("studio");
  const baseUrl = apiBaseUrl();
  let studios: StudioSummary[] = [];
  let loadError: string | null = null;
  try {
    studios = await listStudios(baseUrl);
  } catch (error) {
    loadError = userError(error);
  }
  const name = session.state.studioName ?? "";
  const body =
    errorHtml(session.error ?? loadError) +
    `<form data-testid="studio-form" novalidate>` +
    `<label class="settings-field">Nom du studio` +
    `<input id="studio-name-input" name="name" type="text" required maxlength="80" autocomplete="off" aria-describedby="studio-hint onboarding-feedback" value="${esc(name)}" /></label>` +
    `<p class="settings-intro" id="studio-hint">Modifiable plus tard dans Réglages. <span data-testid="studio-slug">adresse : #/studios/${esc(studioSlugPreview(name))}</span></p>` +
    `<div id="onboarding-feedback" data-testid="studio-feedback" role="alert"></div>` +
    `<div class="settings-actions"><button class="ds-btn ds-btn--primary" type="submit">Créer le studio</button>` +
    (studios.length > 0 ? `<button class="ds-btn" type="button" data-action="skip-studio">Passer</button>` : "") +
    `</div></form>` +
    navButtons({ prev: previousStep("studio") });
  root.innerHTML = layout(session, step, "studio", body);
  const input = root.querySelector<HTMLInputElement>("#studio-name-input");
  input?.addEventListener("input", () => {
    input.removeAttribute("aria-invalid");
    const slug = root.querySelector("[data-testid=studio-slug]");
    if (slug) slug.textContent = `adresse : #/studios/${studioSlugPreview(input.value)}`;
  });
  const existing = studios.find((studio) => studio.role === "owner") ?? studios[0];
  root.querySelector("[data-action=skip-studio]")?.addEventListener("click", () => {
    if (!existing) return;
    chooseExistingStudio(session, existing);
    void again();
  });
  root.querySelector("[data-action=prev]")?.addEventListener("click", () => {
    go(session, "bienvenue");
    void again();
  });
  root.querySelector<HTMLFormElement>("[data-testid=studio-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const typed = (input?.value ?? "").trim();
    const invalid = validateStudioName(typed);
    if (invalid !== null) {
      input?.setAttribute("aria-invalid", "true");
      setFeedback(root, `<p class="ds-field-error">${esc(invalid)}</p>`);
      input?.focus();
      return;
    }
    const same = studios.find((studio) => studio.name.trim().toLowerCase() === typed.toLowerCase());
    if (same) {
      input?.setAttribute("aria-invalid", "true");
      setFeedback(
        root,
        `<p class="ds-field-error">Vous avez déjà un studio de ce nom. Choisissez-en un autre ou ouvrez l'existant.</p>` +
          `<button class="ds-btn" type="button" data-action="open-existing">Ouvrir « ${esc(same.name)} »</button>`,
      );
      root.querySelector("[data-action=open-existing]")?.addEventListener("click", () => {
        chooseExistingStudio(session, same);
        void again();
      });
      return;
    }
    const submit = root.querySelector<HTMLButtonElement>("button[type=submit]");
    if (!lockButton(submit, "Création du studio…")) return;
    input?.removeAttribute("aria-invalid");
    setFeedback(root, "");
    void createStudio(baseUrl, typed)
      .then((studio) => {
        adoptStudio(session, studio);
        go(session, "inviter");
        return again();
      })
      .catch((error: unknown) => {
        restoreButton(submit, "Créer le studio");
        const limit = planLimitFromError(error);
        if (limit === null) {
          setFeedback(root, `<p class="ds-field-error">${esc(userError(error))}</p>`);
          return;
        }
        const counts = limit.used !== null && limit.max !== null ? `${limit.used} studios sur ${limit.max}` : "nombre de studios";
        setFeedback(
          root,
          `<p class="ds-field-error" data-testid="studio-limit">Limite atteinte : ${esc(counts)} avec le plan Gratuit. ` +
            `Vous pouvez rejoindre d'autres studios sans limite ; pour en créer un de plus, passez à Pro.</p>` +
            `<a class="ds-btn" href="#/abonnement">Voir l'abonnement</a>`,
        );
      });
  });
}

/** Adresses saisies, séparées par retour à la ligne, virgule, point-virgule ou espace ; sans doublon. */
export function parseInviteEmails(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).filter((email) => email !== ""))];
}

async function paintInviter(
  root: HTMLElement,
  _platform: Platform,
  session: SessionData,
  again: () => Promise<void>,
): Promise<void> {
  void _platform;
  const studioId = session.state.studioId;
  if (studioId === undefined) {
    go(session, "studio");
    return again();
  }
  const step = stepById("inviter");
  const body =
    errorHtml(session.error) +
    `<form data-testid="invite-form" novalidate>` +
    `<label class="settings-field">Adresses e-mail` +
    `<textarea id="invite-emails" name="emails" rows="3" autocomplete="off" spellcheck="false" placeholder="marie@exemple.fr, karim@exemple.fr" aria-describedby="onboarding-feedback"></textarea></label>` +
    `<div id="onboarding-feedback" data-testid="invite-feedback" role="alert"></div>` +
    `<div class="settings-actions"><button class="ds-btn ds-btn--primary" type="submit">Envoyer les invitations</button>` +
    `<button class="ds-btn" type="button" data-action="later">Plus tard</button></div></form>` +
    navButtons({ prev: previousStep("inviter") });
  root.innerHTML = layout(session, step, "inviter", body);
  const field = root.querySelector<HTMLTextAreaElement>("#invite-emails");
  const next = (): void => {
    go(session, nextStep("inviter") ?? "final");
    void again();
  };
  root.querySelector("[data-action=later]")?.addEventListener("click", next);
  root.querySelector("[data-action=prev]")?.addEventListener("click", () => {
    go(session, previousStep("inviter") ?? "studio");
    void again();
  });
  root.querySelector<HTMLFormElement>("[data-testid=invite-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const emails = parseInviteEmails(field?.value ?? "");
    if (emails.length === 0) {
      setFeedback(root, `<p class="ds-field-error">Indiquez au moins une adresse, ou choisissez « Plus tard ».</p>`);
      return;
    }
    const bad = emails.filter((email) => validateInviteEmail(email) !== null);
    if (bad.length > 0) {
      setFeedback(root, `<p class="ds-field-error">${esc(INVITE_EMAIL_INVALID_MESSAGE)} ${esc(bad.join(", "))}</p>`);
      field?.setAttribute("aria-invalid", "true");
      return;
    }
    const submit = root.querySelector<HTMLButtonElement>("button[type=submit]");
    if (!lockButton(submit, "Envoi…")) return;
    field?.removeAttribute("aria-invalid");
    const failed: string[] = [];
    const reasons = new Set<string>();
    void emails
      .reduce(
        (chain, email) =>
          chain.then(() =>
            createStudioInvitation(apiBaseUrl(), studioId, email, "member").then(
              () => undefined,
              (error: unknown) => {
                failed.push(email);
                reasons.add(
                  planLimitFromError(error) !== null
                    ? "plus de place libre dans ce studio."
                    : error instanceof ApiError && error.status === 409
                      ? "cette personne est déjà dans le studio ou déjà invitée."
                      : userError(error),
                );
              },
            ),
          ),
        Promise.resolve(),
      )
      .then(() => {
        if (failed.length === 0) {
          next();
          return;
        }
        restoreButton(submit, "Envoyer les invitations");
        if (field) field.value = failed.join("\n");
        const plural = failed.length > 1 ? "s" : "";
        setFeedback(
          root,
          `<p class="ds-field-error">${esc(`${failed.length} invitation${plural} non envoyée${plural} : ${[...reasons].join(" ; ")}`)}</p>`,
        );
      });
  });
}

async function paintFinal(
  root: HTMLElement,
  platform: Platform,
  session: SessionData,
  again: () => Promise<void>,
): Promise<void> {
  const step = stepById("final");
  const serverOk = (await probeServer()).ok;
  const machine = (await readIdentity(platform)).error === null ? "Reconnu" : "À vérifier";
  const rows: Array<[string, string]> = [
    ["Studio", session.state.studioName ?? "Aucun studio choisi"],
    ["Cet appareil", machine],
    ["Serveur Studi'OS", serverOk ? "Connecté" : "Injoignable (réessayez ou modifiez l'adresse)"],
  ];
  const body =
    errorHtml(session.error) +
    `<dl class="settings-rows">` +
    rows.map(([label, value]) => `<div class="settings-row"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("") +
    `</dl>` +
    `<p class="settings-intro">Projet, dossier et outils IA se proposent ensuite, quand vous voudrez, sans obligation.</p>` +
    `<p class="settings-actions"><a class="ds-btn" href="#/projects" data-testid="onboarding-to-projects">Créer un projet</a>` +
    `<a class="ds-btn" href="#/reglages/dossiers" data-testid="onboarding-to-workspaces">Choisir un dossier</a>` +
    `<a class="ds-btn" href="#/configuration/integrations" data-testid="onboarding-to-tools">Connecter vos outils IA</a></p>` +
    navButtons({
      prev: previousStep("final"),
      extra: `<button class="ds-btn ds-btn--primary" type="button" data-action="finish">Aller à Aujourd'hui</button>`,
    });
  root.innerHTML = layout(session, step, "final", body);
  root.querySelector("[data-action=prev]")?.addEventListener("click", () => {
    go(session, previousStep("final") ?? "inviter");
    void again();
  });
  const complete = (): void => {
    session.state = { ...session.state, status: "completed", current: "termine", completedAt: utcNow() };
    persist(session);
  };
  // Tant que l'assistant est en cours, `main.ts` redirige hors de #/bienvenue : terminer avant de suivre un lien.
  root.querySelectorAll("a[data-testid^=onboarding-to-]").forEach((link) => link.addEventListener("click", complete));
  root.querySelector("[data-action=finish]")?.addEventListener("click", () => {
    complete();
    location.hash = "#/";
  });
}

async function paintTermine(
  root: HTMLElement,
  _platform: Platform,
  session: SessionData,
  _again: () => Promise<void>,
  step: OnboardingStep,
): Promise<void> {
  void _platform;
  void _again;
  root.innerHTML = layout(
    session,
    step,
    "termine",
    `<p class="settings-notice" role="status">Votre appareil est prêt. Les dossiers se configurent depuis « Dossiers du projet », sans obligation.</p>` +
      `<div class="settings-actions"><a class="ds-btn ds-btn--primary" href="#/">Ouvrir le tableau de bord</a> ` +
      `<a class="ds-btn" href="#/reglages/dossiers">Aller aux espaces de travail</a></div>`,
  );
}
