/**
 * A5 — Pre-login account screens, shared by Web and Desktop (same bundle):
 * inscription → lien envoyé → vérification (nom + mot de passe) → compte
 * actif, and mot de passe oublié → lien envoyé → nouveau mot de passe.
 *
 * Messages are fixed French texts per outcome, never server text. Terminal
 * outcomes (inscriptions fermées, récupération indisponible, lien invalide)
 * get their own screen; recoverable ones (réseau, limite, …) an inline alert
 * that keeps the typed values. Secrets from emailed links stay in closures:
 * never in the DOM, storage, URL or logs.
 */
import type { StudioClient } from "../api";
import {
  createIdempotencyKeyer,
  passwordProblem,
  requestEmailFlow,
  resetPassword,
  verifyEmail,
  type AccountErrorKind,
  type AccountOutcome,
  type EmailFlow,
} from "../publicAccountApi";
import { bindReveal, REVEAL_BUTTON, supportLinkHtml } from "../login";
import { esc } from "../ui";

export type TerminalKind = "registration_unavailable" | "password_recovery_unavailable" | "invalid_or_expired_token";

export type PublicScreen =
  | { name: "register" }
  | { name: "resend" }
  | { name: "forgot" }
  | { name: "sent"; flow: EmailFlow; email: string }
  | { name: "verify"; token: string }
  | { name: "reset"; token: string }
  | { name: "verified" }
  | { name: "resetDone" }
  | { name: "failure"; kind: TerminalKind; flow: "verify" | "reset" | EmailFlow };

/** Adresse donnée par l'invitation ouverte : l'inscription la reprend, verrouillée. */
let invitedEmail: string | null = null;
export function setInvitedEmail(email: string | null): void {
  invitedEmail = email;
}

export interface PublicAccountDeps {
  client: StudioClient;
  go(screen: PublicScreen): void;
  toLogin(): void;
}

/** Fixed text for every failure kind (A5 : chaque état d'erreur a son écran). */
export const ACCOUNT_MESSAGES: Record<AccountErrorKind, { title: string; message: string }> = {
  registration_unavailable: {
    title: "Inscriptions fermées",
    message: "Ce serveur n'accepte pas de nouvelles inscriptions. Demandez un compte à l'administrateur de votre studio.",
  },
  password_recovery_unavailable: {
    title: "Récupération indisponible",
    message: "La réinitialisation par email n'est pas activée sur ce serveur. Contactez l'administrateur de votre studio.",
  },
  invalid_or_expired_token: {
    title: "Lien invalide ou expiré",
    message: "Ce lien a déjà servi, a été remplacé par un plus récent ou a expiré. Demandez-en un nouveau.",
  },
  rate_limited: {
    title: "Trop de tentatives",
    message: "Trop de tentatives depuis cette connexion. Patientez une minute puis réessayez.",
  },
  registration_quota: {
    title: "Trop de demandes",
    message: "La limite d'inscriptions est atteinte. Réessayez plus tard : l'attente peut durer jusqu'à une heure.",
  },
  invalid_input: {
    title: "Informations refusées",
    message: "Le serveur a refusé ces informations. Vérifiez l'adresse email, le nom et le mot de passe (12 caractères minimum).",
  },
  conflict: {
    title: "Demande déjà en cours",
    message: "Une demande identique est déjà en cours de traitement. Patientez quelques secondes puis réessayez.",
  },
  network: {
    title: "Serveur injoignable",
    message: "Serveur injoignable. Vérifiez votre connexion et l'adresse du serveur, puis réessayez.",
  },
  server: {
    title: "Erreur du serveur",
    message: "Le serveur n'a pas pu traiter la demande. Réessayez dans quelques instants.",
  },
};

function isTerminal(kind: AccountErrorKind): kind is TerminalKind {
  return kind === "registration_unavailable" || kind === "password_recovery_unavailable" || kind === "invalid_or_expired_token";
}

type Journey = "signup" | "recovery";

/** Frise en 3 étapes, présente sur tous les écrans du parcours. */
function stepsHtml(journey: Journey, current: 1 | 2 | 3): string {
  const last = journey === "signup" ? "Nom et mot de passe" : "Nouveau mot de passe";
  const items = ["Votre e-mail", "Ouvrir le lien reçu", last]
    .map((label, index) => `<li${index + 1 === current ? ` aria-current="step"` : ""}>${esc(label)}</li>`)
    .join("");
  return `<ol class="login-steps" data-testid="account-steps" aria-label="Étapes">${items}</ol>`;
}

