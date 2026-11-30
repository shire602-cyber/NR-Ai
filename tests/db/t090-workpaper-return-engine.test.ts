/**
 * T-090: the return generated from a VAT workpaper stores the engine's boxes (computeVat201 for
 * the workpaper's period, including the adjustment columns), never the workpaper's own sums.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";
const FROM = "2026-07-01";
const TO = "2026-09-30";

async function vatTenant() {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
    periodStart: FROM,
    periodEnd: TO,
  });
  expect(wp.status, wp.text).toBe(201);
  const base = `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}`;
  return { t, base, workpaperId: wp.body.id as string };
}

async function sendInvoice(t: Tenant, unitPrice = 1000) {
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme LLC",
    date: "2026-08-10",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Std", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return inv.body as { id: string };
}

/** A workpaper row whose figures differ from the books, so the two views disagree. */
async function approvedWorkpaperRow(t: Tenant, base: string) {
  const created = await t.as.post(`${base}/rows`, {
    rowCategory: "standard_sale",
    invoiceNumber: "WP-ONLY-1",
    documentDate: "2026-08-15",
    emirate: "dubai",
    taxableAmount: 4000,
    vatAmount: 200,
  });
  expect(created.status, created.text).toBe(201);
  const approved = await t.as.post(`${base}/rows/bulk-status`, { to: "approved" });
  expect(approved.status, approved.text).toBe(200);
}

async function prepare(t: Tenant, base: string) {
  const prepared = await t.as.patch(`${base}/status`, { status: "prepared" });
  expect(prepared.status, prepared.text).toBe(200);
}

