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

// Counts the filing-scope closure reads the queue makes (T-085: one per row, not one per return).
const closureCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock("../../server/ledger/vat-lock", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/ledger/vat-lock")>();
  return {
    ...real,
    listVatClosures: (...args: Parameters<typeof real.listVatClosures>) => {
      closureCalls.n += 1;
      return real.listVatClosures(...args);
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

/** A return on the representative; with `memberIds` it carries the frozen group filing scope. */
async function groupReturn(
  owner: Tenant,
  repId: string,
  groupId: string | null,
  memberIds: string[] | null,
  from: string,
  to: string,
  status: string,
  amends: string | null = null
) {
  const snapshot =
    groupId && memberIds
      ? {
          filingVatGroup: {
            groupId,
            name: "VAT Group",
            groupTrn: "100000000000029",
            memberIds: memberIds.map((m) => m.toLowerCase()).sort(),
            provenance: "recorded",
            memberAuthority: "settings.company",
          },
        }
      : null;
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, vat_group_id,
                              created_by, reconciliation_snapshot, amends_return_id)
     VALUES ($1, $2::date, $3::date, ($3::date + 28), $4, $5, $6, $7::jsonb, $8) RETURNING id`,
    [
      repId,
      from,
      to,
      status,
      groupId,
      owner.user.id,
      snapshot ? JSON.stringify(snapshot) : null,
      amends,
    ]
  );
  return rows[0].id;
}

async function makeGroup(owner: Tenant, rep: string, members: string[]) {
  const [group] = await h.sql<{ id: string }>(
    `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
     VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
    [rep, owner.user.id]
  );
  for (const m of [rep, ...members]) {
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      group.id,
      m,
    ]);
  }
  return group.id;
}

/** The audit record a saved group carries: it gives the group member authority (a real group). */
async function authorizeGroup(owner: Tenant, rep: string, groupId: string, members: string[]) {
  const ids = [...new Set([rep, ...members].map((m) => m.toLowerCase()))].sort();
  await h.sql(
    `INSERT INTO audit_logs (company_id, user_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, 'vat.group.upsert', 'vat_group', $3, $4)`,
    [
      rep,
      owner.user.id,
      groupId,
      JSON.stringify({
        after: {
          name: "VAT Group",
          groupTrn: "100000000000029",
          members: ids,
          memberAuthority: "settings.company",
        },
      }),
    ]
  );
}

