/**
 * T-603: an invoice row the parser accepts but the database refuses (duplicate invoice number) is
 * reported in `rejected` with its sheet row number, not only logged.
 */
import { expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

const parsedRow = (rowNumber: number, invoiceNumber: string) => ({
  rowNumber,
  invoiceNumber,
  customerName: "Sheet Buyer",
  customerTrn: "",
  issueDate: new Date().toISOString().slice(0, 10),
  subtotalFils: 10000,
  vatFils: 500,
  totalFils: 10500,
  status: "draft",
});

vi.mock("../../server/integrations/googleSheets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/integrations/googleSheets")>();
  return {
    ...actual,
    isGoogleSheetsConnected: async () => true,
    importInvoicesFromSheet: async () => ({
      invoices: [parsedRow(2, "DUP-1"), parsedRow(3, "DUP-1"), parsedRow(4, "OK-2")],
      rejected: [{ rowNumber: 5, invoiceNumber: "BAD", error: "Subtotal is missing" }],
    }),
  };
});

it("lists a duplicate-number save failure in rejected with its row number", async () => {
  const t = await h.createTenant({ planId: "enterprise" });
  const res = await t.as.post("/api/integrations/google-sheets/import/invoices", {
    companyId: t.company.id,
    sheetUrl: "https://docs.google.com/spreadsheets/d/t603-fixture-abcdefgh/edit",
  });
  expect(res.status, res.text).toBe(200);
  expect(res.body.recordCount).toBe(2);
  expect(res.body.rejected).toEqual([
    {
      rowNumber: 3,
      invoiceNumber: "DUP-1",
      error: expect.stringContaining("duplicate invoice number"),
    },
    { rowNumber: 5, invoiceNumber: "BAD", error: "Subtotal is missing" },
  ]);
});
