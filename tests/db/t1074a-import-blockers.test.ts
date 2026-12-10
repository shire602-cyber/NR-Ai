/**
 * T-1074A review blockers: concurrent commits of one open-document job, scientific-notation and
 * dash amounts, "1.000" amounts, total rows, and the per-file row cap.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const CUT_OVER = "2025-12-31";

async function svc() {
  return await import("../../server/services/migration-import");
}

async function preview(
  t: Tenant,
  kind: "trial_balance" | "open_invoices" | "open_bills" | "customers" | "items",
  csv: string
) {
  return (await svc()).previewImport({
    companyId: t.company.id,
    userId: t.user.id,
    kind,
    sourceSystem: "xero",
    csv,
    fileName: "t.csv",
    cutOverDate: CUT_OVER,
    arApMode: "documents",
  });
}

async function net(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ net: string }>(
    `SELECT (COALESCE(SUM(jl.debit),0) - COALESCE(SUM(jl.credit),0))::text AS net
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0]?.net ?? 0);
}

const BILLS =
  "Bill Number,Bill Date,Vendor,Total,Amount Due\n" +
  "B-A,2025-11-01,Supply Co,300.00,300.00\n" +
  "B-B,2025-11-02,Other Co,120.00,120.00\n";
const INVOICES =
  "Invoice Number,Invoice Date,Customer,Total,Amount Due\n" +
  "INV-A,2025-11-01,Acme,100.00,100.00\n" +
  "INV-B,2025-11-02,Beta,250.00,250.00\n";

const codes = (v: { issues: Array<{ code: string; row: number | null; level: string }> }) =>
  v.issues.map((i) => `${i.level}:${i.code}:${i.row}`);

describe("T-1074A two commits of one open-document job", () => {
  it.each([
    ["open_bills", BILLS, "vendor_bills", "2010", -420],
    ["open_invoices", INVOICES, "invoices", "1040", 350],
  ] as const)(
    "%s posts each document once and the job ends committed",
    async (kind, csv, table, control, expected) => {
      const t = await h.createTenant();
      const s = await svc();
      const p = await s.previewImport({
        companyId: t.company.id,
        userId: t.user.id,
        kind,
        sourceSystem: "generic",
        csv,
        fileName: "d.csv",
        cutOverDate: CUT_OVER,
      });
      await s.validateImport(t.company.id, p.id);
      const results = await Promise.allSettled([
        s.commitImport(t.company.id, p.id, t.user.id),
        s.commitImport(t.company.id, p.id, t.user.id),
      ]);
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      const n = await h.sql<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ${table} WHERE company_id = $1`,
        [t.company.id]
      );
      expect(Number(n[0].n)).toBe(2);
      expect(await net(t, control)).toBe(expected);
      const job = await s.getImportJob(t.company.id, p.id);
      expect(job.status).toBe("committed");
    }
  );

  it("the in-transaction check refuses numbers that already exist", async () => {
    const t = await h.createTenant();
    const s = await svc();
    const p = await s.previewImport({
      companyId: t.company.id,
      userId: t.user.id,
      kind: "open_bills",
      sourceSystem: "generic",
      csv: BILLS,
      fileName: "d.csv",
      cutOverDate: CUT_OVER,
    });
    await s.validateImport(t.company.id, p.id);
    await s.commitImport(t.company.id, p.id, t.user.id);
    const { withLedgerTx } = await import("../../server/ledger");
    await expect(
      withLedgerTx((tx) =>
        s.assertOpenDocumentNumbersFree(tx, t.company.id, "open_bills", [{ number: "B-B" }])
      )
    ).rejects.toMatchObject({ code: "IMPORT_HAS_ERRORS" });
  });
});

describe("T-1074A amount reading", () => {
  it("scientific notation is an error that says to format the column as a number", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      "Account Code,Account Name,Debit,Credit\n1020,Bank,1.5E+06,\n"
    );
    const e = v.issues.find((i) => i.code === "INVALID_AMOUNT");
    expect(e?.level).toBe("error");
    expect(e?.message).toMatch(/format the column as a number/i);
    expect(v.rows).toEqual([]);
  });

  it("a lone dash is zero, not an error", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      "Account Code,Account Name,Debit,Credit\n1020,Bank,100.00,-\n3010,Capital,–,100.00\n"
    );
    expect(v.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(v.rows).toHaveLength(2);
  });

  it("amounts written like 1.000 get a file-level warning naming how they were read", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      "Account Code,Account Name,Debit,Credit\n1020,Bank,1.000,\n3010,Capital,,1.000\n"
    );
    const w = v.issues.find((i) => i.code === "THREE_DECIMAL_AMOUNTS");
    expect(w).toMatchObject({ level: "warning", row: null });
    expect(w?.message).toContain("1.00");
  });
});

describe("T-1074A total rows", () => {
  it("an account named Total ... with a code is kept; a code-less total row is skipped", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      "Account Code,Account Name,Debit,Credit\n1020,Total Energies,100.00,\n3010,Capital,,100.00\n,Total,100.00,100.00\n"
    );
    expect(v.rows.map((r) => r.code)).toEqual(["1020", "3010"]);
    expect(codes(v)).not.toContain("warning:TOTAL_ROW_SKIPPED:3");
  });

  it("a total row in a customer, item or document file is an error asking to delete it", async () => {
    const t = await h.createTenant();
    const c = await preview(t, "customers", "Name,Email\nAcme,a@x.com\nTotal,\n");
    expect(codes(c)).toContain("error:TOTAL_ROW:2");
    const inv = await preview(
      t,
      "open_invoices",
      "Invoice Number,Invoice Date,Customer,Total,Amount Due\nINV-1,2025-11-01,Acme,10.00,10.00\nTotal,,,10.00,10.00\n"
    );
    expect(codes(inv)).toContain("error:TOTAL_ROW:2");
  });

  it("a customer called Total Energies is still a customer", async () => {
    const t = await h.createTenant();
    const c = await preview(t, "customers", "Name,Email\nTotal Energies,\n");
    expect(c.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(c.rows).toHaveLength(1);
  });
});

describe("T-1074A row cap", () => {
  it("an open-document file over the cap is refused with a split-the-file message", async () => {
    const t = await h.createTenant();
    let csv = "Invoice Number,Invoice Date,Customer,Total,Amount Due\n";
    for (let i = 0; i < 2001; i++) csv += `INV-${i},2025-11-01,Acme,1.00,1.00\n`;
    const v = await preview(t, "open_invoices", csv);
    const e = v.issues.find((i) => i.code === "FILE_TOO_LARGE");
    expect(e?.level).toBe("error");
    expect(e?.message).toMatch(/split/i);
  });
});

describe("T-1074A Dr/Cr markers outside the trial balance", () => {
  it("Cr on an invoice and Dr on a bill are refused with a credit-note / debit-note message", async () => {
    const t = await h.createTenant();
    const inv = await preview(
      t,
      "open_invoices",
      "Invoice Number,Invoice Date,Customer,Total,Amount Due\nINV-1,2025-11-01,Acme,100.00 Cr,100.00 Cr\n"
    );
    expect(codes(inv)).toContain("error:INVALID_AMOUNT:1");
    expect(inv.issues.find((i) => i.code === "INVALID_AMOUNT")?.message).toMatch(
      /advances account/i
    );
    const bill = await preview(
      t,
      "open_bills",
      "Bill Number,Bill Date,Vendor,Total,Amount Due\nB-1,2025-11-01,Acme,100.00,100.00 Dr\n"
    );
    expect(codes(bill)).toContain("error:INVALID_AMOUNT:1");
    expect(bill.issues.find((i) => i.code === "INVALID_AMOUNT")?.message).toMatch(
      /advances account/i
    );
  });

  it("the right side is still fine, and a Dr/Cr on an item price is refused", async () => {
    const t = await h.createTenant();
    const ok = await preview(
      t,
      "open_invoices",
      "Invoice Number,Invoice Date,Customer,Total,Amount Due\nINV-1,2025-11-01,Acme,100.00 Dr,100.00 Dr\n"
    );
    expect(ok.issues.filter((i) => i.level === "error")).toEqual([]);
    const item = await preview(t, "items", "Name,Sales Price\nWidget,10.00 Cr\n");
    expect(codes(item)).toContain("error:INVALID_AMOUNT:1");
  });

  it("2.500 style amounts also get the three-decimal warning", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      "Account Code,Account Name,Debit,Credit\n1020,Bank,2.500,\n3010,Capital,,2.500\n"
    );
    expect(v.issues.find((i) => i.code === "THREE_DECIMAL_AMOUNTS")?.message).toContain("2.500");
  });
});