const journeyOf = (flow: EmailFlow): Journey => (flow === "forgot" ? "recovery" : "signup");

/**
 * Pages légales publiées par le propriétaire de l'instance. Les textes du dépôt
 * (docs/legal) sont des brouillons non publiables : pas de lien tant que les
 * adresses ne sont pas fournies à la construction.
 */
function legalLink(url: string | undefined, label: string): string {
  return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
}

function termsHtml(): string {
  const terms = legalLink(import.meta.env.VITE_TERMS_URL as string | undefined, "conditions d'utilisation");
  const privacy = legalLink(import.meta.env.VITE_PRIVACY_URL as string | undefined, "politique de confidentialité");
  return `<label class="login-check"><input name="terms" type="checkbox" required />
          <span>J'accepte les ${terms} et la ${privacy}.</span></label>`;
}

function box(screen: string, title: string, body: string, back: string | null = "Retour à la connexion"): string {
  return `<main class="login-box" data-testid="account-screen" data-screen="${screen}">
      <p class="login-logo">Studi'OS</p>
      <h1 class="account-title">${esc(title)}</h1>
      ${body}
      ${back === null ? "" : `<p class="meta login-links"><a href="#" data-action="login">${esc(back)}</a></p>`}
      ${supportLinkHtml()}
    </main>`;
}

const ALERT = `<div class="error" role="alert" data-testid="account-error" hidden></div>`;

const EMAIL_FORMS: Record<EmailFlow, { title: string; intro: string; submit: string }> = {
  register: {
    title: "Créer votre compte",
    intro: "Gratuit, sans carte bancaire. Indiquez votre adresse e-mail : vous choisirez votre nom et votre mot de passe en ouvrant le lien reçu, puis votre studio.",
    submit: "Recevoir le lien",
  },
  resend: {
    title: "Renvoyer le lien de vérification",
    intro: "Indiquez l'adresse utilisée à l'inscription. Les liens envoyés auparavant cesseront de fonctionner.",
    submit: "Renvoyer le lien",
  },
  forgot: {
    title: "Mot de passe oublié",
    intro: "Indiquez l'adresse de votre compte pour recevoir un lien de réinitialisation.",
    submit: "Recevoir le lien",
  },
};

function passwordFields(label: string): string {
  return `<label>${esc(label)}
          <input name="password" type="password" autocomplete="new-password" minlength="12" required />
        </label>
        ${REVEAL_BUTTON}
        <p class="meta" data-testid="password-rule" aria-live="polite">12 caractères minimum, sans règle compliquée.</p>
        <label>Confirmer le mot de passe
          <input name="confirmation" type="password" autocomplete="new-password" minlength="12" required />
        </label>
        ${REVEAL_BUTTON}`;
}

