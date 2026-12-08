import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const sheets = vi.hoisted(() => ({
  exportInvoicesToSheet: vi.fn(),
  importInvoicesFromSheet: vi.fn(),
  importExpensesFromSheet: vi.fn(),
}));
vi.mock("../../server/integrations/googleSheets", () => ({
  isGoogleSheetsConnected: vi.fn(async () => true),
  ...sheets,
}));

const h = useHarness();
const BASE = "/api/integrations/google-sheets";
const url = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;
const realPostgres = process.env.HARNESS_MODE === "postgres";

beforeEach(() => {
  vi.clearAllMocks();
  sheets.exportInvoicesToSheet.mockImplementation(async (_rows: unknown, id?: string) => ({
    spreadsheetId: id ?? "new-sheet-id",
    url: url(id ?? "new-sheet-id"),
  }));
  sheets.importInvoicesFromSheet.mockResolvedValue({ invoices: [], rejected: [] });
  sheets.importExpensesFromSheet.mockResolvedValue({ expenses: [], rejected: [] });
});

function record(companyId: string, syncType: "import" | "export", externalId: string) {
  return h.sql(
    `INSERT INTO integration_syncs (company_id, integration_type, sync_type, data_type, status, external_id, external_url)
     VALUES ($1, 'google_sheets', $2, 'invoices', 'completed', $3, $4)`,
    [companyId, syncType, externalId, url(externalId)]
  );
}

describe("t397-export-rights", () => {
  it("t397-imported-only id is refused as an export target; an exported id is allowed", async () => {
    const a = await h.createTenant();
    await record(a.company.id, "import", "imported-only");
    await record(a.company.id, "export", "exported-id");

    const refused = await a.as.post(`${BASE}/export/invoices`, {
      companyId: a.company.id,
      spreadsheetId: "imported-only",
    });
    expect(refused.status).toBe(404);
    expect(refused.body.code).toBe("SPREADSHEET_NOT_FOUND");
    expect(sheets.exportInvoicesToSheet).not.toHaveBeenCalled();

    const allowed = await a.as.post(`${BASE}/export/invoices`, {
      companyId: a.company.id,
      spreadsheetId: "exported-id",
    });
    expect(allowed.status, allowed.text).toBe(200);
  });

  it.each([403, 404])("t397-google %s on import maps to SPREADSHEET_NOT_FOUND", async (status) => {
    const a = await h.createTenant();
    sheets.importInvoicesFromSheet.mockRejectedValue(
      Object.assign(new Error("raw"), { code: status })
    );
    const res = await a.as.post(`${BASE}/import/invoices`, {
      companyId: a.company.id,
      sheetUrl: url(`unreachable-${status}`),
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("SPREADSHEET_NOT_FOUND");
  });

  it.skipIf(!realPostgres)(
    "t397-concurrent claims of one sheet id let only one company import it",
    async () => {
      const a = await h.createTenant();
      const b = await h.createTenant();
      const sheetUrl = url("t397-contested");
      const [ra, rb] = await Promise.all([
        a.as.post(`${BASE}/import/invoices`, { companyId: a.company.id, sheetUrl }),
        b.as.post(`${BASE}/import/invoices`, { companyId: b.company.id, sheetUrl }),
      ]);
      expect([ra.status, rb.status].sort()).toEqual([200, 404]);
      const rows = await h.sql(
        `SELECT DISTINCT company_id FROM integration_syncs WHERE external_id = 't397-contested'`
      );
      expect(rows).toHaveLength(1);
    }
  );
});
