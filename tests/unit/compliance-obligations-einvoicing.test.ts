/** T-238: calendar e-invoicing milestones come from einvoice/scope.ts (one source). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uaeToday } from "../../shared/uae-date";
import { einvoicingMilestoneSpecs } from "../../server/services/compliance-obligations.service";
import { EINVOICE_TIMELINE } from "../../server/services/einvoice/scope";

const facts = (over: Record<string, string | null> = {}) => ({
  einvoiceScope: "b2b" as string | null,
  einvoiceTurnoverBand: null as string | null,
  einvoiceGoLiveDate: null as string | null,
  ...over,
});
const noRevenue = async () => null;
const byKey = (specs: Array<{ key: string; dueDate: string }>, key: string) =>
  specs.find((s) => s.key === key)?.dueDate;

describe("compliance calendar e-invoicing milestones", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T08:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("uses the stored large band with no CT return: go-live 2027-01-01", async () => {
    expect(uaeToday()).toBe("2026-12-02");
    const specs = await einvoicingMilestoneSpecs(
      facts({ einvoiceTurnoverBand: "large" }),
      2027,
      noRevenue
    );
    expect(byKey(specs, "einvoicing:golive")).toBe("2027-01-01");
    const y2026 = await einvoicingMilestoneSpecs(
      facts({ einvoiceTurnoverBand: "large" }),
      2026,
      noRevenue
    );
    expect(byKey(y2026, "einvoicing:asp")).toBe(EINVOICE_TIMELINE.large.appointAspBy);
    expect(byKey(y2026, "einvoicing:asp")).not.toBe("2026-07-31");
  });

  it("standard band gives 2027-07-01 and the timeline ASP date", async () => {
    const specs = await einvoicingMilestoneSpecs(
      facts({ einvoiceTurnoverBand: "standard" }),
      2027,
      noRevenue
    );
    expect(byKey(specs, "einvoicing:golive")).toBe("2027-07-01");
    expect(byKey(specs, "einvoicing:asp")).toBe(EINVOICE_TIMELINE.standard.appointAspBy);
  });

  it("government band uses its own dates", async () => {
    const specs = await einvoicingMilestoneSpecs(
      facts({ einvoiceTurnoverBand: "government" }),
      2027,
      noRevenue
    );
    expect(byKey(specs, "einvoicing:golive")).toBe(EINVOICE_TIMELINE.government.goLive);
  });

  it("a stored go-live override wins over the band", async () => {
    const specs = await einvoicingMilestoneSpecs(
      facts({ einvoiceTurnoverBand: "standard", einvoiceGoLiveDate: "2027-04-15" }),
      2027,
      noRevenue
    );
    expect(byKey(specs, "einvoicing:golive")).toBe("2027-04-15");
  });

  it("scope none gives no milestones", async () => {
    const specs = await einvoicingMilestoneSpecs(
      facts({ einvoiceScope: "none", einvoiceTurnoverBand: "large" }),
      2027,
      noRevenue
    );
    expect(specs).toEqual([]);
  });

  it("falls back to CT revenue only when no band is stored", async () => {
    const big = await einvoicingMilestoneSpecs(facts(), 2027, async () => 60_000_000);
    expect(byKey(big, "einvoicing:golive")).toBe("2027-01-01");
    const small = await einvoicingMilestoneSpecs(facts(), 2027, async () => 1_000_000);
    expect(byKey(small, "einvoicing:golive")).toBe("2027-07-01");
    // A stored band is not overridden by revenue.
    const stored = await einvoicingMilestoneSpecs(
      facts({ einvoiceTurnoverBand: "standard" }),
      2027,
      async () => 60_000_000
    );
    expect(byKey(stored, "einvoicing:golive")).toBe("2027-07-01");
  });
});
