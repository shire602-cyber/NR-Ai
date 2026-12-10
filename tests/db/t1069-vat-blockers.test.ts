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

async function glBalance(t: Tenant, code: string) {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n) / 100;
}

async function fileQuarter(t: Tenant) {
  const gen = await t.as.post(`${base(t)}/vat-returns/generate`, {
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
  });
  expect(gen.status, gen.text).toBe(201);
  const sub = await t.as.post(`/api/vat-returns/${gen.body.id}/submit`, {
    ftaReferenceNumber: "FTA-1",
  });
  expect(sub.status, sub.text).toBe(200);
  return gen.body.id as string;
}

async function settle(t: Tenant, id: string) {
  const bank = await accountByCode(t, "1020");
  return t.as.post(`/api/vat-returns/${id}/settlement`, {
    date: "2026-04-20",
    paymentAccountId: bank.id,
  });
}

async function saleAndBill(t: Tenant, withSale: boolean, withBill: boolean) {
  if (withSale) {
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
  }
  if (withBill) {
    const bill = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Supplier LLC",
      vendor_trn: "100000000000029",
      bill_number: "B-1069",
      bill_date: "2026-03-10",
      due_date: "2026-12-31",
      line_items: [{ description: "Supplies", quantity: 1, unit_price: 2000, vat_rate: 5 }],
    });
    expect(bill.status, bill.text).toBe(200);
    expect((await t.as.post(`/api/bills/${bill.body.id}/approve`, {})).status).toBe(200);
  }
}

