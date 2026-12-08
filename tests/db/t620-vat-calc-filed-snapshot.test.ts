/**
 * T-620: POST /api/vat/autopilot/calculate persists a snapshot by default. The upsert must never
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

/** T-700: the snapshot is saved by POST (GET is a read-only preview). */
const persistCalc = (t: Tenant, url: string) => {
  const [path, query] = url.split("?");
  return t.as.post(path, Object.fromEntries(new URLSearchParams(query)));
};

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
    const first = await persistCalc(t, url);
    expect(first.status, first.text).toBe(200);
    const periodId = first.body.periodId as string;
    const [draft1] = await readPeriod(periodId);
    expect(Number(draft1.output_vat)).toBeCloseTo(100, 2);

    // Draft regression: a new sale in the draft period updates the stored snapshot.
    await sale(t, 1000, "2026-02-05");
    const second = await persistCalc(t, url);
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
    const third = await persistCalc(t, url);
    expect(third.status, third.text).toBe(200);
    const [after] = await readPeriod(periodId);
    expect(Number(after.output_vat)).toBeCloseTo(123.45, 2);
    expect(await readPeriod(periodId)).toEqual(before);
    expect(third.body.snapshotSaved).toBe(false);
    expect(third.body.periodId).toBe(periodId);
    expect(Number(third.body.boxes.totalOutputVat)).toBeCloseTo(150, 2);
  });

  async function filedTenant(withPeriodRow: boolean) {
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
    let periodId: string | null = null;
    if (withPeriodRow) {
      const first = await persistCalc(t, url);
      expect(first.status, first.text).toBe(200);
      periodId = first.body.periodId;
      // The stored snapshot is a sentinel the live figures (100) never equal.
      await h.sql("UPDATE vat_return_periods SET output_vat = 123.45 WHERE id = $1", [periodId]);
    }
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
    return { t, url, periodId, returnId: gen.body.id as string };
  }

  const periodCount = async (t: Tenant) =>
    (await h.sql("SELECT id FROM vat_return_periods WHERE company_id = $1", [t.company.id])).length;

  it("a submitted return without a reference: list and detail show the return, not the snapshot", async () => {
    const { t, url, periodId, returnId } = await filedTenant(true);
    await h.sql(
      "UPDATE vat_returns SET status = 'submitted', fta_reference_number = NULL WHERE id = $1",
      [returnId]
    );
    const [ret] = await h.sql(
      "SELECT box12_total_due_tax::text AS o, box13_recoverable_tax::text AS i, box14_payable_tax::text AS n FROM vat_returns WHERE id = $1",
      [returnId]
    );
    const before = await readPeriod(periodId!);
    const calc = await persistCalc(t, url);
    expect(calc.status, calc.text).toBe(200);
    expect(await readPeriod(periodId!)).toEqual(before);
    expect(calc.body.snapshotSaved).toBe(false);

    const list = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}`);
    expect(list.status, list.text).toBe(200);
    const row = list.body.find((p: { id: string | null }) => p.id === periodId);
    expect(row.outputVat).toBeCloseTo(Number(ret.o), 2);
    expect(row.inputVat).toBeCloseTo(Number(ret.i), 2);
    expect(row.netVatPayable).toBeCloseTo(Number(ret.n), 2);
    const detail = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}/${periodId}`);
    expect(detail.status, detail.text).toBe(200);
    expect(Number(detail.body.output_vat)).toBeCloseTo(Number(ret.o), 2);
    expect(Number(detail.body.input_vat)).toBeCloseTo(Number(ret.i), 2);
    expect(Number(detail.body.net_vat_payable)).toBeCloseTo(Number(ret.n), 2);
  });

  it("an amended return freezes the period snapshot too", async () => {
    const { t, url, periodId, returnId } = await filedTenant(true);
    // Amend through the real route: the open amendment draft makes the original "amended".
    const amend = await t.as.post(`/api/vat-returns/${returnId}/amend`, {
      reason: "Late purchase invoice",
    });
    expect(amend.status, amend.text).toBe(201);
    const drafts = await h.sql<{ status: string }>(
      "SELECT status FROM vat_returns WHERE amends_return_id = $1",
      [returnId]
    );
    expect(drafts.map((d) => d.status)).toEqual(["draft"]);
    // The filed original stays the period's effective return while its amendment is open.
    const { loadReturnLifecycle } = await import("../../server/services/vat-autopilot.service");
    const life = (await loadReturnLifecycle([t.company.id])).get(t.company.id);
    expect(life?.get("2026-01-01|2026-03-31")).toMatchObject({ returnId, filed: true });
    const before = await readPeriod(periodId!);
    const calc = await persistCalc(t, url);
    expect(calc.status, calc.text).toBe(200);
    expect(await readPeriod(periodId!)).toEqual(before);
    expect(calc.body.snapshotSaved).toBe(false);
  });

  it("creates no period row when the period's return is already filed", async () => {
    const { t, url } = await filedTenant(false);
    expect(await periodCount(t)).toBe(0);
    const calc = await persistCalc(t, url);
    expect(calc.status, calc.text).toBe(200);
    expect(await periodCount(t)).toBe(0);
    expect(calc.body.periodId).toBeNull();
    expect(calc.body.snapshotSaved).toBe(false);
  });
});
