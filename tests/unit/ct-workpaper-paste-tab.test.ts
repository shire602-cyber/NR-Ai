import { describe, expect, it } from "vitest";
import { parseCtPasteRows } from "../../shared/ct-workpaper";

describe("T-637: CT paste keeps a leading empty tab cell", () => {
  it("parses \tRent\t500 as label Rent, amount 500", () => {
    const rows = parseCtPasteRows("\tRent\t500");
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe("Rent");
    expect(rows[0].amount).toBe(500);
  });

  it("tolerates CRLF line endings and blank lines", () => {
    const rows = parseCtPasteRows("\tRent\t500\r\n\r\nexpense\tFuel\t20\r\n");
    expect(rows.map((r) => [r.label, r.amount])).toEqual([
      ["Rent", 500],
      ["Fuel", 20],
    ]);
  });
});
