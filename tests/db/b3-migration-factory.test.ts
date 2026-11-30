/**
 * B3 migration factory (slice 1), end to end against the real app:
 *
 *  - the acceptance case: a balanced sample company with two open invoices, a partial payment, a
 *    vendor bill and stock goes preview -> draft -> owner approval -> post -> tie-out -> sign-off;
 *  - re-import creates no duplicates; a bad AR total or an unbalanced trial balance blocks
 *    approval and names the discrepancy; only the company owner approves;
 *  - another company's batch is a 404; reversal restores the books; mapping templates;
 *  - uploaded values never reach a log line.
 *
 * Nothing here needs real Postgres: posting does not approve bills (the PGlite limitation).
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

// Capture everything the app logs, at any level, to prove no uploaded value reaches a log line.
const captured: Array<{ level: string; text: string }> = vi.hoisted(() => []);
vi.mock("../../server/config/logger", () => {
  const safe = (v: unknown) => {
    try {
      return JSON.stringify(v, (_k, val) =>
        val instanceof Error ? { message: val.message, stack: val.stack } : val
      );
    } catch {
      return String(v);
    }
  };
  const stub: Record<string, unknown> = {};
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) {
    stub[level] = (...args: unknown[]) => {
      captured.push({ level, text: args.map(safe).join(" ") });
    };
  }
  stub.child = () => stub;
  stub.level = "trace";
  return { logger: stub, createLogger: () => stub };
});

const h = useHarness();
beforeEach(() => {
  captured.length = 0;
});
afterEach(() => undefined);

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

async function bankGl(t: Tenant): Promise<string> {
  const b = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "ENBD",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(b.status, b.text).toBeLessThan(300);
  const rows = await h.sql<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [
    b.body.glAccountId,
  ]);
  return rows[0].code;
}

/** Net debit (AED) of an account code, optionally as of a date. */
async function gl(t: Tenant, code: string, asOf?: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2
        AND ($3::date IS NULL OR je.date::date <= $3::date)`,
    [t.company.id, code, asOf ?? null]
  );
  return Number(rows[0].n) / 100;
}

interface Sample {
  tb: string;
  invoices: string;
  bills: string;
  payments: string;
  stock: string;
  controls: Record<string, unknown>;
  names: {
    customer: string;
    newCustomer: string;
    vendor: string;
    inv1: string;
    sku: string;
    ref: string;
  };
}

/**
 * The balanced sample company: bank 20,000; A/R 1,500 (INV-1001 1,000 and INV-1002 500, the
 * second already part paid before the cut-over); stock 40 x 25 = 1,000; A/P 800 (one bill);
 * capital 21,700. After the cut-over INV-1001 receives 400.
 */
function sample(bankCode: string, tag = ""): Sample {
  const names = {
    customer: `Gulf Retail${tag} LLC`,
    newCustomer: `New Customer${tag} FZE`,
    vendor: `Desert Supplies${tag} FZE`,
    inv1: `INV-1001${tag}`,
    sku: `W-100${tag}`,
    ref: `TRF-88${tag}`,
  };
  const inv2 = `INV-1002${tag}`;
  return {
    names,
    tb: [
      "account_code,account_name,debit,credit",
      `${bankCode},Bank,"20,000.00",`,
      "1040,Accounts Receivable,1500.00,",
      "1070,Inventory,1000.00,",
      "2010,Accounts Payable,,800.00",
      "3010,Capital,,21700.00",
      "3020,Retained earnings,0,0",
    ].join("\n"),
    invoices: [
      "invoice_number,customer_name,invoice_date,due_date,total,amount_outstanding",
      `${names.inv1},${names.customer},${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},1000.00,1000.00`,
      `${inv2},${names.newCustomer},${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},700.00,500.00`,
    ].join("\n"),
    bills: [
      "bill_number,vendor_name,bill_date,due_date,total,amount_outstanding",
      `BILL-7001${tag},${names.vendor},${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},800.00,800.00`,
    ].join("\n"),
    payments: [
      "invoice_number,payment_date,amount,payment_account_code,reference",
      `${names.inv1},${PAID_AFTER},400.00,,${names.ref}`,
      `${inv2},${PAID_BEFORE},200.00,,EARLIER`,
    ].join("\n"),
    stock: ["item_sku,item_name,quantity,unit_cost", `${names.sku},Widget 100,40,25.00`].join("\n"),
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
}

async function newBatch(t: Tenant, extra: Record<string, unknown> = {}) {
  const r = await t.as.post(mig(t), {
    scope: "balances_ar_ap",
    sourceName: "generic",
    cutOverDate: CUT_OVER,
    estimatedHours: 12.5,
    implementationOwnerUserId: t.user.id,
    ...extra,
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; status: string };
}

async function upload(t: Tenant, batchId: string, fileType: string, csv: string, extra = {}) {
  const r = await t.as.put(`${mig(t)}/${batchId}/files/${fileType}`, { csv, ...extra });
  expect(r.status, r.text).toBe(200);
  return r.body;
}

async function uploadAll(t: Tenant, batchId: string, s: Sample) {
  await upload(t, batchId, "trial_balance", s.tb);
  await upload(t, batchId, "open_invoices", s.invoices);
  await upload(t, batchId, "open_bills", s.bills);
  await upload(t, batchId, "invoice_payments", s.payments);
  return upload(t, batchId, "opening_stock", s.stock);
}

async function resolveParties(t: Tenant, batchId: string) {
  const rows = await t.as.get(`${mig(t)}/${batchId}/rows?status=unresolved`);
  expect(rows.status, rows.text).toBe(200);
  for (const row of rows.body as Array<{ id: string; allowedResolutions: string[] }>) {
    expect(row.allowedResolutions).toContain("create_party");
    const r = await t.as.post(`${mig(t)}/${batchId}/rows/${row.id}/resolve`, {
      action: "create_party",
    });
    expect(r.status, r.text).toBe(200);
  }
}

async function readyDraft(t: Tenant, s: Sample, controls: Record<string, unknown> = s.controls) {
  const b = await newBatch(t);
  await t.as.post(`${base(t)}/customer-contacts`, { name: s.names.customer });
  await uploadAll(t, b.id, s);
  await resolveParties(t, b.id);
  const c = await t.as.put(`${mig(t)}/${b.id}/controls`, controls);
  expect(c.status, c.text).toBe(200);
  const v = await t.as.post(`${mig(t)}/${b.id}/validate`);
  expect(v.status, v.text).toBe(200);
  return { id: b.id, validated: v.body };
}

async function memberOf(owner: Tenant, role: string): Promise<Tenant> {
  const t = await h.createTenant({ name: `M${role}` });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    owner.company.id,
    t.user.id,
    role,
  ]);
  return t;
}

describe("B3 migration factory: the acceptance case", () => {
  it("imports the balanced sample, ties to the signed controls, signs off with actuals", async () => {
    const t = await h.createTenant({ name: "B3Accept" });
    const s = sample(await bankGl(t));
    const before = {
      entries: (await h.sql(`SELECT 1 FROM journal_entries WHERE company_id = $1`, [t.company.id]))
        .length,
    };

    // Intake: the estimate is recorded, the checklist starts with the intake step done.
    const b = await newBatch(t);
    const intake = await t.as.get(`${mig(t)}/${b.id}`);
    expect(intake.body).toMatchObject({
      status: "intake",
      scope: "balances_ar_ap",
      capacity: { estimatedHours: 12.5, implementationOwnerUserId: t.user.id },
    });
    expect(
      intake.body.checklist
        .filter((i: { done: boolean }) => i.done)
        .map((i: { key: string }) => i.key)
    ).toEqual(["intake"]);
    expect(intake.body.checklist[0].titleKey).toBe("migrationFactory.checklist.intake.title");

    // A dry run writes nothing and returns row-level errors with the offered resolutions.
    const dry = await t.as.post(`${mig(t)}/preview`, {
      fileType: "open_invoices",
      csv: s.invoices,
      cutOverDate: CUT_OVER,
    });
    expect(dry.status, dry.text).toBe(200);
    expect(dry.body.counts).toEqual({ unresolved: 2 });
    expect(dry.body.rows[0].errors[0].code).toBe("UNKNOWN_CUSTOMER");
    expect(dry.body.rows[0].allowedResolutions).toEqual(["create_party", "exclude"]);
    expect(
      (await h.sql(`SELECT 1 FROM migration_batch_rows WHERE company_id = $1`, [t.company.id]))
        .length
    ).toBe(0);

    // Upload: evidence is kept with its hash; the unknown customer and vendor are unresolved.
    await t.as.post(`${base(t)}/customer-contacts`, { name: s.names.customer });
    const view = await uploadAll(t, b.id, s);
    expect(view.status).toBe("mapping");
    const tbFile = view.files.find((f: { fileType: string }) => f.fileType === "trial_balance");
    expect(tbFile.contentSha256).toBe(createHash("sha256").update(s.tb, "utf8").digest("hex"));
    expect(view.unresolvedRows).toBe(2);
    const evidence = await t.as.get(`${mig(t)}/${b.id}/files/trial_balance/evidence`);
    expect(evidence.status).toBe(200);
    expect(evidence.text).toBe(s.tb);
    expect(evidence.headers.get("x-content-sha256")).toBe(tbFile.contentSha256);

    // Unresolved rows must be resolved or excluded before a draft.
    const early = await t.as.post(`${mig(t)}/${b.id}/draft`);
    expect(early.status).toBe(422);
    expect(early.body.code).toBe("MIGRATION_UNRESOLVED_ROWS");
    await resolveParties(t, b.id);

    // Signed controls, validation and the draft (which posts nothing).
    expect((await t.as.put(`${mig(t)}/${b.id}/controls`, s.controls)).status).toBe(200);
    const v = await t.as.post(`${mig(t)}/${b.id}/validate`);
    expect(v.body).toMatchObject({ status: "validated", discrepancies: [], unresolvedRows: 0 });
    expect(v.body.computedTotals).toMatchObject({
      tbDebitFils: 2250000,
      tbCreditFils: 2250000,
      arFils: 150000,
      apFils: 80000,
      stockValueFils: 100000,
      paymentsAfterCutOverFils: 40000,
    });
    const draft = await t.as.post(`${mig(t)}/${b.id}/draft`);
    expect(draft.body.status).toBe("draft");
    expect(draft.body.draftPlan).toMatchObject({ nothingPostedYet: true });
    expect(
      (await h.sql(`SELECT 1 FROM journal_entries WHERE company_id = $1`, [t.company.id])).length
    ).toBe(before.entries);
    expect(
      (await h.sql(`SELECT 1 FROM invoices WHERE company_id = $1`, [t.company.id])).length
    ).toBe(0);

    // The company owner approves (actor and time recorded); posting needs the approval.
    const premature = await t.as.post(`${mig(t)}/${b.id}/post`);
    expect(premature.status).toBe(409);
    const approved = await t.as.post(`${mig(t)}/${b.id}/approve`);
    expect(approved.status, approved.text).toBe(200);
    expect(approved.body.status).toBe("approved");
    expect(approved.body.approvedBy).toBe(t.user.id);
    expect(approved.body.approvedAt).toBeTruthy();

    const posted = await t.as.post(`${mig(t)}/${b.id}/post`);
    expect(posted.status, posted.text).toBe(200);
    expect(posted.body.status).toBe("posted");
    expect(posted.body.tieOut.ok, JSON.stringify(posted.body.tieOut)).toBe(true);

    // Books as of the cut-over: the opening trial balance equals the signed controls.
    const bankCode = s.tb.split("\n")[1].split(",")[0];
    expect(await gl(t, bankCode, CUT_OVER)).toBe(20000);
    expect(await gl(t, "1040", CUT_OVER)).toBe(1500);
    expect(await gl(t, "1070", CUT_OVER)).toBe(1000);
    expect(await gl(t, "2010", CUT_OVER)).toBe(-800);
    expect(await gl(t, "3010", CUT_OVER)).toBe(-21700);
    expect(await gl(t, "3040", CUT_OVER)).toBe(0);
    // Both aging schedules, as of the cut-over, equal the signed AR and AP.
    const ar = await t.as.get(`${base(t)}/reports/aged-receivables?asOf=${CUT_OVER}`);
    const ap = await t.as.get(`${base(t)}/reports/aged-payables?asOf=${CUT_OVER}`);
    expect(ar.body.totals.total).toBe(1500);
    expect(ap.body.totals.total).toBe(800);
    // After the cut-over the partial payment settled INV-1001 through invoices.recordPayment.
    const inv = await h.sql<{ number: string; status: string; paid: string }>(
      `SELECT i.number, i.status,
              COALESCE((SELECT SUM(p.amount) FROM invoice_payments p WHERE p.invoice_id = i.id), 0)::text AS paid
         FROM invoices i WHERE i.company_id = $1 ORDER BY i.number`,
      [t.company.id]
    );
    expect(inv).toHaveLength(2);
    expect(inv.map((r) => [r.number, r.status, Number(r.paid)])).toEqual([
      ["INV-1001", "partial", 400],
      ["INV-1002", "sent", 0],
    ]);
    expect(await gl(t, "1040")).toBe(1100);
    const today = await t.as.get(`${base(t)}/reports/aged-receivables?asOf=${dubaiToday()}`);
    expect(today.body.totals.total).toBe(1100);
    // The bill is an imported document; stock is on hand at its value.
    const bills = await h.sql<{ origin: string; status: string }>(
      `SELECT origin, status FROM vendor_bills WHERE company_id = $1`,
      [t.company.id]
    );
    expect(bills).toEqual([{ origin: "import", status: "approved" }]);
    const stock = await h.sql<{ current_stock: number; stock_value: string }>(
      `SELECT current_stock, stock_value::text FROM products WHERE company_id = $1`,
      [t.company.id]
    );
    expect(stock).toEqual([{ current_stock: 40, stock_value: "1000.00" }]);
    // Every posted row carries what it created; the evidence-only payment posted nothing.
    const rows = await h.sql<{ file_type: string; status: string }>(
      `SELECT file_type, status FROM migration_batch_rows WHERE batch_id = $1`,
      [b.id]
    );
    expect(rows.filter((r) => r.status !== "posted" && r.status !== "excluded")).toEqual([]);
    expect(
      (await h.sql(`SELECT 1 FROM invoice_payments WHERE company_id = $1`, [t.company.id])).length
    ).toBe(1);

    // Sign-off: actual hours, wait time and owner are recorded, then read back by the dashboard.
    const done = await t.as.post(`${mig(t)}/${b.id}/complete`, { actualHours: 14, waitHours: 3.5 });
    expect(done.status, done.text).toBe(200);
    expect(done.body.capacity).toMatchObject({
      estimatedHours: 12.5,
      actualHours: 14,
      waitHours: 3.5,
      implementationOwnerUserId: t.user.id,
    });
    expect(done.body.capacity.completedAt).toBeTruthy();
    expect(done.body.checklist.every((i: { done: boolean }) => i.done)).toBe(true);
    const { migrationCapacityActuals } = await import("../../server/services/migration-factory");
    const cap = await migrationCapacityActuals({
      from: new Date(Date.now() - 86_400_000),
      to: new Date(Date.now() + 86_400_000),
      companyId: t.company.id,
    });
    expect(cap).toMatchObject({
      createdBatches: 1,
      completedBatches: 1,
      totalEstimatedHours: 12.5,
      totalActualHours: 14,
      totalWaitHours: 3.5,
    });
    expect(cap.byOwner).toEqual([
      { ownerUserId: t.user.id, batches: 1, estimatedHours: 12.5, actualHours: 14, waitHours: 3.5 },
    ]);
  }, 120_000);

  it("re-import creates no duplicates: rows already posted are skipped, new rows still import", async () => {
    const t = await h.createTenant({ name: "B3Reimport" });
    const s = sample(await bankGl(t));
    const first = await readyDraft(t, s);
    expect((await t.as.post(`${mig(t)}/${first.id}/draft`)).status).toBe(200);
    expect((await t.as.post(`${mig(t)}/${first.id}/approve`)).status).toBe(200);
    expect((await t.as.post(`${mig(t)}/${first.id}/post`)).status).toBe(200);
    const counts = async () =>
      Object.fromEntries(
        await Promise.all(
          ["invoices", "vendor_bills", "journal_entries", "products", "invoice_payments"].map(
            async (table) => [
              table,
              (await h.sql(`SELECT 1 FROM ${table} WHERE company_id = $1`, [t.company.id])).length,
            ]
          )
        )
      );
    const posted = await counts();

    // The same files in a second batch: every row is a duplicate, nothing is left to import.
    const again = await newBatch(t);
    const view = await uploadAll(t, again.id, s);
    expect(view.unresolvedRows).toBe(0);
    for (const type of ["trial_balance", "open_invoices", "open_bills", "opening_stock"]) {
      const c = view.rowCounts[type];
      expect(c.duplicate, type).toBeGreaterThan(0);
      expect(c.valid ?? 0, type).toBe(0);
      expect(c.unresolved ?? 0, type).toBe(0);
    }
    const draft = await t.as.post(`${mig(t)}/${again.id}/draft`);
    expect(draft.status).toBe(422);
    expect(draft.body.code).toBe("MIGRATION_REQUIRED_FILE_MISSING");

    // A file with one known and one new invoice imports only the new one.
    const partial = await newBatch(t);
    const inv3 = [
      "invoice_number,customer_name,invoice_date,total,amount_outstanding",
      `INV-1001,${s.names.customer},${INVOICE_DATE},1000.00,1000.00`,
      `INV-1003,${s.names.customer},${INVOICE_DATE},250.00,250.00`,
    ].join("\n");
    const pv = await upload(t, partial.id, "open_invoices", inv3);
    expect(pv.rowCounts.open_invoices).toEqual({ duplicate: 1, valid: 1 });
    expect(pv.computedTotals.arFils).toBe(25000);
    expect(await counts()).toEqual(posted);
    // The keys are the same on every upload (deterministic).
    const keys = async (id: string) =>
      (
        await h.sql<{ natural_key: string; import_key: string }>(
          `SELECT natural_key, import_key FROM migration_batch_rows
            WHERE batch_id = $1 AND file_type = 'open_invoices' ORDER BY natural_key`,
          [id]
        )
      ).map((r) => [r.natural_key, r.import_key]);
    const k1 = await keys(first.id);
    const k2 = await keys(again.id);
    expect(k2).toEqual(k1);
  }, 120_000);
});

describe("B3 migration factory: controls and approval", () => {
  it("a bad AR total blocks approval and names the discrepancy; fixing the control unblocks it", async () => {
    const t = await h.createTenant({ name: "B3BadAr" });
    const s = sample(await bankGl(t));
    const b = await readyDraft(t, s, { ...s.controls, ar: "1400.00" });
    expect(b.validated.discrepancies).toEqual([
      { control: "ar_total", expectedFils: 140000, actualFils: 150000, differenceFils: 10000 },
    ]);
    expect(b.validated.checklist.find((i: { key: string }) => i.key === "validate").done).toBe(
      false
    );
    expect((await t.as.post(`${mig(t)}/${b.id}/draft`)).status).toBe(200);
    const blocked = await t.as.post(`${mig(t)}/${b.id}/approve`);
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe("MIGRATION_CONTROL_TOTAL_MISMATCH");
    expect(blocked.body.details.discrepancies).toEqual([
      { control: "ar_total", expectedFils: 140000, actualFils: 150000, differenceFils: 10000 },
    ]);
    // Nothing was posted and sign-off is impossible.
    expect(
      (await h.sql(`SELECT 1 FROM invoices WHERE company_id = $1`, [t.company.id])).length
    ).toBe(0);
    expect((await t.as.post(`${mig(t)}/${b.id}/post`)).status).toBe(409);
    expect(
      (await t.as.post(`${mig(t)}/${b.id}/complete`, { actualHours: 1, waitHours: 0 })).status
    ).toBe(409);
    // The customer signs the right figure and approval goes through.
    await t.as.put(`${mig(t)}/${b.id}/controls`, s.controls);
    expect((await t.as.post(`${mig(t)}/${b.id}/approve`)).status).toBe(200);
  }, 120_000);

  it("an unbalanced trial balance is blocked even when its totals were signed", async () => {
    const t = await h.createTenant({ name: "B3Unbalanced" });
    const s = sample(await bankGl(t));
    const skewed = { ...s, tb: s.tb.replace('"20,000.00"', '"20,100.00"') };
    const b = await readyDraft(t, skewed, {
      ...s.controls,
      tbDebit: "22600.00",
      tbCredit: "22500.00",
    });
    expect(b.validated.discrepancies[0]).toEqual({
      control: "tb_balanced",
      expectedFils: 2260000,
      actualFils: 2250000,
      differenceFils: -10000,
    });
    expect((await t.as.post(`${mig(t)}/${b.id}/draft`)).status).toBe(200);
    const r = await t.as.post(`${mig(t)}/${b.id}/approve`);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("MIGRATION_CONTROL_TOTAL_MISMATCH");
    expect(r.body.details.discrepancies.map((d: { control: string }) => d.control)).toContain(
      "tb_balanced"
    );
  }, 120_000);

  it("only the company owner approves; staff who can post may build and post", async () => {
    const t = await h.createTenant({ name: "B3Owner" });
    const s = sample(await bankGl(t));
    const accountant = await memberOf(t, "accountant");
    const admin = await memberOf(t, "admin");
    const viewer = await memberOf(t, "viewer");
    const b = await readyDraft(t, s);
    expect((await accountant.as.post(`${mig(t)}/${b.id}/draft`)).status).toBe(200);
    for (const who of [accountant, admin]) {
      const r = await who.as.post(`${mig(t)}/${b.id}/approve`);
      expect(r.status, r.text).toBe(403);
      expect(r.body.code).toBe("PERMISSION_DENIED");
    }
    expect((await viewer.as.get(`${mig(t)}/${b.id}`)).status).toBe(200);
    expect(
      (
        await viewer.as.post(`${mig(t)}/preview`, {
          fileType: "trial_balance",
          csv: s.tb,
          cutOverDate: CUT_OVER,
        })
      ).status
    ).toBe(403);
    // A platform operator without the owner membership cannot approve for the customer either.
    const ops = await h.createTenant({ name: "B3Ops", isAdmin: true });
    const viaAdmin = await ops.as.post(`${mig(t)}/${b.id}/approve`);
    // T-139: the company scope guard runs first, so a platform admin with no membership gets the
    // same 404 as a missing company (tenancy rule) and never reaches the owner-approval check.
    expect(viaAdmin.status, viaAdmin.text).toBe(404);
    expect((await t.as.post(`${mig(t)}/${b.id}/approve`)).status).toBe(200);
    expect((await accountant.as.post(`${mig(t)}/${b.id}/post`)).status).toBe(200);
  }, 120_000);

  it("firm staff cannot approve even with an owner row; a genuine client owner can", async () => {
    const t = await h.createTenant({ name: "B3FirmOwner" });
    const s = sample(await bankGl(t));
    const b = await readyDraft(t, s);
    expect((await t.as.post(`${mig(t)}/${b.id}/draft`)).status).toBe(200);
    const [firm] = await h.sql(
      `INSERT INTO firms (name, slug, status) VALUES ('B3 Firm', $1, 'active') RETURNING id`,
      [`b3-firm-${Date.now()}`]
    );
    const asOwner = async (name: string, extra?: (u: Tenant) => Promise<void>) => {
      const u = await h.createTenant({ name });
      await h.sql(
        `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [t.company.id, u.user.id]
      );
      await extra?.(u);
      return u;
    };
    // The firm serves this company (an active client link).
    await h.sql(
      `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')`,
      [firm.id, t.company.id]
    );
    // Firm staff who created the company (member of the serving firm holding an owner row).
    const creator = await asOwner("B3Creator", async (u) => {
      await h.sql(
        `INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_admin')`,
        [firm.id, u.user.id]
      );
    });
    // Assigned staff whose owner row survived the assignment.
    const assigned = await asOwner("B3Assigned", async (u) => {
      await h.sql(`INSERT INTO firm_staff_assignments (user_id, company_id) VALUES ($1, $2)`, [
        u.user.id,
        t.company.id,
      ]);
    });
    // Firm-scoped NR staff user.
    const nr = await asOwner("B3Nr", async (u) => {
      await h.sql(`UPDATE users SET firm_role = 'firm_admin' WHERE id = $1`, [u.user.id]);
    });
    for (const who of [creator, assigned, nr]) {
      const r = await who.as.post(`${mig(t)}/${b.id}/approve`);
      expect(r.status, r.text).toBe(403);
      expect(r.body.code).toBe("MIGRATION_APPROVER_IS_FIRM_STAFF");
    }
    const row = (await h.sql(`SELECT status FROM migration_batches WHERE id = $1`, [b.id]))[0];
    expect(row.status).toBe("draft");
    // A client owner who belongs to a firm that does NOT serve this company is still a client.
    const [other] = await h.sql(
      `INSERT INTO firms (name, slug, status) VALUES ('B3 Other Firm', $1, 'active') RETURNING id`,
      [`b3-other-${Date.now()}`]
    );
    const unrelated = await asOwner("B3Unrelated", async (u) => {
      await h.sql(
        `INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_admin')`,
        [other.id, u.user.id]
      );
    });
    expect((await unrelated.as.post(`${mig(t)}/${b.id}/approve`)).status).toBe(200);
  }, 120_000);

  it("a draft is reversible and the approval can be withdrawn before posting", async () => {
    const t = await h.createTenant({ name: "B3Draft" });
    const s = sample(await bankGl(t));
    const b = await readyDraft(t, s);
    await t.as.post(`${mig(t)}/${b.id}/draft`);
    const discarded = await t.as.delete(`${mig(t)}/${b.id}/draft`);
    expect(discarded.body).toMatchObject({ status: "mapping", draftPlan: null });
    await t.as.post(`${mig(t)}/${b.id}/draft`);
    await t.as.post(`${mig(t)}/${b.id}/approve`);
    // Approved batches are locked against edits until the approval is withdrawn.
    const locked = await t.as.put(`${mig(t)}/${b.id}/files/opening_stock`, { csv: s.stock });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe("MIGRATION_BATCH_LOCKED");
    const withdrawn = await t.as.delete(`${mig(t)}/${b.id}/draft`);
    expect(withdrawn.body).toMatchObject({ status: "mapping", approvedBy: null });
    expect(
      (await h.sql(`SELECT 1 FROM invoices WHERE company_id = $1`, [t.company.id])).length
    ).toBe(0);
  }, 120_000);
});

