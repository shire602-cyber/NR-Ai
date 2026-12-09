/**
 * T-551: a brand-new company (no journal entries) renders every server statement as PDF and XLSX
 * without a crash and without NaN / Infinity / undefined, in English and Arabic. The e-mailed
 * pack, the Reports download and the accountant pack all go through buildStatementFile.
 * One extra case: books holding only an opening-balance entry show that amount on the balance sheet.
 */
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness } from "./harness";
import { pdfToText } from "../unit/pdf-test-helpers";

const h = useHarness();
const PERIOD = { from: "2026-12-01", to: "2026-12-31" };
const BAD_TEXT = /NaN|Infinity|undefined/;

async function assertCleanRenders(companyId: string) {
  const { buildStatementFile } = await import("../../server/services/report-render/pack");
  const { STATEMENT_KINDS } = await import("../../server/services/report-render/statements");
  expect(STATEMENT_KINDS.length).toBeGreaterThan(0);
  for (const kind of STATEMENT_KINDS) {
    const pdf = await buildStatementFile({ companyId, kind, period: PERIOD, format: "pdf" });
    expect(pdf.content.subarray(0, 4).toString(), `${kind} pdf header`).toBe("%PDF");
    const text = await pdfToText(pdf.content);
    expect(text, `${kind} pdf text`).not.toMatch(BAD_TEXT);

    const xlsx = await buildStatementFile({ companyId, kind, period: PERIOD, format: "xlsx" });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.content as never);
    expect(wb.worksheets.length, `${kind} xlsx sheets`).toBeGreaterThanOrEqual(1);
    for (const ws of wb.worksheets) {
      ws.eachRow((row) =>
        row.eachCell((cell) => {
          const v = cell.value;
          if (typeof v === "number") {
            expect(Number.isFinite(v), `${kind} ${ws.name}!${cell.address}`).toBe(true);
          } else if (typeof v === "string") {
            expect(v, `${kind} ${ws.name}!${cell.address}`).not.toMatch(BAD_TEXT);
          }
        })
      );
    }
  }
}

describe("T-551 empty-company statement renders", () => {
  it("renders every statement kind for a company with no entries (English)", async () => {
    const t = await h.createTenant();
    await assertCleanRenders(t.company.id);
  });

  it("renders every statement kind for an empty ar-locale company, with the Arabic P&L title", async () => {
    const t = await h.createTenant({ companyColumns: { locale: "ar" } });
    await assertCleanRenders(t.company.id);
    const { buildStatementFile } = await import("../../server/services/report-render/pack");
    const pdf = await buildStatementFile({
      companyId: t.company.id,
      kind: "profit-loss",
      period: PERIOD,
      format: "pdf",
    });
    const text = (await pdfToText(pdf.content)).replace(/\s+/g, " ");
    expect(text).toContain("قائمة الأرباح والخسائر");
  });

  it("an opening-balance-only company shows the opening cash on the balance sheet", async () => {
    const t = await h.createTenant();
    const opening = await postJournalEntry(t, {
      date: "2026-12-02",
      description: "Opening balances",
      lines: [
        { code: "1020", debit: 12345.67 },
        { code: "3010", credit: 12345.67 },
      ],
    });
    await h.sql(
      `UPDATE journal_entries SET entry_kind = 'opening' WHERE id = $1 AND status = 'posted'`,
      [opening.id]
    );
    const [row] = await h.sql<{ entry_kind: string; status: string }>(
      `SELECT entry_kind, status FROM journal_entries WHERE id = $1`,
      [opening.id]
    );
    expect(row).toMatchObject({ entry_kind: "opening", status: "posted" });

    const { buildStatementFile } = await import("../../server/services/report-render/pack");
    const pdf = await buildStatementFile({
      companyId: t.company.id,
      kind: "balance-sheet",
      period: PERIOD,
      format: "pdf",
    });
    const text = await pdfToText(pdf.content);
    expect(text).toContain("12,345.67");
    expect(text).not.toMatch(BAD_TEXT);
  });
});
