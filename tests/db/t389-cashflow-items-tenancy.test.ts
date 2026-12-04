/**
 * T-389: POST /cashflow/items checks that bankAccountId belongs to the company. Another
 * company's account and an unknown id answer the same 404 (no existence oracle).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function bankAccount(t: Tenant, code: string): Promise<string> {
  const gl = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
     VALUES ($1, $2, 'Bank GL', 'asset', 'bank', true) RETURNING id`,
    [t.company.id, code]
  );
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, 'Current', 'FAB', 'AED', $2) RETURNING id`,
    [t.company.id, gl[0].id]
  );
  return rows[0].id;
}

const item = (bankAccountId?: string) => ({
  kind: "one_off_outflow",
  description: "Rent",
  amount: "1000.00",
  dueDate: "2027-01-15",
  ...(bankAccountId ? { bankAccountId } : {}),
});

describe("[T-389] cashflow item bank account ownership", () => {
  it("foreign and unknown bank account ids give the same 404; own and none give 201", async () => {
    const a = await h.createTenant({ name: "T389A" });
    const b = await h.createTenant({ name: "T389B" });
    const ownId = await bankAccount(a, "9301");
    const foreignId = await bankAccount(b, "9301");
    const url = `/api/companies/${a.company.id}/cashflow/items`;

    const foreign = await a.as.post(url, item(foreignId));
    const unknown = await a.as.post(url, item(randomUUID()));
    expect(foreign.status, foreign.text).toBe(404);
    expect(unknown.status, unknown.text).toBe(404);
    const { requestId: _f, ...foreignBody } = foreign.body;
    const { requestId: _u, ...unknownBody } = unknown.body;
    expect(foreignBody).toEqual(unknownBody);

    const own = await a.as.post(url, item(ownId));
    expect(own.status, own.text).toBe(201);
    const none = await a.as.post(url, item());
    expect(none.status, none.text).toBe(201);

    const rows = await h.sql<{ bank_account_id: string | null }>(
      `SELECT bank_account_id FROM cash_forecast_items WHERE company_id = $1`,
      [a.company.id]
    );
    expect(rows).toHaveLength(2);
    // The own account is stored as given, the item without one stores NULL, and the rejected
    // foreign/unknown ids left no row behind.
    expect(rows.filter((r) => r.bank_account_id === ownId)).toHaveLength(1);
    expect(rows.filter((r) => r.bank_account_id === null)).toHaveLength(1);
  });
});
