/**
 * T-1069: confirm Gemini audit VAT findings with failing tests first.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function vatTenant() {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
}

/*
 * Finding 1 is CONFIRMED (on the base this exact flow answers 409
 * VAT_SETTLEMENT_RECONCILIATION_REQUIRED for ever after filing) but NOT fixed here: the
 * settlement must put the non-ledger adjustment on some account, and no document in docs/ says
 * which one. This pins the present refusal (the books stay untouched) until that is decided.
 */
describe("T-1069 finding 1: settlement of a return with an input adjustment on a zero-ledger side", () => {
  it("still refuses (409) until the adjustment settlement treatment is decided", async () => {
    const t = await vatTenant();
    const inv = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Acme LLC",
      customerTrn: "100000000000011",
      date: "2026-02-01",
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Job", quantity: 1, unitPrice: 2000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    expect(
      (await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" })).status
    ).toBe(200);
    const adj = await t.as.post(`${base(t)}/vat/adjustments`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
      kind: "input_correction",
      amount: 200,
      vatAmount: 10,
      reason: "Pre-registration input VAT claim",
    });
    expect(adj.status, adj.text).toBeLessThan(300);
    const gen = await t.as.post(`${base(t)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(gen.status, gen.text).toBe(201);
    const sub = await t.as.post(`/api/vat-returns/${gen.body.id}/submit`, {
      ftaReferenceNumber: "FTA-1",
    });
    expect(sub.status, sub.text).toBe(200);
    const bank = await accountByCode(t, "1020");
    const paid = await t.as.post(`/api/vat-returns/${gen.body.id}/settlement`, {
      date: "2026-04-20",
      paymentAccountId: bank.id,
    });
    expect(paid.status, paid.text).toBe(409);
    expect(paid.body.code).toBe("VAT_SETTLEMENT_RECONCILIATION_REQUIRED");
  });
});

describe("T-1069 finding 2: bill approved before VAT registration", () => {
  it("does not claim input VAT in Box 9 that the posting left in the expense", async () => {
    const t = await h.createTenant({
      companyColumns: {
        trn_vat_number: null,
        tax_registration_type: "Non-registered",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    const bill = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Supplier LLC",
      vendor_trn: "100000000000029",
      bill_number: "B-PREREG-1",
      bill_date: "2026-02-10",
      due_date: "2026-12-31",
      line_items: [{ description: "Supplies", quantity: 1, unit_price: 400, vat_rate: 5 }],
    });
    expect(bill.status, bill.text).toBe(200);
    expect((await t.as.post(`/api/bills/${bill.body.id}/approve`, {})).status).toBe(200);
    const inputGl = await h.sql<{ n: string }>(
      `SELECT COALESCE(SUM(jl.debit - jl.credit),0)::text AS n FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND a.code = '1050'`,
      [t.company.id]
    );
    expect(Number(inputGl[0].n)).toBe(0);
    // The company registers afterwards, effective from before the bill (or with no date).
    await h.sql(
      `UPDATE companies SET tax_registration_type = 'Registered', trn_vat_number = '100000000000003' WHERE id = $1`,
      [t.company.id]
    );
    const r = await t.as.get(`${base(t)}/vat/compute?from=2026-01-01&to=2026-03-31&detail=true`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.boxes.box13RecoverableTax).toBe(0);
    expect(r.body.reconciliation.hasUnexplainedDifference).toBe(false);
  });
});

async function vatGroup() {
  const col = {
    emirate: "dubai",
    vat_filing_frequency: "Quarterly",
    vat_period_start_month: 1,
  };
  const rep = await h.createTenant({
    name: "T1069 Rep",
    companyColumns: { trn_vat_number: "100000000000003", ...col },
  });
  const member = await h.createTenant({
    name: "T1069 Member",
    companyColumns: { trn_vat_number: "100555666700003", ...col },
  });
  const [group] = await h.sql<{ id: string }>(
    `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
     VALUES ($1, 'Group Co', '100000000000029', $2) RETURNING id`,
    [rep.company.id, rep.user.id]
  );
  for (const c of [rep.company.id, member.company.id]) {
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      group.id,
      c,
    ]);
  }
  await h.sql(
    `INSERT INTO audit_logs (company_id, user_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, 'vat.group.upsert', 'vat_group', $3, $4)`,
    [
      rep.company.id,
      rep.user.id,
      group.id,
      JSON.stringify({
        after: {
          name: "Group Co",
          groupTrn: "100000000000029",
          members: [rep.company.id, member.company.id].map((m) => m.toLowerCase()).sort(),
          memberAuthority: "settings.company",
        },
      }),
    ]
  );
  return { rep, member };
}

describe("T-1069 finding 3: a non-representative VAT group member cannot file its own return", () => {
  it("refuses generate for a member and still lets the representative file", async () => {
    const { rep, member } = await vatGroup();
    const own = await member.as.post(`${base(member)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(own.status, own.text).toBe(409);
    expect(own.body.code).toBe("VAT_GROUP_MEMBER_CANNOT_FILE");
    const group = await rep.as.post(`${base(rep)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(group.status, group.text).toBe(201);
  });
});

describe("T-1069 finding 4: group return exports carry the group TRN", () => {
  it("exports the group's TRN and name, not the representative's", async () => {
    const { rep } = await vatGroup();
    const gen = await rep.as.post(`${base(rep)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(gen.status, gen.text).toBe(201);
    const csv = await rep.as.get(`/api/vat-returns/${gen.body.id}/export?format=csv`);
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("100000000000029");
    expect(csv.text).not.toContain("100000000000003");
  });
});
