import { describe, expect, it } from "vitest";
import type { LibraryResource } from "./libraryApi";
import { effectiveResource } from "./skillsContent";

const row = (id: string, scope: string, extra: Partial<LibraryResource> = {}): LibraryResource =>
  ({ id, scope, stable_key: "k", status: "active", active_version: 1, owner_user_id: scope === "user" ? "me" : null, ...extra }) as LibraryResource;
const pick = (...rows: LibraryResource[]): string | undefined => effectiveResource(rows, "k", "me")?.id;

describe("effectiveResource", () => {
  it("prefers my override, then studio, then platform", () => {
    expect(pick(row("p", "platform"), row("s", "studio"), row("u", "user"))).toBe("u");
    expect(pick(row("p", "platform"), row("s", "studio"), row("x", "project"))).toBe("s");
  });
  it("ignores another user's override", () => {
    expect(pick(row("o", "user", { owner_user_id: "them" }), row("s", "studio"))).toBe("s");
  });
  it("skips a deprecated override and a draft hiding a platform definition", () => {
    expect(pick(row("u", "user", { status: "deprecated" }), row("s", "studio"))).toBe("s");
    expect(pick(row("u", "user", { active_version: 0 }), row("s", "studio"), row("p", "platform"))).toBe("s");
  });
});
