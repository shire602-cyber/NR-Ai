/**
 * T-1074A item 2: importing open invoices / bills is all or nothing. A row that fails part way
 * must leave no earlier document, journal or control balance behind, so the file can be fixed and
 * imported again without duplicates and A/R 1040 / A/P 2010 still equal the documents.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const CUT_OVER = "2025-12-31";

const INVOICES =
  "Invoice Number,Invoice Date,Customer,Total,Amount Due\n" +
  "INV-A,2025-11-01,Acme,100.00,100.00\n" +
  "INV-B,2025-11-02,Beta,250.00,250.00\n" +
  "INV-C,2025-11-03,Acme,50.00,50.00\n";
const BILLS =
  "Bill Number,Bill Date,Vendor,Total,Amount Due\n" +
  "B-A,2025-11-01,Supply Co,300.00,300.00\n" +
  "B-B,2025-11-02,Other Co,120.00,120.00\n" +
  "B-C,2025-11-03,Supply Co,80.00,80.00\n";

async function balance(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ net: string }>(
    `SELECT (COALESCE(SUM(jl.debit),0) - COALESCE(SUM(jl.credit),0))::text AS net
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0]?.net ?? 0);
}

async function count(sql: string, t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(sql, [t.company.id]);
  return Number(rows[0].n);
}

async function stage(t: Tenant, kind: "open_invoices" | "open_bills", csv: string) {
  const svc = await import("../../server/services/migration-import");
  const p = await svc.previewImport({
    companyId: t.company.id,
    userId: t.user.id,
    kind,
    sourceSystem: "generic",
    csv,
    fileName: "docs.csv",
    cutOverDate: CUT_OVER,
  });
  const v = await svc.validateImport(t.company.id, p.id);
  expect(v.status, JSON.stringify(v.issues)).toBe("validated");
  return { svc, jobId: p.id };
}

function failOnSecond() {
  let seen = 0;
  return async () => {
    seen += 1;
    if (seen === 2) throw new Error("simulated failure on the second document");
  };
}

describe("T-1074A open invoices / bills import is all or nothing", () => {
  it("a failing invoice row leaves nothing behind and the file imports cleanly afterwards", async () => {
    const t = await h.createTenant();
    const { svc, jobId } = await stage(t, "open_invoices", INVOICES);
    await expect(
      svc.commitImport(t.company.id, jobId, t.user.id, { onDocument: failOnSecond() })
    ).rejects.toThrow(/simulated failure/);

    expect(await count(`SELECT COUNT(*)::text AS n FROM invoices WHERE company_id = $1`, t)).toBe(
      0
    );
    expect(await balance(t, "1040")).toBe(0);
    expect(
      await count(
        `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = 'invoice'`,
        t
      )
    ).toBe(0);

    // Fix and run again: no duplicate-number errors, A/R ties to the documents.
    const again = await svc.validateImport(t.company.id, jobId);
    expect(again.status, JSON.stringify(again.issues)).toBe("validated");
    const done = await svc.commitImport(t.company.id, jobId, t.user.id);
    expect(done.status).toBe("committed");
    expect(await count(`SELECT COUNT(*)::text AS n FROM invoices WHERE company_id = $1`, t)).toBe(
      3
    );
    expect(await balance(t, "1040")).toBe(400);
    expect(done.result).toMatchObject({ documentsCreated: 3, controlTotalFils: 40000 });
  });

  it("a failing bill row leaves nothing behind and the file imports cleanly afterwards", async () => {
    const t = await h.createTenant();
    const { svc, jobId } = await stage(t, "open_bills", BILLS);
    await expect(
      svc.commitImport(t.company.id, jobId, t.user.id, { onDocument: failOnSecond() })
    ).rejects.toThrow(/simulated failure/);

    expect(
      await count(`SELECT COUNT(*)::text AS n FROM vendor_bills WHERE company_id = $1`, t)
    ).toBe(0);
    expect(await balance(t, "2010")).toBe(0);

    const again = await svc.validateImport(t.company.id, jobId);
    expect(again.status, JSON.stringify(again.issues)).toBe("validated");
    const done = await svc.commitImport(t.company.id, jobId, t.user.id);
    expect(done.status).toBe("committed");
    expect(
      await count(`SELECT COUNT(*)::text AS n FROM vendor_bills WHERE company_id = $1`, t)
    ).toBe(3);
    expect(await balance(t, "2010")).toBe(-500);
    expect(done.result).toMatchObject({ documentsCreated: 3, controlTotalFils: 50000 });
  });
});
