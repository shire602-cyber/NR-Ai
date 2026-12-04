/**
 * T-141: the receipt autopilot posted its input VAT line without the `systemVat` flag, so the
 * kernel's control-account gate (assertKernelControlPosting) rejected every autopilot receipt with
 * VAT > 0 (CONTROL_ACCOUNT_MANUAL_POSTING) and the receipt fell back to the review queue. The
 * autopilot now flags the derived input VAT leg exactly as receipt-posting.service does.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const SUPPLIER_TRN = "100200000000003";
const MERCHANT = "Acme Stationers";

async function autopilotTenant(): Promise<Tenant> {
  const t = await h.createTenant();
  await h.sql(`UPDATE companies SET classifier_config = $2::jsonb WHERE id = $1`, [
    t.company.id,
    JSON.stringify({ mode: "hybrid", accuracyThreshold: 0.8, autopilotEnabled: true }),
  ]);
  // The rule's account is named after a standard category so the classifier resolves a category.
  await h.sql(
    `UPDATE accounts SET name_en = 'Office Supplies' WHERE company_id = $1 AND code = $2`,
    [t.company.id, "5000"]
  );
  const expense = await accountByCode(t, "5000");
  // A trusted rule: times_applied > 3, times_accepted >= 5, confidence >= 0.9.
  await h.sql(
    `INSERT INTO ai_company_rules
       (company_id, merchant_pattern, account_id, times_applied, times_accepted, confidence, is_active)
     VALUES ($1, $2, $3, 10, 10, 0.95, true)`,
    [t.company.id, MERCHANT, expense.id]
  );
  return t;
}

async function lineSummary(entryId: string) {
  return h.sql<{ code: string; debit: string; credit: string; system_vat: boolean }>(
    `SELECT a.code, jl.debit::text AS debit, jl.credit::text AS credit, jl.system_vat
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1 ORDER BY a.code, jl.debit, jl.credit`,
    [entryId]
  );
}

const today = () => new Date().toISOString().slice(0, 10);

describe("T-141 receipt autopilot posts receipts with VAT", () => {
  it("auto-posts a 5% VAT receipt with the same lines as the manual posting service", async () => {
    const t = await autopilotTenant();
    const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");

    const result = await runAutopilot(t.company.id, t.user.id, {
      merchant: MERCHANT,
      amount: 100,
      vatAmount: 5,
      total: 105,
      currency: "AED",
      date: today(),
      supplierTrn: SUPPLIER_TRN,
    } as never);

    expect(result.autoPosted, JSON.stringify(result)).toBe(true);
    expect(result.queuedForReview).toBe(false);
    expect(result.journalEntryId).toBeTruthy();

    const [receipt] = await h.sql(
      "SELECT posted, auto_posted, journal_entry_id FROM receipts WHERE id = $1",
      [result.receiptId]
    );
    expect(receipt).toMatchObject({
      posted: true,
      auto_posted: true,
      journal_entry_id: result.journalEntryId,
    });

    const autoLines = await lineSummary(result.journalEntryId!);
    // Expense net, input VAT on 1050, credit to cash for the gross; balanced.
    expect(autoLines).toEqual([
      { code: "1010", debit: "0.00", credit: "105.00", system_vat: false },
      { code: "1050", debit: "5.00", credit: "0.00", system_vat: true },
      { code: "5000", debit: "100.00", credit: "0.00", system_vat: false },
    ]);
    const totalDebit = autoLines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = autoLines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // The manual posting service books the same receipt to the same accounts identically.
    const cash = await accountByCode(t, "1010");
    const expense = await accountByCode(t, "5000");
    const created = await t.as.post(`/api/companies/${t.company.id}/receipts`, {
      date: today(),
      merchant: "Manual Twin",
      amount: 100,
      vatAmount: 5,
      supplierTrn: SUPPLIER_TRN,
    });
    expect(created.status, created.text).toBe(200);
    const posted = await t.as.post(`/api/receipts/${created.body.id}/post`, {
      accountId: expense.id,
      paymentAccountId: cash.id,
    });
    expect(posted.status, posted.text).toBe(200);
    const [manual] = await h.sql<{ journal_entry_id: string }>(
      "SELECT journal_entry_id FROM receipts WHERE id = $1",
      [created.body.id]
    );
    const manualLines = await lineSummary(manual.journal_entry_id);
    expect(autoLines).toEqual(manualLines);

    // computeVat201 counts both receipts: 2 x 5.00 input VAT.
    const { computeVat201, loadVatCompany, inputVatFils } =
      await import("../../server/tax/vat-engine");
    const { periodContaining } = await import("../../server/tax/vat-periods");
    const company = await loadVatCompany(t.company.id);
    const p = periodContaining(today(), company.frequency, company.startMonth);
    const vat = await computeVat201({ companyId: t.company.id, ...p, allowIncomplete: true });
    expect(vat.boxes.box9ExpensesVat).toBe(10);
    expect(inputVatFils(vat)).toBe(1000);
  });

  it("still posts a VAT 0 receipt", async () => {
    const t = await autopilotTenant();
    const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");

    const result = await runAutopilot(t.company.id, t.user.id, {
      merchant: MERCHANT,
      amount: 40,
      vatAmount: 0,
      total: 40,
      currency: "AED",
      date: today(),
    } as never);

    expect(result.autoPosted, JSON.stringify(result)).toBe(true);
    const lines = await lineSummary(result.journalEntryId!);
    expect(lines).toEqual([
      { code: "1010", debit: "0.00", credit: "40.00", system_vat: false },
      { code: "5000", debit: "40.00", credit: "0.00", system_vat: false },
    ]);
  });
});

describe("T-468 manual receipt auto-post checks the supplier TRN when the receipt has VAT", () => {
  async function run(t: Tenant, vatAmount: number, supplierTrn: string | null) {
    const { autoPostManualReceipt } =
      await import("../../server/services/receipt-autopilot.service");
    const [row] = await h.sql<{ id: string }>(
      `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, supplier_trn, uploaded_by)
       VALUES ($1, $2, now(), 100, $3, 'AED', $4, $5) RETURNING id`,
      [t.company.id, MERCHANT, vatAmount, supplierTrn, t.user.id]
    );
    const result = await autoPostManualReceipt({
      companyId: t.company.id,
      uploadedBy: t.user.id,
      receipt: {
        id: row.id,
        merchant: MERCHANT,
        amount: 100,
        vatAmount,
        currency: "AED",
        date: new Date(),
        supplierTrn,
      },
      userKeptSuggestion: true,
    });
    const n = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    return { result, entries: Number(n[0].n) };
  }

  it("skips VAT with no supplier TRN and creates no journal entry", async () => {
    const t = await autopilotTenant();
    const { result, entries } = await run(t, 5, null);
    expect(result).toMatchObject({ autoPosted: false, reason: "vat_without_trn" });
    expect(entries).toBe(0);
  });

  it("skips VAT when the supplier TRN is the company's own", async () => {
    const t = await autopilotTenant();
    await h.sql(`UPDATE companies SET trn_vat_number = $2 WHERE id = $1`, [
      t.company.id,
      SUPPLIER_TRN,
    ]);
    const { result, entries } = await run(t, 5, SUPPLIER_TRN);
    expect(result).toMatchObject({ autoPosted: false, reason: "vat_without_trn" });
    expect(entries).toBe(0);
  });

  it("posts VAT with a valid supplier TRN", async () => {
    const t = await autopilotTenant();
    const { result } = await run(t, 5, SUPPLIER_TRN);
    expect(result, JSON.stringify(result)).toMatchObject({ autoPosted: true, reason: "posted" });
  });

  it("posts a VAT 0 receipt with no TRN", async () => {
    const t = await autopilotTenant();
    const { result } = await run(t, 0, null);
    expect(result, JSON.stringify(result)).toMatchObject({ autoPosted: true, reason: "posted" });
  });
});

describe("T-474 POST /receipts says why a VAT receipt was held from auto-post", () => {
  async function upload(t: Tenant, supplierTrn: string | null) {
    const res = await t.as.post(`/api/companies/${t.company.id}/receipts`, {
      date: today(),
      merchant: MERCHANT,
      amount: 100,
      vatAmount: 5,
      category: "Office Supplies",
      suggestedCategory: "Office Supplies",
      classifierMethod: "rule",
      ...(supplierTrn ? { supplierTrn } : {}),
    });
    expect(res.status, res.text).toBe(200);
    const n = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    return { body: res.body, entries: Number(n[0].n) };
  }

  it("auto-posts a VAT receipt with a valid supplier TRN and adds no review note", async () => {
    const t = await autopilotTenant();
    const { body, entries } = await upload(t, SUPPLIER_TRN);
    expect(body).toMatchObject({ posted: true, autoPosted: true });
    expect(body.journalEntryId).toBeTruthy();
    expect(body.reviewNote).toBeUndefined();
    expect(entries).toBe(1);
  });

  it("holds a VAT receipt with no supplier TRN, returns VAT_NO_TRN and posts nothing", async () => {
    const t = await autopilotTenant();
    const { body, entries } = await upload(t, null);
    expect(body.posted).not.toBe(true);
    expect(body.autoPosted).not.toBe(true);
    expect(body.reviewNote).toMatchObject({ code: "VAT_NO_TRN" });
    expect(body.reviewNote.message).toContain("valid supplier TRN");
    expect(entries).toBe(0);
  });
});

describe("T-392 receipt autopilot payment account currency", () => {
  it("does not auto-post an AED receipt when the only payment account is a USD bank GL", async () => {
    const t = await autopilotTenant();
    // Leave a single candidate payment account: a "USD Bank" GL linked to a USD bank row.
    await h.sql(`UPDATE accounts SET is_active = false WHERE company_id = $1 AND type = 'asset'`, [
      t.company.id,
    ]);
    const gl = await h.sql<{ id: string }>(
      `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
       VALUES ($1, '1094', 'USD Bank', 'asset', 'bank', true) RETURNING id`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'USD Current', 'FAB', 'USD', $2)`,
      [t.company.id, gl[0].id]
    );
    const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");
    const result = await runAutopilot(t.company.id, t.user.id, {
      merchant: MERCHANT,
      amount: 100,
      vatAmount: 5,
      total: 105,
      currency: "AED",
      date: today(),
      supplierTrn: SUPPLIER_TRN,
    } as never);
    expect(result.autoPosted).toBe(false);
    expect(result.journalEntryId).toBeNull();
    const n = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = 'receipt'`,
      [t.company.id]
    );
    expect(Number(n[0].n)).toBe(0);
  });
});
