/**
 * T-548: an imported opening invoice (A/R in "documents" mode) is paid by a bank match through the
 * real match route (applyMatch -> invoices.recordPayment). Checks: the invoice settles, GL 1040
 * ties to the A/R aging (server/reporting/settlement.ts), 3040 stays at zero, VAT 201 (computeVat201)
 * shows no sales and no VAT from the opening invoice in the cut-over or the receipt period, unmatch
 * reopens the balance, and a partial receipt followed by the remainder ends paid.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const CUT_OVER = "2026-09-30";
const CUT_OVER_PERIOD = { from: "2026-07-01", to: "2026-09-30" };
const RECEIPT_PERIOD = { from: "2026-10-01", to: "2026-12-31" };

/** Net debit (AED) of an account code across posted entries (closing entries do not exist here). */
async function gl(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n) / 100;
}

async function arAging(t: Tenant): Promise<number> {
  const r = await t.as.get(`${base(t)}/reports/aged-receivables?asOf=2026-12-06`);
  expect(r.status, r.text).toBe(200);
  return r.body.totals.total;
}

async function invoiceRow(id: string) {
  const rows = await h.sql<{ status: string; paid: string }>(
    `SELECT i.status,
            COALESCE((SELECT SUM(p.amount) FROM invoice_payments p WHERE p.invoice_id = i.id), 0)::text AS paid
       FROM invoices i WHERE i.id = $1`,
    [id]
  );
  return { status: rows[0].status, paid: Number(rows[0].paid) };
}

async function runImport(t: Tenant, body: Record<string, unknown>) {
  const p = await t.as.post(`${base(t)}/imports/preview`, {
    sourceSystem: "xero",
    cutOverDate: CUT_OVER,
    ...body,
  });
  expect(p.status, p.text).toBe(201);
  const v = await t.as.post(`${base(t)}/imports/${p.body.id}/validate`);
  expect(v.status, v.text).toBe(200);
  expect(v.body.status, JSON.stringify(v.body.issues)).toBe("validated");
  const c = await t.as.post(`${base(t)}/imports/${p.body.id}/commit`);
  expect(c.status, c.text).toBe(200);
}

/** A VAT-registered company with the opening TB (A/R documents mode) and one 1,050.00 open invoice. */
async function openedCompany(name: string) {
  const t = await h.createTenant({ name });
  const reg = await t.as.patch(base(t), {
    trnVatNumber: "100123456700003",
    vatRegistered: true,
    emirate: "dubai",
  });
  expect(reg.status, reg.text).toBe(200);
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(ba.status, ba.text).toBe(201);
  const code = (
    await h.sql<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [ba.body.glAccountId])
  )[0].code;
  await runImport(t, {
    kind: "trial_balance",
    arApMode: "documents",
    csv: [
      "Account,Debit,Credit",
      `Bank (${code}),20000.00,`,
      "Accounts Receivable (1040),1050.00,",
      "Share Capital (3010),,21050.00",
    ].join("\n"),
  });
  await runImport(t, {
    kind: "open_invoices",
    csv: [
      "*ContactName,*InvoiceNumber,*InvoiceDate,*DueDate,Total,AmountDue,Currency",
      "Cust A,INV-0001,15/09/2026,15/10/2026,1050.00,1050.00,AED",
    ].join("\n"),
  });
  const inv = await h.sql<{ id: string }>(
    `SELECT id FROM invoices WHERE company_id = $1 AND number = 'INV-0001'`,
    [t.company.id]
  );
  expect(inv).toHaveLength(1);
  return { t, bankAccountId: ba.body.id as string, bankGl: code, invoiceId: inv[0].id };
}

async function importReceipts(
  t: Tenant,
  bankAccountId: string,
  rows: Array<[string, string, string]>
) {
  const csv = [
    "Date,Description,Debit,Credit",
    ...rows.map(([date, desc, credit]) => `${date},${desc},,${credit}`),
  ].join("\n");
  const r = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId,
    csvContent: csv,
    acknowledgeAmbiguity: true,
  });
  expect(r.status, r.text).toBe(201);
  const list = await t.as.get(
    `${base(t)}/bank-statements/transactions?bankAccountId=${bankAccountId}`
  );
  expect(list.status, list.text).toBe(200);
  const byDesc = new Map<string, string>();
  for (const l of list.body as Array<{ id: string; description: string }>)
    byDesc.set(l.description, l.id);
  return byDesc;
}

