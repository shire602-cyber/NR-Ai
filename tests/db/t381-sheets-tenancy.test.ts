import { beforeEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const sheets = vi.hoisted(() => ({
  listSpreadsheets: vi.fn(),
  exportInvoicesToSheet: vi.fn(),
  importInvoicesFromSheet: vi.fn(),
}));
vi.mock("../../server/integrations/googleSheets", () => ({
  isGoogleSheetsConnected: vi.fn(async () => true),
  ...sheets,
}));

const h = useHarness();
const EXPORT = "/api/integrations/google-sheets/export/invoices";

beforeEach(() => {
  vi.clearAllMocks();
  sheets.exportInvoicesToSheet.mockImplementation(async (_rows: unknown, id?: string) => ({
    spreadsheetId: id ?? "new-sheet-id",
    url: `https://docs.google.com/spreadsheets/d/${id ?? "new-sheet-id"}/edit`,
  }));
});

it("T-381: the platform-wide spreadsheet listing route is gone", async () => {
  const t = await h.createTenant();
  const res = await t.as.get("/api/integrations/google-sheets/spreadsheets");
  expect(res.status).toBe(404);
  expect(res.body.code).toBe("ROUTE_NOT_FOUND");
  expect(sheets.listSpreadsheets).not.toHaveBeenCalled();
});

it("T-381: the first export creates a sheet and records it for the company", async () => {
  const a = await h.createTenant();
  const res = await a.as.post(EXPORT, { companyId: a.company.id });
  expect(res.status, res.text).toBe(200);
  expect(sheets.exportInvoicesToSheet).toHaveBeenCalledWith(expect.anything(), undefined);
  const rows = await h.sql(
    `SELECT external_id FROM integration_syncs WHERE company_id = $1 AND integration_type = 'google_sheets'`,
    [a.company.id]
  );
  expect(rows.map((r: { external_id: string }) => r.external_id)).toEqual(["new-sheet-id"]);
});

it("T-381: another company cannot overwrite a recorded sheet, the owner can re-export to it", async () => {
  const a = await h.createTenant();
  const b = await h.createTenant();
  await h.sql(
    `INSERT INTO integration_syncs (company_id, integration_type, sync_type, data_type, status, external_id)
     VALUES ($1, 'google_sheets', 'export', 'invoices', 'completed', 'sheet-of-a')`,
    [a.company.id]
  );
  await h.sql(
    `INSERT INTO integration_syncs (company_id, integration_type, sync_type, data_type, status, external_id)
     VALUES ($1, 'google_sheets', 'export', 'invoices', 'completed', 'sheet-of-b')`,
    [b.company.id]
  );

  const foreign = await b.as.post(EXPORT, { companyId: b.company.id, spreadsheetId: "sheet-of-a" });
  expect(foreign.status).toBe(404);
  expect(foreign.body.code).toBe("SPREADSHEET_NOT_FOUND");
  const unknown = await b.as.post(EXPORT, { companyId: b.company.id, spreadsheetId: "nobody" });
  expect(unknown.status).toBe(404);
  expect(unknown.body.code).toBe("SPREADSHEET_NOT_FOUND");
  expect(sheets.exportInvoicesToSheet).not.toHaveBeenCalled();

  const own = await b.as.post(EXPORT, { companyId: b.company.id, spreadsheetId: "sheet-of-b" });
  expect(own.status, own.text).toBe(200);
  expect(sheets.exportInvoicesToSheet).toHaveBeenCalledWith(expect.anything(), "sheet-of-b");
});

it("T-381: importing a sheet another company recorded is a 404; an unrecorded sheet is allowed", async () => {
  const a = await h.createTenant();
  const b = await h.createTenant();
  await h.sql(
    `INSERT INTO integration_syncs (company_id, integration_type, sync_type, data_type, status, external_id)
     VALUES ($1, 'google_sheets', 'export', 'invoices', 'completed', 'sheet-of-a')`,
    [a.company.id]
  );
  sheets.importInvoicesFromSheet.mockResolvedValue([]);
  const url = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;

  const foreign = await b.as.post("/api/integrations/google-sheets/import/invoices", {
    companyId: b.company.id,
    sheetUrl: url("sheet-of-a"),
  });
  expect(foreign.status).toBe(404);
  expect(foreign.body.code).toBe("SPREADSHEET_NOT_FOUND");
  expect(sheets.importInvoicesFromSheet).not.toHaveBeenCalled();

  const own = await b.as.post("/api/integrations/google-sheets/import/invoices", {
    companyId: b.company.id,
    sheetUrl: url("my-own-sheet"),
  });
  expect(own.status, own.text).toBe(200);
  expect(sheets.importInvoicesFromSheet).toHaveBeenCalledWith("my-own-sheet");
});
