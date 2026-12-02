/**
 * T-230: the client audit pack's output, input and net VAT come from computeVat201, and its VAT
 * return is chosen with activeVatReturnFilter.
 *
 * Client books (Q1 2026): a 5% standard sale of 2,000, a zero-rated sale of 500, a partial credit
 * note against the standard sale, and a 5% bill of 400.40 (VAT 20.02) dated on the period end day (2026-03-31).
 * A filed Q1 return is the active return; a later Q2 return was superseded (status "amended", no
 * open amendment), so it must not be picked even though it has the latest period end.
 *
 * A second client has a standard-rated invoice with no emirate of supply: the engine refuses the
 * period (422), so the pack names the issue code and shows no VAT figure at all.
 *
 * The pack computes the engine for the company alone (includeGroup: false): a group
 * representative's pack shows only its own VAT, never the members' (last test).
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

async function newClient(firm: Tenant, name: string): Promise<string> {
  const created = await firm.as.post("/api/firm/clients", { name, trnVatNumber: TRN });
  expect(created.status, created.text).toBe(201);
  return created.body.id as string;
}

async function sale(firm: Tenant, companyId: string, date: string, line: Record<string, unknown>) {
  const draft = await firm.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T230 Customer",
    customerTrn: "100000000000011",
    date,
    dueDate: "2026-12-31",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Item", quantity: 1, ...line }],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await firm.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return draft.body.id as string;
}

async function build() {
  const firm = await h.createTenant({ name: "T230 Firm", firmRole: "firm_owner" });
  const companyId = await newClient(firm, "T230 Client");
  await h.sql(`UPDATE companies SET emirate = 'dubai' WHERE id = $1`, [companyId]);

  const base = `/api/companies/${companyId}`;
  const standardId = await sale(firm, companyId, "2026-02-10", { unitPrice: 2000, vatRate: 5 });
  await sale(firm, companyId, "2026-02-20", {
    unitPrice: 500,
    vatRate: 0,
    vatSupplyType: "zero_rated",
  });
  const credit = await firm.as.post(`${base}/invoices/${standardId}/credit-note`, {
    date: "2026-03-05",
    lines: [{ description: "Item", quantity: 1, unitPrice: 500, vatRate: 5 }],
  });
  expect(credit.status, credit.text).toBe(201);

  const bill = await firm.as.post(`${base}/bills`, {
    vendor_name: "T230 Supplier",
    vendor_trn: "100000000000029",
    bill_number: "T230-B1",
    bill_date: "2026-03-31",
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 400.4, vat_rate: 5 }],
  });
  expect(bill.status, bill.text).toBe(200);
  const approved = await firm.as.post(`/api/bills/${bill.body.id}/approve`, {});
  expect(approved.status, approved.text).toBe(200);

  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, fta_reference_number, created_by, box14_payable_tax)
     VALUES ($1, '2026-01-01', '2026-03-31', '2026-04-28', 'filed', 'T230-FILED', $2, 60),
            ($1, '2026-04-01', '2026-06-30', '2026-07-28', 'amended', NULL, $2, 0)`,
    [companyId, firm.user.id]
  );
  return { firm, companyId };
}

let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());

type Pack = {
  vatReturn: { status: string; ftaReferenceNumber: string | null } | null;
  evidence: Array<{ label: string; status: string; detail: string }>;
  reviewerNotes: string[];
};

async function pack(firm: Tenant, companyId: string): Promise<Pack> {
  const res = await firm.as.get(`/api/firm/value-ops/clients/${companyId}/audit-pack`);
  expect(res.status, res.text).toBe(200);
  return res.body as Pack;
}

const detail = (p: Pack, label: string) => p.evidence.find((e) => e.label === label)?.detail;

it("T-230: audit pack VAT figures equal computeVat201 and exclude the superseded return", async () => {
  const { firm, companyId } = await setup();
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  const engine = await computeVat201({
    companyId,
    from: "2026-01-01",
    to: "2026-03-31",
    includeGroup: false,
  });
  // 2,000 * 5% = 100, less the credit note 500 * 5% = 25 -> 75 output; 400.40 * 5% = 20.02 input.
  expect(engine.boxesFils.box12TotalDueTax).toBe(7500);
  expect(engine.boxesFils.box13RecoverableTax).toBe(2002);
  expect(engine.boxesFils.box14PayableTax).toBe(5498);

  const p = await pack(firm, companyId);

  // The superseded Q2 return is not the pack's return; the filed Q1 return is.
  expect(p.vatReturn?.status).toBe("filed");
  expect(p.vatReturn?.ftaReferenceNumber).toBe("T230-FILED");

  expect(detail(p, "VAT return calculation")).toBe(
    "filed return for 2026-01-01 to 2026-03-31; output VAT AED 75.00, input VAT AED 20.02, net VAT AED 54.98 (current books)"
  );
  expect(detail(p, "Sales invoice evidence")).toBe(
    "AED 75.00 output VAT for 2026-01-01 to 2026-03-31 (current books)"
  );
  expect(detail(p, "Expense receipt evidence")).toBe(
    "AED 20.02 input VAT for 2026-01-01 to 2026-03-31 (current books)"
  );
  // The stored return shows payable 60 while today's books give 54.98: flagged for the reviewer.
  expect(p.reviewerNotes).toContain(
    "VAT return calculation: current books give net VAT AED 54.98 but the stored return shows AED 60.00"
  );
});

it("T-230: a period the engine refuses shows the issue code and no partial VAT figure", async () => {
  const { firm } = await setup();
  const companyId = await newClient(firm, "T230 Incomplete Client");
  await h.sql(`UPDATE companies SET emirate = 'dubai' WHERE id = $1`, [companyId]);
  const invoiceId = await sale(firm, companyId, "2026-02-10", { unitPrice: 1000, vatRate: 5 });
  await h.sql(`UPDATE invoices SET place_of_supply_emirate = NULL WHERE id = $1`, [invoiceId]);
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
     VALUES ($1, '2026-01-01', '2026-03-31', '2026-04-28', 'draft', $2)`,
    [companyId, firm.user.id]
  );

  const p = await pack(firm, companyId);
  const notAvailable = "incomplete or not available (issue EMIRATE_MISSING)";
  expect(detail(p, "VAT return calculation")).toBe(
    `draft return for 2026-01-01 to 2026-03-31; VAT figures are ${notAvailable}`
  );
  expect(detail(p, "Sales invoice evidence")).toBe(
    `Output VAT for 2026-01-01 to 2026-03-31 is ${notAvailable}`
  );
  expect(detail(p, "Expense receipt evidence")).toBe(
    `Input VAT for 2026-01-01 to 2026-03-31 is ${notAvailable}`
  );
  for (const e of p.evidence.filter((x) => /VAT/.test(x.label) || /Sales|Expense/.test(x.label))) {
    expect(e.status, e.label).not.toBe("ready");
    expect(e.detail, e.label).not.toMatch(/AED \d/);
  }
  expect(p.reviewerNotes.some((n) => n.includes("EMIRATE_MISSING"))).toBe(true);
});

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

it("T-230: a VAT group representative's pack shows its own VAT, not the group's", async () => {
  const { firm } = await setup();
  const rep = await newClient(firm, "T230 Group Rep");
  const member = await newClient(firm, "T230 Group Member");
  for (const id of [rep, member]) {
    await h.sql(`UPDATE companies SET emirate = 'dubai' WHERE id = $1`, [id]);
  }
  await sale(firm, rep, "2026-05-10", { unitPrice: 1000, vatRate: 5 });
  await sale(firm, member, "2026-05-10", { unitPrice: 2000, vatRate: 5 });
  const groupId = await makeGroup(firm, rep, [member]);
  await authorizeGroup(firm, rep, groupId, [member]);
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, vat_group_id, created_by)
     VALUES ($1, '2026-04-01', '2026-06-30', '2026-07-28', 'filed', $2, $3)`,
    [rep, groupId, firm.user.id]
  );

  // The fixture bites: the default (group) computation for the representative is 150.
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  const grouped = await computeVat201({
    companyId: rep,
    from: "2026-04-01",
    to: "2026-06-30",
    allowIncomplete: true,
  });
  expect(grouped.boxesFils.box12TotalDueTax).toBe(15000);

  const p = await pack(firm, rep);
  expect(detail(p, "Sales invoice evidence")).toBe(
    "AED 50.00 output VAT for 2026-04-01 to 2026-06-30 (current books)"
  );
  expect(detail(p, "VAT return calculation")).toContain("output VAT AED 50.00,");
  // A group return's stored figure is the group's: no "differs" note for it. The return is filed
  // (not a draft) and its stored payable (default 0) differs from 50, so only the group skip applies.
  expect(p.vatReturn?.status).toBe("filed");
  expect(p.reviewerNotes.some((n) => n.includes("current books give"))).toBe(false);
});

it("T-254a: a draft return gets no 'differs' note even when its stored payable differs", async () => {
  const { firm } = await setup();
  const companyId = await newClient(firm, "T254a Draft Client");
  await h.sql(`UPDATE companies SET emirate = 'dubai' WHERE id = $1`, [companyId]);
  await sale(firm, companyId, "2026-05-10", { unitPrice: 1000, vatRate: 5 });
  // Not a group return and complete books: only the draft skip can suppress the note.
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by, box14_payable_tax)
     VALUES ($1, '2026-04-01', '2026-06-30', '2026-07-28', 'draft', $2, 999)`,
    [companyId, firm.user.id]
  );
  const p = await pack(firm, companyId);
  expect(p.vatReturn?.status).toBe("draft");
  expect(detail(p, "VAT return calculation")).toContain("net VAT AED 50.00");
  expect(p.reviewerNotes.some((n) => n.includes("current books give"))).toBe(false);
});
