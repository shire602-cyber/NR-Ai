// T-147: follow-ups to Sales by Product (T-121). The posted-credit spread keys the ledger's base by
// income account as well as cost centre, a posted credit with no income spreads to zero, and the
// revenue role of an account code has a single definition.
import { describe, expect, it } from "vitest";
import { revenueRoleForCode as sharedRole } from "../../shared/vat-classification";
import { REVENUE_ACCOUNT_CODES, type RevenueAccountRole } from "../../shared/vat-classification";
import { revenueRoleForCode as postingRole } from "../../server/services/invoice-posting.service";
import {
  spreadPosted,
  type DocLine,
  type PostedRevenue,
} from "../../server/reporting/sales-by-product";

describe("revenueRoleForCode (single definition)", () => {
  it("maps every reserved revenue code to its role and anything else to standard sales", () => {
    for (const role of Object.keys(REVENUE_ACCOUNT_CODES) as RevenueAccountRole[]) {
      expect(sharedRole(REVENUE_ACCOUNT_CODES[role])).toBe(role);
    }
    expect(sharedRole("4020")).toBe("standard_sales");
    expect(sharedRole("9999")).toBe("standard_sales");
    expect(sharedRole("")).toBe("standard_sales");
  });

  it("is the same function the posting service exports", () => {
    expect(postingRole).toBe(sharedRole);
  });
});

function docLine(
  role: RevenueAccountRole,
  netFils: number,
  extra: { accountId?: string; costCenterId?: string } = {}
): DocLine {
  return {
    line: {
      revenueAccountId: extra.accountId ?? null,
      costCenterId: extra.costCenterId ?? null,
    },
    netFils,
    vatFils: 0,
    classification: { revenueAccountRole: role },
    marginFils: null,
  } as unknown as DocLine;
}

const posted = (entries: Array<[RevenueAccountRole, Array<[string, number]>]>): PostedRevenue =>
  new Map(entries.map(([role, buckets]) => [role, new Map(buckets)]));

describe("spreadPosted", () => {
  it("keeps each income account's posted base on its own line", () => {
    // Equal document nets, but the ledger booked 100 on account A and 300 on account B.
    const lines = [
      docLine("standard_sales", 100, { accountId: "A" }),
      docLine("standard_sales", 100, { accountId: "B" }),
    ];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            ["|A", 100],
            ["|B", 300],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([100, 300]);
  });

  it("keys the default account as empty and still splits by cost centre", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X" }),
      docLine("standard_sales", 100, { costCenterId: "Y" }),
      docLine("standard_sales", 100, { costCenterId: "Y", accountId: "B" }),
    ];
    const net = [0, 0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            ["X|", 50],
            ["Y|", 70],
            ["Y|B", 90],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([50, 70, 90]);
  });

  it("spreads a posted credit that booked no income to zero", () => {
    const lines = [docLine("standard_sales", 100), docLine("standard_sales", 200)];
    const net = [7, 7];
    spreadPosted(lines, new Map(), net);
    expect(net).toEqual([0, 0]);
  });

  it("falls back to the posted total by net when the ledger role differs from the line role", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X" }),
      docLine("standard_sales", 300),
    ];
    const net = [0, 0];
    spreadPosted(lines, posted([["zero_rated_sales", [["|", 400]]]]), net);
    expect(net).toEqual([100, 300]);
  });
});
