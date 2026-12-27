import { describe, expect, it } from "vitest";
import { scopeLabel } from "./libraryFormat";
import { createFormFieldsHtml, libraryDetailHtml } from "./views/library";

describe("portée platform", () => {
  it("se libelle en français et reste en lecture seule, même pour un admin", () => {
    expect(scopeLabel("platform")).toBe("Fourni par Studi'OS");
    const resource = {
      id: "r1", kind: "rule", stable_key: "core", scope: "platform", status: "active",
      active_version: 1, version: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    } as unknown as Parameters<typeof libraryDetailHtml>[0];

    const html = libraryDetailHtml(resource, [], [], [], true);

    expect(html).toContain("en lecture seule");
    expect(html).not.toContain("library-version-new");
    expect(html).not.toContain("data-deprecate");
    expect(createFormFieldsHtml("rule")).not.toContain('value="platform"');
  });
});
