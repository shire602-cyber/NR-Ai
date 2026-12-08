/**
 * T-732: bank line lists page and filter in SQL for the bank page: reconciled filter, exact
 * amount search in fils, offset without limit, a neutral error code, the targeted `ids` and
 * transfer-counterpart lookups, and tenant isolation.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}/bank-statements`;

interface Line {
  id: string;
  description: string;
  amount: string | number;
  isReconciled: boolean;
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
  opts: { status?: string; reference?: string } = {}
): Promise<string> {
  const status = opts.status ?? "unmatched";
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description,
        amount, match_status, is_reconciled, reference)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      t.company.id,
      b.id,
      b.gl,
      date,
      description,
      amount,
      status,
      status === "matched",
      opts.reference ?? null,
    ]
  );
  return row.id;
}

describe("T-732 bank lines paging and filters", () => {
  it("filters by reconciled and matches an amount search exactly in fils", async () => {
    const t = await h.createTenant({ name: "T732a" });
    const a = await bank(t, "1020", "A");
    await line(t, a, "2026-03-01", "Rent March", "-1250.50");
    await line(t, a, "2026-03-02", "Small", "-125.05");
    await line(t, a, "2026-03-03", "Sale", "42.00", { status: "matched" });
    await line(t, a, "2026-03-04", "Ref only", "7.00", { reference: "INV-1250" });

    const open = await t.as.get(`${base(t)}/transactions?reconciled=false`);
    expect((open.body as Line[]).map((l) => l.description)).toEqual([
      "Ref only",
      "Small",
      "Rent March",
    ]);
    expect(open.headers.get("x-total-count")).toBe("3");
    const done = await t.as.get(`${base(t)}/transactions?reconciled=true`);
    expect((done.body as Line[]).map((l) => l.description)).toEqual(["Sale"]);

    // "1250.50" finds the -1250.50 line (sign ignored) and not -125.05.
    const exact = await t.as.get(`${base(t)}/transactions?search=1250.50`);
    expect((exact.body as Line[]).map((l) => l.description)).toEqual(["Rent March"]);
    const grouped = await t.as.get(
      `${base(t)}/transactions?search=${encodeURIComponent("1,250.50")}`
    );
    expect((grouped.body as Line[]).map((l) => l.description)).toEqual(["Rent March"]);
    // "42" matches the 42.00 line by amount only; "1250" still finds the text reference.
    const whole = await t.as.get(`${base(t)}/transactions?search=42`);
    expect((whole.body as Line[]).map((l) => l.description)).toEqual(["Sale"]);
    const text = await t.as.get(`${base(t)}/transactions?search=1250`);
    expect((text.body as Line[]).map((l) => l.description)).toEqual(["Ref only"]);
    // The unreconciled list takes the same filters.
    const unrec = await t.as.get(`${base(t)}/unreconciled?search=125.05`);
    expect((unrec.body as Line[]).map((l) => l.description)).toEqual(["Small"]);
  });

  it("applies an offset without a limit and rejects bad values with a neutral code", async () => {
    const t = await h.createTenant({ name: "T732b" });
    const a = await bank(t, "1020", "A");
    for (let i = 1; i <= 5; i++) await line(t, a, `2026-05-0${i}`, `L${i}`, "10.00");

    const rest = await t.as.get(`${base(t)}/transactions?offset=2`);
    expect((rest.body as Line[]).map((l) => l.description)).toEqual(["L3", "L2", "L1"]);
    expect(rest.headers.get("x-total-count")).toBe("5");

    for (const path of ["transactions", "unreconciled"]) {
      for (const q of [
        "matchStatus=bogus",
        "reconciled=maybe",
        "direction=sideways",
        "absAmount=x",
      ]) {
        const bad = await t.as.get(`${base(t)}/${path}?${q}`);
        expect(bad.status, `${path}?${q}`).toBe(400);
        expect(bad.body.code).toBe("INVALID_LIST_QUERY");
      }
      const off = await t.as.get(`${base(t)}/${path}?offset=99999999999999999999`);
      expect(off.status).toBe(400);
      expect(off.body.code).toBe("INVALID_LIST_QUERY");
    }
  });

  it("looks up lines by id and transfer counterparts, never across tenants", async () => {
    const t = await h.createTenant({ name: "T732c" });
    const other = await h.createTenant({ name: "T732d" });
    const a = await bank(t, "1020", "A");
    const b = await bank(t, "1010", "B");
    const ob = await bank(other, "1020", "Other");
    const out = await line(t, a, "2026-06-01", "Transfer out", "-500.00");
    const inn = await line(t, b, "2026-06-01", "Transfer in", "500.00");
    await line(t, b, "2026-06-02", "Wrong amount", "400.00");
    await line(t, b, "2026-06-03", "Wrong side", "-500.00");
    const foreign = await line(other, ob, "2026-06-01", "FOREIGN", "500.00");

    const byId = await t.as.get(`${base(t)}/transactions?ids=${out},${inn},${foreign},not-a-uuid`);
    expect((byId.body as Line[]).map((l) => l.id).sort()).toEqual([out, inn].sort());
    const none = await t.as.get(`${base(t)}/transactions?ids=not-a-uuid`);
    expect(none.body).toEqual([]);
    const tooMany = await t.as.get(
      `${base(t)}/transactions?ids=${Array.from({ length: 101 }, () => inn).join(",")}`
    );
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe("INVALID_LIST_QUERY");

    const cp = await t.as.get(
      `${base(t)}/unreconciled?bankAccountId=${b.id}&direction=credit&absAmount=500.00&limit=50`
    );
    expect((cp.body as Line[]).map((l) => l.description)).toEqual(["Transfer in"]);
    const anyCredit = await t.as.get(
      `${base(t)}/unreconciled?bankAccountId=${b.id}&direction=credit&limit=50`
    );
    expect((anyCredit.body as Line[]).map((l) => l.description)).toEqual([
      "Wrong amount",
      "Transfer in",
    ]);

    // Another tenant's bank account id returns nothing, not a 403.
    const cross = await t.as.get(`${base(t)}/transactions?bankAccountId=${ob.id}`);
    expect(cross.status).toBe(200);
    expect(cross.body).toEqual([]);
    expect(cross.headers.get("x-total-count")).toBe("0");
    const crossUnrec = await t.as.get(`${base(t)}/unreconciled?bankAccountId=${ob.id}&limit=50`);
    expect(crossUnrec.body).toEqual([]);
  });
});
