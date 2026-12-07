/**
 * T-661: bank line lists and the summary filter, count, page and aggregate in SQL.
 * Parity with the old Node-side filters, fils-exact totals, page limit, tenant isolation.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}/bank-statements`;

interface Line {
  id: string;
  description: string;
  excludedAt: string | null;
  bankStatementAccountId: string;
  isReconciled: boolean;
  matchStatus: string;
}

async function bank(t: Tenant, code: string, name: string) {
  const gl = await accountByCode(t, code);
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, $2, 'Other', 'AED', $3) RETURNING id`,
    [t.company.id, name, gl.id]
  );
  return { id: row.id, gl: gl.id };
}

async function line(
  t: Tenant,
  b: { id: string; gl: string },
  date: string,
  description: string,
  amount: string,
  opts: { status?: string; excluded?: boolean; deleted?: boolean } = {}
) {
  const status = opts.status ?? "unmatched";
  await h.sql(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description,
        amount, match_status, is_reconciled, excluded_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      t.company.id,
      b.id,
      b.gl,
      date,
      description,
      amount,
      status,
      status === "matched",
      opts.excluded ? new Date() : null,
      opts.deleted ? new Date() : null,
    ]
  );
}

describe("T-661 bank lines in SQL", () => {
  it("lists, unreconciled list and summary match the old behaviour", async () => {
    const t = await h.createTenant({ name: "T661a" });
    const other = await h.createTenant({ name: "T661b" });
    const a = await bank(t, "1020", "A");
    const b = await bank(t, "1010", "B");
    const ob = await bank(other, "1020", "Other");

    await line(t, a, "2026-03-01", "Rent March", "-100.10");
    await line(t, a, "2026-03-15", "Sale one", "250.05", { status: "matched" });
    await line(t, a, "2026-04-01", "Sale two", "0.07", { status: "suggested" });
    await line(t, a, "2026-04-02", "Fee", "-0.03", { status: "matched" });
    await line(t, a, "2026-04-03", "Excluded", "999.00", { excluded: true });
    await line(t, a, "2026-04-04", "Deleted", "888.00", { deleted: true });
    await line(t, b, "2026-03-20", "Other bank", "40.00");
    await line(other, ob, "2026-03-20", "FOREIGN TENANT", "5000.00");

    const all = await t.as.get(`${base(t)}/transactions`);
    expect(all.status, all.text).toBe(200);
    const descs = (all.body as Line[]).map((l) => l.description);
    expect(descs).toEqual(["Fee", "Sale two", "Other bank", "Sale one", "Rent March"]);
    expect(all.headers.get("x-total-count")).toBe("5");
    expect(descs).not.toContain("FOREIGN TENANT");

    const withExcl = await t.as.get(`${base(t)}/transactions?includeExcluded=true`);
    expect((withExcl.body as Line[]).map((l) => l.description)).toContain("Excluded");
    expect((withExcl.body as Line[]).map((l) => l.description)).not.toContain("Deleted");

    const acct = await t.as.get(`${base(t)}/transactions?bankAccountId=${a.id}`);
    expect((acct.body as Line[]).every((l) => l.bankStatementAccountId === a.id)).toBe(true);
    expect(acct.body).toHaveLength(4);

    const range = await t.as.get(`${base(t)}/transactions?from=2026-03-15&to=2026-04-01`);
    expect((range.body as Line[]).map((l) => l.description)).toEqual([
      "Sale two",
      "Other bank",
      "Sale one",
    ]);

    const search = await t.as.get(`${base(t)}/transactions?search=sale`);
    expect(search.body).toHaveLength(2);

    const unrec = await t.as.get(`${base(t)}/unreconciled`);
    expect((unrec.body as Line[]).map((l) => l.description)).toEqual([
      "Sale two",
      "Other bank",
      "Rent March",
    ]);
    const unrecA = await t.as.get(`${base(t)}/unreconciled?bankAccountId=${a.id}`);
    expect(unrecA.body).toHaveLength(2);

    // Summary: 5 live non-excluded lines; credits 250.05+0.07+40.00, debits 100.10+0.03.
    const rep = await t.as.get(`${base(t)}/report`);
    expect(rep.status, rep.text).toBe(200);
    expect(rep.body.summary).toEqual({
      totalTransactions: 5,
      reconciledCount: 2,
      unreconciledCount: 3,
      suggestedCount: 1,
      reconciledPct: 40,
    });
    expect(rep.body.amounts).toEqual({
      totalCredits: 290.12,
      totalDebits: 100.13,
      netAmount: 189.99,
      reconciledCredits: 250.05,
      reconciledDebits: 0.03,
      unreconciledCredits: 40.07,
      unreconciledDebits: 100.1,
    });

    const repA = await t.as.get(`${base(t)}/report?bankAccountId=${a.id}&from=2026-04-01`);
    expect(repA.body.summary.totalTransactions).toBe(2);
    expect(repA.body.amounts.totalCredits).toBe(0.07);

    const badDate = await t.as.get(`${base(t)}/report?from=nope`);
    expect(badDate.status).toBe(400);
  });

  it("respects limit and offset and caps the page", async () => {
    const t = await h.createTenant({ name: "T661c" });
    const a = await bank(t, "1020", "A");
    for (let i = 1; i <= 7; i++) {
      await line(t, a, `2026-05-0${i}`, `L${i}`, "10.00");
    }
    const p1 = await t.as.get(`${base(t)}/transactions?limit=3`);
    expect((p1.body as Line[]).map((l) => l.description)).toEqual(["L7", "L6", "L5"]);
    expect(p1.headers.get("x-total-count")).toBe("7");
    const p2 = await t.as.get(`${base(t)}/transactions?limit=3&offset=3`);
    expect((p2.body as Line[]).map((l) => l.description)).toEqual(["L4", "L3", "L2"]);
    const p3 = await t.as.get(`${base(t)}/unreconciled?limit=3&offset=6`);
    expect((p3.body as Line[]).map((l) => l.description)).toEqual(["L1"]);

    const huge = await t.as.get(`${base(t)}/transactions?limit=100000`);
    expect(huge.body).toHaveLength(7);
    await h.sql(
      `INSERT INTO bank_transactions (company_id, bank_statement_account_id, bank_account_id,
         transaction_date, description, amount)
       SELECT $1, $2, $3, '2026-01-01'::timestamp + (g || ' minutes')::interval, 'bulk' || g, 1
         FROM generate_series(1, 600) g`,
      [t.company.id, a.id, a.gl]
    );
    // No params: every line (the client computes its figures from the full array).
    const full = await t.as.get(`${base(t)}/transactions`);
    expect(full.body).toHaveLength(607);
    expect(full.headers.get("x-total-count")).toBe("607");
    // An explicit oversized limit is clamped to the page cap.
    const capped = await t.as.get(`${base(t)}/transactions?limit=100000`);
    expect(capped.body).toHaveLength(500);
    expect(capped.headers.get("x-total-count")).toBe("607");
  });

  it("an old unreconciled line behind 500 newer reconciled lines is still returned", async () => {
    const t = await h.createTenant({ name: "T661d" });
    const a = await bank(t, "1020", "A");
    await line(t, a, "2020-01-01", "OLD OPEN", "5.00");
    await h.sql(
      `INSERT INTO bank_transactions (company_id, bank_statement_account_id, bank_account_id,
         transaction_date, description, amount, match_status, is_reconciled)
       SELECT $1, $2, $3, '2026-01-01'::timestamp + (g || ' minutes')::interval, 'rec' || g, 1,
              'matched', true
         FROM generate_series(1, 520) g`,
      [t.company.id, a.id, a.gl]
    );
    const unrec = await t.as.get(`${base(t)}/unreconciled`);
    expect((unrec.body as Line[]).map((l) => l.description)).toEqual(["OLD OPEN"]);
    expect(unrec.headers.get("x-total-count")).toBe("1");
  });

  it("rejects bad query values without a 500", async () => {
    const t = await h.createTenant({ name: "T661e" });
    for (const path of ["transactions", "unreconciled"]) {
      const bad = await t.as.get(`${base(t)}/${path}?bankAccountId=not-a-uuid`);
      expect(bad.status, bad.text).toBe(200);
      expect(bad.body).toEqual([]);
      const st = await t.as.get(`${base(t)}/${path}?matchStatus=bogus`);
      expect(st.status).toBe(400);
      const off = await t.as.get(`${base(t)}/${path}?limit=5&offset=99999999999999999999`);
      expect(off.status).toBe(400);
    }
    const rep = await t.as.get(`${base(t)}/report?bankAccountId=not-a-uuid`);
    expect(rep.status, rep.text).toBe(200);
    expect(rep.body.summary.totalTransactions).toBe(0);
  });
});
