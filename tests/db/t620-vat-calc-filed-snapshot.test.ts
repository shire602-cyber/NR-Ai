/**
 * T-620: GET /api/vat/autopilot/calculate persists a snapshot by default. The upsert must never
 * overwrite the stored figures of a period whose return is filed; a draft period still updates.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function sale(t: Tenant, amount: number, date: string) {
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme LLC",
    customerTrn: "100000000000011",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Job", quantity: 1, unitPrice: amount, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
}

const readPeriod = (id: string) =>
  h.sql(
    `SELECT output_vat::text, input_vat::text, net_vat_payable::text, reconciliation_snapshot,
            calculated_at, status
       FROM vat_return_periods WHERE id = $1`,
    [id]
  );

describe("T-620 calculate never overwrites a filed VAT period", () => {
  it("keeps the stored snapshot of a filed period; a draft period still updates", async () => {
    const t = await h.createTenant({
      companyColumns: {
        trn_vat_number: "100000000000003",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    const url = `/api/vat/autopilot/calculate/${t.company.id}?periodStart=2026-01-01&periodEnd=2026-03-31&frequency=quarterly`;

    await sale(t, 2000, "2026-02-01");
    const first = await t.as.get(url);
    expect(first.status, first.text).toBe(200);
    const periodId = first.body.periodId as string;
    const [draft1] = await readPeriod(periodId);
    expect(Number(draft1.output_vat)).toBeCloseTo(100, 2);

    // Draft regression: a new sale in the draft period updates the stored snapshot.
    await sale(t, 1000, "2026-02-05");
    const second = await t.as.get(url);
    expect(second.status, second.text).toBe(200);
    const [draft2] = await readPeriod(periodId);
    expect(Number(draft2.output_vat)).toBeCloseTo(150, 2);

    // File the return.
    const gen = await t.as.post(`/api/companies/${t.company.id}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(gen.status, gen.text).toBe(201);
    const ready = await t.as.post(`/api/vat-returns/${gen.body.id}/ready`, {});
    expect(ready.status, ready.text).toBe(200);
    const filed = await t.as.post(`/api/vat-returns/${gen.body.id}/submit`, {
      ftaReferenceNumber: "ET-T620",
      filedOn: "2026-04-20",
    });
    expect(filed.status, filed.text).toBe(200);

    // The VAT period lock now rejects back-dated documents, so make the live figures differ from
    // the stored snapshot directly (as a later data correction would): an overwrite shows up.
    await h.sql("UPDATE vat_return_periods SET output_vat = 123.45 WHERE id = $1", [periodId]);
    const before = await readPeriod(periodId);
    const third = await t.as.get(url);
    expect(third.status, third.text).toBe(200);
    const [after] = await readPeriod(periodId);
    expect(Number(after.output_vat)).toBeCloseTo(123.45, 2);
    expect(await readPeriod(periodId)).toEqual(before);
    expect(third.body.snapshotSaved).toBe(false);
    expect(third.body.periodId).toBe(periodId);
    expect(Number(third.body.boxes.totalOutputVat)).toBeCloseTo(150, 2);
  });
});
