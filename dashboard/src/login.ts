/**
 * Human dashboard login (DASH-4).
 *
 * Collects email/password, calls POST /auth/token, and stores the returned
 * JWT in the same in-memory token store used for machine tokens.
 */
import { apiBaseUrl } from "./api";
import { observedFetch } from "./apiEvents";
import { acceptTokens, persistentSessionAvailable, type TokenBody } from "./persistentSession";
import { joinUrl } from "./config";
import { getPlatform } from "./platform";
import { esc } from "./ui";
import { existingEmailProblem, showFieldErrors } from "./fieldErrors";
import { originRefusalMessage } from "./originRefusal";
import { setToken } from "./auth";
import { loadUiMode } from "./uiMode";

type LoginResult = { ok: true } | { ok: false; error: string };

export interface LoginOptions {
  /** Why the user is here (e.g. the session expired). */
  notice?: string;
  /** Session ended (401): render the centred « Session terminée » card. */
  sessionEnded?: boolean;
  /** Desktop only: show the server address and let the user change it. */
  desktop?: boolean;
  onServerChange?: () => void;
  /** A5: show « Créer un compte » / « Mot de passe oublié ? ». */
  onAccountAction?: (action: "register" | "forgot" | "resend") => void;
  /** Hosted inside another page (assistant): no second `main` nor `h1`. */
  embedded?: boolean;
}

/** Fixed French messages (A5): the server's text is never shown. */
export const LOGIN_MESSAGES = {
  invalid:
    "Adresse ou mot de passe incorrect. Si vous venez de vous inscrire, ouvrez d'abord le lien reçu par e-mail. Vérifiez-les puis réessayez.",
  rateLimited: "Trop de tentatives depuis cette connexion. Patientez une minute puis réessayez.",
  unreachable: "Serveur injoignable. Vérifiez votre connexion ou changez l'adresse du serveur, puis réessayez.",
  unreachableWeb: "Studi'OS est injoignable. Vérifiez votre connexion, puis réessayez.",
  failed: "Échec de la connexion. Réessayez dans quelques instants.",
  unexpected: "Réponse inattendue. Réessayez dans quelques instants.",
} as const;

/** Bouton « Afficher » placé juste après le label d'un champ mot de passe. */
export const REVEAL_BUTTON = `<button class="login-reveal" type="button" data-reveal aria-pressed="false">Afficher le mot de passe</button>`;

export function bindReveal(container: HTMLElement): void {
  container.querySelectorAll<HTMLButtonElement>("button[data-reveal]").forEach((button) =>
    button.addEventListener("click", () => {
      const input = button.previousElementSibling?.querySelector("input");
      if (!input) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.setAttribute("aria-pressed", String(show));
      button.textContent = show ? "Masquer le mot de passe" : "Afficher le mot de passe";
    }),
  );
}

/** Mode Expert seulement : connexion par code d'appareil (mémoire seule). */
function deviceCodeHtml(): string {
  return `<div class="login-device">
    <button class="login-reveal" type="button" id="login-device-toggle" aria-expanded="false">Utiliser un code d'appareil</button>
    <form id="login-device-form" hidden novalidate>
      <label>Code d'appareil
        <input id="login-device-input" type="password" autocomplete="off" spellcheck="false" />
      </label>
      <button type="submit">Connecter l'appareil</button>
    </form>
  </div>`;
}

function accountLinksHtml(): string {
  return `<p class="meta login-links" data-testid="login-account-links">
      <a href="#/mot-de-passe-oublie" data-account-action="forgot">Mot de passe oublié ?</a>
      · <a href="#/inscription" data-account-action="register">Créer un compte</a>
    </p>`;
}

/** « Nous écrire » : affiché quand l'instance fournit son adresse de contact. */
export function supportLinkHtml(): string {
  const email = import.meta.env.VITE_SUPPORT_EMAIL as string | undefined;
  return email ? `<p class="meta login-links"><a href="mailto:${esc(email)}">Nous écrire</a></p>` : "";
}

/** The Desktop server line: the address in use and an explicit « Modifier ». */
function serverLineHtml(): string {
  const shown = apiBaseUrl() || "Studi'OS (adresse par défaut)";
  return `<div class="login-server" data-testid="login-server">
    <p class="meta">Serveur : <span data-testid="login-server-effective">${esc(shown)}</span>
      <button class="ds-btn ds-btn--ghost" type="button" id="login-server-edit">Changer</button></p>
    <form id="login-server-form" data-testid="login-server-form" hidden novalidate>
      <label>Adresse du serveur
        <input id="login-server-input" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://studio.exemple.com" />
      </label>
      <button class="ds-btn" type="submit">Enregistrer</button>
    </form>
    <div id="login-server-msg" class="meta" role="status" hidden></div>
  </div>`;
}

