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
  "Old Van,Vehicles,2025-12-10,40000,5\n" +
  "Desk,Furniture,2026-03-20,900,5\n" +
  "Shelf,Furniture,2026-03-22,500,\n";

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
    const rows = (r: { body: { errors: Array<{ row: number; code?: string }> } }) =>
      r.body.errors.map((e) => [e.row, e.code]);
    const failures = rows(dry);
    expect(failures.map((f) => f[0])).toEqual([3, 5]);
    expect(failures[0][1]).toBe("PERIOD_LOCKED");
    expect(failures[1][1]).toBe("USEFUL_LIFE_REQUIRED");
    expect(await counts(t.company.id)).toEqual(before);

    const real = await t.as.post(url, { csv, openingBalance: true });
    expect(real.status, real.text).toBe(422);
    expect(real.body.code).toBe("IMPORT_INVALID");
    expect(real.body.created).toEqual([]);
    expect(rows(real)).toEqual(failures);
    expect(await counts(t.company.id)).toEqual(before);

    // The same file without the failing rows imports fully (rows 2 and 4 were not left behind).
    const lines = csv.split("\n");
    const ok = await t.as.post(url, {
      csv: [lines[0], lines[1], lines[3]].join("\n") + "\n",
      openingBalance: true,
    });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.body.created).toHaveLength(2);
    const after = await counts(t.company.id);
    expect(after.assets).toBe(before.assets + 2);
    expect(after.entries).toBe(before.entries + 2);
  });

  it("[T-706] created ids come back in file row order, not purchase-date order", async () => {
    const t = await h.createTenant({ name: "FaOrder" });
    const url = `/api/companies/${t.company.id}/fixed-assets/import`;
    const file =
      header +
      "Later,Furniture,2026-03-25,900,5\n" +
      "Earlier,Furniture,2026-03-02,500,5\n" +
      "Middle,Furniture,2026-03-14,700,5\n";
    const res = await t.as.post(url, { csv: file, openingBalance: true });
    expect(res.status, res.text).toBe(201);
    const ids = res.body.created as string[];
    expect(ids).toHaveLength(3);
    const names = await Promise.all(
      ids.map(async (id) => {
        const [r] = await h.sql<{ asset_name: string }>(
          `SELECT asset_name FROM fixed_assets WHERE id = $1`,
          [id]
        );
        return r.asset_name;
      })
    );
    expect(names).toEqual(["Later", "Earlier", "Middle"]);
  });

  it("[T-613] more than 1,000 data rows is refused with IMPORT_TOO_LARGE", async () => {
    const t = await h.createTenant({ name: "FaTooLarge" });
    const rows = Array.from({ length: 1001 }, (_, i) => `Asset ${i},Furniture,2026-03-15,100,5`);
    const res = await t.as.post(`/api/companies/${t.company.id}/fixed-assets/import`, {
      csv: header + rows.join("\n") + "\n",
      dryRun: true,
    });
    expect(res.status, res.text).toBe(422);
    expect(res.body.code).toBe("IMPORT_TOO_LARGE");
  });
});
