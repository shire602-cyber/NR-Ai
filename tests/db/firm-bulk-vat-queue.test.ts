/**
 * T-058: the firm bulk VAT queue reads computeVat201 (credit notes, zero-rated supplies, posted
 * receipts) instead of summing invoice/receipt headers, and shows a refund as a negative amount.
 */
import { describe, expect, it, vi } from "vitest";
import { summariseVatQueue } from "../../shared/vat-queue-totals";
import { useHarness, type Tenant } from "./harness";

// Companies listed here make the VAT engine throw, to exercise the "could not be computed" path.
const failIds = vi.hoisted(() => new Set<string>());
vi.mock("../../server/tax/vat-engine", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/tax/vat-engine")>();
  return {
    ...real,
    computeVat201: (...args: Parameters<typeof real.computeVat201>) => {
      if (failIds.has(args[0].companyId)) return Promise.reject(new Error("engine failure"));
      return real.computeVat201(...args);
    },
  };
});

const h = useHarness();
const FROM = "2026-04-01";
const TO = "2026-06-30";

async function firmClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  const id = r.body.id as string;
  await h.sql(`UPDATE companies SET emirate = 'dubai', base_currency = 'AED' WHERE id = $1`, [id]);
  return id;
}

async function accountId(companyId: string, code: string) {
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code]
  );
  expect(row, `account ${code}`).toBeDefined();
  return row.id;
}

