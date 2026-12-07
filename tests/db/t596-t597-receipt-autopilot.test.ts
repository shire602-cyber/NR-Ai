/**
 * T-596: the receipt autopilot locks the receipt row (FOR UPDATE) inside the posting transaction,
 * so an already posted receipt gets RECEIPT_POSTED (no second entry) and a split receipt keeps its
 * own header account.
 * T-597: the read-only audit of autopilot receipts posted before T-573 (no VAT treatment row).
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

async function autopost(t: Tenant, amount = 2000, vatAmount = 100) {
  const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");
  const result = await runAutopilot(t.company.id, t.user.id, {
    merchant: MERCHANT,
    amount,
    vatAmount,
    total: amount + vatAmount,
    currency: "AED",
    date: today(),
    supplierTrn: SUPPLIER_TRN,
  } as never);
  expect(result.autoPosted, JSON.stringify(result)).toBe(true);
  return result;
}

async function insertReceipt(t: Tenant, extra: { accountId?: string; lines?: unknown }) {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, supplier_trn,
                           account_id, lines, uploaded_by)
     VALUES ($1, $2, $3, 2000, 100, 'AED', $4, $5, $6::jsonb, $7) RETURNING id`,
    [
      t.company.id,
      MERCHANT,
      today(),
      SUPPLIER_TRN,
      extra.accountId ?? null,
      extra.lines ? JSON.stringify(extra.lines) : null,
      t.user.id,
    ]
  );
  return row.id;
}

async function manualAutopost(t: Tenant, receiptId: string) {
  const { autoPostManualReceipt } = await import("../../server/services/receipt-autopilot.service");
  return autoPostManualReceipt({
    companyId: t.company.id,
    uploadedBy: t.user.id,
    userKeptSuggestion: true,
    receipt: {
      id: receiptId,
      merchant: MERCHANT,
      amount: 2000,
      vatAmount: 100,
      currency: "AED",
      date: today(),
      supplierTrn: SUPPLIER_TRN,
    },
  });
}

const entryCount = async (receiptId: string) =>
  Number(
    (
      await h.sql<{ n: string }>(
        `SELECT count(*)::text AS n FROM journal_entries WHERE source = 'receipt' AND source_id = $1`,
        [receiptId]
      )
    )[0].n
  );

describe("T-596 autopilot locks the receipt", () => {
  it("an already posted receipt gets no second entry and is not treated as a failure", async () => {
    const t = await autopilotTenant();
    const cash = await accountByCode(t, "1010");
    const expense = await accountByCode(t, "5000");
    const id = await insertReceipt(t, { accountId: expense.id });
    // A manual post wins the receipt first; the autopilot call (with a stale view) comes after.
    const manual = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: expense.id,
      paymentAccountId: cash.id,
    });
    expect(manual.status, manual.text).toBe(200);
    expect(await entryCount(id)).toBe(1);

    const result = await manualAutopost(t, id);
    expect(result.autoPosted).toBe(false);
    expect(result.reason).toBe("already_posted");
    expect(await entryCount(id)).toBe(1);
    const [row] = await h.sql<{ auto_posted: boolean }>(
      `SELECT auto_posted FROM receipts WHERE id = $1`,
      [id]
    );
    expect(row.auto_posted).toBe(false);
  });

  it("a manual post racing the autopilot leaves exactly one entry and no surfaced error", async () => {
    // PGlite serialises the two transactions (pool of one); on Postgres the FOR UPDATE does.
    const t = await autopilotTenant();
    const cash = await accountByCode(t, "1010");
    const expense = await accountByCode(t, "5000");
    const id = await insertReceipt(t, { accountId: expense.id });
    const [manual, auto] = await Promise.all([
      t.as.post(`/api/receipts/${id}/post`, { accountId: expense.id, paymentAccountId: cash.id }),
      manualAutopost(t, id),
    ]);
    expect([200, 409]).toContain(manual.status);
    expect(auto.autoPosted || auto.reason === "already_posted", JSON.stringify(auto)).toBe(true);
    expect(manual.status === 200 || auto.autoPosted).toBe(true);
    expect(await entryCount(id)).toBe(1);
  });

  it("a split receipt keeps its own header account after autopost", async () => {
    const t = await autopilotTenant();
    const rule = await accountByCode(t, "5000");
    const [other] = await h.sql<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND id <> $2
        ORDER BY code LIMIT 1`,
      [t.company.id, rule.id]
    );
    const id = await insertReceipt(t, {
      accountId: other.id,
      lines: [
        { accountId: rule.id, amount: 1000, vatAmount: 50 },
        { accountId: other.id, amount: 1000, vatAmount: 50 },
      ],
    });
    const result = await manualAutopost(t, id);
    expect(result.autoPosted, JSON.stringify(result)).toBe(true);
    const [row] = await h.sql<{ account_id: string; posted: boolean; auto_posted: boolean }>(
      `SELECT account_id, posted, auto_posted FROM receipts WHERE id = $1`,
      [id]
    );
    expect(row).toMatchObject({ account_id: other.id, posted: true, auto_posted: true });
    expect(await entryCount(id)).toBe(1);
  });
});

describe("T-597 read-only audit of pre-T-573 autopilot receipts", () => {
  /** Rewrites an autopilot post to the pre-T-573 shape: no treatment row, all VAT on Input VAT. */
  async function makePreT573(t: Tenant, receiptId: string, entryId: string) {
    const vat = await accountByCode(t, "1050");
    const expense = await accountByCode(t, "5000");
    await h.sql(`DELETE FROM receipt_vat_treatments WHERE receipt_id = $1`, [receiptId]);
    await h.sql(`UPDATE journal_lines SET debit = 2000 WHERE entry_id = $1 AND account_id = $2`, [
      entryId,
      expense.id,
    ]);
    await h.sql(
      `INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES ($1,$2,100,0)`,
      [entryId, vat.id]
    );
  }

  const counts = async () =>
    h.sql(
      `SELECT (SELECT count(*) FROM journal_entries) AS je, (SELECT count(*) FROM journal_lines) AS jl,
              (SELECT count(*) FROM receipts) AS r, (SELECT count(*) FROM receipt_vat_treatments) AS t,
              (SELECT coalesce(sum(debit), 0) FROM journal_lines) AS d`
    );

  it("lists the blocked-VAT receipt with the right difference, skips treated and other tenants", async () => {
    const a = await autopilotTenant();
    const b = await autopilotTenant();
    const old = await autopost(a);
    await makePreT573(a, old.receiptId, old.journalEntryId!);
    // A second receipt keeps its treatment row: not listed.
    const treated = await autopost(a, 3000, 150);
    const other = await autopost(b);
    await makePreT573(b, other.receiptId, other.journalEntryId!);

    const { auditReceiptAutopilotVat } =
      await import("../../scripts/ops/receipt-autopilot-vat-queries");
    const before = await counts();
    const audit = await auditReceiptAutopilotVat({ companyId: a.company.id });
    expect(await counts()).toEqual(before);

    expect(audit.rows.map((r) => r.receiptId)).toEqual([old.receiptId]);
    expect(audit.rows.map((r) => r.receiptId)).not.toContain(treated.receiptId);
    expect(audit.rows.every((r) => r.companyId === a.company.id)).toBe(true);
    expect(audit.rows[0]).toMatchObject({
      companyId: a.company.id,
      merchant: MERCHANT,
      ledgerBookedFils: 10000,
      vat201RecoverableFils: 10000,
      recoverableTodayFils: 0,
      differenceFils: 10000,
      ledgerDifferenceFils: 10000,
      entrySource: "receipt",
      periodLocked: false,
      inFiledVatReturn: false,
      plannerError: null,
    });
    expect(audit.rows[0].suggestedAction).toContain("/api/receipts/:id/revise");

    const all = await auditReceiptAutopilotVat();
    expect(all.rows.map((r) => r.receiptId)).toEqual(
      expect.arrayContaining([old.receiptId, other.receiptId])
    );
    expect(all.rows.map((r) => r.receiptId)).not.toContain(treated.receiptId);
    expect(all.vat201OverstatementFilsByCompany[a.company.id]).toBe(10000);
    expect(await counts()).toEqual(before);
  });

  it("lists a legacy system entry (no memo key, no source id) with its own action", async () => {
    const t = await autopilotTenant();
    const r = await autopost(t);
    await makePreT573(t, r.receiptId, r.journalEntryId!);
    await h.sql(
      `UPDATE journal_entries SET memo_key = NULL, memo_params = NULL, source = 'system', source_id = NULL,
              memo = 'Receipt Autopilot: Palm Bistro (rule, 95% conf)' WHERE id = $1`,
      [r.journalEntryId]
    );
    const { auditReceiptAutopilotVat } =
      await import("../../scripts/ops/receipt-autopilot-vat-queries");
    const audit = await auditReceiptAutopilotVat({ companyId: t.company.id });
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ receiptId: r.receiptId, entrySource: "system" });
    expect(audit.rows[0].suggestedAction).toContain("legacy system entry");
    expect(audit.rows[0].suggestedAction).not.toContain("/api/receipts/:id/revise");
  });

  it("lists a receipt the ledger never claimed but the VAT 201 counts in full", async () => {
    const t = await autopilotTenant();
    const r = await autopost(t);
    // Old autopilot with no input-VAT account booked the gross to expense: ledger input VAT 0.
    await h.sql(`DELETE FROM receipt_vat_treatments WHERE receipt_id = $1`, [r.receiptId]);
    const { auditReceiptAutopilotVat } =
      await import("../../scripts/ops/receipt-autopilot-vat-queries");
    const audit = await auditReceiptAutopilotVat({ companyId: t.company.id });
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      receiptId: r.receiptId,
      ledgerBookedFils: 0,
      vat201RecoverableFils: 10000,
      recoverableTodayFils: 0,
      ledgerDifferenceFils: 0,
      differenceFils: 10000,
    });
    expect(audit.vat201OverstatementFilsByCompany[t.company.id]).toBe(10000);
  });
});
