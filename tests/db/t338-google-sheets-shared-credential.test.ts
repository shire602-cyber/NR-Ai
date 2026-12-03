import { afterEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const sheets = vi.hoisted(() => ({
  listSpreadsheets: vi.fn(),
  exportJournalEntriesToSheet: vi.fn(),
}));
vi.mock("../../server/integrations/googleSheets", () => ({
  isGoogleSheetsConnected: vi.fn(async () => true),
  ...sheets,
}));

const h = useHarness();
const FLAG = "GOOGLE_SHEETS_SHARED_CREDENTIAL_ACK";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("T-338: flag off, every Google Sheets route is 503 GOOGLE_SHEETS_DISABLED even for an owner", async () => {
  vi.stubEnv(FLAG, "");
  const t = await h.createTenant();
  const list = await t.as.get(
    `/api/integrations/google-sheets/spreadsheets?companyId=${t.company.id}`
  );
  expect(list.status, list.text).toBe(503);
  expect(list.body.code).toBe("GOOGLE_SHEETS_DISABLED");
  const exp = await t.as.post("/api/integrations/google-sheets/export/journal-entries", {
    companyId: t.company.id,
  });
  expect(exp.status, exp.text).toBe(503);
  expect(exp.body.code).toBe("GOOGLE_SHEETS_DISABLED");
  expect(sheets.listSpreadsheets).not.toHaveBeenCalled();
  expect(sheets.exportJournalEntriesToSheet).not.toHaveBeenCalled();
  const status = await t.as.get("/api/integrations/status");
  expect(status.body.googleSheets).toMatchObject({ connected: false, available: false });
});

it("T-338: flag on, listing needs a company the caller belongs to with settings.company", async () => {
  vi.stubEnv(FLAG, "true");
  sheets.listSpreadsheets.mockResolvedValue([{ id: "s1", name: "Sheet" }]);
  const a = await h.createTenant();
  const b = await h.createSecondTenant();

  const own = await a.as.get(
    `/api/integrations/google-sheets/spreadsheets?companyId=${a.company.id}`
  );
  expect(own.status, own.text).toBe(200);

  const foreign = await b.as.get(
    `/api/integrations/google-sheets/spreadsheets?companyId=${a.company.id}`
  );
  expect([403, 404]).toContain(foreign.status);

  const bare = await b.as.get("/api/integrations/google-sheets/spreadsheets");
  expect([400, 403, 404]).toContain(bare.status);
  expect(sheets.listSpreadsheets).toHaveBeenCalledTimes(1);
});
