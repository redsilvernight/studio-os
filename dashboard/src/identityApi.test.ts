import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "./api";
import { clearToken, setToken } from "./auth";
import { canProvisionProjects, fetchIdentity, isAdminIdentity, resetIdentityCache } from "./identityApi";
import { useStudioRole } from "./testSupport/studioRole";

const identity = {
  user_id: "u1",
  display_name: "Ada",
  email: "ada@example.test",
  role: "admin",
  machine_id: "m1",
};

function clientReturning(result: { ok: boolean; data?: unknown }): {
  client: StudioClient;
  GET: ReturnType<typeof vi.fn>;
} {
  const GET = vi.fn().mockResolvedValue({
    data: result.data,
    response: { ok: result.ok, status: result.ok ? 200 : 401 } as Response,
  });
  return { client: { GET } as unknown as StudioClient, GET };
}

afterEach(() => {
  clearToken();
  resetIdentityCache();
});

describe("fetchIdentity", () => {
  it("reads /auth/me once per token", async () => {
    useStudioRole("owner");
    setToken("jwt-1");
    const { client, GET } = clientReturning({ ok: true, data: identity });

    expect(await fetchIdentity(client)).toEqual(identity);
    expect(await isAdminIdentity(client)).toBe(true);
    expect(GET).toHaveBeenCalledTimes(1);
    expect(GET).toHaveBeenCalledWith("/api/v1/auth/me");

    setToken("jwt-2");
    await fetchIdentity(client);
    expect(GET).toHaveBeenCalledTimes(2);
  });

  it("returns null without a token or on an error response", async () => {
    const { client, GET } = clientReturning({ ok: false });
    expect(await fetchIdentity(client)).toBeNull();
    expect(GET).not.toHaveBeenCalled();

    setToken("jwt-1");
    expect(await isAdminIdentity(client)).toBe(false);
  });

  it("follows the studio role, not the account role", async () => {
    setToken("jwt-1");
    const { client } = clientReturning({ ok: true, data: { ...identity, role: "developer" } });
    useStudioRole("owner");
    expect(await isAdminIdentity(client)).toBe(true);
    useStudioRole("member");
    expect(await isAdminIdentity(client)).toBe(false);
  });
});

describe("canProvisionProjects", () => {
  function client(accountRole: string, studioRole: string | null, studioId = "s1"): StudioClient {
    const GET = vi.fn((path: string) => {
      if (path === "/api/v1/auth/me") {
        return Promise.resolve({ data: { ...identity, role: accountRole }, response: { ok: true } as Response });
      }
      if (studioRole === null) return Promise.reject(new Error("offline"));
      return Promise.resolve({ data: [{ id: studioId, role: studioRole }], response: { ok: true } as Response });
    });
    return { GET } as unknown as StudioClient;
  }

  it.each([
    ["readonly", "owner", true],
    ["readonly", "admin", true],
    ["readonly", "member", false],
    ["admin", "member", false],
    ["developer", "member", false],
    ["developer", "owner", true],
    ["readonly", null, false],
  ])("account %s, studio %s: %s", async (accountRole, studioRole, expected) => {
    setToken("jwt-1");
    expect(await canProvisionProjects(client(accountRole, studioRole))).toBe(expected);
  });

  it("keeps the developer shortcut inside the internal studio only", async () => {
    setToken("jwt-1");
    const internal = "00000000-0000-0000-0000-000000000001";
    expect(await canProvisionProjects(client("developer", "member", internal))).toBe(true);
    resetIdentityCache();
    expect(await canProvisionProjects(client("readonly", "member", internal))).toBe(false);
  });
});