async function match(t: Tenant, lineId: string, invoiceId: string, amountFils?: number) {
  const r = await t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
    matchedType: "invoice",
    matchedId: invoiceId,
    ...(amountFils !== undefined ? { amount: amountFils } : {}),
  });
  expect(r.status, r.text).toBe(201);
}

async function expectNoOpeningVat(t: Tenant) {
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  for (const period of [CUT_OVER_PERIOD, RECEIPT_PERIOD]) {
    const c = await computeVat201({ companyId: t.company.id, ...period, allowIncomplete: true });
    expect(c.boxesFils.box8TotalAmount, `sales ${period.from}`).toBe(0);
    expect(c.boxesFils.box8TotalVat, `sales vat ${period.from}`).toBe(0);
    expect(c.boxesFils.box12TotalDueTax, `due ${period.from}`).toBe(0);
    expect(c.contributions, `contributions ${period.from}`).toEqual([]);
  }
}

describe("T-548 opening invoice paid by bank match", () => {
  it("full receipt: invoice paid, 1040 ties to aging, 3040 nets zero, no VAT, unmatch reopens", async () => {
    const { t, bankAccountId, bankGl, invoiceId } = await openedCompany("T548Full");

    // Before the receipt: the opening ties and carries no VAT.
    expect(await gl(t, "1040")).toBe(1050);
    expect(await gl(t, "3040")).toBe(0);
    expect(await arAging(t)).toBe(1050);
    expect(await invoiceRow(invoiceId)).toMatchObject({ status: "sent", paid: 0 });
    await expectNoOpeningVat(t);

    const lines = await importReceipts(t, bankAccountId, [
      ["2026-10-12", "T548 INWARD TT CUST A INV-0001", "1050.00"],
    ]);
    const lineId = lines.get("T548 INWARD TT CUST A INV-0001")!;
    await match(t, lineId, invoiceId);

    expect(await invoiceRow(invoiceId)).toMatchObject({ status: "paid", paid: 1050 });
    expect(await gl(t, "1040")).toBe(0);
    expect(await arAging(t)).toBe(0);
    expect(await gl(t, "3040")).toBe(0);
    expect(await gl(t, bankGl)).toBe(21050);
    await expectNoOpeningVat(t);

    // Unmatch reverses the payment and restores the open balance everywhere.
    const un = await t.as.delete(`${base(t)}/bank-statements/${lineId}/match`);
    expect(un.status, un.text).toBe(200);
    expect(await invoiceRow(invoiceId)).toMatchObject({ status: "sent", paid: 0 });
    expect(await gl(t, "1040")).toBe(1050);
    expect(await arAging(t)).toBe(1050);
    expect(await gl(t, "3040")).toBe(0);
    expect(await gl(t, bankGl)).toBe(20000);
    await expectNoOpeningVat(t);
  }, 180_000);

  it("partial receipt of 400.00 then the remaining 650.00 ends paid", async () => {
    const { t, bankAccountId, invoiceId } = await openedCompany("T548Partial");
    const lines = await importReceipts(t, bankAccountId, [
      ["2026-10-12", "T548 PART ONE INV-0001", "400.00"],
      ["2026-10-20", "T548 PART TWO INV-0001", "650.00"],
    ]);

    await match(t, lines.get("T548 PART ONE INV-0001")!, invoiceId);
    expect(await invoiceRow(invoiceId)).toMatchObject({ status: "partial", paid: 400 });
    expect(await gl(t, "1040")).toBe(650);
    expect(await arAging(t)).toBe(650);
    await expectNoOpeningVat(t);

    await match(t, lines.get("T548 PART TWO INV-0001")!, invoiceId);
    expect(await invoiceRow(invoiceId)).toMatchObject({ status: "paid", paid: 1050 });
    expect(await gl(t, "1040")).toBe(0);
    expect(await arAging(t)).toBe(0);
    expect(await gl(t, "3040")).toBe(0);
    await expectNoOpeningVat(t);

    // Unmatching the second receipt reopens exactly 650.00.
    const un = await t.as.delete(
      `${base(t)}/bank-statements/${lines.get("T548 PART TWO INV-0001")}/match`
    );
    expect(un.status, un.text).toBe(200);
    expect(await invoiceRow(invoiceId)).toMatchObject({ status: "partial", paid: 400 });
    expect(await gl(t, "1040")).toBe(650);
    expect(await arAging(t)).toBe(650);
  }, 180_000);
});
