import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import ExcelJS from "exceljs";

const m = vi.hoisted(() => ({
  companies: [{ id: "c1" }] as Array<{ id: string }>,
  // Cancelled and expired plans both resolve to the "expired" entitlement state.
  state: "expired" as string,
  signedIn: true,
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getCompaniesByUserId: async () => m.companies,
    hasCompanyAccess: async () => true,
  },
}));
vi.mock("../../server/middleware/auth", () => ({
  authenticateRequest: async () =>
    m.signedIn ? { user: { id: "u1", isAdmin: false, firmRole: null } } : { code: "UNAUTHORIZED" },
  authMiddleware: (req: any, res: any, next: any) => {
    if (!m.signedIn) return res.status(401).json({ message: "Unauthorized" });
    req.user = { id: "u1", userType: "customer" };
    next();
  },
}));
vi.mock("../../server/middleware/companyRolePolicy", () => ({
  isSignedProviderCallback: () => false,
  // Only /companies/:id/... paths name a company; /export/excel carries none.
  resolveRequestCompany: async (_req: unknown, path: string) =>
    path.startsWith("/companies/") ? (path.split("/")[2] ?? null) : null,
}));
vi.mock("../../server/middleware/featureGate", () => ({
  billingEnforced: () => true,
  companyEntitlement: async () => ({ state: m.state }),
  refuseExpiredTrial: (res: any) =>
    res.status(402).json({ code: "PLAN_REQUIRED", message: "Your free trial has ended." }),
  TRIAL_LOCK_MESSAGE: "locked",
}));

import { trialAccessPolicy } from "../../server/middleware/trialAccessPolicy";
import { registerOCRRoutes } from "../../server/routes/ocr.routes";

let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base = "";

beforeEach(async () => {
  m.companies = [{ id: "c1" }];
  m.state = "expired";
  m.signedIn = true;
  const app = express();
  app.use(express.json());
  app.use("/api", trialAccessPolicy);
  registerOCRRoutes(app, { anthropic: null, openai: null });
  // A stand-in for every other workspace write: reaching it means the lock let it through.
  app.all("/api/*", (_req, res) => res.status(200).json({ reached: true }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(() => new Promise<void>((done) => server.close(() => done())));

const body = JSON.stringify({
  sheets: [{ columns: [{ header: "Name", key: "name" }], rows: [{ name: "=HYPERLINK(1)" }] }],
  filename: "report",
});
const send = (method: string, path: string, payload?: string) =>
  fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: method === "GET" ? undefined : payload,
  });

describe("T-1100: Excel export stays open for a locked company", () => {
  it.each(["expired trial", "cancelled plan"])("gives a real .xlsx file for an %s", async () => {
    const res = await send("POST", "/api/export/excel", body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("spreadsheetml");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as unknown as ArrayBuffer);
    // A formula-looking string is stored as text, not as a formula.
    const cell = wb.worksheets[0].getRow(2).getCell(1);
    expect(cell.value).toBe("=HYPERLINK(1)");
    expect(cell.type).toBe(ExcelJS.ValueType.String);
  });

  it("accepts the same call with a trailing slash or other case", async () => {
    expect((await send("POST", "/api/export/excel/", body)).status).toBe(200);
    expect((await send("POST", "/api/Export/Excel", body)).status).toBe(200);
  });

  it("is refused when signed out, as before", async () => {
    m.signedIn = false;
    expect((await send("POST", "/api/export/excel", body)).status).toBe(401);
  });

  it.each([
    ["POST", "/api/companies/c1/invoices"],
    ["POST", "/api/invoices"],
    ["PUT", "/api/companies/c1/invoices/i1"],
    ["PATCH", "/api/companies/c1/settings"],
    ["DELETE", "/api/companies/c1/invoices/i1"],
    ["POST", "/api/ocr/export-excel"],
    ["POST", "/api/companies/c1/receipts/export-excel"],
    // Look-alikes of the one open path stay locked.
    ["POST", "/api/export/excel/x"],
    ["POST", "/api/export/excel%2f.."],
    ["POST", "/api/export/excel%2F"],
    ["POST", "/api/export//excel"],
    ["POST", "/api/export/excelx"],
    ["POST", "/api/x/export/excel"],
    ["PUT", "/api/export/excel"],
    ["PATCH", "/api/export/excel"],
    ["DELETE", "/api/export/excel"],
  ])("still refuses %s %s with 402", async (method, path) => {
    const res = await send(method, path, "{}");
    expect(res.status).toBe(402);
  });

  it("still refuses an export query-string trick on another path", async () => {
    expect((await send("POST", "/api/invoices?x=/export/excel", "{}")).status).toBe(402);
  });
});
