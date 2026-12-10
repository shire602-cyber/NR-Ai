/**
 * T-1078: disposing of an asset capitalised by a register import with an opening balance must
 * not back-charge depreciation for the months its opening accumulated depreciation already
 * covers (the monthly run's floor, catch-up-window.ts). Ordinary assets stay as they were.
 */
import { afterEach, describe, expect, it } from "vitest";
import { accountByCode, freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

async function importOpening(t: Tenant, method: string, createdAt: string) {
  const r = await t.as.post(`/api/companies/${t.company.id}/fixed-assets/import`, {
    csv: `assetName,category,purchaseDate,purchaseCost,usefulLifeYears,depreciationMethod,accumulatedDepreciation\nLaptop fleet,computers,2024-10-01,20000,5,${method},8000\n`,
    openingBalance: true,
  });
  expect(r.status, r.text).toBe(201);
  const id = r.body.created[0] as string;
  await h.sql(`UPDATE fixed_assets SET created_at = $2::timestamptz WHERE id = $1`, [
    id,
    createdAt,
  ]);
  return id;
}

async function schedule(id: string) {
  return h.sql<{ ym: string; amount: string }>(
    `SELECT period_year || '-' || lpad(period_month::text, 2, '0') AS ym, amount::text
       FROM depreciation_schedules WHERE asset_id = $1 ORDER BY 1`,
    [id]
  );
}

async function net(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n);
}

describe("T-1078 disposal of an opening-balance asset", () => {
  for (const method of ["straight_line", "declining_balance"]) {
    it(`${method}: charges only from the creation month, and the books tie to the fils`, async () => {
      restore = freezeTime("2026-11-20T08:00:00Z");
      const t = await h.createTenant({ name: "T1078" + method });
      const id = await importOpening(t, method, "2026-09-30T08:00:00Z");
      const d = await t.as.post(`/api/fixed-assets/${id}/dispose`, {
        disposalDate: "2026-11-15",
        disposalAmount: 0,
        vatTreatment: "out_of_scope",
      });
      expect(d.status, d.text).toBeLessThan(300);
      const rows = await schedule(id);
      expect(rows.map((r) => r.ym)).toEqual(["2026-09", "2026-10", "2026-11"]);
      const charged = rows.reduce((s, r) => s + Math.round(Number(r.amount) * 100), 0);
      // Cost and accumulated depreciation (opening 8,000 + the 3 months) are fully cleared.
      expect(await net(t, "1230")).toBe(0);
      expect(await net(t, "1240")).toBe(0);
      // Loss = cost - opening accumulated - what was charged since go-live.
      expect(await net(t, "5130")).toBe(2_000_000 - 800_000 - charged);
    });
  }

  it("ordinary asset still catches up from the purchase month", async () => {
    restore = freezeTime("2026-11-20T08:00:00Z");
    const t = await h.createTenant({ name: "T1078ord" });
    const bank = await accountByCode(t, "1020");
    const a = await t.as.post(`/api/companies/${t.company.id}/fixed-assets`, {
      assetName: "Laptop",
      category: "computers",
      purchaseDate: "2026-08-01",
      purchaseCost: 12000,
      salvageValue: 0,
      usefulLifeYears: 1,
      depreciationMethod: "straight_line",
      paymentAccountId: bank.id,
    });
    expect(a.status, a.text).toBe(201);
    const d = await t.as.post(`/api/fixed-assets/${a.body.id}/dispose`, {
      disposalDate: "2026-11-15",
      disposalAmount: 0,
      vatTreatment: "out_of_scope",
    });
    expect(d.status, d.text).toBeLessThan(300);
    expect((await schedule(a.body.id)).map((r) => r.ym)).toEqual([
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
    ]);
  });
});

describe("T-1078 VAT on a disposal sale", () => {
  async function sellable(t: Tenant) {
    const bank = await accountByCode(t, "1020");
    const a = await t.as.post(`/api/companies/${t.company.id}/fixed-assets`, {
      assetName: "Desk",
      category: "furniture",
      purchaseDate: "2026-08-01",
      purchaseCost: 6000,
      salvageValue: 0,
      usefulLifeYears: 5,
      depreciationMethod: "straight_line",
      paymentAccountId: bank.id,
    });
    expect(a.status, a.text).toBe(201);
    return { id: a.body.id as string, bank };
  }

  it("a company without a TRN gets no VAT by default, and standard-rated is refused", async () => {
    restore = freezeTime("2026-11-20T08:00:00Z");
    const t = await h.createTenant({ name: "T1078novat" });
    await h.sql(`UPDATE companies SET trn_vat_number = NULL, emirate = 'dubai' WHERE id = $1`, [
      t.company.id,
    ]);
    const { id, bank } = await sellable(t);
    const refused = await t.as.post(`/api/fixed-assets/${id}/dispose`, {
      disposalDate: "2026-11-15",
      disposalAmount: 1000,
      proceedsAccountId: bank.id,
      vatTreatment: "standard",
    });
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("DISPOSAL_VAT_NOT_REGISTERED");
    const ok = await t.as.post(`/api/fixed-assets/${id}/dispose`, {
      disposalDate: "2026-11-15",
      disposalAmount: 1000,
      proceedsAccountId: bank.id,
    });
    expect(ok.status, ok.text).toBeLessThan(300);
    expect(await net(t, "2020")).toBe(0);
  });

  it("a registered company still gets 5% output VAT by default", async () => {
    restore = freezeTime("2026-11-20T08:00:00Z");
    const t = await h.createTenant({
      name: "T1078vat",
      companyColumns: { trn_vat_number: "100000000000003", emirate: "dubai" },
    });
    const { id, bank } = await sellable(t);
    const ok = await t.as.post(`/api/fixed-assets/${id}/dispose`, {
      disposalDate: "2026-11-15",
      disposalAmount: 1000,
      proceedsAccountId: bank.id,
    });
    expect(ok.status, ok.text).toBeLessThan(300);
    expect(await net(t, "2020")).toBe(-5000);
  });
});