describe("B3 migration factory: tenancy, scope and mapping templates", () => {
  it("another company's batch is a 404, and its rows, evidence and templates are invisible", async () => {
    const a = await h.createTenant({ name: "B3TenA" });
    const b = await h.createSecondTenant({ name: "B3TenB" });
    const s = sample(await bankGl(a));
    const batch = await newBatch(a);
    await upload(a, batch.id, "trial_balance", s.tb);
    await a.as.put(`${base(a)}/migration-templates`, {
      sourceName: "legacy",
      fileType: "trial_balance",
      mapping: { account_code: "Konto" },
    });
    const own = `${mig(b)}/${batch.id}`;
    for (const [method, url, body] of [
      ["GET", own, undefined],
      ["GET", `${own}/rows`, undefined],
      ["GET", `${own}/files/trial_balance/evidence`, undefined],
      ["PUT", `${own}/files/trial_balance`, { csv: s.tb }],
      ["PUT", `${own}/controls`, s.controls],
      ["POST", `${own}/validate`, {}],
      ["POST", `${own}/draft`, {}],
      ["POST", `${own}/approve`, {}],
      ["POST", `${own}/post`, {}],
      ["POST", `${own}/reverse`, { reason: "x" }],
      ["POST", `${own}/complete`, { actualHours: 1, waitHours: 1 }],
    ] as const) {
      const r = await b.as.request(method, url, body);
      expect(r.status, `${method} ${url}`).toBe(404);
      expect(r.body.code).toBe("MIGRATION_BATCH_NOT_FOUND");
    }
    // Naming A's company: B is a stranger (no membership, no firm link), so the central policy
    // answers 404 "Company not found" (T-156), not a 403 that would reveal the company exists.
    expect((await b.as.get(`${mig(a)}/${batch.id}`)).status).toBe(404);
    expect((await b.as.get(`${base(b)}/migrations`)).body).toEqual([]);
    expect((await b.as.get(`${base(b)}/migration-templates`)).body).toEqual([]);
    const mine = await a.as.get(`${base(a)}/migration-templates`);
    const del = await b.as.delete(`${base(b)}/migration-templates/${mine.body[0].id}`);
    expect(del.status).toBe(404);
    expect((await a.as.get(`${base(a)}/migration-templates`)).body).toHaveLength(1);
  }, 120_000);

  it("refuses the historical scope and files the scope does not accept", async () => {
    const t = await h.createTenant({ name: "B3Scope" });
    const hist = await t.as.post(mig(t), {
      scope: "historical",
      cutOverDate: CUT_OVER,
      estimatedHours: 5,
    });
    expect(hist.status).toBe(422);
    expect(hist.body.code).toBe("MIGRATION_SCOPE_NOT_AVAILABLE");
    const b = await newBatch(t, { scope: "opening_balances" });
    const s = sample(await bankGl(t));
    const r = await t.as.put(`${mig(t)}/${b.id}/files/open_invoices`, { csv: s.invoices });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("MIGRATION_FILE_NOT_IN_SCOPE");
    const schema = await t.as.get(`${mig(t)}/schema`);
    expect(schema.body.files.map((f: { type: string }) => f.type)).toEqual([
      "trial_balance",
      "open_invoices",
      "open_bills",
      "invoice_payments",
      "opening_stock",
    ]);
    const tpl = await t.as.get(`${mig(t)}/templates/open_bills`);
    expect(tpl.text).toBe(
      "bill_number,vendor_name,bill_date,due_date,total,amount_outstanding\nBILL-7001,Desert Supplies FZE,2026-09-20,2026-10-20,800.00,800.00\n"
    );
  });

  it("maps a customer's own columns through a saved template and reuses it", async () => {
    const t = await h.createTenant({ name: "B3Map" });
    const bank = await bankGl(t);
    const legacy = ["Konto;Soll", `${bank};100.00`].join("\n");
    // Semicolons are not CSV: the file is unreadable as columns, so the mapping cannot find them.
    const bad = await upload(
      t,
      (await newBatch(t, { scope: "opening_balances", sourceName: "legacyx" })).id,
      "trial_balance",
      legacy
    );
    expect(bad.files[0].issues.map((i: { code: string }) => i.code)).toContain("COLUMN_MISSING");

    const csv = ["Konto,Soll,Haben", `${bank},100.00,`, "3010,,100.00"].join("\n");
    const b1 = await newBatch(t, { scope: "opening_balances", sourceName: "legacyx" });
    const withMap = await upload(t, b1.id, "trial_balance", csv, {
      mapping: { account_code: "Konto", debit: "Soll", credit: "Haben" },
      saveTemplate: true,
    });
    expect(withMap.files[0].issues).toEqual([]);
    expect(withMap.rowCounts.trial_balance).toEqual({ valid: 2 });
    const templates = await t.as.get(`${base(t)}/migration-templates?sourceName=legacyx`);
    expect(templates.body).toHaveLength(1);
    expect(templates.body[0].mapping).toEqual({
      account_code: "Konto",
      debit: "Soll",
      credit: "Haben",
    });
    // A later file from the same source maps without being told.
    const b2 = await newBatch(t, { scope: "opening_balances", sourceName: "legacyx" });
    const reused = await upload(t, b2.id, "trial_balance", csv);
    expect(reused.files[0].mapping).toEqual({
      account_code: "Konto",
      debit: "Soll",
      credit: "Haben",
    });
    expect(reused.files[0].issues).toEqual([]);
    const gone = await t.as.delete(`${base(t)}/migration-templates/${templates.body[0].id}`);
    expect(gone.status).toBe(204);
  }, 120_000);

  it("resolves an unknown account by mapping it, and an exclusion can be undone", async () => {
    const t = await h.createTenant({ name: "B3Resolve" });
    const bank = await bankGl(t);
    const b = await newBatch(t, { scope: "opening_balances" });
    const csv = ["account_code,debit,credit", `${bank},100.00,`, "7777,,100.00"].join("\n");
    const v = await upload(t, b.id, "trial_balance", csv);
    expect(v.rowCounts.trial_balance).toEqual({ unresolved: 1, valid: 1 });
    const [row] = (await t.as.get(`${mig(t)}/${b.id}/rows?status=unresolved`)).body;
    expect(row.errors[0].code).toBe("UNKNOWN_ACCOUNT");
    expect(row.allowedResolutions).toEqual(["map_account", "exclude"]);
    const wrong = await t.as.post(`${mig(t)}/${b.id}/rows/${row.id}/resolve`, {
      action: "create_party",
    });
    expect(wrong.status).toBe(422);
    expect(wrong.body.code).toBe("MIGRATION_RESOLUTION_INVALID");
    const bad = await t.as.post(`${mig(t)}/${b.id}/rows/${row.id}/resolve`, {
      action: "map_account",
      accountCode: "0000",
    });
    expect(bad.status).toBe(422);
    const ok = await t.as.post(`${mig(t)}/${b.id}/rows/${row.id}/resolve`, {
      action: "map_account",
      accountCode: "3010",
    });
    expect(ok.body.computedTotals).toMatchObject({ tbDebitFils: 10000, tbCreditFils: 10000 });
    expect(ok.body.unresolvedRows).toBe(0);
    const excluded = await t.as.post(`${mig(t)}/${b.id}/rows/${row.id}/resolve`, {
      action: "exclude",
    });
    expect(excluded.status).toBe(409);
  }, 120_000);
});

