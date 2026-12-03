/**
 * T-331: a migration batch whose invoice the ASP already holds cannot be unwound. The preflight
 * reports it as a blocker and nothing is reversed (voidInvoice would refuse it last).
 */
import { expect, it } from "vitest";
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
const INVOICE_DATE = addDays(CUT_OVER, -60);

async function postedBatch(t: Tenant) {
  const b = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "ENBD",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(b.status, b.text).toBeLessThan(300);
  const [acct] = await h.sql<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [
    b.body.glAccountId,
  ]);
  const tb = [
    "account_code,account_name,debit,credit",
    `${acct.code},Bank,"20,000.00",`,
    "1040,Accounts Receivable,1500.00,",
    "3010,Capital,,21500.00",
  ].join("\n");
  const invoices = [
    "invoice_number,customer_name,invoice_date,due_date,total,amount_outstanding",
    `INV-1001,Gulf Retail LLC,${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},1000.00,1000.00`,
    `INV-1002,New Customer FZE,${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},700.00,500.00`,
  ].join("\n");
  await t.as.post(`${base(t)}/customer-contacts`, { name: "Gulf Retail LLC" });
  const created = await t.as.post(mig(t), {
    scope: "balances_ar_ap",
    sourceName: "generic",
    cutOverDate: CUT_OVER,
    estimatedHours: 4,
    implementationOwnerUserId: t.user.id,
  });
  expect(created.status, created.text).toBe(201);
  const id = created.body.id as string;
  for (const [type, csv] of [
    ["trial_balance", tb],
    ["open_invoices", invoices],
  ] as const) {
    const r = await t.as.put(`${mig(t)}/${id}/files/${type}`, { csv });
    expect(r.status, r.text).toBe(200);
  }
  const rows = await t.as.get(`${mig(t)}/${id}/rows?status=unresolved`);
  for (const row of rows.body as Array<{ id: string; allowedResolutions: string[] }>) {
    if (!row.allowedResolutions.includes("create_party")) continue;
    const r = await t.as.post(`${mig(t)}/${id}/rows/${row.id}/resolve`, { action: "create_party" });
    expect(r.status, r.text).toBe(200);
  }
  const controls = {
    tbDebit: "21500.00",
    tbCredit: "21500.00",
    ar: "1500.00",
    signedBy: "Sara Ali, owner",
    signedOn: CUT_OVER,
    evidenceRef: "Signed trial balance, 2 pages",
  };
  expect((await t.as.put(`${mig(t)}/${id}/controls`, controls)).status).toBe(200);
  for (const step of ["validate", "draft", "approve", "post"]) {
    const r = await t.as.post(`${mig(t)}/${id}/${step}`);
    expect(r.status, `${step}: ${r.text}`).toBe(200);
  }
  return id;
}

it("T-331: unwind is refused up front when a batch invoice is accepted by the ASP", async () => {
  const t = await h.createTenant({ name: "T331Unwind" });
  const id = await postedBatch(t);
  const [inv] = await h.sql<{ id: string }>(
    `SELECT id FROM invoices WHERE company_id = $1 AND number = 'INV-1001'`,
    [t.company.id]
  );
  await h.sql(`UPDATE invoices SET einvoice_status = 'accepted' WHERE id = $1::uuid`, [inv.id]);

  const refused = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong cut-over" });
  expect(refused.status, refused.text).toBe(409);
  expect(refused.body.code).toBe("MIGRATION_UNWIND_BLOCKED");
  expect(JSON.stringify(refused.body)).toContain("einvoice_handoff");

  expect((await t.as.get(`${mig(t)}/${id}`)).body.status).toBe("posted");
  const stati = await h.sql<{ status: string }>(
    `SELECT status FROM invoices WHERE company_id = $1`,
    [t.company.id]
  );
  expect(stati).toHaveLength(2);
  expect(stati.some((i) => i.status === "void")).toBe(false);
}, 600_000);
