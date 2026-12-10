import { describe, expect, it } from "vitest";
import { parseBankCsvText } from "../../server/services/bank-statement-parser.service";

const HEADER = "Date,Description,Debit,Credit,Balance";

describe("T-1071 repeated-header filter never drops real rows", () => {
  it("keeps rows whose description contains header words", () => {
    const descriptions = [
      "Credit Card Payment",
      "Debit Card Fee",
      "Balance Transfer",
      "Date Palm Trading",
      "Description of goods DR",
      "Amount Due CR",
      "Credit Balance Refund",
    ];
    const lines = [HEADER];
    descriptions.forEach((d, i) => lines.push(`0${i + 1}/06/2026,${d},100.00,,${1000 - i}.00`));
    // description + a DR/CR style short cell in another column
    lines.push("08/06/2026,Credit Card Payment,DR,,900.00");
    const result: any = parseBankCsvText(lines.join("\n"), {} as any);
    const rows = result.rows;
    expect(rows.map((r: any) => r.description).slice(0, descriptions.length)).toEqual(descriptions);
    expect(rows.length).toBe(descriptions.length + 1);
  });

  it("keeps Arabic descriptions containing header words", () => {
    const text = [
      "تاريخ,البيان,مدين,دائن,الرصيد",
      "01/06/2026,مدين بطاقة ائتمان دائن,50.00,,950.00",
    ].join("\n");
    const result: any = parseBankCsvText(text, {} as any);
    expect(result.rows).toHaveLength(1);
  });

  it("still drops a repeated header on each page and counts it as ignored", () => {
    const text = [
      HEADER,
      "01/06/2026,Rent,100.00,,900.00",
      HEADER,
      "02/06/2026,Salary,,500.00,1400.00",
      "date, DESCRIPTION ,debit,credit,balance",
      "03/06/2026,Fee,10.00,,1390.00",
    ].join("\n");
    const result: any = parseBankCsvText(text, {} as any);
    expect(result.rows).toHaveLength(3);
    expect(result.ignored.filter((i: any) => i.reason === "repeated header row")).toHaveLength(2);
  });

  it("drops a slightly different repeated header (renamed or shifted column) and lists it", () => {
    const text = [
      HEADER,
      "01/06/2026,Rent,100.00,,900.00",
      "Date,Description,Debit,Credit,Balance (AED)",
      "02/06/2026,Salary,,500.00,1400.00",
      ",Date,Description,Debit,Credit",
      "03/06/2026,Credit Card Payment,DR,,1390.00",
    ].join("\n");
    const result: any = parseBankCsvText(text, {} as any);
    expect(result.rows.map((r: any) => r.description)).toEqual([
      "Rent",
      "Salary",
      "Credit Card Payment",
    ]);
    expect(result.ignored.filter((i: any) => i.reason === "repeated header row")).toHaveLength(2);
  });
});
