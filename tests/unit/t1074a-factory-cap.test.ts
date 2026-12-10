/**
 * T-1074A: the migration factory refuses an open-document file the import cannot post in one
 * transaction when the file is loaded, at the same limit the import uses (not after approval).
 */
import { describe, expect, it } from "vitest";
import { MAX_OPEN_DOCUMENT_ROWS } from "../../shared/migration-factory";
import { analyseFile } from "../../server/services/migration-factory/service";
import * as importService from "../../server/services/migration-import/mappers";

const csvOf = (n: number) =>
  "Invoice Number,Invoice Date,Customer,Total\n" +
  Array.from({ length: n }, (_, i) => `INV-${i},2025-11-01,Acme,1.00`).join("\n");

describe("factory open-document row cap (T-1074A)", () => {
  it("shares one constant with the import", async () => {
    const idx = await import("../../server/services/migration-import");
    expect(idx.MAX_OPEN_DOCUMENT_ROWS).toBe(MAX_OPEN_DOCUMENT_ROWS);
    expect(importService).toBeDefined();
  });

  it.each(["open_invoices", "open_bills"] as const)("refuses %s over the limit", (type) => {
    expect(() => analyseFile(type, csvOf(MAX_OPEN_DOCUMENT_ROWS + 1))).toThrowError(
      expect.objectContaining({ code: "MIGRATION_FILE_TOO_LARGE" })
    );
  });

  it("still accepts a trial balance file above the open-document limit", () => {
    const csv =
      "Account Code,Account Name,Debit,Credit\n" +
      Array.from({ length: MAX_OPEN_DOCUMENT_ROWS + 1 }, (_, i) => `${1000 + i},A,1.00,`).join(
        "\n"
      );
    expect(() => analyseFile("trial_balance", csv)).not.toThrow();
  });
});
