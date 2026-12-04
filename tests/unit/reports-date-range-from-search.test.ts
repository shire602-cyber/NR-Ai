/** T-388: dashboard drill-through links (from/to, asOf) set the Reports initial date range. */
import { describe, expect, it } from "vitest";
import { format } from "date-fns";
import { dateRangeFromSearch } from "../../client/src/pages/reports/model/reportComparisons";

const iso = (d: Date | undefined) => (d ? format(d, "yyyy-MM-dd") : undefined);

describe("dateRangeFromSearch", () => {
  it("reads exact from/to as local dates", () => {
    const r = dateRangeFromSearch("?report=profit-loss&from=2026-04-01&to=2026-06-30");
    expect(iso(r.from)).toBe("2026-04-01");
    expect(iso(r.to)).toBe("2026-06-30");
  });
  it("asOf sets to=asOf and from=Jan 1 of that year", () => {
    const r = dateRangeFromSearch("report=balance-sheet&asOf=2026-11-29");
    expect(iso(r.from)).toBe("2026-01-01");
    expect(iso(r.to)).toBe("2026-11-29");
  });
  it("malformed values give an empty range", () => {
    for (const s of [
      "from=2026-4-1&to=2026-06-30",
      "from=2026-02-30&to=2026-03-01",
      "from=abc&to=2026-06-30",
      "from=2026-04-01",
      "asOf=29-11-2026",
      "",
    ]) {
      expect(dateRangeFromSearch(s)).toEqual({ from: undefined, to: undefined });
    }
  });
  it("reversed range gives an empty range", () => {
    expect(dateRangeFromSearch("from=2026-06-30&to=2026-04-01")).toEqual({
      from: undefined,
      to: undefined,
    });
  });
});
