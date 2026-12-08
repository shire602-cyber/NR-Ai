/**
 * T-771: the VAT engine reads vendor_debit_notes.recoverable_vat_amount, the GL holds the 1050
 * lines actually posted. The control-account VAT tie lists, per debit note, where the two differ.
 * A clean note passes; a note whose stored recoverable VAT differs from its 1050 lines is reported
 * with its document, both figures and the difference; a voided note is not. No VAT 201 figure
 * moves (Box 9 stays the engine's).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const FROM = "2026-01-01";
const TO = "2026-03-31";
const DATE = "2026-01-20";

async function seedNote(
  t: Tenant,
  number: string,
  opts: { recoverable: number; vat1050Fils: number; status?: string }
) {
  const { postJournal, withLedgerTx } = await import("../../server/ledger");
  const ap = await accountByCode(t, "2010");
  const vat = await accountByCode(t, "1050");
  const [exp] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND code LIKE '5%'
       AND is_vat_account IS NOT TRUE ORDER BY code LIMIT 1`,
    [t.company.id]
  );
  const noteId = randomUUID();
  await h.sql(
    `INSERT INTO vendor_debit_notes (id, company_id, vendor_name, debit_note_number, note_date,
        subtotal, vat_amount, total_amount, status, recoverable_vat_amount)
     VALUES ($1, $2, 'Supplier LLC', $3, $4::timestamp, 100, 5, 105, $5, $6)`,
    [noteId, t.company.id, number, `${DATE}T00:00:00.000Z`, opts.status ?? "open", opts.recoverable]
  );
  await withLedgerTx((tx) =>
    postJournal(
      {
        companyId: t.company.id,
        date: DATE,
        memo: "Debit note",
        status: "posted",
        source: "vendor_debit_note",
        sourceId: noteId,
        idempotencyKey: `vendor_debit_note:${noteId}`,
        lines: [
          { accountId: ap.id, debitFils: 10500, controlLeg: "payables" },
          { accountId: exp.id, creditFils: 10500 - opts.vat1050Fils, controlLeg: "any" as const },
          { accountId: vat.id, creditFils: opts.vat1050Fils, systemVat: true },
        ],
      },
      { actorId: t.user.id, tx }
    )
  );
  return noteId;
}

describe("T-771 debit-note VAT engine vs GL tie", () => {
  it("reports a note whose stored recoverable VAT differs from its 1050 lines, not a clean one", async () => {
    const t = await h.createTenant({
      name: "T771 drift",
      companyColumns: {
        trn_vat_number: "100000000000003",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    const clean = await seedNote(t, "DN-CLEAN", { recoverable: 5, vat1050Fils: 500 });
    const drifted = await seedNote(t, "DN-DRIFT", { recoverable: 5, vat1050Fils: 300 });
    const voided = await seedNote(t, "DN-VOID", {
      recoverable: 5,
      vat1050Fils: 100,
      status: "void",
    });

    const { controlAccountTies } =
      await import("../../server/services/control-account-ties.service");
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const ties = await controlAccountTies(t.company.id, FROM, TO);
    const vatTie = ties.find((x) => x.key === "vat");
    expect(vatTie).toBeDefined();
    const drift = vatTie!.sourceDrift ?? [];
    expect(drift.map((d) => d.sourceId)).toEqual([drifted]);
    expect(drift.map((d) => d.sourceId)).not.toContain(clean);
    expect(drift.map((d) => d.sourceId)).not.toContain(voided);
    expect(drift[0]).toMatchObject({
      sourceType: "vendor_debit_note",
      reference: "DN-DRIFT",
      engineInputVat: 5,
      glInputVat: 3,
      difference: -2,
    });

    // The check changes no VAT 201 figure: Box 9 VAT is the two live notes at the engine's 5 each.
    const vat = await computeVat201({
      companyId: t.company.id,
      from: FROM,
      to: TO,
      allowIncomplete: true,
    });
    expect(vat.boxesFils.box9ExpensesVat).toBe(-1000);
  });

  it("a company with only a clean note reports no drift", async () => {
    const t = await h.createTenant({
      name: "T771 clean",
      companyColumns: {
        trn_vat_number: "100000000000003",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    await seedNote(t, "DN-OK", { recoverable: 5, vat1050Fils: 500 });
    const { controlAccountTies } =
      await import("../../server/services/control-account-ties.service");
    const vatTie = (await controlAccountTies(t.company.id, FROM, TO)).find((x) => x.key === "vat");
    expect(vatTie?.sourceDrift).toEqual([]);
  });
  it("a foreign-currency, partly recoverable note created through the service shows no drift", async () => {
    const t = await h.createTenant({
      name: "T771 usd",
      companyColumns: {
        trn_vat_number: "100000000000003",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    const day = dubaiIso(new Date(Date.now() - 20 * 86_400_000));
    const url = `/api/companies/${t.company.id}`;
    const rate = await t.as.post(`${url}/exchange-rates`, {
      fromCurrency: "USD",
      rate: 3.6725,
      effectiveDate: dubaiIso(new Date(Date.now() - 40 * 86_400_000)),
    });
    expect(rate.status, rate.text).toBeLessThan(300);
    const bill = await t.as.post(`${url}/bills`, {
      vendor_name: "Supplier",
      bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
      bill_date: day,
      due_date: "2026-12-31",
      currency: "USD",
      recoverable_vat_percent: 50,
      line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(bill.status, bill.text).toBe(200);
    expect((await t.as.post(`/api/bills/${bill.body.id}/approve`, {})).status).toBe(200);
    const note = await t.as.post(`${url}/debit-notes`, {
      bill_id: bill.body.id,
      note_date: day,
      currency: "USD",
      reason: "Return",
      lines: [{ description: "Return", amount: 800, vat_rate: 5 }],
    });
    expect(note.status, note.text).toBe(201);

    const { controlAccountTies } =
      await import("../../server/services/control-account-ties.service");
    const from = dubaiIso(new Date(Date.now() - 30 * 86_400_000));
    const to = dubaiIso(new Date(Date.now() + 86_400_000));
    const vatTie = (await controlAccountTies(t.company.id, from, to)).find((x) => x.key === "vat");
    expect(vatTie).toBeDefined();
    expect(vatTie!.sourceDrift).toEqual([]);
    // Not vacuous: the note did reverse input VAT (half of 40 USD at 3.6725 = 73.45).
    const [gl] = await h.sql<{ c: string }>(
      `SELECT COALESCE(SUM(jl.credit), 0)::text AS c FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.source = 'vendor_debit_note' AND a.code = '1050'`,
      [t.company.id]
    );
    expect(Number(gl.c)).toBeCloseTo(73.45, 2);
  });
});