async function issueInvoice(owner: Tenant, companyId: string, line: Record<string, unknown>) {
  const draft = await owner.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "Customer",
    placeOfSupplyEmirate: "dubai",
    date: "2026-05-10",
    supplyDate: "2026-05-10",
    currency: "AED",
    lines: [{ description: "Item", quantity: 1, ...line }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await owner.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id as string;
}

async function postReceipt(owner: Tenant, companyId: string, amount: number, vatAmount: number) {
  const r = await owner.as.post(`/api/companies/${companyId}/receipts`, {
    merchant: "Supplier LLC",
    date: "2026-05-15",
    amount,
    vatAmount,
    currency: "AED",
    category: "Office Supplies",
  });
  expect(r.status, r.text).toBeLessThan(300);
  const p = await owner.as.post(`/api/receipts/${r.body.id}/post`, {
    accountId: await accountId(companyId, "5000"),
    paymentAccountId: await accountId(companyId, "1020"),
  });
  expect(p.status, p.text).toBe(200);
}

async function queueRow(owner: Tenant, companyId: string) {
  const q = await owner.as.post("/api/firm/bulk/vat-queue", {
    companyIds: [companyId],
    period: "Q2 2026",
  });
  expect(q.status, q.text).toBe(200);
  return q.body[0] as {
    vatPayable: number;
    totalSales: number;
    totalPurchases: number;
    complete: boolean;
    issues: string[];
    period: string;
    periodFrom: string;
    periodTo: string;
    periodSource: string;
    vatGroupMember: boolean;
    status: string;
  };
}

describe("T-058 firm bulk VAT queue uses computeVat201", () => {
  it("nets credit notes and zero-rated supplies and matches box 14 of the engine", async () => {
    const owner = await h.createTenant({ name: "VatQ Firm", firmRole: "firm_owner" });
    const companyId = await firmClient(owner, "VatQ Client");
    const invoiceId = await issueInvoice(owner, companyId, { unitPrice: 1000, vatRate: 5 });
    await issueInvoice(owner, companyId, {
      unitPrice: 500,
      vatRate: 0,
      vatSupplyType: "zero_rated",
    });
    const credit = await owner.as.post(
      `/api/companies/${companyId}/invoices/${invoiceId}/credit-note`,
      {
        date: "2026-05-20",
        lines: [{ description: "Item", quantity: 1, unitPrice: 200, vatRate: 5 }],
      }
    );
    expect(credit.status, credit.text).toBe(201);
    await postReceipt(owner, companyId, 400, 20);
    // T-068: a reverse-charge purchase (100 net, 5 VAT) adds equal output and input VAT. It is not
    // a supply made, so it stays out of totalSales and leaves box 14 alone; it IS a purchase, so
    // totalPurchases is box 11 (400 local + 100 reverse-charge).
    const rc = await owner.as.post(`/api/companies/${companyId}/bills`, {
      vendor_name: "Foreign SaaS Inc",
      vendor_trn: null,
      bill_number: "RC-1",
      bill_date: "2026-05-18",
      due_date: "2026-06-18",
      reverse_charge: true,
      line_items: [
        {
          description: "SaaS",
          quantity: 1,
          unit_price: 100,
          vat_rate: 5,
          account_id: await accountId(companyId, "5060"),
        },
      ],
    });
    expect(rc.status, rc.text).toBe(200);
    const rcApproved = await owner.as.post(`/api/bills/${rc.body.id}/approve`, {});
    expect(rcApproved.status, rcApproved.text).toBe(200);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const engine = await computeVat201({
      companyId,
      from: FROM,
      to: TO,
      allowIncomplete: true,
      includeGroup: false,
    });
    // 50 output VAT - 10 credit-note VAT - 20 input VAT; the old header sum ignored the credit.
    // The 5 reverse-charge VAT is both output and input, so it nets to nothing.
    expect(engine.boxes.box10ReverseChargeVat).toBe(5);
    expect(engine.boxes.box14PayableTax).toBe(20);

    const row = await queueRow(owner, companyId);
    expect(row.period).toBe("Q2 2026");
    expect([row.periodFrom, row.periodTo, row.periodSource]).toEqual([FROM, TO, "requested"]);
    expect(row.vatGroupMember).toBe(false);
    expect(row.vatPayable).toBe(engine.boxes.box14PayableTax);
    // Literal fixture values (AED): sales = 1,000 standard - 200 credit note + 500 zero-rated;
    // purchases = the 400 receipt net plus the 100 reverse-charge purchase (VAT is not a purchase amount).
    expect(row.totalSales).toBe(1300);
    expect(row.totalPurchases).toBe(500);
    expect(row.complete).toBe(true);
  });

  it("returns a negative vatPayable for a refund position instead of flooring at zero", async () => {
    const owner = await h.createTenant({ name: "VatQ Refund Firm", firmRole: "firm_owner" });
    const companyId = await firmClient(owner, "VatQ Refund Client");
    await postReceipt(owner, companyId, 400, 20);

    const row = await queueRow(owner, companyId);
    expect(row.vatPayable).toBe(-20);
  });

  it("flags an invoice with no place-of-supply emirate as incomplete with its issue code", async () => {
    const owner = await h.createTenant({ name: "VatQ Incomplete Firm", firmRole: "firm_owner" });
    const companyId = await firmClient(owner, "VatQ Incomplete Client");
    const invoiceId = await issueInvoice(owner, companyId, { unitPrice: 1000, vatRate: 5 });
    await h.sql(`UPDATE invoices SET place_of_supply_emirate = NULL WHERE id = $1`, [invoiceId]);

    const row = await queueRow(owner, companyId);
    expect(row.complete).toBe(false);
    expect(row.issues).toContain("EMIRATE_MISSING");
  });

  it("uses each company's own VAT period when none is given and flags VAT group members", async () => {
    const owner = await h.createTenant({ name: "VatQ Period Firm", firmRole: "firm_owner" });
    const quarterly = await firmClient(owner, "VatQ Quarterly Client");
    const monthly = await firmClient(owner, "VatQ Monthly Client");
    await h.sql(
      `UPDATE companies SET vat_filing_frequency = 'Monthly', vat_period_start_month = 1 WHERE id = $1`,
      [monthly]
    );
    await h.sql(
      `UPDATE companies SET vat_filing_frequency = 'Quarterly', vat_period_start_month = 2 WHERE id = $1`,
      [quarterly]
    );
    const [group] = await h.sql<{ id: string }>(
      `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
       VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
      [monthly, owner.user.id]
    );
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      group.id,
      monthly,
    ]);

    const q = await owner.as.post("/api/firm/bulk/vat-queue", { companyIds: [quarterly, monthly] });
    expect(q.status, q.text).toBe(200);
    const byId = new Map<string, Record<string, unknown>>(
      (q.body as Array<Record<string, unknown>>).map((r) => [r.companyId as string, r])
    );
    // Fixed-date period maths is covered in the unit test; here only that each company is read for
    // its own (staggered) period, with no dependence on the clock.
    for (const id of [quarterly, monthly]) expect(byId.get(id)!.periodSource).toBe("company");
    expect(byId.get(quarterly)!.periodFrom).not.toBe(byId.get(monthly)!.periodFrom);
    expect(byId.get(monthly)!.vatGroupMember).toBe(true);
    expect(byId.get(quarterly)!.vatGroupMember).toBe(false);
  });

  it("shows the status of the row's own period, not the latest return of any period", async () => {
    const owner = await h.createTenant({ name: "VatQ Status Firm", firmRole: "firm_owner" });
    const companyId = await firmClient(owner, "VatQ Status Client");
    // An earlier quarter is filed; Q2 2026 (the row's period) has no return.
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-01-01', '2026-03-31', '2026-04-28', 'filed', $2)`,
      [companyId, owner.user.id]
    );
    expect((await queueRow(owner, companyId)).status).toBe("none");

    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-04-01', '2026-06-30', '2026-07-28', 'submitted', $2)`,
      [companyId, owner.user.id]
    );
    expect((await queueRow(owner, companyId)).status).toBe("submitted");
  });

  it("keeps VAT group members out of the payable totals and counts them separately", async () => {
    const owner = await h.createTenant({ name: "VatQ Group Firm", firmRole: "firm_owner" });
    const memberA = await firmClient(owner, "VatQ Group A");
    const memberB = await firmClient(owner, "VatQ Group B");
    const outsider = await firmClient(owner, "VatQ Outsider");
    const [group] = await h.sql<{ id: string }>(
      `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
       VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
      [memberA, owner.user.id]
    );
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2), ($1, $3)", [
      group.id,
      memberA,
      memberB,
    ]);
    // Member A invoices member B (an intra-group supply: the customer TRN is B's own TRN, which
    // the standalone figure still counts); the outsider has its own sale.
    await h.sql(`UPDATE companies SET trn_vat_number = '100000000000011' WHERE id = $1`, [memberB]);
    const intraInvoice = await issueInvoice(owner, memberA, { unitPrice: 1000, vatRate: 5 });
    await h.sql(`UPDATE invoices SET customer_trn = '100000000000011' WHERE id = $1`, [
      intraInvoice,
    ]);
    await issueInvoice(owner, outsider, { unitPrice: 1000, vatRate: 5 });
    // The group return for Q2 2026 is submitted on the representative (member A); B has none.
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-04-01', '2026-06-30', '2026-07-28', 'submitted', $2)`,
      [memberA, owner.user.id]
    );

    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [memberA, memberB, outsider],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const rows = q.body as Array<{
      companyId: string;
      vatGroupMember: boolean;
      vatPayable: number | null;
      status: string;
      filedByGroup: { companyId: string; companyName: string; status: string } | null;
    }>;
    const byId = new Map(rows.map((r) => [r.companyId, r]));
    expect(byId.get(memberA)!.vatGroupMember).toBe(true);
    expect(byId.get(memberB)!.vatGroupMember).toBe(true);
    expect(byId.get(outsider)!.vatGroupMember).toBe(false);
    // Standalone figure is still shown on the member's row.
    expect(byId.get(memberA)!.vatPayable).toBe(50);

    // Member B shows "filed by group" with the representative's name and its status for the SAME
    // period (submitted), not its own "none". The representative and the outsider are not.
    expect(byId.get(memberB)!.status).toBe("none");
    expect(byId.get(memberB)!.filedByGroup).toEqual({
      companyId: memberA,
      companyName: "VatQ Group A",
      status: "submitted",
    });
    expect(byId.get(memberA)!.filedByGroup).toBeNull();
    expect(byId.get(outsider)!.filedByGroup).toBeNull();

    // Only the member's own period counts: a different period has no representative return.
    const other = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [memberB],
      period: "Q1 2026",
    });
    expect(other.status, other.text).toBe(200);
    expect(other.body[0].filedByGroup.status).toBe("none");

    // Group members (representative and member) stay out of the money totals; the intra-group
    // supply is not counted twice.
    const totals = summariseVatQueue(rows);
    expect(totals.groupExcluded).toBe(2);
    expect(totals.leftOut).toBe(0);
    expect(totals.totalVatPayable).toBe(50); // the outsider only
    expect(totals.totalVatRefund).toBe(0);
  });

  it("does not expose a representative outside the firm's clients", async () => {
    const owner = await h.createTenant({ name: "VatQ Scope Firm", firmRole: "firm_owner" });
    // A plain tenant company: not one of the firm's clients.
    const other = await h.createTenant({ name: "VatQ Other Tenant" });
    const member = await firmClient(owner, "VatQ Scope Member");
    const foreignRep = other.company.id;
    const [group] = await h.sql<{ id: string }>(
      `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
       VALUES ($1, 'VAT Group', '100000000000037', $2) RETURNING id`,
      [foreignRep, other.user.id]
    );
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2), ($1, $3)", [
      group.id,
      foreignRep,
      member,
    ]);
    const row = await queueRow(owner, member);
    expect(row.vatGroupMember).toBe(true);
    expect((row as { filedByGroup: unknown }).filedByGroup).toBeNull();
  });

  it("counts a member whose VAT could not be computed under leftOut, never as a total", async () => {
    const owner = await h.createTenant({ name: "VatQ Failed Firm", firmRole: "firm_owner" });
    const ok = await firmClient(owner, "VatQ Computable");
    const failing = await firmClient(owner, "VatQ Failing Member");
    failIds.add(failing);
    const [group] = await h.sql<{ id: string }>(
      `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
       VALUES ($1, 'VAT Group', '100000000000045', $2) RETURNING id`,
      [ok, owner.user.id]
    );
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2), ($1, $3)", [
      group.id,
      ok,
      failing,
    ]);
    await issueInvoice(owner, ok, { unitPrice: 1000, vatRate: 5 });
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [ok, failing],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const rows = q.body as Array<{
      companyId: string;
      vatPayable: number | null;
      issues: string[];
    }>;
    const failed = rows.find((r) => r.companyId === failing)!;
    expect(failed.vatPayable).toBeNull();
    expect(failed.issues).toEqual(["VAT_COMPUTE_FAILED"]);
    const totals = summariseVatQueue(rows as never);
    expect(totals.leftOut).toBe(1);
    expect(totals.totalVatPayable).toBe(0);
  });
});
