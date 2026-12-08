/**
 * T-573: the receipt autopilot booked the whole VAT to Input VAT 1050, ignoring the recovery rules
 * and the company's VAT registration that manual posting applies. Autopilot now plans the journal
 * with planReceiptJournal and saves the VAT treatment, so the VAT 201 (Box 9) matches manual
 * posting for the same receipt.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const SUPPLIER_TRN = "100200000000003";
const MERCHANT = "Palm Bistro";
const today = () => new Date().toISOString().slice(0, 10);

async function autopilotTenant(): Promise<Tenant> {
  const t = await h.createTenant();
  await h.sql(`UPDATE companies SET classifier_config = $2::jsonb WHERE id = $1`, [
    t.company.id,
    JSON.stringify({ mode: "hybrid", accuracyThreshold: 0.8, autopilotEnabled: true }),
  ]);
  await h.sql(`UPDATE accounts SET name_en = 'Entertainment' WHERE company_id = $1 AND code = $2`, [
    t.company.id,
    "5000",
  ]);
  const expense = await accountByCode(t, "5000");
  await h.sql(
    `INSERT INTO ai_company_rules
       (company_id, merchant_pattern, account_id, times_applied, times_accepted, confidence, is_active)
     VALUES ($1, $2, $3, 10, 10, 0.95, true)`,
    [t.company.id, MERCHANT, expense.id]
  );
  return t;
}

async function lineSummary(entryId: string) {
  return h.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, jl.debit::text AS debit, jl.credit::text AS credit
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1 ORDER BY a.code, jl.debit, jl.credit`,
    [entryId]
  );
}

async function autopost(t: Tenant) {
  const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");
  const result = await runAutopilot(t.company.id, t.user.id, {
    merchant: MERCHANT,
    amount: 2000,
    vatAmount: 100,
    total: 2100,
    currency: "AED",
    date: today(),
    supplierTrn: SUPPLIER_TRN,
  } as never);
  expect(result.autoPosted, JSON.stringify(result)).toBe(true);
  return result;
}

describe("T-573 receipt autopilot applies input-VAT recovery rules", () => {
  it("books blocked entertainment VAT to expense and matches manual posting on the VAT 201", async () => {
    const t = await autopilotTenant();
    const result = await autopost(t);

    const autoLines = await lineSummary(result.journalEntryId!);
    expect(autoLines.some((l) => l.code === "1050")).toBe(false);
    expect(autoLines).toEqual([
      { code: "1010", debit: "0.00", credit: "2100.00" },
      { code: "5000", debit: "2100.00", credit: "0.00" },
    ]);
    const [treatment] = await h.sql<{
      recoverable_vat_fils: string;
      non_recoverable_vat_fils: string;
    }>(
      `SELECT recoverable_vat::text AS recoverable_vat, non_recoverable_vat::text AS non_recoverable_vat
         FROM receipt_vat_treatments WHERE receipt_id = $1`,
      [result.receiptId]
    );
    expect(treatment).toMatchObject({
      recoverable_vat: "0.00",
      non_recoverable_vat: "100.00",
    });

    const { computeVat201, loadVatCompany, inputVatFils } =
      await import("../../server/tax/vat-engine");
    const { periodContaining } = await import("../../server/tax/vat-periods");
    const company = await loadVatCompany(t.company.id);
    const p = periodContaining(today(), company.frequency, company.startMonth);
    const afterAuto = await computeVat201({ companyId: t.company.id, ...p, allowIncomplete: true });

    // The same receipt posted manually on a twin tenant yields the same recoverable VAT.
    const twin = await autopilotTenant();
    const cash = await accountByCode(twin, "1010");
    const expense = await accountByCode(twin, "5000");
    const created = await twin.as.post(`/api/companies/${twin.company.id}/receipts`, {
      date: today(),
      merchant: "Manual Twin",
      category: "Entertainment",
      amount: 2000,
      vatAmount: 100,
      supplierTrn: SUPPLIER_TRN,
    });
    expect(created.status, created.text).toBe(200);
    const posted = await twin.as.post(`/api/receipts/${created.body.id}/post`, {
      accountId: expense.id,
      paymentAccountId: cash.id,
    });
    expect(posted.status, posted.text).toBe(200);
    const twinCompany = await loadVatCompany(twin.company.id);
    const twinP = periodContaining(today(), twinCompany.frequency, twinCompany.startMonth);
    const afterManual = await computeVat201({
      companyId: twin.company.id,
      ...twinP,
      allowIncomplete: true,
    });
    expect(afterAuto.boxes.box9ExpensesVat).toBe(0);
    expect(afterAuto.boxes.box9ExpensesVat).toBe(afterManual.boxes.box9ExpensesVat);
    expect(inputVatFils(afterAuto)).toBe(inputVatFils(afterManual));
  });

  it("books no Input VAT 1050 for a company that is not VAT registered", async () => {
    const t = await autopilotTenant();
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      t.company.id,
    ]);
    // Not entertainment: a fully recoverable category must still recover nothing.
    await h.sql(
      `UPDATE accounts SET name_en = 'Office Supplies' WHERE company_id = $1 AND code = $2`,
      [t.company.id, "5000"]
    );
    const result = await autopost(t);
    const lines = await lineSummary(result.journalEntryId!);
    expect(lines.some((l) => l.code === "1050")).toBe(false);
    expect(lines).toEqual([
      { code: "1010", debit: "0.00", credit: "2100.00" },
      { code: "5000", debit: "2100.00", credit: "0.00" },
    ]);
  });
});
