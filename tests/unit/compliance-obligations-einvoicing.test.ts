/** T-238: calendar e-invoicing milestones come from einvoice/scope.ts (one source). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uaeToday } from "../../shared/uae-date";
import { einvoicingMilestoneSpecs } from "../../server/services/compliance-obligations.service";
import { pickEinvoicingBand } from "../../server/services/einvoice/band-resolver";
import { EINVOICE_TIMELINE, type TurnoverBand } from "../../server/services/einvoice/scope";

const facts = (
  over: { einvoiceScope?: string | null; einvoiceGoLiveDate?: string | null } = {}
) => ({
  einvoiceScope: "b2b" as string | null,
  einvoiceGoLiveDate: null as string | null,
  ...over,
});
const byKey = (specs: Array<{ key: string; dueDate: string }>, key: string) =>
  specs.find((s) => s.key === key)?.dueDate;
const milestones = (
  band: TurnoverBand | null,
  year: number,
  over: Parameters<typeof facts>[0] = {}
) => einvoicingMilestoneSpecs(facts(over), year, band);

describe("compliance calendar e-invoicing milestones", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T08:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("large band: go-live 2027-01-01 and the timeline ASP date", () => {
    expect(uaeToday()).toBe("2026-12-02");
    expect(byKey(milestones("large", 2027), "einvoicing:golive")).toBe("2027-01-01");
    expect(byKey(milestones("large", 2026), "einvoicing:asp")).toBe(
      EINVOICE_TIMELINE.large.appointAspBy
    );
  });

  it("standard band gives 2027-07-01 and the timeline ASP date", () => {
    const specs = milestones("standard", 2027);
    expect(byKey(specs, "einvoicing:golive")).toBe("2027-07-01");
    expect(byKey(specs, "einvoicing:asp")).toBe(EINVOICE_TIMELINE.standard.appointAspBy);
  });

  it("government band uses its own dates", () => {
    expect(byKey(milestones("government", 2027), "einvoicing:golive")).toBe(
      EINVOICE_TIMELINE.government.goLive
    );
  });

  it("a stored go-live override wins over the band", () => {
    const specs = milestones("standard", 2027, { einvoiceGoLiveDate: "2027-04-15" });
    expect(byKey(specs, "einvoicing:golive")).toBe("2027-04-15");
  });

  it("scope none gives no milestones", () => {
    expect(milestones("large", 2027, { einvoiceScope: "none" })).toEqual([]);
    expect(milestones("large", 2026, { einvoiceScope: "none" })).toEqual([]);
  });

  it("a band derived from CT data is titled as an estimate (en and ar); a stored band is not", () => {
    for (const source of ["ct_profile", "ct_revenue"] as const) {
      const specs = einvoicingMilestoneSpecs(facts(), 2027, "large", source);
      expect(specs[0].title).toMatch(/estimate/);
      expect(specs[0].titleAr).toContain("تقدير");
    }
    const stored = einvoicingMilestoneSpecs(facts(), 2027, "large", "stored");
    expect(stored[0].title).not.toMatch(/estimate/);
  });

  it("an unset band gives nothing, or only the override's go-live date", () => {
    expect(milestones(null, 2027)).toEqual([]);
    const specs = milestones(null, 2027, { einvoiceGoLiveDate: "2027-03-01" });
    expect(specs.map((s) => s.key)).toEqual(["einvoicing:golive"]);
    expect(byKey(specs, "einvoicing:golive")).toBe("2027-03-01");
  });
});

describe("pickEinvoicingBand", () => {
  it("resolves stored, then CT profile, then CT revenue, else unset", () => {
    expect(
      pickEinvoicingBand({ storedBand: "government", ctProfileBand: "ge_50m", ctRevenue: 1 })
    ).toEqual({ band: "government", source: "stored" });
    expect(pickEinvoicingBand({ ctProfileBand: "ge_50m", ctRevenue: 1 })).toEqual({
      band: "large",
      source: "ct_profile",
    });
    expect(pickEinvoicingBand({ ctProfileBand: "lt_50m" })).toEqual({
      band: "standard",
      source: "ct_profile",
    });
    expect(pickEinvoicingBand({ ctRevenue: 60_000_000 })).toEqual({
      band: "large",
      source: "ct_revenue",
    });
    expect(pickEinvoicingBand({ ctRevenue: 0 })).toEqual({
      band: "standard",
      source: "ct_revenue",
    });
    expect(pickEinvoicingBand({ ctRevenue: null })).toEqual({ band: null, source: "unset" });
    expect(pickEinvoicingBand({ storedBand: "bogus" })).toEqual({ band: null, source: "unset" });
  });
});
