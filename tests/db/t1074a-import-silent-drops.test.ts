/**
 * T-1074A item 1: the migration import must not drop, default or change a value without telling
 * the user (row number + reason) before anything posts. Preview-level behaviour; the posting path
 * is unchanged (postJournal refuses an unbalanced entry and validateImport refuses UNBALANCED).
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function preview(
  t: Tenant,
  kind: "trial_balance" | "open_invoices",
  csv: string,
  system: "xero" | "quickbooks" | "generic" = "xero"
) {
  const { previewImport } = await import("../../server/services/migration-import");
  return previewImport({
    companyId: t.company.id,
    userId: t.user.id,
    kind,
    sourceSystem: system,
    csv,
    fileName: "t.csv",
    cutOverDate: "2025-12-31",
    arApMode: "documents",
  });
}

const codes = (v: { issues: Array<{ code: string; row: number | null; level: string }> }) =>
  v.issues.map((i) => `${i.level}:${i.code}:${i.row}`);

const TB_HEAD = "Account Code,Account Name,Debit,Credit\n";

describe("T-1074A silent drops in the import preview", () => {
  it("a repeated account code is flagged with its row, not added up silently", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      TB_HEAD + "1020,Bank,100.00,\n3010,Capital,,100.00\n1020,Bank,100.00,\n3010,Capital,,100.00\n"
    );
    expect(codes(v)).toContain("warning:DUPLICATE_ACCOUNT:3");
    expect(codes(v)).toContain("warning:DUPLICATE_ACCOUNT:4");
  });

  it("a Total row that matches the rows imported is silent; one that does not is reported", async () => {
    const t = await h.createTenant();
    const ok = await preview(
      t,
      "trial_balance",
      TB_HEAD + "1020,Bank,100.00,\n3010,Capital,,100.00\nTotal,,100.00,100.00\n"
    );
    expect(ok.issues.filter((i) => i.code === "TOTAL_ROW_SKIPPED")).toEqual([]);
    const bad = await preview(
      t,
      "trial_balance",
      TB_HEAD + "1020,Bank,100.00,\n3010,Capital,,100.00\nTotal,,900.00,900.00\n"
    );
    expect(codes(bad)).toContain("warning:TOTAL_ROW_SKIPPED:3");
  });

  it("rows with no amount are listed, not dropped without a word", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      TB_HEAD + "1020,Bank,100.00,\n1030,Savings,,\n3010,Capital,,100.00\n"
    );
    const w = v.issues.find((i) => i.code === "ZERO_AMOUNT_ROWS");
    expect(w?.level).toBe("warning");
    expect(w?.message).toContain("2");
  });

  it("a Cr / Dr suffix decides the side in a single balance column", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "trial_balance",
      'Account Code,Account Name,Balance\n1020,Bank,"1,000.00 Dr"\n3010,Capital,"1,000.00 Cr"\n'
    );
    expect(v.rows).toEqual([
      expect.objectContaining({ code: "1020", debitFils: 100000, creditFils: 0 }),
      expect.objectContaining({ code: "3010", debitFils: 0, creditFils: 100000 }),
    ]);
  });

  it("a side suffix that contradicts its column is an error, not ignored", async () => {
    const t = await h.createTenant();
    const v = await preview(t, "trial_balance", TB_HEAD + "1020,Bank,100.00 Cr,\n");
    expect(codes(v)).toContain("error:INVALID_AMOUNT:1");
  });

  it("a European-format amount is an error, never 1.00 for 1.000,00", async () => {
    const t = await h.createTenant();
    const v = await preview(t, "trial_balance", TB_HEAD + '1020,Bank,"1.000,00",\n');
    expect(codes(v)).toContain("error:INVALID_AMOUNT:1");
    expect(v.rows).not.toContainEqual(expect.objectContaining({ debitFils: 100 }));
  });

  it("Arabic-Indic digits are read as the number they are", async () => {
    const t = await h.createTenant();
    const v = await preview(t, "trial_balance", TB_HEAD + '1020,Bank,"١٬٢٣٤٫٥٠",\n');
    expect(v.rows[0]).toMatchObject({ code: "1020", debitFils: 123450 });
  });

  it("an unparseable amount due is an error, not 'nothing outstanding; row skipped'", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "open_invoices",
      'Invoice Number,Invoice Date,Customer,Total,Amount Due\nINV-1,2025-11-01,Acme,"1,000.00","1.000,00"\n'
    );
    expect(codes(v)).toContain("error:INVALID_AMOUNT:1");
    expect(codes(v)).not.toContain("warning:NOTHING_DUE:1");
  });

  it("a blank amount due defaults to the full total only with a warning", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "open_invoices",
      "Invoice Number,Invoice Date,Customer,Total,Amount Due\nINV-1,2025-11-01,Acme,500.00,\n"
    );
    expect(codes(v)).toContain("warning:AMOUNT_DUE_DEFAULTED:1");
    expect(v.rows[0]).toMatchObject({ amountDueFils: 50000 });
  });

  it("an ambiguous day/month date is reported with the reading chosen", async () => {
    const t = await h.createTenant();
    const v = await preview(
      t,
      "open_invoices",
      "Invoice Number,Invoice Date,Customer,Total\nINV-1,03/04/2025,Acme,500.00\nINV-2,25/04/2025,Acme,500.00\n"
    );
    const w = v.issues.find((i) => i.code === "AMBIGUOUS_DATE");
    expect(w).toMatchObject({ row: 1, level: "warning" });
    expect(w?.message).toContain("2025-04-03");
    expect(codes(v)).not.toContain("warning:AMBIGUOUS_DATE:2");
  });
});
