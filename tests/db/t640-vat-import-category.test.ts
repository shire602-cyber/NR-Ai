/**
 * T-640: the firm VAT workpaper Excel import never guesses a category or an amount.
 * An unknown category or an unreadable amount is a 400 that creates nothing; a valid workbook
 * still imports.
 */
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const BASE = "/api/firm/vat-workpapers";

let seq = 0;

async function setup() {
  const owner: Tenant = await h.createTenant({ name: "T640Owner", firmRole: "firm_owner" });
  seq += 1;
  const client = await owner.as.post("/api/firm/clients", { name: `T640 Client ${seq} LLC` });
  expect(client.status, client.text).toBe(201);
  const wp = await owner.as.post(BASE, {
    companyId: client.body.id,
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
  });
  expect(wp.status, wp.text).toBe(201);
  return { owner, id: wp.body.id as string };
}

async function workbook(rows: Array<Array<string | number>>): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("VAT");
  sheet.addRow(["category", "invoice no", "date", "customer/vendor", "emirate", "taxable", "vat"]);
  for (const r of rows) sheet.addRow(r);
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return buffer.toString("base64");
}

async function rowCount(workpaperId: string): Promise<number> {
  const r = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM vat_workpaper_rows WHERE workpaper_id = $1`,
    [workpaperId]
  );
  return Number(r[0].n);
}

describe("T-640 firm VAT workpaper Excel import", () => {
  it("rejects a workbook with an unknown category: 400, nothing created", async () => {
    const { owner, id } = await setup();
    const fileDataBase64 = await workbook([
      ["standard sale", "INV-1", "2026-08-01", "Acme", "dubai", 1000, 50],
      ["banana", "INV-2", "2026-08-02", "Beta", "dubai", 2000, 100],
    ]);
    const res = await owner.as.post(`${BASE}/${id}/import-file`, {
      fileName: "wp.xlsx",
      fileDataBase64,
    });
    expect(res.status, res.text).toBe(400);
    expect(res.body.code).toBe("VAT_IMPORT_UNKNOWN_CATEGORY");
    expect(res.body.details).toEqual({ rows: [2] });
    expect(await rowCount(id)).toBe(0);
  });

  it("rejects a workbook with an unreadable amount: 400, nothing created", async () => {
    const { owner, id } = await setup();
    const fileDataBase64 = await workbook([
      ["standard sale", "INV-1", "2026-08-01", "Acme", "dubai", "12O0", 60],
    ]);
    const res = await owner.as.post(`${BASE}/${id}/import-file`, {
      fileName: "wp.xlsx",
      fileDataBase64,
    });
    expect(res.status, res.text).toBe(400);
    expect(res.body.code).toBe("VAT_IMPORT_UNREADABLE_AMOUNT");
    expect(await rowCount(id)).toBe(0);
  });

  it("still imports a valid workbook", async () => {
    const { owner, id } = await setup();
    const fileDataBase64 = await workbook([
      ["standard sale", "INV-1", "2026-08-01", "Acme", "dubai", 1000, 50],
      ["standard expense", "BILL-1", "2026-08-02", "Beta", "dubai", 2000, 100],
    ]);
    const res = await owner.as.post(`${BASE}/${id}/import-file`, {
      fileName: "wp.xlsx",
      fileDataBase64,
    });
    expect(res.status, res.text).toBe(201);
    expect(res.body.created).toBe(2);
    expect(await rowCount(id)).toBe(2);
  });
});
