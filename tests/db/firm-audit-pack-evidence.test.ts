/**
 * T-230: the client audit pack's output, input and net VAT come from computeVat201, and its VAT
 * return is chosen with activeVatReturnFilter.
 *
 * Client books (Q1 2026): a 5% standard sale of 2,000, a zero-rated sale of 500, a partial credit
 * note against the standard sale, and a 5% bill of 400. A filed Q1 return is the active return; a
 * later Q2 return was superseded (status "amended", no open amendment), so it must not be picked
 * as the pack's return even though it has the latest period end.
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

async function build() {
  const firm = await h.createTenant({ name: "T230 Firm", firmRole: "firm_owner" });
  const created = await firm.as.post("/api/firm/clients", {
    name: "T230 Client",
    trnVatNumber: TRN,
  });
  expect(created.status, created.text).toBe(201);
  const companyId = created.body.id as string;
  await h.sql(`UPDATE companies SET emirate = 'dubai' WHERE id = $1`, [companyId]);

  const base = `/api/companies/${companyId}`;
  const sale = async (date: string, line: Record<string, unknown>) => {
    const draft = await firm.as.post(`${base}/invoices`, {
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
  };
  const standardId = await sale("2026-02-10", { unitPrice: 2000, vatRate: 5 });
  await sale("2026-02-20", { unitPrice: 500, vatRate: 0, vatSupplyType: "zero_rated" });
  const credit = await firm.as.post(`${base}/invoices/${standardId}/credit-note`, {
    date: "2026-03-05",
    lines: [{ description: "Item", quantity: 1, unitPrice: 500, vatRate: 5 }],
  });
  expect(credit.status, credit.text).toBe(201);

  const bill = await firm.as.post(`${base}/bills`, {
    vendor_name: "T230 Supplier",
    vendor_trn: "100000000000029",
    bill_number: "T230-B1",
    bill_date: "2026-03-10",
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

const aed = (fils: number) => `AED ${(fils / 100).toLocaleString("en-AE")}`;

it("T-230: audit pack VAT figures equal computeVat201 and exclude the superseded return", async () => {
  const { firm, companyId } = await setup();
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  const engine = await computeVat201({
    companyId,
    from: "2026-01-01",
    to: "2026-03-31",
    allowIncomplete: true,
  });
  const output = engine.boxesFils.box12TotalDueTax;
  const input = engine.boxesFils.box13RecoverableTax;
  const net = engine.boxesFils.box14PayableTax;
  // 2,000 * 5% = 100, less the credit note 25% = 25 -> 75 output; 400 * 5% = 20 input.
  expect(output).toBe(7500);
  expect(input).toBe(2000);
  expect(net).toBe(5500);

  const res = await (firm as Tenant).as.get(`/api/firm/value-ops/clients/${companyId}/audit-pack`);
  expect(res.status, res.text).toBe(200);
  const pack = res.body as {
    vatReturn: { status: string; periodEnd: string; ftaReferenceNumber: string | null } | null;
    evidence: Array<{ label: string; detail: string }>;
  };

  // The superseded Q2 return is not the pack's return; the filed Q1 return is.
  expect(pack.vatReturn?.status).toBe("filed");
  expect(pack.vatReturn?.ftaReferenceNumber).toBe("T230-FILED");

  const detail = (label: string) => pack.evidence.find((e) => e.label === label)?.detail ?? "";
  expect(detail("VAT return calculation")).toContain("2026-01-01 to 2026-03-31");
  expect(detail("VAT return calculation")).toContain(`output VAT ${aed(output)}`);
  expect(detail("VAT return calculation")).toContain(`input VAT ${aed(input)}`);
  expect(detail("VAT return calculation")).toContain(`net VAT ${aed(net)}`);
  expect(detail("Sales invoice evidence")).toContain(aed(output));
  expect(detail("Expense receipt evidence")).toContain(aed(input));
});
