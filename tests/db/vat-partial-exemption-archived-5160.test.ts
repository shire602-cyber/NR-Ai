/**
 * T-630: an inactive or archived account 5160 is reused and reactivated by the partial-exemption
 * posting instead of an INSERT that violates UNIQUE(company_id, code).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function resolveAccount(companyId: string) {
  const { withLedgerTx } = await import("../../server/ledger");
  const { irrecoverableVatAccountId } =
    await import("../../server/tax/vat-partial-exemption.service");
  return withLedgerTx((tx) => irrecoverableVatAccountId(companyId, tx));
}

const rows = (companyId: string) =>
  h.sql<{ id: string; is_active: boolean; is_archived: boolean }>(
    `SELECT id, is_active, is_archived FROM accounts WHERE company_id = $1 AND code = '5160'`,
    [companyId]
  );

describe("T-630 irrecoverable input VAT account 5160", () => {
  it("reuses and reactivates an archived, inactive 5160 without a unique violation", async () => {
    const t = await h.createTenant();
    await h.sql(
      `INSERT INTO accounts (company_id, code, name_en, name_ar, type, sub_type, is_active, is_archived)
       VALUES ($1, '5160', 'Old irrecoverable VAT', 'x', 'expense', 'operating_expense', false, true)`,
      [t.company.id]
    );
    const [before] = await rows(t.company.id);
    expect(before.is_archived).toBe(true);

    const id = await resolveAccount(t.company.id);
    expect(id).toBe(before.id);
    const after = await rows(t.company.id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, is_active: true, is_archived: false });
  });

  it("creates 5160 when missing and reuses an active one", async () => {
    const t = await h.createTenant();
    await h.sql(`DELETE FROM accounts WHERE company_id = $1 AND code = '5160'`, [t.company.id]);
    const first = await resolveAccount(t.company.id);
    expect(await rows(t.company.id)).toHaveLength(1);
    expect(await resolveAccount(t.company.id)).toBe(first);
    expect(await rows(t.company.id)).toHaveLength(1);
  });
});
