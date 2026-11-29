/**
 * B3 migration factory: review findings, part 1 (failure injection and recovery): orphaned
 * postings, stock key reuse after an unwind, stuck batches and duplicate rows. Failures are
 * injected with database triggers, so the failing statement is a real one inside the real
 * transaction (nothing is mocked). Part 2 is b3-migration-factory-hardening.test.ts.
 *
 * Kept apart from part 2 because a connection churned by injected errors makes PGlite (the
 * fallback database) refuse a named prepared statement the reporting reads re-prepare.
 */
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const mig = (t: Tenant) => `${base(t)}/migrations`;

const addDays = (iso: string, days: number) => {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const CUT_OVER = addDays(dubaiToday(), -120);
const PAID_AFTER = addDays(CUT_OVER, 30);
const PAID_BEFORE = addDays(CUT_OVER, -30);
const INVOICE_DATE = addDays(CUT_OVER, -60);

async function bankGl(t: Tenant): Promise<{ code: string; id: string }> {
  const b = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "ENBD",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(b.status, b.text).toBeLessThan(300);
  const rows = await h.sql<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [
    b.body.glAccountId,
  ]);
  return { code: rows[0].code, id: b.body.glAccountId };
}

/** Net debit (fils) of every account the company has posted to, by account code. */
async function netByCode(t: Tenant): Promise<Record<string, number>> {
  const rows = await h.sql<{ code: string; n: string }>(
    `SELECT a.code, SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100))::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status IN ('posted', 'voided', 'reversed')
      GROUP BY a.code ORDER BY a.code`,
    [t.company.id]
  );
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.n)]));
}

const sampleFiles = (bankCode: string) => {
  const names = {
    customer: "Gulf Retail LLC",
    newCustomer: "New Customer FZE",
    vendor: "Desert Supplies FZE",
  };
  return {
    names,
    tb: [
      "account_code,account_name,debit,credit",
      `${bankCode},Bank,"20,000.00",`,
      "1040,Accounts Receivable,1500.00,",
      "1070,Inventory,1000.00,",
      "2010,Accounts Payable,,800.00",
      "3010,Capital,,21700.00",
    ].join("\n"),
    invoices: [
      "invoice_number,customer_name,invoice_date,due_date,total,amount_outstanding",
      `INV-1001,${names.customer},${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},1000.00,1000.00`,
      `INV-1002,${names.newCustomer},${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},700.00,500.00`,
    ].join("\n"),
    bills: [
      "bill_number,vendor_name,bill_date,due_date,total,amount_outstanding",
      `BILL-7001,${names.vendor},${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},800.00,800.00`,
    ].join("\n"),
    payments: [
      "invoice_number,payment_date,amount,payment_account_code,reference",
      `INV-1001,${PAID_AFTER},400.00,,TRF-88`,
      `INV-1002,${PAID_BEFORE},200.00,,EARLIER`,
    ].join("\n"),
    stock: ["item_sku,item_name,quantity,unit_cost", "W-100,Widget 100,40,25.00"].join("\n"),
    controls: {
      tbDebit: "22500.00",
      tbCredit: "22500.00",
      ar: "1500.00",
      ap: "800.00",
      stockValue: "1000.00",
      signedBy: "Sara Ali, owner",
      signedOn: CUT_OVER,
      evidenceRef: "Signed trial balance, 2 pages",
    },
  };
};
type Files = ReturnType<typeof sampleFiles>;

async function upload(t: Tenant, batchId: string, fileType: string, csv: string) {
  const r = await t.as.put(`${mig(t)}/${batchId}/files/${fileType}`, { csv });
  expect(r.status, r.text).toBe(200);
  return r.body;
}

