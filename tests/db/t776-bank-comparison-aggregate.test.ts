/**
 * T-776: the Reports bank comparison reads one SQL aggregate per period (reconciled, unreconciled,
 * suggested counts and absolute values), excludes deleted/excluded lines, validates its dates,
 * and another tenant's company is a 404. The bank list endpoints cap an unlimited request.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}/bank-statements`;
const range =
  "currentFrom=2026-03-01&currentTo=2026-03-31&previousFrom=2026-02-01&previousTo=2026-02-28";

interface Period {
  total: number;
  reconciledCount: number;
  reconciledValue: number;
  unreconciledCount: number;
  unreconciledValue: number;
  suggestedCount: number;
  suggestedValue: number;
}

async function bank(t: Tenant) {
  const gl = await accountByCode(t, "1020");
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, 'Main', 'Other', 'AED', $2) RETURNING id`,
    [t.company.id, gl.id]
  );
  return { id: row.id, gl: gl.id };
}

async function line(
  t: Tenant,
  b: { id: string; gl: string },
  date: string,
  amount: string,
  status: "matched" | "suggested" | "unmatched",
  extra = ""
) {
  await h.sql(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description,
        amount, match_status, is_reconciled${extra ? ", " + extra.split("=")[0] : ""})
     VALUES ($1, $2, $3, $4, 'x', $5, $6, $7${extra ? ", now()" : ""})`,
    [t.company.id, b.id, b.gl, date, amount, status, status === "matched"]
  );
}

describe("T-776 bank comparison aggregate", () => {
  it("counts and sums each period in SQL, ignoring excluded and deleted lines", async () => {
    const t = await h.createTenant({ name: "T776a" });
    const b = await bank(t);
    // Current period (March).
    await line(t, b, "2026-03-01", "100.00", "matched");
    await line(t, b, "2026-03-31", "-50.25", "matched");
    await line(t, b, "2026-03-10", "-20.00", "suggested");
    await line(t, b, "2026-03-11", "30.10", "unmatched");
    await line(t, b, "2026-03-12", "999.00", "unmatched", "excluded_at=1");
    await line(t, b, "2026-03-13", "888.00", "unmatched", "deleted_at=1");
    // Previous period (February).
    await line(t, b, "2026-02-15", "-10.00", "unmatched");
    // Outside both ranges.
    await line(t, b, "2026-04-01", "5.00", "matched");

    const res = await t.as.get(`${base(t)}/comparison-aggregate?${range}`);
    expect(res.status).toBe(200);
    const body = res.body as { current: Period; previous: Period };
    expect(body.current).toEqual({
      total: 4,
      reconciledCount: 2,
      reconciledValue: 150.25,
      unreconciledCount: 2,
      unreconciledValue: 50.1,
      suggestedCount: 1,
      suggestedValue: 20,
    });
    expect(body.previous).toEqual({
      total: 1,
      reconciledCount: 0,
      reconciledValue: 0,
      unreconciledCount: 1,
      unreconciledValue: 10,
      suggestedCount: 0,
      suggestedValue: 0,
    });
  });

  it("is a 404 for another tenant's company and a 400 for a bad date", async () => {
    const t = await h.createTenant({ name: "T776b" });
    const other = await h.createTenant({ name: "T776c" });
    const cross = await t.as.get(
      `/api/companies/${other.company.id}/bank-statements/comparison-aggregate?${range}`
    );
    expect(cross.status).toBe(404);
    const bad = await t.as.get(
      `${base(t)}/comparison-aggregate?currentFrom=nope&currentTo=2026-03-31&previousFrom=2026-02-01&previousTo=2026-02-28`
    );
    expect(bad.status).toBe(400);
    const missing = await t.as.get(`${base(t)}/comparison-aggregate`);
    expect(missing.status).toBe(400);
  });

  it("returns zeros for a company with no bank lines", async () => {
    const t = await h.createTenant({ name: "T776d" });
    const res = await t.as.get(`${base(t)}/comparison-aggregate?${range}`);
    expect(res.status).toBe(200);
    expect((res.body as { current: Period }).current.total).toBe(0);
  });

  it("caps an unlimited list request at 500 lines", async () => {
    const t = await h.createTenant({ name: "T776e" });
    const b = await bank(t);
    await h.sql(
      `INSERT INTO bank_transactions
         (company_id, bank_statement_account_id, bank_account_id, transaction_date, description,
          amount, match_status, is_reconciled)
       SELECT $1, $2, $3, '2026-03-01', 'bulk ' || g, 1.00, 'unmatched', false
       FROM generate_series(1, 520) g`,
      [t.company.id, b.id, b.gl]
    );
    for (const path of ["transactions", "unreconciled"]) {
      const res = await t.as.get(`${base(t)}/${path}`);
      expect((res.body as unknown[]).length).toBe(500);
      expect(res.headers.get("x-total-count")).toBe("520");
    }
  });
});