function bindServerLine(container: HTMLElement, options: LoginOptions): void {
  const edit = container.querySelector<HTMLButtonElement>("#login-server-edit");
  const form = container.querySelector<HTMLFormElement>("#login-server-form");
  const input = container.querySelector<HTMLInputElement>("#login-server-input");
  const msg = container.querySelector<HTMLDivElement>("#login-server-msg");
  const say = (text: string, isError: boolean): void => {
    if (msg === null) return;
    msg.textContent = text;
    msg.className = isError ? "error" : "meta";
    msg.hidden = false;
  };
  edit?.addEventListener("click", () => {
    if (form !== null) form.hidden = false;
    input?.focus();
  });
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const platform = getPlatform();
    void platform.setServerOrigin(input?.value ?? "").then(async (result) => {
      if (!result.ok) {
        say(originRefusalMessage(result.reason), true);
        return;
      }
      if (!result.state.restart_required) {
        options.onServerChange?.();
        return;
      }
      say("Adresse enregistrée. Redémarrez l'application pour l'utiliser.", false);
      if (msg !== null && !msg.querySelector("button")) {
        const restart = document.createElement("button");
        restart.type = "button";
        restart.className = "ds-btn ds-btn--primary";
        restart.textContent = "Redémarrer maintenant";
        restart.addEventListener("click", () => {
          void platform.restartDesktop().then((started) => {
            if (!started) say("Le redémarrage n'a pas pu être lancé. Fermez puis rouvrez l'application.", true);
          });
        });
        msg.append(" ", restart);
      }
    });
  });
}