async function newBatch(t: Tenant, extra: Record<string, unknown> = {}) {
  const r = await t.as.post(mig(t), {
    scope: "balances_ar_ap",
    sourceName: "generic",
    cutOverDate: CUT_OVER,
    estimatedHours: 4,
    implementationOwnerUserId: t.user.id,
    ...extra,
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

async function uploadAll(t: Tenant, batchId: string, f: Files) {
  await upload(t, batchId, "trial_balance", f.tb);
  await upload(t, batchId, "open_invoices", f.invoices);
  await upload(t, batchId, "open_bills", f.bills);
  await upload(t, batchId, "invoice_payments", f.payments);
  return upload(t, batchId, "opening_stock", f.stock);
}

async function resolveParties(t: Tenant, batchId: string) {
  const rows = await t.as.get(`${mig(t)}/${batchId}/rows?status=unresolved`);
  for (const row of rows.body as Array<{ id: string; allowedResolutions: string[] }>) {
    if (!row.allowedResolutions.includes("create_party")) continue;
    const r = await t.as.post(`${mig(t)}/${batchId}/rows/${row.id}/resolve`, {
      action: "create_party",
    });
    expect(r.status, r.text).toBe(200);
  }
}

async function approvedBatch(t: Tenant, f: Files) {
  const b = await newBatch(t);
  await uploadAll(t, b.id, f);
  await resolveParties(t, b.id);
  expect((await t.as.put(`${mig(t)}/${b.id}/controls`, f.controls)).status).toBe(200);
  expect((await t.as.post(`${mig(t)}/${b.id}/validate`)).status).toBe(200);
  const d = await t.as.post(`${mig(t)}/${b.id}/draft`);
  expect(d.status, d.text).toBe(200);
  const a = await t.as.post(`${mig(t)}/${b.id}/approve`);
  expect(a.status, a.text).toBe(200);
  return b.id;
}

async function postOk(t: Tenant, id: string) {
  const r = await t.as.post(`${mig(t)}/${id}/post`);
  expect(r.status, r.text).toBe(200);
  return r;
}

async function failOn(table: string, condition: string, name: string) {
  await h.sql(
    `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION 'injected failure'; END $$`
  );
  await h.sql(
    `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION ${name}()`
  );
}
async function stopFailing(table: string, name: string) {
  await h.sql(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
}

/** The books are as before posting: every journal nets to zero and no imported document lives. */
async function expectPrePostBooks(t: Tenant) {
  const net = await netByCode(t);
  for (const [code, n] of Object.entries(net)) expect(n, `account ${code}`).toBe(0);
  const live = await h.sql<{ n: string }>(
    `SELECT (SELECT COUNT(*) FROM invoices WHERE company_id = $1 AND status <> 'void')
          + (SELECT COUNT(*) FROM vendor_bills WHERE company_id = $1 AND status <> 'void')
          + (SELECT COUNT(*) FROM invoice_payments WHERE company_id = $1) AS n`,
    [t.company.id]
  );
  expect(Number(live[0].n)).toBe(0);
  const stock = await h.sql<{ current_stock: number; stock_value: string }>(
    `SELECT current_stock, stock_value::text FROM products WHERE company_id = $1`,
    [t.company.id]
  );
  for (const p of stock) expect(p).toEqual({ current_stock: 0, stock_value: "0.00" });
}

const glNet = async (t: Tenant, code: string) => (await netByCode(t))[code] ?? 0;

describe("B3 hardening: atomic posting", () => {
  it("a failure on the second document leaves the books as before, then the batch re-posts", async () => {
    const t = await h.createTenant({ name: "B3HardFail" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);

    await failOn("invoices", "NEW.number = 'INV-1002'", "b3_fail_inv");
    const failed = await t.as.post(`${mig(t)}/${id}/post`);
    await stopFailing("invoices", "b3_fail_inv");
    expect(failed.status).toBe(422);
    expect(failed.body.code).toBe("MIGRATION_POST_FAILED");
    // Document 1 was committed before document 2 failed: nothing of it stays live, no 3040 residue.
    expect((await t.as.get(`${mig(t)}/${id}`)).body.status).toBe("approved");
    await expectPrePostBooks(t);
    expect(await glNet(t, "3040")).toBe(0);
    const owned = await h.sql<{ status: string }>(
      `SELECT status FROM migration_batch_rows WHERE batch_id = $1 AND status = 'posted'`,
      [id]
    );
    expect(owned).toEqual([]);

    // Fixed and posted again: the same numbers import, the books tie out.
    const again = await t.as.post(`${mig(t)}/${id}/post`);
    expect(again.status, again.text).toBe(200);
    expect(again.body.tieOut.ok, JSON.stringify(again.body.tieOut)).toBe(true);
    expect(await glNet(t, "1040")).toBe(110000);
    expect(await glNet(t, "3040")).toBe(0);
  }, 600_000);

  it("stock re-posts after an unwind: 1070 equals the stock value", async () => {
    const t = await h.createTenant({ name: "B3HardStock" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);

    // Fail at the trial balance step, after stock, invoices and bills were posted.
    await failOn("journal_entries", "NEW.source = 'opening_balance'", "b3_fail_tb");
    const failed = await t.as.post(`${mig(t)}/${id}/post`);
    await stopFailing("journal_entries", "b3_fail_tb");
    expect(failed.status).toBe(422);
    await expectPrePostBooks(t);

    const again = await t.as.post(`${mig(t)}/${id}/post`);
    expect(again.status, again.text).toBe(200);
    expect(again.body.tieOut.ok, JSON.stringify(again.body.tieOut)).toBe(true);
    expect(await glNet(t, "1070")).toBe(100000);
    const stock = await h.sql<{ current_stock: number; stock_value: string }>(
      `SELECT current_stock, stock_value::text FROM products WHERE company_id = $1`,
      [t.company.id]
    );
    expect(stock).toEqual([{ current_stock: 40, stock_value: "1000.00" }]);
    // The attempt counter keyed the second posting afresh.
    const attempt = await h.sql<{ attempt: number }>(
      `SELECT attempt FROM migration_batches WHERE id = $1`,
      [id]
    );
    expect(attempt[0].attempt).toBe(2);
  }, 600_000);
});

describe("B3 hardening: stuck batches", () => {
  it("a stale posting is unwound to its pre-post state; a live claim is refused", async () => {
    const t = await h.createTenant({ name: "B3HardStale" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);

    // A restart mid-post: the batch sits in posting with the work already done.
    await h.sql(
      `UPDATE migration_batches SET status = 'posting', claimed_at = now() WHERE id = $1`,
      [id]
    );
    const live = await t.as.post(`${mig(t)}/${id}/recover`);
    expect(live.status).toBe(409);
    expect(live.body.code).toBe("MIGRATION_CLAIM_NOT_STALE");

    await h.sql(
      `UPDATE migration_batches SET claimed_at = now() - interval '2 hours' WHERE id = $1`,
      [id]
    );
    const rec = await t.as.post(`${mig(t)}/${id}/recover`);
    expect(rec.status, rec.text).toBe(200);
    expect(rec.body.status).toBe("approved");
    expect(rec.body.lastErrorCode).toBe("MIGRATION_POST_INTERRUPTED");
    await expectPrePostBooks(t);

    // The sweep does the same for a second stall.
    await postOk(t, id);
    await h.sql(
      `UPDATE migration_batches SET status = 'posting', claimed_at = now() - interval '2 hours' WHERE id = $1`,
      [id]
    );
    const { recoverStaleBatches } = await import("../../server/services/migration-factory");
    const swept = await recoverStaleBatches();
    expect(swept.recovered).toBeGreaterThanOrEqual(1);
    expect((await t.as.get(`${mig(t)}/${id}`)).body.status).toBe("approved");
    await expectPrePostBooks(t);
  }, 600_000);
});

describe("B3 hardening: claim fencing", () => {
  it("a poster whose claim was reclaimed mid-post aborts without writing further; recovery leaves nothing orphaned", async () => {
    const t = await h.createTenant({ name: "B3HardFence" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);

    // Between the invoice step and the payment step a recovery run takes the claim over (it
    // bumps the attempt, the fencing token). The poster must notice before its next write.
    const { storage } = await import("../../server/storage");
    const original = storage.getPostedMigrationKeys.bind(storage);
    let reclaimed = false;
    const spy = vi.spyOn(storage, "getPostedMigrationKeys").mockImplementation(async (...args) => {
      const out = await original(...args);
      if (!reclaimed) {
        const live = await h.sql(
          `SELECT 1 FROM invoices WHERE company_id = $1 AND status <> 'void'`,
          [t.company.id]
        );
        if (live.length) {
          reclaimed = true;
          await h.sql(`UPDATE migration_batches SET attempt = attempt + 1 WHERE id = $1`, [id]);
        }
      }
      return out;
    });
    let lost;
    try {
      lost = await t.as.post(`${mig(t)}/${id}/post`);
    } finally {
      spy.mockRestore();
    }
    expect(reclaimed).toBe(true);
    expect(lost.status, lost.text).toBe(409);
    expect(lost.body.code).toBe("MIGRATION_CLAIM_LOST");
    // The poster wrote no payment, did not release the batch and did not audit it as posted.
    const pays = await h.sql(`SELECT 1 FROM invoice_payments WHERE company_id = $1`, [
      t.company.id,
    ]);
    expect(pays).toHaveLength(0);
    const row = await h.sql<{ status: string }>(
      `SELECT status FROM migration_batches WHERE id = $1`,
      [id]
    );
    expect(row[0].status).toBe("posting");
    const audited = await h.sql(
      `SELECT 1 FROM audit_logs WHERE action = 'migration_batch.posted' AND resource_id = $1`,
      [id]
    );
    expect(audited).toHaveLength(0);

    // The recoverer owns the batch: it unwinds everything the poster committed.
    await h.sql(
      `UPDATE migration_batches SET claimed_at = now() - interval '2 hours' WHERE id = $1`,
      [id]
    );
    const rec = await t.as.post(`${mig(t)}/${id}/recover`);
    expect(rec.status, rec.text).toBe(200);
    expect(rec.body.status).toBe("approved");
    await expectPrePostBooks(t);
  }, 600_000);
});

describe("B3 hardening: duplicate rows", () => {
  it("a repeated payment line and a repeated SKU are unresolved and block approval; excluded, nothing double-posts", async () => {
    const t = await h.createTenant({ name: "B3HardDup" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const b = await newBatch(t);
    const dupPayments = `${f.payments}\nINV-1001,${PAID_AFTER},400.00,,TRF-88`;
    const dupStock = `${f.stock}\nW-100,Widget 100,40,25.00`;
    await upload(t, b.id, "trial_balance", f.tb);
    await upload(t, b.id, "open_invoices", f.invoices);
    await upload(t, b.id, "open_bills", f.bills);
    await upload(t, b.id, "invoice_payments", dupPayments);
    const view = await upload(t, b.id, "opening_stock", dupStock);
    expect(view.rowCounts.invoice_payments.unresolved).toBe(1);
    expect(view.rowCounts.opening_stock.unresolved).toBe(1);
    await resolveParties(t, b.id);
    expect((await t.as.put(`${mig(t)}/${b.id}/controls`, f.controls)).status).toBe(200);
    const blocked = await t.as.post(`${mig(t)}/${b.id}/draft`);
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe("MIGRATION_UNRESOLVED_ROWS");
    const dups = await t.as.get(`${mig(t)}/${b.id}/rows?status=unresolved`);
    expect(dups.body).toHaveLength(2);
    for (const row of dups.body as Array<{ id: string; errors: Array<{ code: string }> }>) {
      expect(row.errors.map((e) => e.code)).toContain("DUPLICATE_KEY");
      const r = await t.as.post(`${mig(t)}/${b.id}/rows/${row.id}/resolve`, { action: "exclude" });
      expect(r.status, r.text).toBe(200);
    }
    expect((await t.as.post(`${mig(t)}/${b.id}/validate`)).status).toBe(200);
    expect((await t.as.post(`${mig(t)}/${b.id}/draft`)).status).toBe(200);
    expect((await t.as.post(`${mig(t)}/${b.id}/approve`)).status).toBe(200);
    const posted = await t.as.post(`${mig(t)}/${b.id}/post`);
    expect(posted.status, posted.text).toBe(200);
    expect(
      (await h.sql(`SELECT 1 FROM invoice_payments WHERE company_id = $1`, [t.company.id])).length
    ).toBe(1);
    expect(await glNet(t, "1070")).toBe(100000);
  }, 600_000);
});

describe("B3 hardening: unwind fencing", () => {
  /** After the first row of the batch changes from posted, a "recoverer" takes the claim over. */
  async function reclaimOnFirstRowUndone(
    batchId: string,
    attempt: number,
    to: string,
    name: string
  ) {
    await h.sql(
      `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         UPDATE migration_batches SET attempt = ${attempt + 1}
          WHERE id = '${batchId}' AND attempt = ${attempt};
         RETURN NEW;
       END $$`
    );
    await h.sql(
      `CREATE TRIGGER ${name} AFTER UPDATE ON migration_batch_rows FOR EACH ROW
       WHEN (OLD.status = 'posted' AND NEW.status = '${to}') EXECUTE FUNCTION ${name}()`
    );
  }

  const stillPosted = async (id: string) =>
    Number(
      (
        await h.sql<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM migration_batch_rows WHERE batch_id = $1 AND status = 'posted'`,
          [id]
        )
      )[0].n
    );

  it("a reclaim mid-reversal stops the stale unwinder: nothing newer is touched, nothing is audited", async () => {
    const t = await h.createTenant({ name: "B3FenceRev" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const [b0] = await h.sql<{ attempt: number }>(
      `SELECT attempt FROM migration_batches WHERE id = $1`,
      [id]
    );
    const postedBefore = await stillPosted(id);
    await reclaimOnFirstRowUndone(id, b0.attempt, "reversed", "b3_fence_rev");
    let res;
    try {
      res = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong file" });
    } finally {
      await h.sql(`DROP TRIGGER IF EXISTS b3_fence_rev ON migration_batch_rows`);
    }
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("MIGRATION_CLAIM_LOST");
    const [row] = await h.sql<{ status: string; attempt: number }>(
      `SELECT status, attempt FROM migration_batches WHERE id = $1`,
      [id]
    );
    // The newer holder's claim is untouched: still reversing under the bumped attempt.
    expect(row).toEqual({ status: "reversing", attempt: b0.attempt + 1 });
    expect(await stillPosted(id)).toBeLessThan(postedBefore);
    expect(await stillPosted(id)).toBeGreaterThan(0);
    const audited = await h.sql(
      `SELECT 1 FROM audit_logs WHERE action = 'migration_batch.reversed' AND resource_id = $1`,
      [id]
    );
    expect(audited).toHaveLength(0);
  }, 600_000);

  it("a reclaim mid-unwind of a stalled posting stops the stale unwinder without auditing", async () => {
    const t = await h.createTenant({ name: "B3FenceUnwind" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    await h.sql(
      `UPDATE migration_batches SET status = 'posting', claimed_at = now() - interval '2 hours' WHERE id = $1`,
      [id]
    );
    // The recovery run itself reclaims (attempt + 1); a second reclaim lands during its unwind.
    const [b0] = await h.sql<{ attempt: number }>(
      `SELECT attempt FROM migration_batches WHERE id = $1`,
      [id]
    );
    await reclaimOnFirstRowUndone(id, b0.attempt + 1, "valid", "b3_fence_unwind");
    let res;
    try {
      res = await t.as.post(`${mig(t)}/${id}/recover`);
    } finally {
      await h.sql(`DROP TRIGGER IF EXISTS b3_fence_unwind ON migration_batch_rows`);
    }
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("MIGRATION_CLAIM_LOST");
    const [row] = await h.sql<{ status: string; attempt: number }>(
      `SELECT status, attempt FROM migration_batches WHERE id = $1`,
      [id]
    );
    expect(row).toEqual({ status: "posting", attempt: b0.attempt + 2 });
    expect(await stillPosted(id)).toBeGreaterThan(0);
    const audited = await h.sql(
      `SELECT 1 FROM audit_logs WHERE action = 'migration_batch.recovered' AND resource_id = $1`,
      [id]
    );
    expect(audited).toHaveLength(0);
  }, 600_000);
});
