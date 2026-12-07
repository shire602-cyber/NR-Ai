/**
 * T-664: the hard-coded NR client VAT-group name table applies to NR's own clients only. A client
 * another firm manages (active firm_client_links row for a non-NR firm) that shares a name with an
 * NR client keeps its own VAT period start month in the VAT engine (loadVatCompany, real SQL) and
 * in the compliance calendar; NR's client (no link, or linked to NR) still gets the group month.
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

// NR group 2 (Feb / May / Aug / Nov) client name from the firm's VAT group list.
const GROUP_2_CLIENT = "Noble Gate General Trading";
const cols = {
  trn_vat_number: "100000000000003",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
  created_at: "2025-01-01T00:00:00Z",
};

async function namedClient(): Promise<Tenant> {
  const t = await h.createTenant({ companyColumns: cols });
  await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
    t.company.id,
    GROUP_2_CLIENT,
  ]);
  return t;
}

async function linkToOtherFirm(companyId: string): Promise<void> {
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    [`Other Practice ${randomBytes(3).toString("hex")}`, `other-${randomBytes(4).toString("hex")}`]
  );
  await h.sql(
    `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')`,
    [firm.id, companyId]
  );
}

async function vatPeriodEnds(t: Tenant): Promise<string[]> {
  for (const year of [2026, 2027]) {
    const r = await t.as.post(`/api/companies/${t.company.id}/compliance-calendar/generate`, {
      year,
    });
    expect(r.status, r.text).toBe(200);
  }
  const r = await t.as.get(
    `/api/companies/${t.company.id}/compliance-calendar?from=2026-01-01&to=2027-12-31`
  );
  expect(r.status, r.text).toBe(200);
  return (r.body as Array<Record<string, any>>)
    .filter((x) => x.obligationType === "vat_return")
    .map((x) => String(x.periodEnd));
}

describe("T-664 NR VAT-group override is scoped to NR's clients", () => {
  it("NR's own client (no other firm) keeps the group month in the VAT engine and calendar", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient();
    const { loadVatCompany } = await import("../../server/tax/vat-engine");
    expect((await loadVatCompany(t.company.id)).startMonth).toBe(2);
    expect(await vatPeriodEnds(t)).toEqual(
      expect.arrayContaining(["2026-04-30", "2026-07-31", "2026-10-31"])
    );
  });

  it("another firm's client with the same name uses its own start month everywhere", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient();
    await linkToOtherFirm(t.company.id);
    const { loadVatCompany } = await import("../../server/tax/vat-engine");
    expect((await loadVatCompany(t.company.id)).startMonth).toBe(1);
    const ends = await vatPeriodEnds(t);
    expect(ends).toEqual(expect.arrayContaining(["2026-03-31", "2026-06-30", "2026-09-30"]));
    expect(ends).not.toContain("2026-04-30");
    expect(ends).not.toContain("2026-07-31");
  });
});