describe("B3 migration factory: reversal", () => {
  it("reversing a posted batch restores the books and frees its import keys", async () => {
    const t = await h.createTenant({ name: "B3Reverse" });
    const s = sample(await bankGl(t));
    const b = await readyDraft(t, s);
    await t.as.post(`${mig(t)}/${b.id}/draft`);
    await t.as.post(`${mig(t)}/${b.id}/approve`);
    expect((await t.as.post(`${mig(t)}/${b.id}/post`)).status).toBe(200);
    const noReason = await t.as.post(`${mig(t)}/${b.id}/reverse`, {});
    expect(noReason.status).toBe(400);
    const r = await t.as.post(`${mig(t)}/${b.id}/reverse`, { reason: "Wrong trial balance" });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({
      status: "reversed",
      reverseReason: "Wrong trial balance",
      tieOut: null,
    });
    const bankCode = s.tb.split("\n")[1].split(",")[0];
    for (const code of [bankCode, "1040", "1070", "2010", "3010", "3040"]) {
      expect(await gl(t, code), code).toBe(0);
    }
    const docs = await h.sql<{ status: string }>(
      `SELECT status FROM invoices WHERE company_id = $1 UNION ALL
       SELECT status FROM vendor_bills WHERE company_id = $1`,
      [t.company.id]
    );
    expect(docs.map((d) => d.status)).toEqual(["void", "void", "void"]);
    expect(
      await h.sql(`SELECT current_stock, stock_value::text FROM products WHERE company_id = $1`, [
        t.company.id,
      ])
    ).toEqual([{ current_stock: 0, stock_value: "0.00" }]);
    expect(
      (await h.sql(`SELECT 1 FROM invoice_payments WHERE company_id = $1`, [t.company.id])).length
    ).toBe(0);
    expect(
      (
        await h.sql(
          `SELECT 1 FROM migration_batch_rows WHERE batch_id = $1 AND status = 'posted'`,
          [b.id]
        )
      ).length
    ).toBe(0);
    // The import keys are free again: the same trial balance and stock post in a new batch.
    const again = await newBatch(t, { scope: "opening_balances" });
    const bank = s.tb.split("\n")[1].split(",")[0];
    const tb = ["account_code,debit,credit", `${bank},100.00,`, "3010,,100.00"].join("\n");
    const v = await upload(t, again.id, "trial_balance", tb);
    expect(v.rowCounts.trial_balance).toEqual({ valid: 2 });
    await t.as.put(`${mig(t)}/${again.id}/controls`, {
      tbDebit: "100.00",
      tbCredit: "100.00",
      signedBy: "Owner",
      signedOn: CUT_OVER,
    });
    await t.as.post(`${mig(t)}/${again.id}/draft`);
    await t.as.post(`${mig(t)}/${again.id}/approve`);
    const post2 = await t.as.post(`${mig(t)}/${again.id}/post`);
    expect(post2.status, post2.text).toBe(200);
    expect(post2.body.tieOut.ok, JSON.stringify(post2.body.tieOut)).toBe(true);
    expect(await gl(t, bank)).toBe(100);
  }, 180_000);
});

