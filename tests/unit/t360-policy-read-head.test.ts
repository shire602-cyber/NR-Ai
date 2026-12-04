/**
 * T-360: a rule spec of exactly "GET" does not cover HEAD (methodMatches compares literally), so
 * HEAD would fall through to the default reports.read and run the GET handler. Read gates must use
 * "READ". This inspects the POLICY_RULES table itself (a source/table inspection, because the
 * defect is the table's shape; the per-route behaviour is covered in tests/db/t356-*).
 */
import { describe, expect, it } from "vitest";
import { POLICY_RULES, resolvePermission } from "../../server/middleware/companyRolePolicy";

// Patterns allowed to stay GET-only, each with a reason. Empty: none needs it.
const GET_ONLY_ALLOW: readonly string[] = [];

describe("[T-360] POLICY_RULES read specs cover HEAD", () => {
  it("no rule uses a bare GET (or a list with GET but no HEAD)", () => {
    const offenders = POLICY_RULES.filter((rule) => {
      const parts = rule.methods.split("|");
      return (
        parts.includes("GET") && !parts.includes("HEAD") && !GET_ONLY_ALLOW.includes(rule.pattern)
      );
    }).map((rule) => `${rule.methods} ${rule.pattern}`);
    expect(offenders).toEqual([]);
  });

  it("HEAD resolves to the same permission as GET on the formerly GET-only routes", () => {
    for (const path of ["webhooks/abc/deliveries", "companies/abc/activity-logs"]) {
      expect(resolvePermission("HEAD", path)).toEqual(resolvePermission("GET", path));
      expect(resolvePermission("HEAD", path)).not.toEqual(["reports.read"]);
    }
  });
});
