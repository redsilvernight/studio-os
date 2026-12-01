import { describe, expect, it } from "vitest";
import { invitationHash, invitationNotice, publicHashScreen, readAccountLink, scrubbedPath } from "./accountLink";

describe("readAccountLink", () => {
  it("reads the verification secret from the fragment", () => {
    expect(readAccountLink("/verify-email", "#token=abc123-0123456789")).toEqual({ kind: "verify", token: "abc123-0123456789" });
  });

  it("reads the reset secret under a sub-path", () => {
    expect(readAccountLink("/studio/reset-password/", "#token=xyz-0123456789abc")).toEqual({ kind: "reset", token: "xyz-0123456789abc" });
  });

  it("flags a link without secret", () => {
    expect(readAccountLink("/verify-email", "")).toEqual({ kind: "verify", token: null });
    expect(readAccountLink("/verify-email", "#token=")).toEqual({ kind: "verify", token: null });
  });

  it("ignores every other path", () => {
    expect(readAccountLink("/", "#token=abc")).toBeNull();
    expect(readAccountLink("/not-verify-email", "#token=abc")).toBeNull();
  });
});

describe("scrubbedPath", () => {
  it("returns the application root without the link segment", () => {
    expect(scrubbedPath("/verify-email")).toBe("/");
    expect(scrubbedPath("/studio/reset-password/")).toBe("/studio/");
  });
});

describe("publicHashScreen", () => {
  it("maps the shareable pre-login addresses", () => {
    expect(publicHashScreen("#/inscription")).toBe("register");
    expect(publicHashScreen("#/mot-de-passe-oublie")).toBe("forgot");
    expect(publicHashScreen("#/renvoyer-verification/")).toBe("resend");
    expect(publicHashScreen("#/projets")).toBeNull();
    expect(publicHashScreen("")).toBeNull();
  });
});

describe("emailed invitation link", () => {
  it("is read, scrubbed and turned into the in-app acceptance address", () => {
    expect(readAccountLink("/studio/invitations", "#token=sec")).toEqual({ kind: "invitation", token: "sec" });
    expect(scrubbedPath("/studio/invitations")).toBe("/studio/");
    expect(invitationHash("a/b")).toBe("#/invitations/accept/a%2Fb");
    expect(invitationHash(null)).toBe("#/invitations/accept");
  });

  it("always says what to do, whatever the check answered", () => {
    for (const state of ["valid", "expired", "used", "unknown", "incomplete"]) {
      expect(invitationNotice({ state })).toMatchObject({ retry: false, text: expect.stringMatching(/Connectez-vous|Demandez|Ouvrez/) });
    }
    expect(invitationNotice(null).retry).toBe(true);
  });
});
