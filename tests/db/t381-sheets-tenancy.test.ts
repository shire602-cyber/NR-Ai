import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const sheets = vi.hoisted(() => ({
  listSpreadsheets: vi.fn(),
  exportInvoicesToSheet: vi.fn(),
  exportExpensesToSheet: vi.fn(),
  exportJournalEntriesToSheet: vi.fn(),
  exportChartOfAccountsToSheet: vi.fn(),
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

const exportKinds = [
  ["invoices", sheets.exportInvoicesToSheet],
  ["expenses", sheets.exportExpensesToSheet],
  ["journal-entries", sheets.exportJournalEntriesToSheet],
  ["chart-of-accounts", sheets.exportChartOfAccountsToSheet],
] as const;
const importKinds = [
  ["invoices", sheets.importInvoicesFromSheet],
  ["expenses", sheets.importExpensesFromSheet],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  for (const [, fn] of exportKinds) {
    fn.mockImplementation(async (_rows: unknown, id?: string) => ({
      spreadsheetId: id ?? "new-sheet-id",
      url: url(id ?? "new-sheet-id"),
    }));
  }
  sheets.importInvoicesFromSheet.mockResolvedValue({ invoices: [], rejected: [] });
  sheets.importExpensesFromSheet.mockResolvedValue({ expenses: [], rejected: [] });
});

function record(companyId: string, cols: { externalId?: string; externalUrl?: string }) {
  return h.sql(
    `INSERT INTO integration_syncs (company_id, integration_type, sync_type, data_type, status, external_id, external_url)
     VALUES ($1, 'google_sheets', 'export', 'invoices', 'completed', $2, $3)`,
    [companyId, cols.externalId ?? null, cols.externalUrl ?? null]
  );
}

it("T-381: the platform-wide spreadsheet listing route is gone", async () => {
  const t = await h.createTenant();
  const res = await t.as.get(`${BASE}/spreadsheets`);
  expect(res.status).toBe(404);
  expect(res.body.code).toBe("ROUTE_NOT_FOUND");
  expect(sheets.listSpreadsheets).not.toHaveBeenCalled();
});

describe.each(exportKinds)("T-381: export %s", (kind, exporter) => {
  it("creates a sheet on first export and records its id", async () => {
    const a = await h.createTenant();
    const res = await a.as.post(`${BASE}/export/${kind}`, { companyId: a.company.id });
    expect(res.status, res.text).toBe(200);
    expect(exporter).toHaveBeenCalledWith(expect.anything(), undefined);
    const rows = await h.sql(
      `SELECT external_id FROM integration_syncs WHERE company_id = $1 AND integration_type = 'google_sheets'`,
      [a.company.id]
    );
    expect(rows.map((r: { external_id: string }) => r.external_id)).toEqual(["new-sheet-id"]);
  });

  it("refuses a foreign or unknown id and allows the company's own recorded id", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    await record(a.company.id, { externalId: `a-${kind}` });
    await record(b.company.id, { externalId: `b-${kind}` });

    for (const id of [`a-${kind}`, "nobody"]) {
      const res = await b.as.post(`${BASE}/export/${kind}`, {
        companyId: b.company.id,
        spreadsheetId: id,
      });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("SPREADSHEET_NOT_FOUND");
    }
    expect(exporter).not.toHaveBeenCalled();

    const own = await b.as.post(`${BASE}/export/${kind}`, {
      companyId: b.company.id,
      spreadsheetId: `b-${kind}`,
    });
    expect(own.status, own.text).toBe(200);
    expect(exporter).toHaveBeenCalledWith(expect.anything(), `b-${kind}`);
  });
});

describe.each(importKinds)("T-381: import %s", (kind, importer) => {
  const post = (
    t: { as: { post: (p: string, b: unknown) => Promise<any> }; company: { id: string } },
    sheetUrl: string
  ) => t.as.post(`${BASE}/import/${kind}`, { companyId: t.company.id, sheetUrl });

  it("refuses a sheet another company exported, allows an unrecorded one", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    await record(a.company.id, { externalId: `a-imp-${kind}` });
    const foreign = await post(b, url(`a-imp-${kind}`));
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe("SPREADSHEET_NOT_FOUND");
    expect(importer).not.toHaveBeenCalled();
    const own = await post(b, url(`fresh-${kind}`));
    expect(own.status, own.text).toBe(200);
    expect(importer).toHaveBeenCalledWith(`fresh-${kind}`);
  });

  it("refuses a sheet a legacy import recorded by URL only", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    await record(a.company.id, { externalUrl: url(`legacy_${kind}`) });
    const res = await post(b, url(`legacy_${kind}`));
    expect(res.status).toBe(404);
    expect(importer).not.toHaveBeenCalled();
    // The id match is by equality, not a substring or `_` wildcard of another sheet's id.
    const other = await post(b, url(`legacyX${kind}`));
    expect(other.status, other.text).toBe(200);
  });

  it("cannot claim a foreign id by smuggling it into the URL", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    await record(a.company.id, { externalId: `a-forge-${kind}` });
    const crafted = `${url(`b-own-${kind}`)}#/spreadsheets/d/a-forge-${kind}`;
    const first = await post(b, crafted);
    expect(first.status, first.text).toBe(200);
    expect(importer).toHaveBeenCalledWith(`b-own-${kind}`);
    const rows = await h.sql(
      `SELECT external_id FROM integration_syncs WHERE company_id = $1 AND sync_type = 'import'`,
      [b.company.id]
    );
    expect(rows.map((r: { external_id: string }) => r.external_id)).toEqual([`b-own-${kind}`]);

    importer.mockClear();
    const direct = await post(b, url(`a-forge-${kind}`));
    expect(direct.status).toBe(404);
    expect(importer).not.toHaveBeenCalled();
  });
});
