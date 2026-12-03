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
  const base = "/api/integrations/google-sheets";
  const body = {
    companyId: t.company.id,
    sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit",
  };
  for (const kind of [
    "export/invoices",
    "export/expenses",
    "export/journal-entries",
    "export/chart-of-accounts",
    "import/invoices",
    "import/expenses",
    "export/custom",
  ]) {
    const r = await t.as.post(`${base}/${kind}`, body);
    expect(r.status, `${kind}: ${r.text}`).toBe(503);
    expect(r.body.code, kind).toBe("GOOGLE_SHEETS_DISABLED");
  }
  expect(sheets.listSpreadsheets).not.toHaveBeenCalled();
  expect(sheets.exportJournalEntriesToSheet).not.toHaveBeenCalled();
  const status = await t.as.get("/api/integrations/status");
  expect(status.body.googleSheets).toMatchObject({ connected: false, available: false });
});

it("T-338: flag off with Google credentials set, delivery never offers or accepts Sheets", async () => {
  vi.stubEnv(FLAG, "");
  vi.stubEnv("GOOGLE_CLIENT_ID", "id");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret");
  vi.stubEnv("GOOGLE_REFRESH_TOKEN", "token");
  const t = await h.createTenant();
  const c = `/api/companies/${t.company.id}/report-delivery`;
  const channels = await t.as.get(`${c}/channels`);
  expect(channels.status, channels.text).toBe(200);
  expect(channels.body.googleSheets.available).toBe(false);
  const patch = await t.as.patch(`${c}/subscriptions/owner-weekly-executive-delivery/settings`, {
    channel: "Email with PDF and Excel attachments, plus a Google Sheets copy",
  });
  expect(patch.status, patch.text).toBe(422);
  expect(patch.body.code).toBe("GOOGLE_SHEETS_NOT_CONFIGURED");
  const subs = await t.as.get(`${c}/subscriptions`);
  expect(subs.status, subs.text).toBe(200);
  for (const s of subs.body.subscriptions) expect(s.channel).not.toMatch(/sheets/i);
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
