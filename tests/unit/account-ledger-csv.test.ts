// T-462: account ledger CSV goes through the shared csvCell (quoting + S05 formula guard).
import { describe, expect, it } from "vitest";
import { csvCell } from "../../shared/csv";
import {
  buildAccountLedgerCsv,
  LEDGER_TRUNCATED_NOTE_EN,
} from "../../client/src/pages/account-ledger/csv";

const EVIL = '=HYPERLINK("http://x","y")';

function entry(entryNumber: string, description: string) {
  return {
    date: new Date("2026-03-05T00:00:00Z"),
    entryNumber,
    description,
    debit: 100,
    credit: 0,
    runningBalance: -250.5,
  };
}

function build(descriptions: string[], accountName = "Cash", truncated = false) {
  const entries = descriptions.map((d, i) => entry(`JE-${i + 1}`, d));
  return buildAccountLedgerCsv(
    {
      account: { nameEn: accountName },
      entries,
      openingBalance: 0,
      totalDebit: 100,
      totalCredit: 0,
      closingBalance: 100,
    },
    (e) => e.description,
    truncated
  );
}

/** Minimal RFC 4180 parser: quoted cells may hold commas, quotes and newlines. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

describe("buildAccountLedgerCsv", () => {
  it("starts with a UTF-8 BOM and uses CRLF line ends", () => {
    const csv = build(["Rent"]);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv.replace(/\r\n/g, "").includes("\n")).toBe(false);
  });

  it("guards a formula description exactly as csvCell does", () => {
    const csv = build([EVIL]);
    expect(csvCell(EVIL)).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(csv).toContain(csvCell(EVIL));
    const row = parseCsv(csv.slice(1)).find((r) => r[1] === "JE-1")!;
    expect(row[2]).toBe(`'${EVIL}`);
  });

  it("guards a formula account name in the title row", () => {
    const csv = build(["Rent"], "=cmd|' /C calc'!A0");
    const title = parseCsv(csv.slice(1))[0][0];
    expect(title).toBe("Account Ledger: =cmd|' /C calc'!A0");
    const bare = buildAccountLedgerCsv(
      {
        account: { nameEn: "=1+1" },
        entries: [],
        openingBalance: 0,
        totalDebit: 0,
        totalCredit: 0,
        closingBalance: 0,
      },
      () => ""
    );
    expect(bare.slice(1).startsWith("Account Ledger: =1+1")).toBe(true);
  });

  it("keeps a description with comma, quotes and newline in a single cell", () => {
    const desc = 'Rent, Jan "Q1"\nsecond line';
    const csv = build([desc]);
    expect(csv).toContain(`"Rent, Jan ""Q1""\nsecond line"`);
    const row = parseCsv(csv.slice(1)).find((r) => r[1] === "JE-1")!;
    expect(row).toHaveLength(6);
    expect(row[2]).toBe(desc);
  });

  it("parses every row to the same column count", () => {
    const csv = build(["Rent, Jan", 'say "hi"', "line1\nline2", EVIL]);
    const rows = parseCsv(csv.slice(1));
    expect(new Set(rows.map((r) => r.length))).toEqual(new Set([6]));
  });

  it("keeps negative balances numeric", () => {
    const row = parseCsv(build(["Rent"]).slice(1)).find((r) => r[1] === "JE-1")!;
    expect(row[5]).toBe("-250.50");
  });

  it("appends the truncation note as the last row only when truncated", () => {
    const on = parseCsv(build(["Rent"], "Cash", true).slice(1));
    expect(on[on.length - 1][0]).toBe(LEDGER_TRUNCATED_NOTE_EN);
    const off = parseCsv(build(["Rent"], "Cash", false).slice(1));
    expect(off[off.length - 1][0]).toBe("Closing Balance: 100.00");
    expect(off.some((r) => r[0] === LEDGER_TRUNCATED_NOTE_EN)).toBe(false);
  });
});
