/**
 * T-728: VAT group whose member keeps its books in USD but issues an AED invoice (T-634).
 *
 * computeGroup files the member's AED document at its own AED figures (aedBoxes), while the
 * member's ledger is converted at the official rate (the USD peg, 3.6725). The group
 * reconciliation is built from reconBoxes (the same documents converted at the official rate), so
 * it ties to the ledger with no difference, and the filed return differs from that by exactly
 * the document-vs-official rate difference. Every figure is read from computeVat201.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const FROM = "2026-01-01";
const TO = "2026-03-31";
const REP_TRN = "100000000000003";
const MEMBER_TRN = "100555666700003";
const USD_PEG = 3.6725;

async function setup() {
  const rep = await h.createTenant({
    name: "T728 Rep",
    companyColumns: {
      trn_vat_number: REP_TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const member = await h.createTenant({
    name: "T728 UsdMember",
    companyColumns: {
      base_currency: "USD",
      trn_vat_number: MEMBER_TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const [group] = await h.sql<{ id: string }>(
    `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
     VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
    [rep.company.id, rep.user.id]
  );
  for (const c of [rep.company.id, member.company.id]) {
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      group.id,
      c,
    ]);
  }
  // The audit record a saved group carries: it gives the group authority (a real group).
  await h.sql(
    `INSERT INTO audit_logs (company_id, user_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, 'vat.group.upsert', 'vat_group', $3, $4)`,
    [
      rep.company.id,
      rep.user.id,
      group.id,
      JSON.stringify({
        after: {
          name: "VAT Group",
          groupTrn: "100000000000029",
          members: [rep.company.id, member.company.id].map((m) => m.toLowerCase()).sort(),
          memberAuthority: "settings.company",
        },
      }),
    ]
  );
  return { rep, member };
}

/** AED 1,000 + 5% VAT (50.00) booked at 1 AED = 0.27 USD: the member ledger holds USD 13.50 VAT. */
async function issueAedInvoice(member: Tenant) {
  const rate = await member.as.post(`/api/companies/${member.company.id}/exchange-rates`, {
    fromCurrency: "AED",
    rate: 0.27,
    effectiveDate: "2026-01-10",
  });
  expect(rate.status, rate.text).toBe(201);
  const c = await member.as.post(`/api/companies/${member.company.id}/invoices`, {
    customerName: "Acme LLC",
    date: "2026-01-20",
    currency: "AED",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Work", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await member.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return c.body.id as string;
}

async function compute(t: Tenant, includeGroup: boolean) {
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  return computeVat201({
    companyId: t.company.id,
    from: FROM,
    to: TO,
    allowIncomplete: true,
    includeGroup,
  });
}

describe("T-728 VAT group with a USD-books member holding an AED invoice", () => {
  it("files the AED figures and reconciles the member ledger at the official rate", async () => {
    const { rep, member } = await setup();
    const invoiceId = await issueAedInvoice(member);

    const { blockingIssues } = await import("../../server/tax/vat-engine");
    const grouped = await compute(rep, true);
    expect(grouped.group).toBeTruthy();

    // Filed boxes: the AED document at its own figures (AED 1,000.00 net, 50.00 VAT).
    expect(grouped.boxesFils.box1bDubaiAmount).toBe(100_000);
    expect(grouped.boxesFils.box1bDubaiVat).toBe(5_000);
    expect(grouped.boxesFils.box12TotalDueTax).toBe(5_000);

    // The contribution carries both views: filed (aedBoxes) and official-rate (reconBoxes).
    const c = grouped.contributions.find((x) => x.sourceId === invoiceId)!;
    expect(c.aedBoxes).toMatchObject({ box1bDubaiVat: 5_000 });
    // USD 13.50 VAT at the official peg, converted from the stored USD fils.
    const reconVat = Math.round(1_350 * USD_PEG);
    expect(c.reconBoxes?.box1bDubaiVat).toBe(reconVat);
    expect(reconVat).not.toBe(5_000);
    // Net: USD 270.00 = 27,000 fils x 3.6725 = 99,157.5, rounded half up.
    expect(c.reconBoxes?.box1bDubaiAmount).toBe(99_158);
    // The foreign member converts at the official peg: no blocking, missing or unofficial rate.
    expect(blockingIssues(grouped.issues)).toEqual([]);
    expect(
      grouped.issues.filter(
        (i) => i.code === "NO_EXCHANGE_RATE" || i.code === "VAT_FX_RATE_UNOFFICIAL"
      )
    ).toEqual([]);

    // The reconciliation is built from reconBoxes, so it ties to the member ledger converted at
    // the same official rate: no difference, nothing unexplained.
    const r = grouped.reconciliation;
    expect(r.returnOutputVatFils).toBe(reconVat);
    expect(r.ledgerOutputVatFils).toBe(reconVat);
    expect(r.outputDifferenceFils).toBe(0);
    expect(r.unexplainedOutputFils).toBe(0);
    expect(r.unexplainedInputFils).toBe(0);

    // Filed less reconciled = the document-vs-official rate difference on the AED document.
    expect(grouped.boxesFils.box12TotalDueTax - r.returnOutputVatFils).toBe(5_000 - reconVat);
  });
});
