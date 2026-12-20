/**
 * A5 — Entry points of the public account screens (DOM-free, unit-testable).
 *
 * Emailed links are `<base>/verify-email#token=…`, `<base>/reset-password#token=…`
 * (services/accounts.py) and `<base>/invitations#token=…` (services/studios.py):
 * the secret lives in the fragment, never sent to a server. The caller reads it once, then
 * replaces the URL with `scrubbedPath()` so it never stays in history. Exception:
 * an invitation secret moves to the in-app `#/invitations/accept/…` route, which
 * has to survive the login.
 */
type AccountLinkKind = "verify" | "reset" | "invitation";

export interface AccountLink {
  kind: AccountLinkKind;
  /** null when the link carries no usable secret. */
  token: string | null;
}

const LINK_PATH = /(?:^|\/)(verify-email|reset-password|invitations)\/?$/;
const LINK_KINDS: Record<string, AccountLinkKind> = {
  "verify-email": "verify",
  "reset-password": "reset",
  invitations: "invitation",
};

export function readAccountLink(pathname: string, hash: string): AccountLink | null {
  const match = LINK_PATH.exec(pathname);
  if (match === null) return null;
  const kind = LINK_KINDS[match[1] as string] as AccountLinkKind;
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token");
  const value = token?.trim() ?? "";
  // A verify/reset secret under 16 characters (API TokenBody) is a cut link.
  const min = kind === "invitation" ? 1 : 16;
  return { kind, token: value.length >= min ? value : null };
}

/** The application root the link was served under, without secret. */
export function scrubbedPath(pathname: string): string {
  const base = pathname.replace(LINK_PATH, "");
  return base.endsWith("/") ? base : `${base}/`;
}

/** In-app acceptance address of an emailed invitation link. */
export function invitationHash(token: string | null): string {
  return token === null ? "#/invitations/accept" : `#/invitations/accept/${encodeURIComponent(token)}`;
}

/** What the login screen says about the invitation it was opened with; `retry` when only the check failed. */
export function invitationNotice(
  preview: { state: string; inviter_display_name?: string | null; studio_name?: string | null; email?: string | null } | null,
): { text: string; retry: boolean } {
  const inviter = preview?.inviter_display_name ?? null;
  switch (preview?.state) {
    case "valid":
      return {
        text: `${inviter ?? "Un membre"} vous invite dans ${preview.studio_name ?? "un studio"}. Connectez-vous pour accepter. Pas encore de compte ? Créez-le avec ${preview.email ?? "l'adresse invitée"} : vous rejoindrez ce studio dès la vérification de votre e-mail.`,
        retry: false,
      };
    case "expired":
      return { text: `Cette invitation a expiré. Demandez à ${inviter ?? "la personne qui vous a invité"} de vous en envoyer une nouvelle.`, retry: false };
    case "used":
      return { text: "Cette invitation a déjà été utilisée. Connectez-vous pour retrouver le studio.", retry: false };
    case "unknown":
      return { text: "Ce lien d'invitation n'est pas reconnu. Demandez-en un nouveau à la personne qui vous a invité.", retry: false };
    case "incomplete":
      return { text: "Lien d'invitation incomplet. Ouvrez à nouveau le lien reçu par e-mail.", retry: false };
    default:
      return { text: "Impossible de vérifier votre invitation. Vérifiez votre connexion.", retry: true };
  }
}

export type PublicHashScreen = "register" | "forgot" | "resend";

const PUBLIC_HASHES: Record<string, PublicHashScreen> = {
  inscription: "register",
  "mot-de-passe-oublie": "forgot",
  "renvoyer-verification": "resend",
};

/** Shareable pre-login addresses (`#/inscription`, …); null otherwise. */
export function publicHashScreen(hash: string): PublicHashScreen | null {
  const key = hash.replace(/^#\/?/, "").replace(/\/$/, "");
  return PUBLIC_HASHES[key] ?? null;
}

export const PUBLIC_HASH: Record<PublicHashScreen, string> = {
  register: "#/inscription",
  forgot: "#/mot-de-passe-oublie",
  resend: "#/renvoyer-verification",
};
