/**
 * T-735: the firm VAT workpaper .xlsx export (title block, section rows, totals row) is a valid
 * import file. Exporting a workpaper and importing the file into a second one recreates the
 * approved rows with the same categories and amounts; an excluded row is not re-imported.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const BASE = "/api/firm/vat-workpapers";

describe("T-735 workpaper export then import round trip", () => {
  it("re-imports an exported workpaper with the same counts and totals", async () => {
    const owner = await h.createTenant({ name: "T735Owner", firmRole: "firm_owner" });
    // A second client, same period: one client has one workpaper per period.
    const mk = async (name: string) => {
      const client = await owner.as.post("/api/firm/clients", { name });
      expect(client.status, client.text).toBe(201);
      const wp = await owner.as.post(BASE, {
        companyId: client.body.id,
        periodStart: "2026-07-01",
        periodEnd: "2026-09-30",
      });
      expect(wp.status, wp.text).toBe(201);
      return wp.body.id as string;
    };
    const source = await mk("T735 Source LLC");
    const target = await mk("T735 Target LLC");

    const rows = [
      {
        rowCategory: "standard_sale",
        invoiceNumber: "INV-1",
        documentDate: "2026-08-01",
        counterpartyName: "Acme",
        emirate: "dubai",
        taxableAmount: 1000,
        vatAmount: 50,
        status: "approved",
      },
      {
        rowCategory: "zero_rated_sale",
        invoiceNumber: "INV-2",
        documentDate: "2026-08-02",
        counterpartyName: "Export GmbH",
        emirate: "dubai",
        taxableAmount: 2000,
        vatAmount: 0,
        status: "approved",
      },
      {
        rowCategory: "standard_expense",
        invoiceNumber: "BILL-1",
        documentDate: "2026-08-03",
        counterpartyName: "Supplies Co",
        emirate: "dubai",
        taxableAmount: 400,
        vatAmount: 20,
        status: "approved",
      },
      {
        rowCategory: "standard_sale",
        invoiceNumber: "INV-VOID",
        documentDate: "2026-08-04",
        counterpartyName: "Voided",
        emirate: "dubai",
        taxableAmount: 999,
        vatAmount: 49.95,
        status: "excluded",
      },
    ];
    for (const row of rows) {
      const r = await owner.as.post(`${BASE}/${source}/rows`, row);
      expect(r.status, r.text).toBe(201);
    }

    const exported = await fetch(`${h.baseUrl}${BASE}/${source}/export`, {
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    expect(exported.status).toBe(200);
    const fileDataBase64 = Buffer.from(await exported.arrayBuffer()).toString("base64");

    const imported = await owner.as.post(`${BASE}/${target}/import-file`, {
      fileName: "workpaper.xlsx",
      fileDataBase64,
    });
    expect(imported.status, imported.text).toBe(201);
    expect(imported.body.created).toBe(3);

    // The bulk import saves rows as drafts for review (addVatWorkpaperRowsBulk), so the target
    // is compared on every row it has, the source on its non-excluded rows.
    const summary = (id: string, statusFilter: string) =>
      h.sql<{ row_category: string; invoice_number: string; taxable: string; vat: string }>(
        `SELECT row_category, invoice_number, taxable_amount::text AS taxable, vat_amount::text AS vat
           FROM vat_workpaper_rows WHERE workpaper_id = $1 ${statusFilter}
          ORDER BY invoice_number`,
        [id]
      );
    const [before, after] = [
      await summary(source, "AND status <> 'excluded'"),
      await summary(target, ""),
    ];
    expect(after).toHaveLength(3);
    expect(
      after.map((r) => [r.row_category, r.invoice_number, Number(r.taxable), Number(r.vat)])
    ).toEqual(
      before.map((r) => [r.row_category, r.invoice_number, Number(r.taxable), Number(r.vat)])
    );
    const excluded = await h.sql(
      `SELECT 1 FROM vat_workpaper_rows WHERE workpaper_id = $1 AND invoice_number = 'INV-VOID'`,
      [target]
    );
    expect(excluded).toHaveLength(0);
  });
});
