/**
 * T-470: vendor debit notes go through the same VAT-group elimination as bills.
 *
 * A representative buys from a group member (a bill of 1,000 + 5% VAT = 50 and a debit note of
 * 800 + 5% VAT = 40 against it). The group return drops both, so Box 9 does not move. A
 * non-group supplier's debit note still reduces Box 9 (50 - 40 = 10). The supplier TRN of a note is
 * the bill's TRN, or the vendor's when the bill TRN is blank, or the vendor's for a standalone note.
 * Every figure is read from computeVat201.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
const FROM = "2026-01-01";
const TO = "2026-03-31";
const REP_TRN = "100000000000003";
const MEMBER_TRN = "100555666700003";
const OUTSIDER_TRN = "100222333400003";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function setup() {
  const rep = await h.createTenant({
    name: "T470 Rep",
    companyColumns: {
      trn_vat_number: REP_TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const member = await h.createTenant({
    name: "T470 Member",
    companyColumns: {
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
  return rep;
}

async function vendor(t: Tenant, name: string, trn: string | null) {
  const [v] = await h.sql<{ id: string }>(
    `INSERT INTO vendors (company_id, name, trn) VALUES ($1, $2, $3) RETURNING id`,
    [t.company.id, name, trn]
  );
  return v.id;
}

/** One line of 1,000 + 5% VAT (VAT 50), approved. */
async function bill(t: Tenant, vendorName: string, vendorTrn: string, vendorId?: string) {
  const b = await t.as.post(`${base(t)}/bills`, {
    ...(vendorId ? { vendor_id: vendorId } : {}),
    vendor_name: vendorName,
    vendor_trn: vendorTrn,
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

/** Net 800 + 5% VAT (VAT 40). */
async function note(t: Tenant, who: { billId?: string; vendorId?: string; name?: string }) {
  const r = await t.as.post(`${base(t)}/debit-notes`, {
    ...(who.billId ? { bill_id: who.billId } : {}),
    ...(who.vendorId ? { vendor_id: who.vendorId } : {}),
    ...(who.name ? { vendor_name: who.name } : {}),
    note_date: date,
    reason: "Return",
    lines: [{ description: "Return", amount: 800, vat_rate: 5 }],
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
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

describe("T-470 vendor debit notes in a VAT group", () => {
  it("eliminates a group member's bill and its debit note; Box 9 does not move", async () => {
    const t = await setup();
    const billId = await bill(t, "Member Co", MEMBER_TRN);
    const noteId = await note(t, { billId });

    // The fixture bites: on its own the company claims 50 and gives back 40.
    const alone = await compute(t, false);
    expect(alone.boxesFils.box9ExpensesVat).toBe(1000);
    expect(alone.contributions.find((c) => c.sourceId === noteId)?.counterpartyTrn).toBe(
      MEMBER_TRN
    );

    const grouped = await compute(t, true);
    expect(grouped.boxesFils.box9ExpensesVat).toBe(0);
    expect(grouped.boxesFils.box9ExpensesAmount).toBe(0);
    expect(grouped.counts.bills).toBe(0);
    expect(grouped.counts.vendorDebitNotes).toBe(0);
    expect(grouped.excluded.intraGroup).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceType: "bill", sourceId: billId }),
        expect.objectContaining({ sourceType: "vendor_debit_note", sourceId: noteId }),
      ])
    );
  });

  it("a non-group vendor's debit note still reduces Box 9", async () => {
    const t = await setup();
    const billId = await bill(t, "Outsider Co", OUTSIDER_TRN);
    const noteId = await note(t, { billId });
    const grouped = await compute(t, true);
    expect(grouped.counts.vendorDebitNotes).toBe(1);
    expect(grouped.boxesFils.box9ExpensesVat).toBe(1000); // 5,000 - 4,000 fils
    expect(grouped.boxesFils.box9ExpensesAmount).toBe(20000); // 100,000 - 80,000 fils
    expect(grouped.excluded.intraGroup).toEqual([]);
    expect(grouped.contributions.find((c) => c.sourceId === noteId)?.counterpartyTrn).toBe(
      OUTSIDER_TRN
    );
  });

  it("a bill with a blank vendor_trn falls back to the vendor's TRN", async () => {
    const t = await setup();
    const vendorId = await vendor(t, "Member Co", MEMBER_TRN);
    const billId = await bill(t, "Member Co", OUTSIDER_TRN, vendorId);
    await h.sql(`UPDATE vendor_bills SET vendor_trn = '  ' WHERE id = $1`, [billId]);
    const noteId = await note(t, { billId });

    const alone = await compute(t, false);
    expect(alone.contributions.find((c) => c.sourceId === noteId)?.counterpartyTrn).toBe(
      MEMBER_TRN
    );
    const grouped = await compute(t, true);
    expect(grouped.counts.bills).toBe(0);
    expect(grouped.counts.vendorDebitNotes).toBe(0);
    // The bill and its note take the same supplier TRN, so both go: Box 9 is 0, not 5,000.
    expect(grouped.boxesFils.box9ExpensesVat).toBe(0);
    expect(grouped.excluded.intraGroup).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceType: "bill", sourceId: billId }),
        expect.objectContaining({ sourceType: "vendor_debit_note", sourceId: noteId }),
      ])
    );
  });

  it("a bill with a blank vendor_trn and no note: the group return excludes it, the plain one keeps it", async () => {
    const t = await setup();
    const vendorId = await vendor(t, "Member Co", MEMBER_TRN);
    const billId = await bill(t, "Member Co", OUTSIDER_TRN, vendorId);
    await h.sql(`UPDATE vendor_bills SET vendor_trn = '' WHERE id = $1`, [billId]);

    const alone = await compute(t, false);
    expect(alone.boxesFils.box9ExpensesVat).toBe(5000);
    expect(alone.contributions.find((c) => c.sourceId === billId)?.counterpartyTrn).toBe(
      MEMBER_TRN
    );
    const grouped = await compute(t, true);
    expect(grouped.boxesFils.box9ExpensesVat).toBe(0);
    expect(grouped.excluded.intraGroup).toEqual([
      expect.objectContaining({ sourceType: "bill", sourceId: billId }),
    ]);
  });

  it("a standalone debit note takes the vendor's TRN, and is eliminated for a group member", async () => {
    const t = await setup();
    const outsider = await vendor(t, "Outsider Co", OUTSIDER_TRN);
    const member = await vendor(t, "Member Co", MEMBER_TRN);
    const outNote = await note(t, { vendorId: outsider });
    const memNote = await note(t, { vendorId: member });

    const alone = await compute(t, false);
    expect(alone.contributions.find((c) => c.sourceId === outNote)?.counterpartyTrn).toBe(
      OUTSIDER_TRN
    );
    expect(alone.contributions.find((c) => c.sourceId === memNote)?.counterpartyTrn).toBe(
      MEMBER_TRN
    );
    expect(alone.boxesFils.box9ExpensesVat).toBe(-8000);

    const grouped = await compute(t, true);
    expect(grouped.counts.vendorDebitNotes).toBe(1);
    expect(grouped.boxesFils.box9ExpensesVat).toBe(-4000);
    expect(grouped.excluded.intraGroup).toEqual([
      expect.objectContaining({ sourceType: "vendor_debit_note", sourceId: memNote }),
    ]);
  });
});
