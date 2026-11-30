/**
 * B3 migration factory: review findings, part 2: one batch at a time, atomic and refusable
 * reversal, re-import after reversal, sign-off against the batch's own figures, owner
 * eligibility. Part 1 (failure injection and recovery) is
 * b3-migration-factory-failures.test.ts.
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

describe("B3 hardening: one batch at a time", () => {
  it("a batch is refused while another batch of the company is posting", async () => {
    const t = await h.createTenant({ name: "B3HardActive" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const one = await approvedBatch(t, f);
    const two = await approvedBatch(t, f);
    // The first batch holds the claim (a live posting).
    await h.sql(
      `UPDATE migration_batches SET status = 'posting', claimed_at = now() WHERE id = $1`,
      [one]
    );
    const refused = await t.as.post(`${mig(t)}/${two}/post`);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe("MIGRATION_ANOTHER_BATCH_ACTIVE");
    expect((await t.as.get(`${mig(t)}/${two}`)).body.status).toBe("approved");
    // Nothing was posted by the refused batch.
    expect(
      (await h.sql(`SELECT 1 FROM invoices WHERE company_id = $1`, [t.company.id])).length
    ).toBe(0);
    // The database refuses a second active batch for the company outright.
    await expect(
      h.sql(`UPDATE migration_batches SET status = 'reversing' WHERE id = $1`, [two])
    ).rejects.toThrow();
  }, 600_000);

  it("two approved batches with the same rows posting at once: only one posts", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "B3HardRace" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const one = await approvedBatch(t, f);
    const two = await approvedBatch(t, f);
    const [a, b] = await Promise.all([
      t.as.post(`${mig(t)}/${one}/post`),
      t.as.post(`${mig(t)}/${two}/post`),
    ]);
    const refused = [a, b].filter((r) => r.status === 409);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(refused[0].body.code).toBe("MIGRATION_ANOTHER_BATCH_ACTIVE");
    expect(await glNet(t, "1040")).toBe(110000);
    expect(await glNet(t, "3040")).toBe(0);
    expect(
      (await h.sql(`SELECT 1 FROM invoices WHERE company_id = $1`, [t.company.id])).length
    ).toBe(2);
  }, 600_000);
});

describe("B3 hardening: reversal", () => {
  it("is refused whole when a payment landed on an imported invoice, and changes nothing", async () => {
    const t = await h.createTenant({ name: "B3HardBlock" });
    const bank = await bankGl(t);
    const f = sampleFiles(bank.code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const [inv] = await h.sql<{ id: string }>(
      `SELECT id FROM invoices WHERE company_id = $1 AND number = 'INV-1002'`,
      [t.company.id]
    );
    const pay = await t.as.post(`${base(t)}/invoices/${inv.id}/payments`, {
      amount: 100,
      date: addDays(CUT_OVER, 45),
      method: "bank_transfer",
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBeLessThan(300);
    const before = await netByCode(t);
    const refused = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong file" });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("MIGRATION_UNWIND_BLOCKED");
    expect(JSON.stringify(refused.body)).toContain("invoice_payments");
    expect(await netByCode(t)).toEqual(before);
    expect((await t.as.get(`${mig(t)}/${id}`)).body.status).toBe("posted");
    const live = await h.sql(`SELECT 1 FROM invoices WHERE company_id = $1 AND status <> 'void'`, [
      t.company.id,
    ]);
    expect(live).toHaveLength(2);
  }, 600_000);

  it("is refused whole when an imported invoice has a credit note", async () => {
    const t = await h.createTenant({ name: "B3HardCredit" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const [inv] = await h.sql<{ id: string }>(
      `SELECT id FROM invoices WHERE company_id = $1 AND number = 'INV-1001'`,
      [t.company.id]
    );
    const [je] = await h.sql<{ id: string }>(
      `SELECT id FROM journal_entries WHERE company_id = $1 LIMIT 1`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO credit_notes (company_id, number, customer_name, invoice_id, date, total, status, journal_entry_id)
       VALUES ($1, 'CN-B3-1', 'Gulf Retail LLC', $2, now(), 100, 'issued', $3)`,
      [t.company.id, inv.id, je.id]
    );
    const before = await netByCode(t);
    const refused = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong file" });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe("MIGRATION_UNWIND_BLOCKED");
    expect(JSON.stringify(refused.body)).toContain("invoice_credits");
    expect(await netByCode(t)).toEqual(before);
    expect((await t.as.get(`${mig(t)}/${id}`)).body.status).toBe("posted");
    const live = await h.sql(`SELECT 1 FROM invoices WHERE company_id = $1 AND status <> 'void'`, [
      t.company.id,
    ]);
    expect(live).toHaveLength(2);
  }, 600_000);

  it("is refused for stock that moved since the batch and for a lock on any date it posts on", async () => {
    const t = await h.createTenant({ name: "B3HardStockLock" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const before = await netByCode(t);
    // A lock earlier than the cut-over still covers the invoice and bill dates the unwind posts on.
    await h.sql(
      `INSERT INTO month_end_close (company_id, period_end, status, lock_type, lock_scope)
       VALUES ($1, $2, 'locked', 'hard', 'through')`,
      [t.company.id, addDays(INVOICE_DATE, 1)]
    );
    const locked = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong file" });
    expect(locked.status, locked.text).toBe(409);
    expect(JSON.stringify(locked.body)).toContain("period_locked");
    await h.sql(`DELETE FROM month_end_close WHERE company_id = $1`, [t.company.id]);

    const [p] = await h.sql<{ id: string }>(`SELECT id FROM products WHERE company_id = $1`, [
      t.company.id,
    ]);
    await h.sql(
      `INSERT INTO inventory_movements (product_id, company_id, type, quantity) VALUES ($1, $2, 'adjustment', -1)`,
      [p.id, t.company.id]
    );
    const moved = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong file" });
    expect(moved.status, moved.text).toBe(409);
    expect(JSON.stringify(moved.body)).toContain("stock_moved");
    expect(await netByCode(t)).toEqual(before);
    expect((await t.as.get(`${mig(t)}/${id}`)).body.status).toBe("posted");
  }, 600_000);

  it("a reversed batch can be redone under the real invoice and bill numbers", async () => {
    const t = await h.createTenant({ name: "B3HardRedo" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const first = await approvedBatch(t, f);
    await postOk(t, first);
    const rev = await t.as.post(`${mig(t)}/${first}/reverse`, { reason: "Wrong cut-over" });
    expect(rev.status, rev.text).toBe(200);
    await expectPrePostBooks(t);

    const second = await approvedBatch(t, f);
    const posted = await t.as.post(`${mig(t)}/${second}/post`);
    expect(posted.status, posted.text).toBe(200);
    expect(posted.body.tieOut.ok, JSON.stringify(posted.body.tieOut)).toBe(true);
    const live = await h.sql<{ number: string }>(
      `SELECT number FROM invoices WHERE company_id = $1 AND status <> 'void' ORDER BY number`,
      [t.company.id]
    );
    expect(live.map((r) => r.number)).toEqual(["INV-1001", "INV-1002"]);
    expect(await glNet(t, "3040")).toBe(0);
  }, 600_000);
});

describe("B3 hardening: reversal details", () => {
  it("an invoice voided by hand still frees its number when the batch is reversed", async () => {
    const t = await h.createTenant({ name: "B3HardHandVoid" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const first = await approvedBatch(t, f);
    await postOk(t, first);
    const [inv] = await h.sql<{ id: string }>(
      `SELECT id FROM invoices WHERE company_id = $1 AND number = 'INV-1002'`,
      [t.company.id]
    );
    const voided = await t.as.patch(`/api/invoices/${inv.id}/status`, { status: "void" });
    expect(voided.status, voided.text).toBe(200);
    const rev = await t.as.post(`${mig(t)}/${first}/reverse`, { reason: "Wrong file" });
    expect(rev.status, rev.text).toBe(200);
    const held = await h.sql<{ number: string }>(`SELECT number FROM invoices WHERE id = $1`, [
      inv.id,
    ]);
    expect(held[0].number).toContain("[reversed ");

    const second = await approvedBatch(t, f);
    await postOk(t, second);
    const live = await h.sql<{ number: string }>(
      `SELECT number FROM invoices WHERE company_id = $1 AND status <> 'void' ORDER BY number`,
      [t.company.id]
    );
    expect(live.map((r) => r.number)).toEqual(["INV-1001", "INV-1002"]);
  }, 600_000);

  it("reversing opening stock does not trip OPENING_STOCK_MOVED for a product with earlier history", async () => {
    const t = await h.createTenant({ name: "B3HardPriorStock" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    // The product had stock once (10 in, 10 out) and now holds none: the batch may open it.
    const made = await t.as.post(`${base(t)}/products`, {
      name: "Widget 100",
      sku: "W-100",
      productType: "inventory",
      trackInventory: true,
      unitPrice: 30,
      costPrice: 20,
    });
    expect(made.status, made.text).toBeLessThan(300);
    for (const q of [10, -10]) {
      await h.sql(
        `INSERT INTO inventory_movements (product_id, company_id, type, quantity) VALUES ($1, $2, 'adjustment', $3)`,
        [made.body.id, t.company.id, q]
      );
    }
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const rev = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong file" });
    expect(rev.status, rev.text).toBe(200);
    const [p] = await h.sql<{ current_stock: number }>(
      `SELECT current_stock FROM products WHERE company_id = $1 AND sku = 'W-100'`,
      [t.company.id]
    );
    expect(Number(p.current_stock)).toBe(0);
  }, 600_000);
});

describe("B3 hardening: sign-off and owner", () => {
  it("later normal activity does not block sign-off", async () => {
    const t = await h.createTenant({ name: "B3HardSignoff" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const created = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Walk-in Customer",
      date: dubaiToday(),
      lines: [
        {
          description: "Job",
          quantity: 1,
          unitPrice: 300,
          vatRate: 0,
          vatSupplyType: "out_of_scope",
        },
      ],
    });
    expect(created.status, created.text).toBe(200);
    const issued = await t.as.patch(`/api/invoices/${created.body.id}/status`, { status: "sent" });
    expect(issued.status, issued.text).toBe(200);
    const done = await t.as.post(`${mig(t)}/${id}/complete`, { actualHours: 3, waitHours: 1 });
    expect(done.status, done.text).toBe(200);
    expect(done.body.tieOut.ok, JSON.stringify(done.body.tieOut)).toBe(true);
  }, 600_000);

  it("a non-batch receipt dated before the last batch payment does not fail sign-off", async () => {
    const t = await h.createTenant({ name: "B3HardReceipt" });
    const bank = await bankGl(t);
    const f = sampleFiles(bank.code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const [inv] = await h.sql<{ id: string }>(
      `SELECT id FROM invoices WHERE company_id = $1 AND number = 'INV-1001'`,
      [t.company.id]
    );
    // The batch's last payment is dated cut-over + 30; this ordinary receipt is dated earlier.
    const pay = await t.as.post(`${base(t)}/invoices/${inv.id}/payments`, {
      amount: 100,
      date: addDays(CUT_OVER, 5),
      method: "bank_transfer",
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBeLessThan(300);
    const done = await t.as.post(`${mig(t)}/${id}/complete`, { actualHours: 3, waitHours: 1 });
    expect(done.status, done.text).toBe(200);
    expect(done.body.tieOut.ok, JSON.stringify(done.body.tieOut)).toBe(true);
  }, 600_000);

  it("a credit note dated before the last batch payment does not fail sign-off", async () => {
    const t = await h.createTenant({ name: "B3HardCreditSignoff" });
    const f = sampleFiles((await bankGl(t)).code);
    await t.as.post(`${base(t)}/customer-contacts`, { name: f.names.customer });
    const id = await approvedBatch(t, f);
    await postOk(t, id);
    const [inv] = await h.sql<{ id: string }>(
      `SELECT id FROM invoices WHERE company_id = $1 AND number = 'INV-1001'`,
      [t.company.id]
    );
    const [je] = await h.sql<{ id: string }>(
      `SELECT id FROM journal_entries WHERE company_id = $1 LIMIT 1`,
      [t.company.id]
    );
    // Dated after the cut-over and before the batch's last payment: inside the tie-out's as-of.
    await h.sql(
      `INSERT INTO credit_notes (company_id, number, customer_name, invoice_id, date, total, status, journal_entry_id)
       VALUES ($1, 'CN-B3-2', 'Gulf Retail LLC', $2, $3::date, 100, 'issued', $4)`,
      [t.company.id, inv.id, addDays(CUT_OVER, 10), je.id]
    );
    const done = await t.as.post(`${mig(t)}/${id}/complete`, { actualHours: 3, waitHours: 1 });
    expect(done.status, done.text).toBe(200);
    expect(done.body.tieOut.ok, JSON.stringify(done.body.tieOut)).toBe(true);
  }, 600_000);

  it("the public import route refuses the batch file-name prefix; the claim timeout has a floor", async () => {
    const t = await h.createTenant({ name: "B3HardReserved" });
    const r = await t.as.post(`${base(t)}/imports/preview`, {
      kind: "customers",
      sourceSystem: "generic",
      csv: "name\nAcme",
      fileName: "migration-batch-00000000-0000-4000-8000-000000000000",
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("IMPORT_FILE_NAME_RESERVED");

    const { claimTimeoutMs } = await import("../../server/services/migration-factory/posting");
    vi.stubEnv("MIGRATION_CLAIM_TIMEOUT_MS", "1000");
    try {
      expect(claimTimeoutMs()).toBe(1000); // NODE_ENV=test may go below the floor
      vi.stubEnv("NODE_ENV", "production");
      expect(claimTimeoutMs()).toBe(60_000);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 600_000);

  it("the implementation owner must belong to the company or be assigned to it, with 404-style answers", async () => {
    const t = await h.createTenant({ name: "B3HardOwnerA" });
    const other = await h.createTenant({ name: "B3HardOwnerB" });
    const staff = await h.createTenant({ name: "B3HardOwnerStaff" });
    const body = (owner: string) => ({
      scope: "balances_ar_ap",
      sourceName: "generic",
      cutOverDate: CUT_OVER,
      estimatedHours: 1,
      implementationOwnerUserId: owner,
    });
    const foreign = await t.as.post(mig(t), body(other.user.id));
    const missing = await t.as.post(mig(t), body("00000000-0000-4000-8000-000000000000"));
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe("MIGRATION_OWNER_NOT_FOUND");
    expect(missing.status).toBe(404);
    expect({ code: missing.body.code, message: missing.body.message }).toEqual({
      code: foreign.body.code,
      message: foreign.body.message,
    });
    expect((await t.as.post(mig(t), body(t.user.id))).status).toBe(201);
    await h.sql(`INSERT INTO firm_staff_assignments (user_id, company_id) VALUES ($1, $2)`, [
      staff.user.id,
      t.company.id,
    ]);
    expect((await t.as.post(mig(t), body(staff.user.id))).status).toBe(201);
  }, 600_000);
});
