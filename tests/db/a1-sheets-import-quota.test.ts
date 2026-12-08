/**
 * A1: invoices imported through the Google Sheets connector are user-created invoices and take a
 * slot of the plan allowance like every other creation path (Starter: 200 a month). A refused
 * import stops with 402 and creates nothing; it never silently skips rows.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

vi.mock("../../server/integrations/googleSheets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/integrations/googleSheets")>();
  return {
    ...actual,
    isGoogleSheetsConnected: async () => true,
    importInvoicesFromSheet: async () => ({
      invoices: [
        {
          invoiceNumber: "SHEET-1",
          customerName: "Sheet Buyer",
          customerTrn: "",
          issueDate: new Date().toISOString().slice(0, 10),
          subtotalFils: 10000,
          vatFils: 500,
          totalFils: 10500,
          status: "draft",
        },
      ],
      rejected: [],
    }),
  };
});

beforeEach(() => vi.stubEnv("BILLING_ENFORCEMENT", "true"));
afterEach(() => vi.unstubAllEnvs());

const post = (t: Awaited<ReturnType<typeof h.createTenant>>) =>
  t.as.post("/api/integrations/google-sheets/import/invoices", {
    companyId: t.company.id,
    sheetUrl: "https://docs.google.com/spreadsheets/d/abcdefghijklmnop/edit",
  });

const seed = (companyId: string, n: number) =>
  h.sql(
    `INSERT INTO invoices (company_id, number, customer_name, date, invoice_type, source)
     SELECT $1, 'SEED-' || g, 'Seed', now(), 'invoice', 'app' FROM generate_series(1, $2::int) g`,
    [companyId, n]
  );

it("imports while there is allowance, then refuses with 402 and creates nothing", async () => {
  const t = await h.createTenant({ planId: "starter" });
  await seed(t.company.id, 199);
  const ok = await post(t);
  expect(ok.status, ok.text).toBe(200);
  expect(ok.body.recordCount).toBe(1);

  const refused = await post(t);
  expect(refused.status, refused.text).toBe(402);
  expect(refused.body.code).toBe("INVOICE_LIMIT_REACHED");
  const rows = await h.sql<{ n: string }>(
    `SELECT count(*) AS n FROM invoices WHERE company_id = $1 AND number = 'SHEET-1'`,
    [t.company.id]
  );
  expect(Number(rows[0].n)).toBe(1);
});
