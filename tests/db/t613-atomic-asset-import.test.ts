/**
 * T-613: the bulk fixed-asset import is one transaction. A row that fails (locked period) must
 * leave zero assets and zero journals, and the dry run must predict that failure.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

const header = "assetName,category,purchaseDate,purchaseCost,usefulLifeYears\n";
const csv =
  header +
  "Printer,Computer Equipment,2026-03-15,1500,5\n" +
  "Desk,Furniture,2026-03-20,900,5\n" +
  "Old Van,Vehicles,2025-12-10,40000,5\n";

async function counts(companyId: string) {
  const [e] = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
    [companyId]
  );
  const [a] = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM fixed_assets WHERE company_id = $1`,
    [companyId]
  );
  return { entries: Number(e.n), assets: Number(a.n) };
}

describe("T-613 atomic fixed-asset import", () => {
  it("[T-613] row 3 in a locked period: 0 assets and 0 journals persist; dry run predicts it", async () => {
    const t = await h.createTenant({ name: "FaAtomic" });
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2025-12-31", t.user.id, {
      lockType: "hard",
      lockScope: "month",
    });
    const before = await counts(t.company.id);
    const url = `/api/companies/${t.company.id}/fixed-assets/import`;

    const dry = await t.as.post(url, { csv, openingBalance: true, dryRun: true });
    expect(dry.status, dry.text).toBe(422);
    expect(dry.body.errors.map((e: { row: number }) => e.row)).toEqual([4]);
    expect(await counts(t.company.id)).toEqual(before);

    const real = await t.as.post(url, { csv, openingBalance: true });
    expect(real.status, real.text).toBe(422);
    expect(real.body.code).toBe("IMPORT_INVALID");
    expect(real.body.created).toEqual([]);
    expect(await counts(t.company.id)).toEqual(before);

    // The same file without the locked row imports fully (rows 1 and 2 were not left behind).
    const ok = await t.as.post(url, {
      csv: csv.split("\n").slice(0, 3).join("\n") + "\n",
      openingBalance: true,
    });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.body.created).toHaveLength(2);
    const after = await counts(t.company.id);
    expect(after.assets).toBe(before.assets + 2);
    expect(after.entries).toBe(before.entries + 2);
  });
});
