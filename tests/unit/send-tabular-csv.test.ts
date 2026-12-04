// T-490: multi-sheet CSV exports carry one BOM, a title per sheet and a blank line between sheets.
import { describe, expect, it } from "vitest";
import { tabularCsv, toCsv } from "../../server/reporting/http";
import type { GenericExportSheet } from "../../server/services/excel-export.service";

const pl: GenericExportSheet = {
  sheetName: "Profit and loss",
  columns: [
    { header: "Account", key: "account" },
    { header: "Amount", key: "amount" },
  ],
  rows: [
    { account: "Sales", amount: 100 },
    { account: "=EVIL()", amount: -5 },
  ],
};
const elim: GenericExportSheet = {
  sheetName: "Eliminations",
  columns: [
    { header: "Pair", key: "pair" },
    { header: "Value", key: "value" },
  ],
  rows: [{ pair: "A/B", value: 7 }],
};

describe("tabularCsv", () => {
  it("writes one BOM, titles each sheet and separates sheets with a blank line", () => {
    const out = tabularCsv([pl, elim]);
    expect(out.split("﻿").length - 1).toBe(1);
    expect(out.indexOf("﻿")).toBe(0);
    expect(out).toContain("Profit and loss");
    expect(out).toContain("Eliminations");
    expect(out).toContain("\r\n\r\nEliminations\r\n");
    expect(out).toContain("Account,Amount\r\n");
    expect(out).toContain("Pair,Value\r\n");
    expect(out).toContain("Sales,100");
  });

  it("keeps the formula guard on every cell", () => {
    expect(tabularCsv([pl, elim])).toContain("'=EVIL()");
  });

  it("single sheet is byte-identical to toCsv", () => {
    expect(tabularCsv([pl])).toBe(toCsv(pl));
  });
});