// Finding 1 is confirmed: on the base a return carrying an adjustment with no ledger side either
// answered a permanent generic 409 or (same sign) over-cleared 1050. Settlement now refuses
// every such return with one specific code and posts nothing.
describe("T-1069 finding 1: settlement of a return carrying an adjustment not in the ledger", () => {
  it("refuses a 100 VAT bill plus an input_correction, posts nothing, leaves 1050 alone", async () => {
    const t = await vatTenant();
    await saleAndBill(t, false, true);
    const adj = await t.as.post(`${base(t)}/vat/adjustments`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
      kind: "input_correction",
      amount: 200,
      vatAmount: 10,
      reason: "Pre-registration input VAT claim",
    });
    expect(adj.status, adj.text).toBeLessThan(300);
    const id = await fileQuarter(t);
    const before = await glBalance(t, "1050");
    expect(before).toBe(100);
    const paid = await settle(t, id);
    expect(paid.status, paid.text).toBe(409);
    expect(paid.body.code).toBe("VAT_SETTLEMENT_ADJUSTMENT_NOT_IN_LEDGER");
    expect(paid.body.details).toBeUndefined();
    const journals = await h.sql(
      `SELECT 1 FROM journal_entries WHERE company_id = $1 AND source = 'vat_return_settlement'`,
      [t.company.id]
    );
    expect(journals).toEqual([]);
    expect(await glBalance(t, "1050")).toBe(before);
  });

  it("refuses an overridden return whose output VAT exceeds the ledger", async () => {
    const t = await vatTenant();
    await saleAndBill(t, true, false);
    const bank = await accountByCode(t, "1020");
    const output = await accountByCode(t, "2020");
    const { postJournal } = await import("../../server/ledger");
    // A reviewed ledger-only movement leaves 2020 at 60 while the return reports 100.
    await postJournal(
      {
        companyId: t.company.id,
        date: "2026-02-05",
        source: "invoice",
        status: "posted",
        lines: [
          { accountId: output.id, debitFils: 4000, systemVat: true },
          { accountId: bank.id, creditFils: 4000 },
        ],
      },
      { actorId: t.user.id }
    );
    const gen = await t.as.post(`${base(t)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(gen.status, gen.text).toBe(201);
    const ready = await t.as.post(`/api/vat-returns/${gen.body.id}/ready`, {
      overrideReason: "Reviewed the ledger-only VAT movement",
    });
    expect(ready.status, ready.text).toBe(200);
    const sub = await t.as.post(`/api/vat-returns/${gen.body.id}/submit`, {
      ftaReferenceNumber: "FTA-O",
    });
    expect(sub.status, sub.text).toBe(200);
    const before = await glBalance(t, "2020");
    const paid = await settle(t, gen.body.id);
    expect(paid.status, paid.text).toBe(409);
    expect(paid.body.code).toBe("VAT_SETTLEMENT_ADJUSTMENT_NOT_IN_LEDGER");
    expect(await glBalance(t, "2020")).toBe(before);
  });

  it("still settles a normal return", async () => {
    const t = await vatTenant();
    await saleAndBill(t, true, true);
    const paid = await settle(t, await fileQuarter(t));
    expect(paid.status, paid.text).toBe(201);
    expect(await glBalance(t, "1050")).toBe(0);
    expect(await glBalance(t, "2020")).toBe(0);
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

// T-1091: a bill that mixes reverse-charge lines with ordinary supplier-VAT lines, posted while
// the company was not VAT registered, must not claim supplier VAT in Box 9 once the registration
// date moves back: the posting left that VAT in the expense, so recoverable base is stored as 0.
describe("T-1091: mixed reverse-charge and supplier-VAT bill posted before registration", () => {
  async function unregistered() {
    return h.createTenant({
      companyColumns: {
        trn_vat_number: null,
        tax_registration_type: "Non-registered",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
  }
  async function postBill(t: Tenant, number: string, lines: Array<Record<string, unknown>>) {
    const bill = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Supplier LLC",
      vendor_trn: "100000000000029",
      bill_number: number,
      bill_date: "2026-02-10",
      due_date: "2026-12-31",
      line_items: lines,
    });
    expect(bill.status, bill.text).toBe(200);
    expect((await t.as.post(`/api/bills/${bill.body.id}/approve`, {})).status).toBe(200);
    return bill.body.id as string;
  }
  async function register(t: Tenant) {
    await h.sql(
      `UPDATE companies SET tax_registration_type = 'Registered', trn_vat_number = '100000000000003' WHERE id = $1`,
      [t.company.id]
    );
  }
  async function boxes(t: Tenant) {
    const r = await t.as.get(`${base(t)}/vat/compute?from=2026-01-01&to=2026-03-31&detail=true`);
    expect(r.status, r.text).toBe(200);
    return r.body.boxes as Record<string, number>;
  }
  const std = { description: "Supplies", quantity: 1, unit_price: 400, vat_rate: 5 };
  const rc = {
    description: "Foreign ads",
    quantity: 1,
    unit_price: 2000,
    vat_rate: 5,
    vat_supply_type: "reverse_charge",
  };

  async function stored(id: string) {
    const r = await h.sql<{ b: string | null }>(
      `SELECT recoverable_vat_base::text AS b FROM vendor_bills WHERE id = $1`,
      [id]
    );
    return r[0].b;
  }
  const pick = (b: Record<string, number>) => ({
    box3: b.box3ReverseChargeVat,
    box9: b.box9ExpensesVat,
    box10: b.box10ReverseChargeVat,
    box13: b.box13RecoverableTax,
  });

  it("mixed bill: base 0, and after registration Box 3 and 10 are the same as two separate bills", async () => {
    const t = await unregistered();
    const id = await postBill(t, "B-MIX-1", [std, rc]);
    expect(await glBalance(t, "1050")).toBe(0);
    expect(await glBalance(t, "2020")).toBe(0);
    expect(await stored(id)).toBe("0.00");
    await register(t);
    const r = await t.as.get(`${base(t)}/vat/compute?from=2026-01-01&to=2026-03-31&detail=true`);
    expect(pick(r.body.boxes)).toEqual({ box3: 100, box9: 0, box10: 100, box13: 100 });
  });

  const modes = {
    backdated: `tax_registration_type = 'Registered', trn_vat_number = '100000000000003', tax_registration_date = '2026-01-01T00:00:00Z'`,
    "Standard, no date": `tax_registration_type = 'Standard', trn_vat_number = '100000000000003'`,
  } as const;
  const shapes = {
    mixed: { lines: [std, rc], before: [100, 0, 100, 100], after: [100, 20, 100, 120] },
    "all reverse charge": { lines: [rc], before: [100, 0, 100, 100], after: [100, 0, 100, 100] },
    "all supplier VAT": { lines: [std], before: [0, 0, 0, 0], after: [0, 20, 0, 20] },
  } as const;
  const asBoxes = (v: readonly number[]) => ({ box3: v[0], box9: v[1], box10: v[2], box13: v[3] });
  for (const [mode, setSql] of Object.entries(modes)) {
    for (const [shape, spec] of Object.entries(shapes)) {
      it(`matrix, ${mode}, ${shape}: approved before registration`, async () => {
        const t = await unregistered();
        await postBill(t, "B-M-1", [...spec.lines]);
        await h.sql(`UPDATE companies SET ${setSql} WHERE id = $1`, [t.company.id]);
        expect(pick(await boxes(t))).toEqual(asBoxes(spec.before));
      });
      it(`matrix, ${mode}, ${shape}: approved after registration`, async () => {
        const t = await unregistered();
        await h.sql(`UPDATE companies SET ${setSql} WHERE id = $1`, [t.company.id]);
        await postBill(t, "B-M-2", [...spec.lines]);
        expect(pick(await boxes(t))).toEqual(asBoxes(spec.after));
      });
    }
  }

  const backdate = modes.backdated;
  async function mixedThenRegistered(opts: Record<string, unknown> = {}) {
    const t = await h.createTenant({
      companyColumns: {
        trn_vat_number: null,
        tax_registration_type: "Non-registered",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
        ...opts,
      },
    });
    const id = await postBill(t, "B-MIX-X", [std, rc]);
    await h.sql(`UPDATE companies SET ${backdate} WHERE id = $1`, [t.company.id]);
    return { t, id };
  }
  const reference = { box3: 100, box9: 0, box10: 100, box13: 100 };

  it("a registered mixed bill fully blocked by a category rule keeps Box 10 at 0 (it has a 2020 line)", async () => {
    const t = await vatTenant();
    const bl = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Supplier LLC",
      vendor_trn: "100000000000029",
      bill_number: "B-BL",
      bill_date: "2026-02-10",
      due_date: "2026-12-31",
      category: "Entertainment",
      line_items: [std, rc],
    });
    expect(bl.status, bl.text).toBe(200);
    expect((await t.as.post(`/api/bills/${bl.body.id}/approve`, {})).status).toBe(200);
    expect(await stored(bl.body.id)).toBe("0.00");
    expect(await glBalance(t, "1050")).toBe(0);
    expect(await glBalance(t, "2020")).toBe(-100);
    expect(pick(await boxes(t))).toEqual({ box3: 100, box9: 0, box10: 0, box13: 0 });
  });

  it("a bill dated before the registration date is excluded; the T-555 warning still reads it", async () => {
    const t = await unregistered();
    await postBill(t, "B-PRE", [std, rc]);
    await h.sql(
      `UPDATE companies SET tax_registration_type = 'Registered', trn_vat_number = '100000000000003',
         tax_registration_date = '2026-02-28T20:00:00Z' WHERE id = $1`,
      [t.company.id]
    );
    const r = await t.as.get(`${base(t)}/vat/compute?from=2026-01-01&to=2026-03-31&detail=true`);
    expect(r.status, r.text).toBe(200);
    expect(pick(r.body.boxes)).toEqual({ box3: 0, box9: 0, box10: 0, box13: 0 });
    const w = r.body.issues.find(
      (i: { code: string }) => i.code === "VAT_PRE_REGISTRATION_EXCLUDED"
    );
    expect(w?.message).toContain("input VAT up to 120.00");
  });

  it("a mixed bill revised after registration re-posts and the boxes tie to the ledger", async () => {
    const { t, id } = await mixedThenRegistered();
    const rev = await t.as.post(`/api/bills/${id}/revise`, {
      reason: "Supplier corrected the invoice",
      line_items: [std, rc],
    });
    expect(rev.status, rev.text).toBe(200);
    expect(await stored(id)).toBeNull();
    expect(await glBalance(t, "1050")).toBe(120);
    expect(await glBalance(t, "2020")).toBe(-100);
    const r = await t.as.get(`${base(t)}/vat/compute?from=2026-01-01&to=2026-03-31&detail=true`);
    expect(pick(r.body.boxes)).toEqual({ box3: 100, box9: 20, box10: 100, box13: 120 });
    expect(r.body.reconciliation.hasUnexplainedDifference).toBe(false);
  });

  it("voiding the mixed bill takes every box back to 0", async () => {
    const { t, id } = await mixedThenRegistered();
    expect((await t.as.post(`/api/bills/${id}/void`, { reason: "Duplicate" })).status).toBe(200);
    expect(pick(await boxes(t))).toEqual({ box3: 0, box9: 0, box10: 0, box13: 0 });
  });

  it("a debit note on the mixed bill is refused and changes no box", async () => {
    const { t, id } = await mixedThenRegistered();
    const dn = await t.as.post(`${base(t)}/debit-notes`, {
      bill_id: id,
      note_date: "2026-03-01",
      reason: "Price reduction",
      lines: [{ description: "Supplies", amount: 400, vat_rate: 5 }],
    });
    expect(dn.status, dn.text).toBe(422);
    expect(dn.body.code).toBe("DEBIT_NOTE_MIXED_BILL_VAT");
    expect(pick(await boxes(t))).toEqual(reference);
  });

  it("a partial-exemption company gets the same boxes before apportionment", async () => {
    const { t } = await mixedThenRegistered({ partial_exemption_enabled: true });
    expect(pick(await boxes(t))).toEqual(reference);
  });

  it("an AED bill on foreign-currency (USD) books is filed at its own AED figures", async () => {
    const t = await h.createTenant({
      companyColumns: {
        trn_vat_number: null,
        tax_registration_type: "Non-registered",
        base_currency: "USD",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    const ab = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Supplier LLC",
      vendor_trn: "100000000000029",
      bill_number: "B-AED",
      bill_date: "2026-02-10",
      due_date: "2026-12-31",
      currency: "AED",
      exchange_rate: 0.27,
      line_items: [std, rc],
    });
    expect(ab.status, ab.text).toBe(200);
    expect((await t.as.post(`/api/bills/${ab.body.id}/approve`, {})).status).toBe(200);
    await h.sql(`UPDATE companies SET ${backdate} WHERE id = $1`, [t.company.id]);
    expect(pick(await boxes(t))).toEqual(reference);
  });

  it("marking the return ready without a reason is still 409 VAT_RECONCILIATION_DIFFERENCE", async () => {
    const { t } = await mixedThenRegistered();
    const gen = await t.as.post(`${base(t)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(gen.status, gen.text).toBe(201);
    const ready = await t.as.post(`/api/vat-returns/${gen.body.id}/ready`, {});
    expect(ready.status, ready.text).toBe(409);
    expect(ready.body.code).toBe("VAT_RECONCILIATION_DIFFERENCE");
  });

  it("a mixed bill posted while registered is unchanged: null base, 1050 and 2020 posted", async () => {
    const t = await vatTenant();
    const id = await postBill(t, "B-MIX-2", [std, rc]);
    expect(await stored(id)).toBeNull();
    expect(await glBalance(t, "1050")).toBe(120);
    expect(await glBalance(t, "2020")).toBe(-100);
    expect(pick(await boxes(t))).toEqual({ box3: 100, box9: 20, box10: 100, box13: 120 });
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
    expect(own.body.details).toBeUndefined();
    expect(own.text).not.toContain(rep.company.id);
    const group = await rep.as.post(`${base(rep)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(group.status, group.text).toBe(201);
  });
});

describe("T-1069 finding 4: group return exports carry the group TRN", () => {
  async function groupReturn() {
    const { rep } = await vatGroup();
    const inv = await rep.as.post(`${base(rep)}/invoices`, {
      customerName: "Acme LLC",
      date: "2026-02-01",
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Job", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    expect(
      (await rep.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" })).status
    ).toBe(200);
    const gen = await rep.as.post(`${base(rep)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(gen.status, gen.text).toBe(201);
    return { rep, id: gen.body.id as string };
  }

  it("exports the group's TRN, not the representative's, for a draft", async () => {
    const { rep, id } = await groupReturn();
    const csv = await rep.as.get(`/api/vat-returns/${id}/export?format=csv`);
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("100000000000029");
    expect(csv.text).not.toContain("100000000000003");
  });

  it("keeps the TRN frozen at filing when the group TRN changes later", async () => {
    const { rep, id } = await groupReturn();
    const sub = await rep.as.post(`/api/vat-returns/${id}/submit`, {
      ftaReferenceNumber: "FTA-G",
      filedOn: "2026-04-20",
    });
    expect(sub.status, sub.text).toBe(200);
    await h.sql(
      `UPDATE vat_groups SET group_trn = '100000000000037' WHERE representative_company_id = $1`,
      [rep.company.id]
    );
    const csv = await rep.as.get(`/api/vat-returns/${id}/export?format=csv`);
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("100000000000029");
    expect(csv.text).not.toContain("100000000000037");
  });
});

describe("T-1069 group partial exemption", () => {
  it("blocks the group return when a member is partially exempt, but previews", async () => {
    const { rep, member } = await vatGroup();
    await h.sql(`UPDATE companies SET partial_exemption_enabled = true WHERE id = $1`, [
      member.company.id,
    ]);
    const gen = await rep.as.post(`${base(rep)}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(gen.status, gen.text).toBe(422);
    expect(gen.body.code).toBe("VAT_GROUP_PARTIAL_EXEMPTION_UNSUPPORTED");
    const preview = await rep.as.get(`${base(rep)}/vat/compute?from=2026-01-01&to=2026-03-31`);
    expect(preview.status, preview.text).toBe(200);
  });
});

describe("T-1069 group settlement with offsetting member adjustments", () => {
  it("refuses although the group's adjustments net to zero", async () => {
    const { rep, member } = await vatGroup();
    const sale = await rep.as.post(`${base(rep)}/invoices`, {
      customerName: "Acme LLC",
      date: "2026-02-01",
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Job", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(sale.status, sale.text).toBe(200);
    expect(
      (await rep.as.patch(`/api/invoices/${sale.body.id}/status`, { status: "sent" })).status
    ).toBe(200);
    const period = { periodStart: "2026-01-01", periodEnd: "2026-03-31" };
    const refund = await rep.as.post(`${base(rep)}/vat/adjustments`, {
      ...period,
      kind: "tourist_refund",
      amount: 200,
      vatAmount: 10,
      reason: "Tourist refunds",
    });
    expect(refund.status, refund.text).toBeLessThan(300);
    const correction = await member.as.post(`${base(member)}/vat/adjustments`, {
      ...period,
      kind: "output_correction",
      amount: 200,
      vatAmount: 10,
      reason: "Output correction",
    });
    expect(correction.status, correction.text).toBeLessThan(300);
    const gen = await rep.as.post(`${base(rep)}/vat-returns/generate`, period);
    expect(gen.status, gen.text).toBe(201);
    const sub = await rep.as.post(`/api/vat-returns/${gen.body.id}/submit`, {
      ftaReferenceNumber: "FTA-GS",
      filedOn: "2026-04-20",
    });
    expect(sub.status, sub.text).toBe(200);
    const paid = await settle(rep, gen.body.id);
    expect(paid.status, paid.text).toBe(409);
    expect(paid.body.code).toBe("VAT_SETTLEMENT_ADJUSTMENT_NOT_IN_LEDGER");
  });
});