export function renderLogin(container: HTMLElement, onLogin: () => void, options: LoginOptions = {}): void {
  const sessionCard =
    options.sessionEnded === true
      ? `<div id="login-session-slot" data-testid="login-session-ended"><p class="state" role="status">${esc(
          options.notice ?? "Pour votre sécurité, reconnectez-vous. Votre travail en attente est conservé.",
        )}</p></div>`
      : options.notice
        ? `<p class="state" role="status" data-testid="login-notice">${esc(options.notice)}</p>`
        : "";
  const [frame, heading] = options.embedded === true ? ["div", "h2"] : ["main", "h1"];
  container.innerHTML = `
    <${frame} class="login-box">
      <p class="login-logo">Studi'OS</p>
      ${sessionCard}
      <${heading} class="account-title">Content de vous revoir</${heading}>
      <p class="meta">Connectez-vous pour retrouver vos projets et votre équipe IA.</p>
      <form id="login-form" novalidate>
        <label>Adresse e-mail
          <input id="login-email" name="email" type="email" autocomplete="email" placeholder="vous@exemple.fr" required />
        </label>
        <label>Mot de passe
          <input id="login-password" name="password" type="password" autocomplete="current-password" required />
        </label>
        ${REVEAL_BUTTON}
        <button type="submit">Se connecter</button>
      </form>
      <div id="login-error" class="error" role="alert" hidden></div>
      ${options.onAccountAction ? accountLinksHtml() : ""}
      ${supportLinkHtml()}
      ${options.desktop ? serverLineHtml() : ""}
      ${loadUiMode() === "expert" ? deviceCodeHtml() : ""}
    </${frame}>
  `;

  const form = container.querySelector<HTMLFormElement>("#login-form");
  const emailInput = container.querySelector<HTMLInputElement>("#login-email");
  const passwordInput = container.querySelector<HTMLInputElement>("#login-password");
  const errorBox = container.querySelector<HTMLDivElement>("#login-error");
  const submit = form?.querySelector<HTMLButtonElement>("button[type=submit]") ?? null;
  bindReveal(container);
  const deviceToggle = container.querySelector<HTMLButtonElement>("#login-device-toggle");
  const deviceForm = container.querySelector<HTMLFormElement>("#login-device-form");
  const deviceInput = container.querySelector<HTMLInputElement>("#login-device-input");
  deviceToggle?.addEventListener("click", () => {
    if (deviceForm !== null) deviceForm.hidden = false;
    deviceToggle.setAttribute("aria-expanded", "true");
    deviceInput?.focus();
  });
  deviceForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const code = deviceInput?.value.trim() ?? "";
    if (code === "") return;
    setToken(code);
    onLogin();
  });
  if (options.desktop) bindServerLine(container, options);
  // Carte « Session terminée » (fiche 16) chargée à part : l'écran de
  // connexion reste dans le chunk d'entrée, le design system non.
  const sessionSlot = container.querySelector<HTMLElement>("#login-session-slot");
  if (sessionSlot !== null) {
    const notice =
      options.notice ?? "Pour votre sécurité, reconnectez-vous. Votre travail en attente est conservé.";
    void import("./ds/ds").then(
      ({ dsSystemState }) => {
        sessionSlot.innerHTML = dsSystemState({
          tone: "warning",
          title: "Session terminée",
          message: notice,
          primary: { label: "Se reconnecter", id: "login-reconnect" },
          testId: "login-session-ended",
        });
        sessionSlot.querySelector<HTMLButtonElement>("#login-reconnect")?.addEventListener("click", () => {
          emailInput?.focus();
        });
      },
      () => {
        /* le paragraphe de repli reste lisible */
      },
    );
  }
  container.querySelectorAll<HTMLAnchorElement>("a[data-account-action]").forEach((link) =>
    link.addEventListener("click", (event) => {
      event.preventDefault();
      options.onAccountAction?.(link.dataset["accountAction"] === "forgot" ? "forgot" : "register");
    }),
  );

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (errorBox !== null) errorBox.hidden = true;

    const email = emailInput?.value.trim() ?? "";
    const password = passwordInput?.value ?? "";
    const invalid = showFieldErrors(form, [
      ["email", existingEmailProblem(email)],
      ["password", password === "" ? "Saisissez votre mot de passe." : null],
    ]);
    if (invalid) return;
    if (submit !== null) {
      submit.disabled = true;
      submit.textContent = "Connexion en cours…";
    }
    const result = await attemptLogin(email, password);
    if (result.ok) {
      onLogin();
    } else {
      if (submit !== null) {
        submit.disabled = false;
        submit.textContent = "Se connecter";
        if (document.activeElement === document.body) submit.focus();
      }
      if (errorBox !== null) {
        const text = document.createElement("span");
        text.id = "login-error-text";
        // Only Desktop lets the user change the server address.
        text.textContent =
          result.error === LOGIN_MESSAGES.unreachable && !options.desktop ? LOGIN_MESSAGES.unreachableWeb : result.error;
        errorBox.replaceChildren(text);
        // Même offre quel que soit le cas réel : rien n'est révélé sur le compte.
        if (result.error === LOGIN_MESSAGES.invalid && options.onAccountAction) {
          const resend = document.createElement("button");
          resend.type = "button";
          resend.className = "login-reveal";
          resend.textContent = "Renvoyer le lien";
          resend.addEventListener("click", () => options.onAccountAction?.("resend"));
          errorBox.append(" ", resend);
        }
        errorBox.hidden = false;
        if (result.error === LOGIN_MESSAGES.invalid) {
          for (const input of [emailInput, passwordInput]) {
            input?.setAttribute("aria-invalid", "true");
            input?.setAttribute("aria-describedby", "login-error-text");
          }
          emailInput?.focus();
        }
      }
    }
  });
}

async function attemptLogin(email: string, password: string): Promise<LoginResult> {
  const base = apiBaseUrl();
  const url = joinUrl(base, "/api/v1/auth/token");
  let response: Response;
  try {
    response = await observedFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // A persistent session only where an OS secret store keeps it (DEC-0142).
      body: JSON.stringify({ email, password, persistent: persistentSessionAvailable() }),
    });
  } catch {
    return { ok: false, error: LOGIN_MESSAGES.unreachable };
  }
  if (!response.ok) {
    // Unverified, disabled and wrong password are one 401 on purpose (A4).
    if (response.status === 401) return { ok: false, error: LOGIN_MESSAGES.invalid };
    if (response.status === 429) return { ok: false, error: LOGIN_MESSAGES.rateLimited };
    return { ok: false, error: LOGIN_MESSAGES.failed };
  }
  const data = (await response.json().catch(() => ({}))) as TokenBody;
  if (await acceptTokens(data)) return { ok: true };
  return { ok: false, error: LOGIN_MESSAGES.unexpected };
}

export function loginOverlayHtml(): string {
  return `<div id="login-overlay" class="login-overlay">${esc("Connexion en cours…")}</div>`;
}