type GroupState = { companyId: string | null; companyName: string | null; status: string | null };
async function memberRow(owner: Tenant, companyId: string, period?: string) {
  const q = await owner.as.post("/api/firm/bulk/vat-queue", {
    companyIds: [companyId],
    ...(period ? { period } : {}),
  });
  expect(q.status, q.text).toBe(200);
  return q.body[0] as {
    status: string;
    periodFrom: string;
    periodTo: string;
    filedByGroup: GroupState | null;
  };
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

  it("keeps VAT group members out of the payable totals and counts the filed group return once", async () => {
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
    await groupReturn(owner, memberA, group.id, [memberA, memberB], FROM, TO, "submitted");
    // The representative's row is the group return as filed (frozen scope {A, B}); the intra-group
    // supply is not counted, and member B is never counted.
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
    expect(byId.get(memberA)!.groupRepresentative).toBe(true);
    expect(byId.get(memberA)!.vatPayable).toBe(0);
    expect(byId.get(memberB)!.groupRepresentative).toBe(false);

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
    // The group row itself is never "filed by group" and the "group return, counted once" label.
    expect((byId.get(memberA) as { partialGroupCoverage?: boolean }).partialGroupCoverage).toBe(
      false
    );

    // A period with no group return is not filed by group.
    const other = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [memberB],
      period: "Q1 2026",
    });
    expect(other.status, other.text).toBe(200);
    expect(other.body[0].filedByGroup).toBeNull();
    expect(other.body[0].status).toBe("none");

    // Member B stays out of the money totals; the group (0 after the intra-group supply) is counted
    // once, so only the outsider adds.
    const totals = summariseVatQueue(rows);
    expect(totals.groupExcluded).toBe(1);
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
    await groupReturn(other, foreignRep, group.id, [foreignRep, member], FROM, TO, "filed");
    const row = await queueRow(owner, member);
    expect(row.vatGroupMember).toBe(true);
    // Filed by group, but the representative is not the firm's client: nameless state.
    expect((row as { filedByGroup: unknown }).filedByGroup).toEqual({
      companyId: null,
      companyName: null,
      status: null,
    });
  });

  it("does not call a period filed by group when the member joined after the standalone filing", async () => {
    const owner = await h.createTenant({ name: "VatQ Late Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Late Rep");
    const member = await firmClient(owner, "VatQ Late Member");
    const groupId = await makeGroup(owner, rep, [member]);
    // The representative filed Q2 on its own (no group scope); the member joined later.
    await groupReturn(owner, rep, null, null, FROM, TO, "filed");
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup).toBeNull();
    // A group return whose frozen scope omits the member does not carry it either.
    await groupReturn(owner, rep, groupId, [rep], "2026-01-01", "2026-03-31", "filed");
    const q1 = await memberRow(owner, member, "Q1 2026");
    expect(q1.filedByGroup).toBeNull();
    expect(q1.status).toBe("none");
  });

  it("does not call a draft filed by group for a legacy group without member authority", async () => {
    const owner = await h.createTenant({ name: "VatQ Legacy Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Legacy Rep");
    const member = await firmClient(owner, "VatQ Legacy Member");
    const groupId = await makeGroup(owner, rep, [member]);
    await groupReturn(owner, rep, groupId, [rep, member], FROM, TO, "draft");
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup).toBeNull();
  });

  it("matches the representative's return for a member on another stagger, without a period", async () => {
    const owner = await h.createTenant({ name: "VatQ Stagger Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Stagger Rep");
    const member = await firmClient(owner, "VatQ Stagger Member");
    await h.sql(
      `UPDATE companies SET vat_filing_frequency = 'Monthly', vat_period_start_month = 1 WHERE id = $1`,
      [member]
    );
    await h.sql(
      `UPDATE companies SET vat_filing_frequency = 'Quarterly', vat_period_start_month = 2 WHERE id = $1`,
      [rep]
    );
    const groupId = await makeGroup(owner, rep, [member]);
    const own = await memberRow(owner, member);
    expect(own.filedByGroup).toBeNull();
    // The representative's (quarterly, staggered) return covers the member's current month but
    // does not share its start or end date.
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, vat_group_id,
                                created_by, reconciliation_snapshot)
       VALUES ($1, $2::date - 40, $3::date + 40, $3::date + 80, 'submitted', $4, $5, $6::jsonb)`,
      [
        rep,
        own.periodFrom,
        own.periodTo,
        groupId,
        owner.user.id,
        JSON.stringify({
          filingVatGroup: {
            groupId,
            name: "VAT Group",
            groupTrn: "100000000000029",
            memberIds: [rep, member].map((m) => m.toLowerCase()).sort(),
            provenance: "recorded",
            memberAuthority: "settings.company",
          },
        }),
      ]
    );
    const row = await memberRow(owner, member);
    expect(row.status).toBe("none");
    expect(row.filedByGroup).toEqual({
      companyId: rep,
      companyName: "VatQ Stagger Rep",
      status: "submitted",
    });
  });

  it("returns the nameless state when the representative requires MFA the user lacks", async () => {
    const owner = await h.createTenant({ name: "VatQ Mfa Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Mfa Rep");
    const member = await firmClient(owner, "VatQ Mfa Member");
    const groupId = await makeGroup(owner, rep, [member]);
    await groupReturn(owner, rep, groupId, [rep, member], FROM, TO, "submitted");
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup?.companyName).toBe(
      "VatQ Mfa Rep"
    );
    await h.sql(
      "INSERT INTO company_security_policies (company_id, require_mfa) VALUES ($1, 'all')",
      [rep]
    );
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup).toEqual({
      companyId: null,
      companyName: null,
      status: null,
    });
  });

  // The app's amend flow marks the original "amended" as soon as the amendment draft exists, and
  // it stays "amended" once the amendment is filed (server/tax/vat-returns.service.ts).
  it("shows the effective status while an amendment draft is open (original amended)", async () => {
    const owner = await h.createTenant({ name: "VatQ Amend Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Amend Rep");
    const member = await firmClient(owner, "VatQ Amend Member");
    const groupId = await makeGroup(owner, rep, [member]);
    const original = await groupReturn(owner, rep, groupId, [rep, member], FROM, TO, "amended");
    await groupReturn(owner, rep, groupId, [rep, member], FROM, TO, "draft", original);
    // No FTA reference: the original still stands as "submitted"; with one, as "filed".
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup).toEqual({
      companyId: rep,
      companyName: "VatQ Amend Rep",
      status: "submitted",
    });
    expect((await queueRow(owner, rep)).status).toBe("submitted");
    await h.sql(`UPDATE vat_returns SET fta_reference_number = 'FTA-REF-1' WHERE id = $1`, [
      original,
    ]);
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup?.status).toBe("filed");
    expect((await queueRow(owner, rep)).status).toBe("filed");
  });

  it("shows the filed amendment when the original is amended and the amendment is filed", async () => {
    const owner = await h.createTenant({ name: "VatQ Amend2 Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Amend2 Rep");
    const member = await firmClient(owner, "VatQ Amend2 Member");
    const groupId = await makeGroup(owner, rep, [member]);
    const original = await groupReturn(owner, rep, groupId, [rep, member], FROM, TO, "amended");
    await groupReturn(owner, rep, groupId, [rep, member], FROM, TO, "filed", original);
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup?.status).toBe("filed");
    // "filed" is counted by the "ready to file" counter (submitted or filed), never Draft/amended.
    expect((await queueRow(owner, rep)).status).toBe("filed");
  });

  it("is not filed by group when only one end of the period is in a group return", async () => {
    const owner = await h.createTenant({ name: "VatQ Straddle Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Straddle Rep");
    const member = await firmClient(owner, "VatQ Straddle Member");
    const groupId = await makeGroup(owner, rep, [member]);
    // Covers the start of Q2 only; nothing covers 30 June.
    await groupReturn(owner, rep, groupId, [rep, member], "2026-03-01", "2026-04-30", "filed");
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup).toBeNull();
  });

  it("shows the less advanced status when the period spans two group returns", async () => {
    const owner = await h.createTenant({ name: "VatQ Span Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Span Rep");
    const member = await firmClient(owner, "VatQ Span Member");
    const groupId = await makeGroup(owner, rep, [member]);
    const ids = [rep, member];
    await groupReturn(owner, rep, groupId, ids, "2026-04-01", "2026-05-31", "filed");
    await groupReturn(owner, rep, groupId, ids, "2026-06-01", "2026-06-30", "submitted");
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup?.status).toBe("submitted");
  });

  // T-087: the attribution runs for every row, from the frozen filing scope of the group returns.
  it("is filed by group for a company that left the group, and keeps its figure out of the totals", async () => {
    const owner = await h.createTenant({ name: "VatQ Left Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Left Rep");
    const former = await firmClient(owner, "VatQ Left Former");
    const groupId = await makeGroup(owner, rep, [former]);
    await issueInvoice(owner, former, { unitPrice: 1000, vatRate: 5 });
    await groupReturn(owner, rep, groupId, [rep, former], FROM, TO, "filed");
    // The company leaves the group after the return was filed: today's membership is gone.
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      groupId,
      former,
    ]);
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [former],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const row = q.body[0];
    expect(row.vatGroupMember).toBe(false);
    expect(row.vatPayable).toBe(50);
    expect(row.filedByGroup).toEqual({
      companyId: rep,
      companyName: "VatQ Left Rep",
      status: "filed",
    });
    // Its standalone 50 is not summed for the period the group return covers.
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 1,
    });
    // A later period the frozen scope does not cover is the company's own again.
    const q3 = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [former],
      period: "Q3 2026",
    });
    expect(q3.body[0].filedByGroup).toBeNull();
    expect(summariseVatQueue(q3.body).groupExcluded).toBe(0);
  });

  it("is filed by group for a company that is now a representative of its own group", async () => {
    const owner = await h.createTenant({ name: "VatQ NowRep Firm", firmRole: "firm_owner" });
    const oldRep = await firmClient(owner, "VatQ NowRep Old Rep");
    const nowRep = await firmClient(owner, "VatQ NowRep New Rep");
    const oldGroup = await makeGroup(owner, oldRep, [nowRep]);
    await groupReturn(owner, oldRep, oldGroup, [oldRep, nowRep], FROM, TO, "submitted");
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      oldGroup,
      nowRep,
    ]);
    await makeGroup(owner, nowRep, []);
    const row = await memberRow(owner, nowRep, "Q2 2026");
    expect(row.filedByGroup).toEqual({
      companyId: oldRep,
      companyName: "VatQ NowRep Old Rep",
      status: "submitted",
    });
    // Another group's return carries the period: this is not the "group return, counted once" row.
    expect((row as unknown as { groupRepresentative: boolean }).groupRepresentative).toBe(false);
  });

  it("takes the representative from the attributed return, not from today's membership", async () => {
    const owner = await h.createTenant({ name: "VatQ RepChange Firm", firmRole: "firm_owner" });
    const oldRep = await firmClient(owner, "VatQ RepChange Old Rep");
    const newRep = await firmClient(owner, "VatQ RepChange New Rep");
    const member = await firmClient(owner, "VatQ RepChange Member");
    const oldGroup = await makeGroup(owner, oldRep, [member]);
    await groupReturn(owner, oldRep, oldGroup, [oldRep, member], FROM, TO, "filed");
    // The member moves to another group whose representative only has a draft for the period.
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      oldGroup,
      member,
    ]);
    const newGroup = await makeGroup(owner, newRep, [member]);
    await groupReturn(owner, newRep, newGroup, null, FROM, TO, "draft");
    const row = await memberRow(owner, member, "Q2 2026");
    expect(row.filedByGroup).toEqual({
      companyId: oldRep,
      companyName: "VatQ RepChange Old Rep",
      status: "filed",
    });
  });

  it("is not filed by group when a middle part of the period has no group return", async () => {
    const owner = await h.createTenant({ name: "VatQ Gap Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Gap Rep");
    const member = await firmClient(owner, "VatQ Gap Member");
    const groupId = await makeGroup(owner, rep, [member]);
    const ids = [rep, member];
    await groupReturn(owner, rep, groupId, ids, "2026-04-01", "2026-04-30", "filed");
    await groupReturn(owner, rep, groupId, ids, "2026-06-01", "2026-06-30", "filed");
    // Both ends of Q2 are in group returns, but nothing covers May: not filed by group.
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup).toBeNull();
    // Filling the gap makes the whole quarter filed by group, at the least advanced status.
    await groupReturn(owner, rep, groupId, ids, "2026-05-01", "2026-05-31", "submitted");
    expect((await memberRow(owner, member, "Q2 2026")).filedByGroup).toEqual({
      companyId: rep,
      companyName: "VatQ Gap Rep",
      status: "submitted",
    });
  });

  it("marks a former member's gap period partial and keeps its figure out of the totals", async () => {
    const owner = await h.createTenant({ name: "VatQ GapFormer Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ GapFormer Rep");
    const former = await firmClient(owner, "VatQ GapFormer Member");
    const groupId = await makeGroup(owner, rep, [former]);
    const ids = [rep, former];
    await issueInvoice(owner, former, { unitPrice: 1000, vatRate: 5 });
    await groupReturn(owner, rep, groupId, ids, "2026-04-01", "2026-04-30", "filed");
    await groupReturn(owner, rep, groupId, ids, "2026-06-01", "2026-06-30", "filed");
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      groupId,
      former,
    ]);
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [former],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    expect(q.body[0].vatGroupMember).toBe(false);
    expect(q.body[0].filedByGroup).toBeNull();
    // April and June are in the group's returns, May is not: the standalone 50 would count the
    // group's months again, so the row is partial and left out (no sub-range figure is invented).
    expect(q.body[0].partialGroupCoverage).toBe(true);
    expect(q.body[0].vatPayable).toBe(50);
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 1,
    });
  });

  it("always shows the company's own filed return when a group return ends the same day", async () => {
    const owner = await h.createTenant({ name: "VatQ Tie Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Tie Rep");
    const former = await firmClient(owner, "VatQ Tie Member");
    const groupId = await makeGroup(owner, rep, [former]);
    await issueInvoice(owner, former, { unitPrice: 1000, vatRate: 5 });
    await groupReturn(owner, rep, groupId, [rep, former], FROM, TO, "filed");
    await groupReturn(owner, former, null, null, FROM, TO, "filed");
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      groupId,
      former,
    ]);
    for (let i = 0; i < 4; i++) {
      const q = await owner.as.post("/api/firm/bulk/vat-queue", {
        companyIds: [former],
        period: "Q2 2026",
      });
      expect(q.status, q.text).toBe(200);
      expect(q.body[0].filedByGroup).toBeNull();
      expect(q.body[0].status).toBe("filed");
      // T-098: this is a contradictory double filing (own return AND a group return listing it),
      // so the row keeps showing its own return but is flagged and kept out of the totals.
      expect(q.body[0].doubleFiling).toBe(true);
      expect(summariseVatQueue(q.body).totalVatPayable).toBe(0);
    }
  });

  it("counts a VAT group's return once: the representative's group figure, never its members", async () => {
    const owner = await h.createTenant({ name: "VatQ Once Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Once Rep");
    const memberB = await firmClient(owner, "VatQ Once B");
    const memberC = await firmClient(owner, "VatQ Once C");
    const outsider = await firmClient(owner, "VatQ Once Outsider");
    const groupId = await makeGroup(owner, rep, [memberB, memberC]);
    await authorizeGroup(owner, rep, groupId, [memberB, memberC]);
    await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 }); // 50
    await issueInvoice(owner, memberB, { unitPrice: 2000, vatRate: 5 }); // 100
    await issueInvoice(owner, memberC, { unitPrice: 4000, vatRate: 5 }); // 200
    await issueInvoice(owner, outsider, { unitPrice: 1000, vatRate: 5 }); // 50

    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, memberB, memberC, outsider],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const rows = q.body as Array<{
      companyId: string;
      vatPayable: number;
      vatGroupMember: boolean;
      groupRepresentative: boolean;
      filedByGroup: unknown;
    }>;
    const byId = new Map(rows.map((r) => [r.companyId, r]));
    // The representative's row is the whole group (includeGroup:true): 50 + 100 + 200.
    expect(byId.get(rep)!.groupRepresentative).toBe(true);
    expect(byId.get(rep)!.vatPayable).toBe(350);
    // Members keep their standalone figures and are never counted.
    expect(byId.get(memberB)!.groupRepresentative).toBe(false);
    expect(byId.get(memberB)!.vatPayable).toBe(100);
    expect(byId.get(memberC)!.vatPayable).toBe(200);
    expect(byId.get(outsider)!.groupRepresentative).toBe(false);
    // The group's 350 once, plus the outsider's 50; not 350 + 100 + 200 + 50.
    expect(summariseVatQueue(rows)).toEqual({
      totalVatPayable: 400,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
    // Members alone (representative not in the queue): nothing stands for the group.
    const onlyMembers = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [memberB, memberC],
      period: "Q2 2026",
    });
    expect(summariseVatQueue(onlyMembers.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
  });

  it("marks a former member partial when the group covers only part and its own filing the rest", async () => {
    const owner = await h.createTenant({ name: "VatQ Split Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Split Rep");
    const former = await firmClient(owner, "VatQ Split Former");
    const groupId = await makeGroup(owner, rep, [former]);
    await issueInvoice(owner, former, { unitPrice: 1000, vatRate: 5 });
    await groupReturn(owner, rep, groupId, [rep, former], "2026-04-01", "2026-05-31", "filed");
    await groupReturn(owner, former, null, null, "2026-06-01", "2026-06-30", "filed");
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      groupId,
      former,
    ]);
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [former],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    expect(q.body[0].filedByGroup).toBeNull();
    expect(q.body[0].partialGroupCoverage).toBe(true);
    // Own return June, group return April to May: the days do not overlap, so no double filing.
    expect(q.body[0].doubleFiling).toBe(false);
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 1,
    });
    // A period no group return touches is not partial and is counted.
    const q3 = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [former],
      period: "Q3 2026",
    });
    expect(q3.body[0].partialGroupCoverage).toBe(false);
  });

  it("reads the filing scope once per row, however many group returns the period spans", async () => {
    const owner = await h.createTenant({ name: "VatQ Cost Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Cost Rep");
    const a = await firmClient(owner, "VatQ Cost A");
    const b = await firmClient(owner, "VatQ Cost B");
    const groupId = await makeGroup(owner, rep, [a, b]);
    const ids = [rep, a, b];
    // Three monthly group returns cover Q2: the old walk read the closures once per return.
    await groupReturn(owner, rep, groupId, ids, "2026-04-01", "2026-04-30", "filed");
    await groupReturn(owner, rep, groupId, ids, "2026-05-01", "2026-05-31", "filed");
    await groupReturn(owner, rep, groupId, ids, "2026-06-01", "2026-06-30", "filed");
    closureCalls.n = 0;
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: ids,
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    // The route does not order rows (companies are read without ORDER BY): find the member by id.
    const aRow = (q.body as Array<{ companyId: string; filedByGroup: unknown }>).find(
      (r) => r.companyId === a
    );
    expect(aRow, "row for member A").toBeDefined();
    expect(aRow!.filedByGroup).not.toBeNull();
    // One read per row (T-100: shared by the attribution and the T-098 double-filing check),
    // independent of the three returns.
    expect(closureCalls.n).toBe(ids.length);
  });

  it("T-100: a group return without member authority next to the member's own return is not a double filing", async () => {
    const owner = await h.createTenant({ name: "VatQ T100 Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ T100 Rep");
    const a = await firmClient(owner, "VatQ T100 A");
    const groupId = await makeGroup(owner, rep, [a]);
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 });
    const legacy = await groupReturn(owner, rep, groupId, [rep, a], FROM, TO, "filed");
    // A legacy group return: no recorded member authority, so it is not evidence about A.
    await h.sql(
      `UPDATE vat_returns SET reconciliation_snapshot = reconciliation_snapshot #- '{filingVatGroup,memberAuthority}'
        WHERE id = $1`,
      [legacy]
    );
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      groupId,
      a,
    ]);
    await groupReturn(owner, a, null, null, FROM, TO, "filed");
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const byId = new Map((q.body as Array<Record<string, any>>).map((r) => [r.companyId, r]));
    expect(byId.get(a)!.doubleFiling).toBe(false);
    expect(byId.get(rep)!.doubleFiling).toBe(false);
  });

  it("T-098: a former member with its own closed return AND a group return listing it is flagged on both rows and kept out of the totals", async () => {
    const owner = await h.createTenant({ name: "VatQ Double Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Double Rep");
    const a = await firmClient(owner, "VatQ Double A");
    const other = await firmClient(owner, "VatQ Double Other");
    const groupId = await makeGroup(owner, rep, [a]);
    await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 }); // 50
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 }); // 100
    await issueInvoice(owner, other, { unitPrice: 4000, vatRate: 5 }); // 200, unrelated
    await groupReturn(owner, rep, groupId, [rep, a], FROM, TO, "filed");
    // A leaves the group, then files Q2 on its own as well: the same days are filed twice.
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      groupId,
      a,
    ]);
    await groupReturn(owner, a, null, null, FROM, TO, "filed");

    const baseline = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [other],
      period: "Q2 2026",
    });
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a, other],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const byId = new Map((q.body as Array<Record<string, any>>).map((r) => [r.companyId, r]));
    expect(byId.get(rep)!.doubleFiling).toBe(true);
    expect(byId.get(rep)!.issues).toContain("VAT_DOUBLE_FILING");
    expect(byId.get(a)!.doubleFiling).toBe(true);
    expect(byId.get(a)!.issues).toContain("VAT_DOUBLE_FILING");
    expect(byId.get(other)!.doubleFiling).toBe(false);
    // Both sides are out; the unrelated client's 200 is the whole total, as without them.
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 200,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
    expect(summariseVatQueue(q.body).totalVatPayable).toBe(
      summariseVatQueue(baseline.body).totalVatPayable
    );
    // Seen from the representative alone (the member outside the targets, still visible to the firm).
    const repOnly = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep],
      period: "Q2 2026",
    });
    expect(repOnly.body[0].doubleFiling).toBe(true);
    expect(summariseVatQueue(repOnly.body).totalVatPayable).toBe(0);
  });

  it("T-098: an earlier return without member authority makes the representative's tiling uncertain", async () => {
    const owner = await h.createTenant({ name: "VatQ MixedAuth Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ MixedAuth Rep");
    const a = await firmClient(owner, "VatQ MixedAuth A");
    const groupId = await makeGroup(owner, rep, [a]);
    await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 }); // 50
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 }); // 100
    const early = await groupReturn(
      owner,
      rep,
      groupId,
      [rep, a],
      "2026-04-01",
      "2026-05-31",
      "filed"
    );
    await groupReturn(owner, rep, groupId, [rep, a], "2026-06-01", TO, "filed");
    // The earlier return is a legacy one: same group and members, but no recorded authority.
    await h.sql(
      `UPDATE vat_returns SET reconciliation_snapshot = reconciliation_snapshot #- '{filingVatGroup,memberAuthority}'
        WHERE id = $1`,
      [early]
    );
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const byId = new Map((q.body as Array<Record<string, any>>).map((r) => [r.companyId, r]));
    // Not aggregated as the group (that would read member A without authority): the standalone 50.
    expect(byId.get(rep)!.groupRepresentative).toBe(false);
    expect(byId.get(rep)!.vatPayable).toBe(50);
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
  });

  it("T-085 A: a member left after filing is still in the representative's filed group figure, once", async () => {
    const owner = await h.createTenant({ name: "VatQ ScopeA Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ ScopeA Rep");
    const a = await firmClient(owner, "VatQ ScopeA A");
    const b = await firmClient(owner, "VatQ ScopeA B");
    const groupId = await makeGroup(owner, rep, [a, b]);
    await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 }); // 50
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 }); // 100
    await issueInvoice(owner, b, { unitPrice: 4000, vatRate: 5 }); // 200
    await groupReturn(owner, rep, groupId, [rep, a, b], FROM, TO, "filed");
    // B leaves the group after Q2 was filed by {rep, A, B}.
    await h.sql("DELETE FROM vat_group_members WHERE group_id = $1 AND company_id = $2", [
      groupId,
      b,
    ]);
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a, b],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const byId = new Map((q.body as Array<Record<string, any>>).map((r) => [r.companyId, r]));
    // The filed group return: 50 + 100 + 200, with B inside it (frozen scope, not today's).
    expect(byId.get(rep)!.groupRepresentative).toBe(true);
    expect(byId.get(rep)!.vatPayable).toBe(350);
    expect(byId.get(a)!.filedByGroup).not.toBeNull();
    expect(byId.get(b)!.filedByGroup).not.toBeNull();
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 350,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
  });

  it("T-085 B: a company that joined after the period is counted on its own filing, not in the group", async () => {
    const owner = await h.createTenant({ name: "VatQ ScopeB Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ ScopeB Rep");
    const a = await firmClient(owner, "VatQ ScopeB A");
    const c = await firmClient(owner, "VatQ ScopeB C");
    await h.sql(`UPDATE companies SET trn_vat_number = '100000000000011' WHERE id = $1`, [c]);
    const groupId = await makeGroup(owner, rep, [a]);
    // The representative sells to C while C is outside the group: taxed, so it counts (50).
    const toC = await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 });
    await h.sql(`UPDATE invoices SET customer_trn = '100000000000011' WHERE id = $1`, [toC]);
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 }); // 100
    await issueInvoice(owner, c, { unitPrice: 4000, vatRate: 5 }); // 200
    await groupReturn(owner, rep, groupId, [rep, a], FROM, TO, "filed");
    await groupReturn(owner, c, null, null, FROM, TO, "filed");
    // C joins the group in July.
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      groupId,
      c,
    ]);
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a, c],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const byId = new Map((q.body as Array<Record<string, any>>).map((r) => [r.companyId, r]));
    // The filed group return {rep, A}: 50 (the supply to C is taxed) + 100.
    expect(byId.get(rep)!.groupRepresentative).toBe(true);
    expect(byId.get(rep)!.vatPayable).toBe(150);
    // C filed on its own and is counted on its own figure (200), not as a group member.
    expect(byId.get(c)!.vatGroupMember).toBe(false);
    expect(byId.get(c)!.vatPayable).toBe(200);
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 350,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 1,
    });
  });

  it("T-085: a closed group return without recorded member authority is never aggregated", async () => {
    const owner = await h.createTenant({ name: "VatQ NoAuth Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ NoAuth Rep");
    const a = await firmClient(owner, "VatQ NoAuth A");
    const groupId = await makeGroup(owner, rep, [a]);
    await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 }); // 50
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 }); // 100
    await groupReturn(owner, rep, groupId, [rep, a], FROM, TO, "filed");
    // A legacy snapshot: the frozen scope exists but nobody recorded member authority.
    await h.sql(
      `UPDATE vat_returns SET reconciliation_snapshot = reconciliation_snapshot #- '{filingVatGroup,memberAuthority}'
        WHERE company_id = $1`,
      [rep]
    );
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    const byId = new Map((q.body as Array<Record<string, any>>).map((r) => [r.companyId, r]));
    // The representative stays standalone (its own 50, not 150) and is not the group row.
    expect(byId.get(rep)!.groupRepresentative).toBe(false);
    expect(byId.get(rep)!.vatPayable).toBe(50);
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
  });

  it("T-085: an open-period legacy group (no audit authority) keeps both rows out of the totals", async () => {
    const owner = await h.createTenant({ name: "VatQ OpenLegacy Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ OpenLegacy Rep");
    const a = await firmClient(owner, "VatQ OpenLegacy A");
    await makeGroup(owner, rep, [a]);
    await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 });
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 });
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    expect(
      (q.body as Array<{ groupRepresentative: boolean }>).some((r) => r.groupRepresentative)
    ).toBe(false);
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
  });

  it("T-085: a representative whose closed returns do not tile the period is left out with its members", async () => {
    const owner = await h.createTenant({ name: "VatQ Uncertain Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "VatQ Uncertain Rep");
    const a = await firmClient(owner, "VatQ Uncertain A");
    const groupId = await makeGroup(owner, rep, [a]);
    await issueInvoice(owner, rep, { unitPrice: 1000, vatRate: 5 });
    await issueInvoice(owner, a, { unitPrice: 2000, vatRate: 5 });
    // Only April is closed: the period is neither open nor covered by the closed return.
    await groupReturn(owner, rep, groupId, [rep, a], "2026-04-01", "2026-04-30", "filed");
    const q = await owner.as.post("/api/firm/bulk/vat-queue", {
      companyIds: [rep, a],
      period: "Q2 2026",
    });
    expect(q.status, q.text).toBe(200);
    expect(
      (q.body as Array<{ groupRepresentative: boolean }>).some((r) => r.groupRepresentative)
    ).toBe(false);
    expect(summariseVatQueue(q.body)).toEqual({
      totalVatPayable: 0,
      totalVatRefund: 0,
      leftOut: 0,
      groupExcluded: 2,
    });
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
