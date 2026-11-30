/**
 * T-115: the firm's bulk period-close readiness check is scoped to the period being closed.
 * The VAT check needs an active return for exactly that period, the trial-balance check reads the
 * ledger (not "has ever had an invoice"), and receipts / bank checks ignore other periods.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Row = {
  companyId: string;
  period: string;
  checks: {
    trialBalanceOk: boolean;
    bankRecDone: boolean;
    allReceiptsPosted: boolean;
    vatPrepared: boolean;
  };
  issues: string[];
  readyToClose: boolean;
};

async function firmClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function vatReturn(
  owner: Tenant,
  companyId: string,
  from: string,
  to: string,
  status: string
) {
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [companyId, from, to, to, status, owner.user.id]
  );
}

async function closeRow(owner: Tenant, companyId: string, period = "2026-Q3"): Promise<Row> {
  const r = await owner.as.post("/api/firm/bulk/period-close", { companyIds: [companyId], period });
  expect(r.status, r.text).toBe(200);
  return r.body.find((x: Row) => x.companyId === companyId);
}

async function accountId(companyId: string, code: string) {
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code]
  );
  expect(row, `account ${code}`).toBeDefined();
  return row.id;
}

/** One posted journal entry; credit differs from debit by `skewFils / 100` to unbalance it. */
async function postedEntry(owner: Tenant, companyId: string, credit: number) {
  const bank = await accountId(companyId, "1020");
  const sales = await accountId(companyId, "4010");
  const [entry] = await h.sql<{ id: string }>(
    `INSERT INTO journal_entries (company_id, entry_number, date, created_by, status)
     VALUES ($1, 'T115-' || substr(md5(random()::text), 1, 8), '2026-08-01', $2, 'posted') RETURNING id`,
    [companyId, owner.user.id]
  );
  await h.sql(
    `INSERT INTO journal_lines (entry_id, account_id, debit, credit)
     VALUES ($1, $2, 100, 0), ($1, $3, 0, $4)`,
    [entry.id, bank, sales, credit]
  );
}

describe("T-115 bulk period-close readiness is period-scoped", () => {
  it("Q2 filed but Q3 missing: not ready, VAT not prepared", async () => {
    const owner = await h.createTenant({ name: "T115 Missing Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T115 Missing Q3");
    await vatReturn(owner, id, "2026-04-01", "2026-06-30", "filed");
    await postedEntry(owner, id, 100);
    const row = await closeRow(owner, id);
    expect(row.checks.vatPrepared).toBe(false);
    expect(row.readyToClose).toBe(false);
    expect(row.issues).toContain("VAT return not prepared");
  });

  it("a voided Q3 return does not count as prepared", async () => {
    const owner = await h.createTenant({ name: "T115 Void Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T115 Voided Q3");
    await vatReturn(owner, id, "2026-07-01", "2026-09-30", "voided");
    await postedEntry(owner, id, 100);
    const row = await closeRow(owner, id);
    expect(row.checks.vatPrepared).toBe(false);
    expect(row.readyToClose).toBe(false);
  });

  it("an active Q3 return and a balanced ledger is ready; an unbalanced ledger is not", async () => {
    const owner = await h.createTenant({ name: "T115 Ready Firm", firmRole: "firm_owner" });
    const ready = await firmClient(owner, "T115 Ready");
    await vatReturn(owner, ready, "2026-07-01", "2026-09-30", "submitted");
    await postedEntry(owner, ready, 100);
    const ok = await closeRow(owner, ready);
    expect(ok.checks).toEqual({
      trialBalanceOk: true,
      bankRecDone: true,
      allReceiptsPosted: true,
      vatPrepared: true,
    });
    expect(ok.issues).toEqual([]);
    expect(ok.readyToClose).toBe(true);

    const skewed = await firmClient(owner, "T115 Unbalanced");
    await vatReturn(owner, skewed, "2026-07-01", "2026-09-30", "submitted");
    await postedEntry(owner, skewed, 90);
    const bad = await closeRow(owner, skewed);
    expect(bad.checks.vatPrepared).toBe(true);
    expect(bad.checks.trialBalanceOk).toBe(false);
    expect(bad.readyToClose).toBe(false);
  });

  it("receipts and bank lines outside the period do not affect the result, those inside do", async () => {
    const owner = await h.createTenant({ name: "T115 Scope Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T115 Scope");
    await vatReturn(owner, id, "2026-07-01", "2026-09-30", "filed");
    await postedEntry(owner, id, 100);
    await h.sql(
      `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, uploaded_by)
       VALUES ($1, 'Old Supplier', '2026-01-12', 100, 5, 'AED', $2)`,
      [id, owner.user.id]
    );
    const gl = await accountId(id, "1020");
    const [bank] = await h.sql<{ id: string }>(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'T115 bank', 'Other', 'AED', $2) RETURNING id`,
      [id, gl]
    );
    const insertTx = (date: string) =>
      h.sql(
        `INSERT INTO bank_transactions
           (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
         VALUES ($1, $2, $3, $4, 'T115 line', -60)`,
        [id, bank.id, gl, date]
      );
    await insertTx("2026-02-03");
    const outside = await closeRow(owner, id);
    expect(outside.checks.allReceiptsPosted).toBe(true);
    expect(outside.checks.bankRecDone).toBe(true);
    expect(outside.readyToClose).toBe(true);

    await insertTx("2026-08-03");
    await h.sql(
      `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, uploaded_by)
       VALUES ($1, 'New Supplier', '2026-08-12', 100, 5, 'AED', $2)`,
      [id, owner.user.id]
    );
    const inside = await closeRow(owner, id);
    expect(inside.checks.allReceiptsPosted).toBe(false);
    expect(inside.checks.bankRecDone).toBe(false);
    expect(inside.readyToClose).toBe(false);
  });
});
