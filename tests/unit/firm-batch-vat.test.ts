import { describe, expect, it, vi } from "vitest";
import {
  batchVatPeriod,
  buildBatchVatRow,
  computeBatchVatRows,
  mapWithConcurrency,
  type BatchVatCompany,
  type VatEngine,
} from "../../server/services/firm/batch-vat.service";

const company: BatchVatCompany = {
  id: "c1",
  name: "Unit Client LLC",
  trnVatNumber: "100000000000003",
  companyType: "client",
  vatFilingFrequency: "quarterly",
  vatPeriodStartMonth: 1,
  nrTableEligible: true,
};

function fakeEngine(boxesFils: Record<string, number>, complete = true, codes: string[] = []) {
  return vi.fn(async () => ({
    boxesFils,
    // display-only boxes must never be read: give them a wrong value on purpose
    boxes: { box12TotalDueTax: 999, box13RecoverableTax: 999, box14PayableTax: 999 },
    complete,
    issues: codes.map((code) => ({ code })),
  })) as unknown as VatEngine & ReturnType<typeof vi.fn>;
}

describe("firm batch VAT rows", () => {
  const period = { from: "2026-04-01", to: "2026-06-30" };

  it("converts boxes 12/13/14 from fils once and keeps a refund negative", async () => {
    const engine = fakeEngine({
      box12TotalDueTax: 5000,
      box13RecoverableTax: 7550,
      box14PayableTax: -2550,
    });
    const row = await buildBatchVatRow(company, period, engine);
    expect(row).toMatchObject({
      outputVat: 50,
      inputVat: 75.5,
      netPayable: -25.5,
      complete: true,
      issues: [],
      period,
    });
    expect(engine).toHaveBeenCalledWith({
      companyId: "c1",
      from: period.from,
      to: period.to,
      allowIncomplete: true,
      includeGroup: false,
    });
  });

  it("passes complete:false and the issue codes through", async () => {
    const row = await buildBatchVatRow(
      company,
      period,
      fakeEngine({ box12TotalDueTax: 0, box13RecoverableTax: 0, box14PayableTax: 0 }, false, [
        "EMIRATE_MISSING",
      ])
    );
    expect(row.complete).toBe(false);
    expect(row.issues).toEqual(["EMIRATE_MISSING"]);
    expect(row.netPayable).toBe(0);
  });

  it("leaves figures null with VAT_COMPUTE_FAILED when the engine throws", async () => {
    const engine: VatEngine = async () => {
      throw new Error("boom");
    };
    const row = await buildBatchVatRow(company, period, engine);
    expect(row).toMatchObject({
      outputVat: null,
      inputVat: null,
      netPayable: null,
      complete: false,
      issues: ["VAT_COMPUTE_FAILED"],
    });
  });

  it("uses each company's own period unless one is requested", () => {
    const now = new Date("2026-07-15T08:00:00Z");
    expect(batchVatPeriod(company, now)).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    const feb = { ...company, name: "Other Co", vatPeriodStartMonth: 2 };
    expect(batchVatPeriod(feb, now)).toEqual({ from: "2026-02-01", to: "2026-04-30" });
    expect(batchVatPeriod(company, now, period)).toEqual(period);
  });

  it("bounds concurrency and keeps input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14, 16]);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("computes rows for several companies, one failing without failing the rest", async () => {
    let n = 0;
    const engine: VatEngine = async () => {
      if (n++ === 1) throw new Error("x");
      return {
        boxesFils: { box12TotalDueTax: 100, box13RecoverableTax: 0, box14PayableTax: 100 },
        complete: true,
        issues: [],
      } as never;
    };
    const rows = await computeBatchVatRows(
      [company, { ...company, id: "c2" }, { ...company, id: "c3" }],
      { engine, now: new Date("2026-07-15T08:00:00Z"), concurrency: 1 }
    );
    expect(rows.map((r) => r.netPayable)).toEqual([1, null, 1]);
  });
});