describe("B3 migration factory: privacy", () => {
  it("never logs uploaded files or row values", async () => {
    const t = await h.createTenant({ name: "B3Privacy" });
    const tag = "-ZQX";
    const s = sample(await bankGl(t), tag);
    const b = await readyDraft(t, s);
    await t.as.post(`${mig(t)}/${b.id}/draft`);
    await t.as.post(`${mig(t)}/${b.id}/approve`);
    expect((await t.as.post(`${mig(t)}/${b.id}/post`)).status).toBe(200);
    expect(
      (await t.as.post(`${mig(t)}/${b.id}/complete`, { actualHours: 2, waitHours: 0 })).status
    ).toBe(200);
    expect((await t.as.post(`${mig(t)}/${b.id}/reverse`, { reason: "Check" })).status).toBe(409);
    // A failed posting path (a refused approval) logs nothing sensitive either.
    const bad = await newBatch(t);
    await upload(t, bad.id, "trial_balance", s.tb);
    await t.as.post(`${mig(t)}/${bad.id}/approve`);

    const dump = captured.map((c) => c.text).join("\n");
    expect(captured.some((c) => c.text.includes("Batch posted"))).toBe(true);
    for (const needle of [
      s.names.customer,
      s.names.newCustomer,
      s.names.vendor,
      s.names.inv1,
      s.names.sku,
      s.names.ref,
      "BILL-7001",
      "INV-1002",
      "Widget 100",
      "Sara Ali",
      "Signed trial balance",
      "20,000.00",
    ]) {
      expect(dump, needle).not.toContain(needle);
    }
  }, 180_000);
});
