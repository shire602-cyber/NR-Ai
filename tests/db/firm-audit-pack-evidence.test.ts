/**
 * T-230: the client audit pack's output, input and net VAT come from computeVat201, and its VAT
 * return is chosen with activeVatReturnFilter.
 *
 * Client books (Q1 2026): a 5% standard sale of 2,000, a zero-rated sale of 500, a partial credit
 * note against the standard sale, and a 5% bill of 400 dated on the period end day (2026-03-31).
 * A filed Q1 return is the active return; a later Q2 return was superseded (status "amended", no
 * open amendment), so it must not be picked even though it has the latest period end.
 *
 * A second client has a standard-rated invoice with no emirate of supply: the engine refuses the
 * period (422), so the pack names the issue code and shows no VAT figure at all.
 *
 * The pack computes the engine for the company alone (includeGroup: false). A VAT group
 * representative fixture is not cheap to seed here; group aggregation is covered in
 * vat-group-authority.test.ts, and the call site passes includeGroup: false explicitly.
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
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 400, vat_rate: 5 }],
  });
  expect(bill.status, bill.text).toBe(200);
  const approved = await firm.as.post(`/api/bills/${bill.body.id}/approve`, {});
  expect(approved.status, approved.text).toBe(200);

  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, fta_reference_number, created_by)
     VALUES ($1, '2026-01-01', '2026-03-31', '2026-04-28', 'filed', 'T230-FILED', $2),
            ($1, '2026-04-01', '2026-06-30', '2026-07-28', 'amended', NULL, $2)`,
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
  // 2,000 * 5% = 100, less the credit note 500 * 5% = 25 -> 75 output; 400 * 5% = 20 input.
  expect(engine.boxesFils.box12TotalDueTax).toBe(7500);
  expect(engine.boxesFils.box13RecoverableTax).toBe(2000);
  expect(engine.boxesFils.box14PayableTax).toBe(5500);

  const p = await pack(firm, companyId);

  // The superseded Q2 return is not the pack's return; the filed Q1 return is.
  expect(p.vatReturn?.status).toBe("filed");
  expect(p.vatReturn?.ftaReferenceNumber).toBe("T230-FILED");

  expect(detail(p, "VAT return calculation")).toBe(
    "filed return for 2026-01-01 to 2026-03-31; output VAT AED 75, input VAT AED 20, net VAT AED 55 (current books)"
  );
  expect(detail(p, "Sales invoice evidence")).toBe(
    "AED 75 output VAT for 2026-01-01 to 2026-03-31 (current books)"
  );
  expect(detail(p, "Expense receipt evidence")).toBe(
    "AED 20 input VAT for 2026-01-01 to 2026-03-31 (current books)"
  );
  // The stored return has payable 0 while today's books give 55: flagged for the reviewer.
  expect(p.reviewerNotes).toContain(
    "VAT return calculation: current books give net VAT AED 55 but the stored return shows AED 0"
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
