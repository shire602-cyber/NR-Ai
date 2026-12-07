/**
 * T-586: PUT /api/accounts/:id refuses to deactivate a system, control (AR 1040, AP 2010) or VAT
 * account with 409 SYSTEM_ACCOUNT_LOCKED; an ordinary expense account still deactivates, and
 * another tenant's account id is a 404.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function accountIdByCode(t: Tenant, code: string): Promise<string> {
  const rows = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [t.company.id, code]
  );
  expect(rows.length).toBe(1);
  return rows[0].id;
}

async function isActive(id: string): Promise<boolean> {
  const rows = await h.sql<{ is_active: boolean }>(`SELECT is_active FROM accounts WHERE id = $1`, [
    id,
  ]);
  return rows[0].is_active;
}

async function makeExpense(t: Tenant, code: string): Promise<string> {
  const r = await t.as.post(`/api/companies/${t.company.id}/accounts`, {
    code,
    nameEn: `T586 ${code}`,
    type: "expense",
  });
  expect(r.status).toBeLessThan(300);
  return r.body.id as string;
}

describe("[T-586] deactivating protected accounts", () => {
  it("refuses AR 1040 and AP 2010 control accounts", async () => {
    const t = await h.createTenant();
    for (const code of ["1040", "2010"]) {
      const id = await accountIdByCode(t, code);
      const r = await t.as.put(`/api/accounts/${id}`, { isActive: false });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("SYSTEM_ACCOUNT_LOCKED");
      expect(await isActive(id)).toBe(true);
    }
  });

  it("refuses input and output VAT accounts", async () => {
    const t = await h.createTenant();
    const vat = await h.sql<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND is_vat_account = true
          AND vat_type IN ('input', 'output')`,
      [t.company.id]
    );
    expect(vat.length).toBeGreaterThan(0);
    for (const { id } of vat) {
      const r = await t.as.put(`/api/accounts/${id}`, { isActive: false });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("SYSTEM_ACCOUNT_LOCKED");
      expect(await isActive(id)).toBe(true);
    }
  });

  it("refuses an account flagged as a system account", async () => {
    const t = await h.createTenant();
    const id = await makeExpense(t, "9586");
    await h.sql(`UPDATE accounts SET is_system_account = true WHERE id = $1`, [id]);
    const r = await t.as.put(`/api/accounts/${id}`, { isActive: false });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SYSTEM_ACCOUNT_LOCKED");
    expect(await isActive(id)).toBe(true);
  });

  it("still deactivates an ordinary expense account", async () => {
    const t = await h.createTenant();
    const id = await makeExpense(t, "9587");
    const r = await t.as.put(`/api/accounts/${id}`, { isActive: false });
    expect(r.status).toBe(200);
    expect(await isActive(id)).toBe(false);
  });

  it("answers 404 for another tenant's account", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    const id = await accountIdByCode(b, "1040");
    const r = await a.as.put(`/api/accounts/${id}`, { isActive: false });
    expect(r.status).toBe(404);
    expect(await isActive(id)).toBe(true);
  });
});
