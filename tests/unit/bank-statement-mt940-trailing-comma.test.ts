import { describe, expect, it } from "vitest";
import { parseBankMt940 } from "../../server/services/bank-statement-parser.service";

const statement = (lines: string[]) =>
  [":20:REF", ":25:AE070331234567890123456", ":28C:1/1", ":60F:C261001AED0,", ...lines].join("\n");

describe("T-589 MT940 amount with trailing decimal comma", () => {
  it("parses D5000, C1234,5 and C10,25", () => {
    const result = parseBankMt940(
      statement([
        ":61:2610011001D5000,NTRFREF1",
        ":86:Round debit",
        ":61:2610021002C1234,5NTRFREF2",
        ":86:One decimal",
        ":61:2610031003C10,25NTRFREF3",
        ":86:Two decimals",
      ])
    );
    const rows = result.rows ?? (result as any).transactions;
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ debit: 5000, credit: 0 });
    expect(rows[0].errors ?? []).toEqual([]);
    expect(rows[1]).toMatchObject({ credit: 1234.5, debit: 0 });
    expect(rows[2]).toMatchObject({ credit: 10.25, debit: 0 });
  });
});
