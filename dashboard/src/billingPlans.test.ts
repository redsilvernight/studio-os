import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PLAN_LIMITS } from "./billingPlans";

const SEED = readFileSync(new URL("../../services/api/alembic/versions/0052_plans_entitlements.py", import.meta.url), "utf8");

describe("catalogue affiché", () => {
  it("recopie exactement les limites appliquées par le serveur", () => {
    const units: Record<string, number> = { GIB: 1024 ** 3, MIB: 1024 ** 2 };
    const seeded: Record<string, (number | null)[]> = {};
    for (const [, plan, key, raw] of SEED.matchAll(/\("(free|pro)", "(\w+)", (None|\d+(?: \* [GM]IB)?),/g)) {
      const value = raw === "None" ? null : raw!.split(" * ").reduce((total, part) => total * (units[part] ?? Number(part)), 1);
      (seeded[key!] ??= [])[plan === "free" ? 0 : 1] = value;
    }
    expect(PLAN_LIMITS).toEqual(seeded);
  });
});