function screenHtml(screen: PublicScreen): string {
  switch (screen.name) {
    case "register":
    case "resend":
    case "forgot": {
      const form = EMAIL_FORMS[screen.name];
      return box(
        screen.name,
        form.title,
        `${stepsHtml(journeyOf(screen.name), 1)}
      <p class="meta">${esc(form.intro)}</p>
      <form data-form="email" novalidate>
        <label>Adresse e-mail
          <input name="email" type="email" autocomplete="email" required ${screen.name === "register" && invitedEmail !== null ? `value="${esc(invitedEmail)}" readonly` : ""} />
        </label>
        ${screen.name === "register" && invitedEmail !== null ? `<p class="meta">Adresse de votre invitation : vous rejoindrez le studio dès sa vérification.</p>` : ""}
        <button type="submit">${esc(form.submit)}</button>
      </form>
      ${ALERT}
      ${screen.name === "register" ? `<p class="meta login-links"><a href="#" data-go="resend">Lien non reçu ou expiré ?</a></p>` : ""}`,
        screen.name === "register" ? "Déjà un compte ? Se connecter" : undefined,
      );
    }
    case "sent": {
      const text =
        screen.flow === "forgot"
          ? `Si un compte existe pour « ${esc(screen.email)} », un lien de réinitialisation vient d'être envoyé.`
          : `Si une inscription est possible pour « ${esc(screen.email)} », un lien de vérification vient d'être envoyé. Ouvrez-le pour choisir votre nom et votre mot de passe.`;
      return box(
        "sent",
        "Vérifiez votre boîte mail",
        `${stepsHtml(journeyOf(screen.flow), 2)}
      <p class="state" role="status">${text}</p>
      <p class="meta">Le lien expire après un délai limité. Pensez à vérifier les courriers indésirables.</p>
      <form data-form="again"><button type="submit">Renvoyer le lien</button></form>
      <p class="meta" role="status" data-testid="account-notice" hidden></p>
      <p class="meta login-links"><a href="#" data-go="change">Changer d'adresse</a></p>
      ${ALERT}`,
      );
    }
    case "verify":
      return box(
        "verify",
        "Finaliser votre inscription",
        `${stepsHtml("signup", 3)}
      <p class="meta">Choisissez le nom affiché à votre équipe et votre mot de passe.</p>
      <form data-form="verify" novalidate>
        <label>Nom affiché
          <input name="display_name" type="text" autocomplete="name" maxlength="100" required />
        </label>
        ${passwordFields("Mot de passe")}
        ${termsHtml()}
        <button type="submit">Activer mon compte</button>
      </form>
      ${ALERT}`,
      );
    case "reset":
      return box(
        "reset",
        "Nouveau mot de passe",
        `${stepsHtml("recovery", 3)}
      <p class="meta">Toutes vos sessions ouvertes seront fermées.</p>
      <form data-form="reset" novalidate>
        ${passwordFields("Nouveau mot de passe")}
        <button type="submit">Enregistrer le mot de passe</button>
      </form>
      ${ALERT}`,
      );
    case "verified":
      return box(
        "verified",
        "Adresse vérifiée",
        `<p class="state" role="status">Votre compte est actif. Connectez-vous pour créer votre studio ou rejoindre celui qui vous invite.</p>
      <form data-form="login"><button type="submit">Se connecter</button></form>`,
        null,
      );
    case "resetDone":
      return box(
        "resetDone",
        "Mot de passe modifié",
        `<p class="state" role="status">Toutes vos sessions ont été fermées. Connectez-vous avec le nouveau mot de passe.</p>
      <form data-form="login"><button type="submit">Se connecter</button></form>`,
        null,
      );
    case "failure": {
      const text = ACCOUNT_MESSAGES[screen.kind];
      const retry =
        screen.kind === "invalid_or_expired_token"
          ? `<form data-form="retry"><button type="submit">Demander un nouveau lien</button></form>`
          : "";
      return box(
        `failure-${screen.kind}`,
        text.title,
        `<p class="error" role="alert" data-testid="account-failure">${esc(text.message)}</p>${retry}`,
      );
    }
  }
}

function showAlert(container: HTMLElement, kind: AccountErrorKind | null, text?: string): void {
  const alert = container.querySelector<HTMLElement>("[data-testid=account-error]");
  if (alert === null) return;
  alert.textContent = text ?? (kind !== null ? ACCOUNT_MESSAGES[kind].message : "");
  alert.hidden = alert.textContent === "";
}

type FieldError = [name: string, message: string | null];

/** Every invalid field gets its own message; focus goes to the first one. */
function showFieldErrors(form: HTMLFormElement, checks: FieldError[]): boolean {
  form.querySelectorAll("[data-field-error]").forEach((node) => node.remove());
  form.querySelectorAll("input[aria-invalid]").forEach((input) => {
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
  });
  let first: HTMLInputElement | null = null;
  for (const [name, message] of checks) {
    const input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (message === null || input === null) continue;
    const error = document.createElement("p");
    error.className = "error";
    error.id = `account-${name}-error`;
    error.dataset["fieldError"] = name;
    error.textContent = message;
    const label = input.closest("label") ?? input;
    // The reveal button must stay right after its label.
    const next = label.nextElementSibling;
    (next?.matches("[data-reveal]") ? next : label).after(error);
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", error.id);
    first ??= input;
  }
  first?.focus();
  return first !== null;
}

function passwordChecks(form: HTMLFormElement): FieldError[] {
  const password = field(form, "password");
  return [
    ["password", passwordProblem(password, password)],
    ["confirmation", field(form, "confirmation") === password ? null : "Les deux mots de passe ne correspondent pas."],
  ];
}

