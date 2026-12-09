/**
 * T-770: a stand-alone supplier debit note records at posting whether input VAT was recoverable
 * (vendor_debit_notes.vat_registered_at_posting). When the company later becomes non-registered the
 * T-696 audit must not flag the note's correct 1050 credit, and the VAT 201 figures stay the same.
 * A legacy row (NULL snapshot) keeps the old rule: it reads the company's current registration.
 */
import { describe, expect, it } from "vitest";
import { findAffectedNotes, type Q } from "../../scripts/ops/t696-queries";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const q: Q = { query: async (text, params) => ({ rows: await h.sql(text, params) }) };

async function vat201(t: Tenant) {
  const { computeVat201, loadVatCompany } = await import("../../server/tax/vat-engine");
  const { periodContaining } = await import("../../server/tax/vat-periods");
  const company = await loadVatCompany(t.company.id);
  const p = periodContaining("2026-11-10", company.frequency, company.startMonth);
  const r = await computeVat201({ companyId: t.company.id, ...p, allowIncomplete: true });
  return r.boxes;
}

async function postStandalone(t: Tenant, number: string) {
  const exp = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND code LIKE '5%'
       AND is_vat_account IS NOT TRUE ORDER BY code LIMIT 1`,
    [t.company.id]
  );
  const res = await t.as.post(`/api/companies/${t.company.id}/debit-notes`, {
    vendor_name: "Supplier LLC",
    debit_note_number: number,
    note_date: "2026-11-10",
    reason: "T-770",
    lines: [{ description: "Return", amount: 100, vat_rate: 5, account_id: exp[0].id }],
  });
  expect(res.status, res.text).toBeLessThan(300);
  return res.body.id as string;
}

async function snapshot(id: string) {
  const [r] = await h.sql<{ s: boolean | null }>(
    `SELECT vat_registered_at_posting AS s FROM vendor_debit_notes WHERE id = $1`,
    [id]
  );
  return r.s;
}

describe("T-770 debit note VAT registration snapshot", () => {
  it("a note posted while registered is not flagged once the company turns non-registered; VAT 201 unchanged", async () => {
    const t = await h.createTenant();
    const id = await postStandalone(t, "DN-770-A");
    expect(await snapshot(id)).toBe(true);
    const [vatLine] = await h.sql<{ fils: string }>(
      `SELECT COALESCE(SUM(ROUND(jl.credit*100) - ROUND(jl.debit*100)), 0)::text AS fils
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.source_id = $2 AND a.code = '1050'`,
      [t.company.id, id]
    );
    expect(vatLine.fils).toBe("500");
    const before = await vat201(t);

    await h.sql(
      `UPDATE companies SET trn_vat_number = NULL, tax_registration_type = 'Non-registered'
        WHERE id = $1`,
      [t.company.id]
    );
    expect(await findAffectedNotes(q, "unregistered", t.company.id)).toEqual([]);
    expect(await findAffectedNotes(q, "bill_recovered", t.company.id)).toEqual([]);
    expect(await vat201(t)).toEqual(before);
  });

  it("a note posted while non-registered records false and is listed", async () => {
    const t = await h.createTenant({
      companyColumns: { trn_vat_number: null, tax_registration_type: "Non-registered" },
    });
    const id = await postStandalone(t, "DN-770-B");
    expect(await snapshot(id)).toBe(false);
    // Nothing reached 1050 at posting, so there is nothing to list.
    expect(await findAffectedNotes(q, "unregistered", t.company.id)).toEqual([]);
  });

  it("a legacy NULL row keeps the current-setting behaviour", async () => {
    const t = await h.createTenant();
    const id = await postStandalone(t, "DN-770-C");
    await h.sql(`UPDATE vendor_debit_notes SET vat_registered_at_posting = NULL WHERE id = $1`, [
      id,
    ]);
    expect(await findAffectedNotes(q, "unregistered", t.company.id)).toEqual([]);
    await h.sql(
      `UPDATE companies SET trn_vat_number = NULL, tax_registration_type = 'Non-registered'
        WHERE id = $1`,
      [t.company.id]
    );
    const found = await findAffectedNotes(q, "unregistered", t.company.id);
    expect(found.map((n) => n.noteId)).toEqual([id]);
    expect(found[0].vat1050Fils).toBe(500);
  });
});
