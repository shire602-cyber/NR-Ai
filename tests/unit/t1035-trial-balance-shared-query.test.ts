import { describe, expect, it } from "vitest";
import {
  trialBalanceQueryKey,
  trialBalanceQueryPath,
} from "../../client/src/lib/trialBalanceQuery";
import { readFileSync } from "node:fs";

describe("T-1035 shared trial-balance query", () => {
  it("builds the page key and path from one helper", () => {
    expect(trialBalanceQueryKey("c1", "")).toEqual([
      "/api/companies",
      "c1",
      "reports",
      "trial-balance",
      "",
    ]);
    expect(trialBalanceQueryPath("c1", "?from=2026-01-01&to=2026-01-31")).toBe(
      "/api/companies/c1/reports/trial-balance?from=2026-01-01&to=2026-01-31"
    );
  });

  // Source check because mounting the whole Reports page needs the full app shell; this pins that
  // the strip and the page cannot drift apart again.
  it("the strip and the Reports data hook both use the shared helper", () => {
    for (const f of [
      "client/src/components/reports/BooksStatusStrip.tsx",
      "client/src/pages/reports/hooks/useReportsDataQueries.ts",
    ]) {
      const src = readFileSync(f, "utf8");
      expect(src).toContain("trialBalanceQueryKey(");
      expect(src).toContain("trialBalanceQueryPath(");
    }
  });
});