/** Run a submit with the button busy; terminal outcomes switch screen. */
async function submitting(
  form: HTMLFormElement,
  busyLabel: string,
  run: () => Promise<AccountOutcome>,
): Promise<AccountOutcome> {
  const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
  const label = button?.textContent ?? "";
  if (button !== null) {
    button.disabled = true;
    button.textContent = busyLabel;
  }
  try {
    return await run();
  } finally {
    if (button !== null) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

function field(form: HTMLFormElement, name: string): string {
  return form.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value ?? "";
}

export function renderPublicAccount(container: HTMLElement, screen: PublicScreen, deps: PublicAccountDeps): void {
  container.innerHTML = screenHtml(screen);
  const keyer = createIdempotencyKeyer();

  const fail = (kind: AccountErrorKind, flow: "verify" | "reset" | EmailFlow): void => {
    if (isTerminal(kind)) deps.go({ name: "failure", kind, flow });
    else showAlert(container, kind);
  };

  container.querySelectorAll<HTMLAnchorElement>("a[data-action=login]").forEach((link) =>
    link.addEventListener("click", (event) => {
      event.preventDefault();
      deps.toLogin();
    }),
  );
  container.querySelector<HTMLAnchorElement>("a[data-go=resend]")?.addEventListener("click", (event) => {
    event.preventDefault();
    deps.go({ name: "resend" });
  });

  container.querySelector<HTMLAnchorElement>("a[data-go=change]")?.addEventListener("click", (event) => {
    event.preventDefault();
    if (screen.name === "sent") deps.go({ name: screen.flow });
  });
  bindReveal(container);
  const rule = container.querySelector<HTMLElement>("[data-testid=password-rule]");
  const passwordInput = container.querySelector<HTMLInputElement>('input[name="password"]');
  passwordInput?.addEventListener("input", () => {
    if (rule === null) return;
    const missing = 12 - [...passwordInput.value].length;
    rule.textContent = missing > 0 ? `12 caractères minimum (il en manque ${missing}).` : "12 caractères minimum : c'est bon.";
  });

  const form = container.querySelector<HTMLFormElement>("form[data-form]");
  if (form === null) return;
  const kind = form.dataset["form"];

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    showAlert(container, null);
    if (kind === "login") {
      deps.toLogin();
      return;
    }
    if (kind === "retry" && screen.name === "failure") {
      deps.go({ name: screen.flow === "reset" || screen.flow === "forgot" ? "forgot" : "resend" });
      return;
    }
    if (kind === "email" && (screen.name === "register" || screen.name === "resend" || screen.name === "forgot")) {
      const flow = screen.name;
      const email = field(form, "email").trim();
      const valid = /^[^@\s]+@[^@\s]+$/.test(email) && email.length <= 254;
      if (showFieldErrors(form, [["email", valid ? null : "Saisissez une adresse e-mail valide."]])) return;
      void submitting(form, "Envoi…", () => requestEmailFlow(deps.client, flow, email, keyer.keyFor(email))).then((outcome) => {
        if (outcome.ok) deps.go({ name: "sent", flow, email });
        else fail(outcome.kind, flow);
      });
      return;
    }
    if (kind === "again" && screen.name === "sent") {
      const flow: EmailFlow = screen.flow === "forgot" ? "forgot" : "resend";
      void submitting(form, "Envoi…", () => requestEmailFlow(deps.client, flow, screen.email, keyer.keyFor(screen.email))).then(
        (outcome) => {
          if (!outcome.ok) {
            fail(outcome.kind, flow);
            return;
          }
          // A deliberate new request: the next click must not replay this one.
          keyer.reset();
          const notice = container.querySelector<HTMLElement>("[data-testid=account-notice]");
          if (notice !== null) {
            notice.textContent = "Un nouveau lien a été demandé. Seul le plus récent fonctionne.";
            notice.hidden = false;
          }
        },
      );
      return;
    }
    if (kind === "verify" && screen.name === "verify") {
      const displayName = field(form, "display_name").trim();
      const nameValid = displayName !== "" && displayName.length <= 100;
      const accepted = form.querySelector<HTMLInputElement>('input[name="terms"]')?.checked === true;
      const invalid = showFieldErrors(form, [
        ["display_name", nameValid ? null : "Indiquez un nom affiché (100 caractères maximum)."],
        ...passwordChecks(form),
        ["terms", accepted ? null : "Cochez la case pour accepter les conditions."],
      ]);
      if (invalid) return;
      const password = field(form, "password");
      void submitting(form, "Activation…", () =>
        verifyEmail(deps.client, { token: screen.token, password, display_name: displayName, accept_terms: true }),
      ).then((outcome) => {
        if (outcome.ok) deps.go({ name: "verified" });
        else fail(outcome.kind, "verify");
      });
      return;
    }
    if (kind === "reset" && screen.name === "reset") {
      if (showFieldErrors(form, passwordChecks(form))) return;
      const password = field(form, "password");
      void submitting(form, "Enregistrement…", () => resetPassword(deps.client, { token: screen.token, new_password: password })).then(
        (outcome) => {
          if (outcome.ok) deps.go({ name: "resetDone" });
          else fail(outcome.kind, "reset");
        },
      );
    }
  });

  container.querySelector<HTMLInputElement>("form input")?.focus();
}
