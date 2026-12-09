/**
 * T-571: creating a fixed asset with a payment account, or importing with openingBalance, posts a
 * journal (Dr asset / Cr payment or opening equity). employee holds documents.write but not
 * ledger.post, so those paths must be refused for it with nothing created; accountant and owner
 * still work, and an employee can still register an asset that posts nothing.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function addMember(t: Tenant, role: string, name: string): Promise<Tenant> {
  const m = await h.createSecondTenant({ name });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    m.user.id,
    role,
  ]);
  return m;
}

async function counts(t: Tenant) {
  const [e] = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
    [t.company.id]
  );
  const [a] = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM fixed_assets WHERE company_id = $1`,
    [t.company.id]
  );
  return { entries: Number(e.n), assets: Number(a.n) };
}

const asset = (over: Record<string, unknown> = {}) => ({
  assetName: "Laptop",
  category: "Computer Equipment",
  purchaseDate: "2026-01-15",
  purchaseCost: 12000,
  usefulLifeYears: 5,
  ...over,
});

const csv =
  "assetName,category,purchaseDate,purchaseCost,usefulLifeYears\n" +
  "Printer,Computer Equipment,2026-01-15,1500,5\n";

describe("T-571 fixed-asset capitalisation requires ledger.post", () => {
  it("[T-571] employee gets 403 for create with paymentAccountId and import with openingBalance", async () => {
    const t = await h.createTenant({ name: "FaRbac" });
    const emp = await addMember(t, "employee", "FaEmployee");
    const bank = await accountByCode(t, "1020");
    const before = await counts(t);

    const create = await emp.as.post(
      `/api/companies/${t.company.id}/fixed-assets`,
      asset({ paymentAccountId: bank.id })
    );
    expect(create.status, create.text).toBe(403);
    expect(create.body.code).toBe("PERMISSION_DENIED");

    const imp = await emp.as.post(`/api/companies/${t.company.id}/fixed-assets/import`, {
      csv,
      openingBalance: true,
    });
    expect(imp.status, imp.text).toBe(403);
    expect(imp.body.code).toBe("PERMISSION_DENIED");

    // T-613: the dry run is gated the same way (permission check precedes the dry run).
    const dry = await emp.as.post(`/api/companies/${t.company.id}/fixed-assets/import`, {
      csv,
      openingBalance: true,
      dryRun: true,
    });
    expect(dry.status, dry.text).toBe(403);

    expect(await counts(t)).toEqual(before);
  });

  it("[T-571] employee can still register an asset that posts nothing", async () => {
    const t = await h.createTenant({ name: "FaEmpOk" });
    const emp = await addMember(t, "employee", "FaEmployee2");
    const before = await counts(t);
    const r = await emp.as.post(`/api/companies/${t.company.id}/fixed-assets`, asset());
    expect(r.status, r.text).toBe(201);
    const after = await counts(t);
    expect(after.assets).toBe(before.assets + 1);
    expect(after.entries).toBe(before.entries);
  });

  it("[T-571] owner and accountant still capitalise on create and on opening-balance import", async () => {
    const t = await h.createTenant({ name: "FaOk" });
    const accountant = await addMember(t, "accountant", "FaAcct");
    const bank = await accountByCode(t, "1020");
    for (const who of [t, accountant]) {
      const before = await counts(t);
      const r = await who.as.post(
        `/api/companies/${t.company.id}/fixed-assets`,
        asset({ paymentAccountId: bank.id })
      );
      expect(r.status, r.text).toBe(201);
      const imp = await who.as.post(`/api/companies/${t.company.id}/fixed-assets/import`, {
        csv,
        openingBalance: true,
      });
      expect(imp.status, imp.text).toBe(201);
      const after = await counts(t);
      expect(after.assets).toBe(before.assets + 2);
      expect(after.entries).toBe(before.entries + 2);
    }
  });
});
