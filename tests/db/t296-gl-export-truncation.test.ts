/**
 * T-296: the tabular general-ledger export (xlsx/csv) must say so when the ledger query stopped at
 * its detail-line limit: a final note row (company/request language) and `X-Report-Truncated: true`.
 * The 50,000 limit is lowered through the `lineLimit` argument of `generalLedger`, injected by
 * wrapping the reporting function (the route itself never passes one).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import { accountByCode, useHarness, type Tenant } from "./harness";

const seam = vi.hoisted(() => ({ lineLimit: undefined as number | undefined }));

vi.mock("../../server/reporting/statements", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/reporting/statements")>();
  return {
    ...actual,
    generalLedger: (args: Parameters<typeof actual.generalLedger>[0], q?: never) =>
      actual.generalLedger({ ...args, lineLimit: seam.lineLimit ?? args.lineLimit }, q),
  };
});

const h = useHarness();
const EN_NOTE = "Line listing truncated at the general ledger detail limit";
const AR_NOTE = "تم اختصار القائمة عند الحد الأقصى لتفاصيل دفتر الأستاذ";

afterEach(() => {
  seam.lineLimit = undefined;
});

async function seed(t: Tenant) {
  const bank = await accountByCode(t, "1020");
  const sales = await accountByCode(t, "4010");
  await h.sql(
    `WITH entries AS (
       INSERT INTO journal_entries (company_id, entry_number, date, created_by, status)
       SELECT $1, 'T296-' || n, '2025-02-01', $2, 'posted' FROM generate_series(1, 5) n
       RETURNING id
     )
     INSERT INTO journal_lines (entry_id, account_id, debit, credit)
     SELECT e.id, leg.account_id, leg.debit, leg.credit
       FROM entries e CROSS JOIN (VALUES ($3::uuid,1,0), ($4::uuid,0,1)) leg(account_id,debit,credit)`,
    [t.company.id, t.user.id, bank.id, sales.id]
  );
  return bank;
}

async function exportGl(t: Tenant, accountId: string, format: "xlsx" | "csv", lang?: string) {
  const url =
    `${h.baseUrl}/api/companies/${t.company.id}/reports/general-ledger/export` +
    `?accountIds=${accountId}&from=2025-01-01&to=2025-12-31&format=${format}` +
    (lang ? `&lang=${lang}` : "");
  const res = await fetch(url, { headers: { Authorization: `Bearer ${t.token}` } });
  expect(res.status).toBe(200);
  let text: string;
  let lastRow = "";
  if (format === "csv") {
    text = await res.text();
    lastRow = text.trim().split("\r\n").pop() ?? "";
  } else {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as unknown as ArrayBuffer);
    const rows: string[] = [];
    wb.worksheets[0].eachRow((row) => rows.push((row.values as unknown[]).join("|")));
    text = rows.join("\n");
    lastRow = rows[rows.length - 1] ?? "";
  }
  return { header: res.headers.get("x-report-truncated"), text, lastRow };
}

describe("T-296 GL export truncation flag", () => {
  it.each(["xlsx", "csv"] as const)(
    "flags a truncated %s export with a last note row and X-Report-Truncated",
    async (format) => {
      const t = await h.createTenant();
      const bank = await seed(t);
      seam.lineLimit = 3;
      const en = await exportGl(t, bank.id, format, "en");
      expect(en.header).toBe("true");
      expect(en.lastRow).toContain(EN_NOTE);
      const ar = await exportGl(t, bank.id, format, "ar");
      expect(ar.header).toBe("true");
      expect(ar.lastRow).toContain(AR_NOTE);
      expect(ar.text).not.toContain(EN_NOTE);
    }
  );

  it.each(["xlsx", "csv"] as const)(
    "adds no note and no header to an untruncated %s export",
    async (format) => {
      const t = await h.createTenant();
      const bank = await seed(t);
      const out = await exportGl(t, bank.id, format, "en");
      expect(out.header).toBeNull();
      expect(out.text).not.toContain(EN_NOTE);
      expect(out.lastRow).toContain("Closing balance");
    }
  );
});