describe("T-090 workpaper return comes from the VAT engine", () => {
  it("stores every engine box, adjustment columns included, not the workpaper sums", async () => {
    const { t, base } = await vatTenant();
    await sendInvoice(t);
    // Manual journals reach the return as adjustment columns (output 2020, input 1050).
    await postJournalEntry(t, {
      date: "2026-08-15",
      lines: [
        { code: "1020", debit: 1050 },
        { code: "4010", credit: 1000 },
        { code: "2020", credit: 50 },
      ],
    });
    await postJournalEntry(t, {
      date: "2026-08-16",
      lines: [
        { code: "1050", debit: 21 },
        { code: "1020", credit: 21 },
      ],
    });
    await approvedWorkpaperRow(t, base);
    await prepare(t, base);

    const gen = await t.as.post(`${base}/generate-return`, {});
    expect(gen.status, gen.text).toBe(200);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const { VAT201_BOX_KEYS } = await import("../../server/tax/vat-boxes");
    const engine = await computeVat201({ companyId: t.company.id, from: FROM, to: TO });
    for (const key of VAT201_BOX_KEYS) {
      expect(Number(gen.body.vatReturn[key]), key).toBe(engine.boxes[key]);
    }
    // The adjustment columns and Boxes 12/13/14 moved together with the engine.
    expect(engine.boxes.box8TotalAdj).toBe(50);
    expect(engine.boxes.box11TotalAdj).toBe(21);
    expect(Number(gen.body.vatReturn.box8TotalAdj)).toBe(50);
    expect(Number(gen.body.vatReturn.box11TotalAdj)).toBe(21);
    expect(Number(gen.body.vatReturn.box12TotalDueTax)).toBe(engine.boxes.box8TotalVat + 50);
    expect(Number(gen.body.vatReturn.box13RecoverableTax)).toBe(engine.boxes.box11TotalVat + 21);
    expect(Number(gen.body.vatReturn.box14PayableTax)).toBe(engine.boxes.box14PayableTax);
    expect(Number(gen.body.vatReturn.box9NetTax)).toBe(engine.boxes.box14PayableTax);

    // The workpaper stays a reconciliation view: its own sums differ and are kept as a snapshot.
    expect(gen.body.totals.box14PayableTax).toBe(200);
    expect(gen.body.workpaper.totalsSnapshot.box14PayableTax).toBe(200);
    expect(Number(gen.body.vatReturn.box14PayableTax)).not.toBe(200);
    expect(gen.body.vatReturn.engineVersion).toBe(engine.engineVersion);
    expect(gen.body.vatReturn.status).toBe("pending_review");

    const detail = await t.as.get(base);
    expect(detail.body.box14Difference).toBe(200 - engine.boxes.box14PayableTax);
  });

  it("[422] an engine refusal creates no return, with null boxes or otherwise", async () => {
    const { t, base, workpaperId } = await vatTenant();
    const inv = await sendInvoice(t);
    await h.sql(`UPDATE invoices SET place_of_supply_emirate = NULL WHERE id = $1`, [inv.id]);
    await approvedWorkpaperRow(t, base);
    await prepare(t, base);

    const gen = await t.as.post(`${base}/generate-return`, {});
    expect(gen.status, gen.text).toBe(422);
    expect(gen.body.code).toBe("EMIRATE_MISSING");

    const returns = await h.sql(`SELECT id FROM vat_returns WHERE company_id = $1`, [t.company.id]);
    expect(returns).toHaveLength(0);
    const [wp] = await h.sql<{ generated_vat_return_id: string | null; return_generated_at: Date }>(
      `SELECT generated_vat_return_id, return_generated_at FROM vat_workpapers WHERE id = $1`,
      [workpaperId]
    );
    expect(wp.generated_vat_return_id).toBeNull();
    expect(wp.return_generated_at).toBeNull();
  });

  it("[422] a refused regeneration leaves the stored return's boxes untouched", async () => {
    const { t, base } = await vatTenant();
    const inv = await sendInvoice(t);
    await prepare(t, base);
    const first = await t.as.post(`${base}/generate-return`, {});
    expect(first.status, first.text).toBe(200);
    expect(Number(first.body.vatReturn.box12TotalDueTax)).toBe(50);

    await h.sql(`UPDATE invoices SET place_of_supply_emirate = NULL WHERE id = $1`, [inv.id]);
    const again = await t.as.post(`${base}/generate-return`, {});
    expect(again.status, again.text).toBe(422);

    const [stored] = await h.sql<{ box12_total_due_tax: string; box14_payable_tax: string }>(
      `SELECT box12_total_due_tax, box14_payable_tax FROM vat_returns WHERE id = $1`,
      [first.body.vatReturn.id]
    );
    expect(Number(stored.box12_total_due_tax)).toBe(50);
    expect(Number(stored.box14_payable_tax)).toBe(50);
  });

  it.each([
    {
      name: "a period not aligned with the company's stagger",
      columns: { vat_period_start_month: 2 },
      period: { periodStart: FROM, periodEnd: TO },
      code: "PERIOD_NOT_ALIGNED",
    },
    {
      name: "a period that has not ended yet",
      columns: {},
      period: { periodStart: "2099-01-01", periodEnd: "2099-03-31" },
      code: "PERIOD_IN_FUTURE",
    },
  ])("[422] $name writes no return", async ({ columns, period, code }) => {
    const t = await h.createTenant({
      companyColumns: {
        trn_vat_number: TRN,
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
        ...columns,
      },
    });
    const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, period);
    expect(wp.status, wp.text).toBe(201);
    const base = `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}`;
    await prepare(t, base);

    const gen = await t.as.post(`${base}/generate-return`, {});
    expect(gen.status, gen.text).toBe(422);
    expect(gen.body.code).toBe(code);
    const returns = await h.sql(`SELECT id FROM vat_returns WHERE company_id = $1`, [t.company.id]);
    expect(returns).toHaveLength(0);
  });

  it("another company's workpaper is a 404 and creates nothing", async () => {
    const { workpaperId } = await vatTenant();
    const other = await h.createSecondTenant();
    const res = await other.as.post(
      `/api/companies/${other.company.id}/vat-workpapers/${workpaperId}/generate-return`,
      {}
    );
    expect(res.status).toBe(404);
    const returns = await h.sql(`SELECT id FROM vat_returns WHERE company_id = $1`, [
      other.company.id,
    ]);
    expect(returns).toHaveLength(0);
  });

  it("a group representative's return carries the group figures; the comparison is labelled company only", async () => {
    const rep = await vatTenant();
    const member = await h.createTenant({
      companyColumns: {
        trn_vat_number: "100000000000011",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')`, [
      member.company.id,
      rep.t.user.id,
    ]);
    const [group] = await h.sql<{ id: string }>(
      `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
       VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
      [rep.t.company.id, rep.t.user.id]
    );
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2), ($1, $3)", [
      group.id,
      rep.t.company.id,
      member.company.id,
    ]);
    await sendInvoice(rep.t, 1000);
    await sendInvoice(member, 2000);
    await prepare(rep.t, rep.base);

    const detail = await rep.t.as.get(rep.base);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.body.engineCompanyOnly).toBe(true);
    expect(detail.body.engineBox14PayableTax).toBe(50);

    const gen = await rep.t.as.post(`${rep.base}/generate-return`, {});
    expect(gen.status, gen.text).toBe(200);
    expect(Number(gen.body.vatReturn.box14PayableTax)).toBe(150);
    expect(gen.body.vatReturn.vatGroupId).toBe(group.id);
  });
});
