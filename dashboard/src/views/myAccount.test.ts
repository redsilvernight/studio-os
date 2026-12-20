// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "../api";
import { clearToken, setToken } from "../auth";
import { resetIdentityCache } from "../identityApi";
import { renderMyAccount } from "./myAccount";

afterEach(() => {
  resetIdentityCache();
  clearToken();
});

describe("« Mon compte » sans identité lisible", () => {
  it("garde le thème et la déconnexion", async () => {
    setToken("jeton");
    const GET = vi.fn(async () => ({ response: { ok: false }, data: undefined }));
    const client = { GET } as unknown as StudioClient;
    const root = document.createElement("div");
    await renderMyAccount(root, { client, authed: true });
    expect(root.querySelector("#theme-select")).not.toBeNull();
    expect(root.querySelector("[data-my-account-logout]")).not.toBeNull();
    // L'échec n'est pas mis en cache : un nouveau rendu relit l'identité.
    await renderMyAccount(root, { client, authed: true });
    expect(GET).toHaveBeenCalledTimes(2);
  });
});
