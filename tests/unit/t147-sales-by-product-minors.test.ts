// T-147: follow-ups to Sales by Product (T-121). The posted-credit spread keys the ledger's base by
// income account as well as cost centre, a posted credit with no income spreads to zero, and the
// revenue role of an account code has a single definition.
import { describe, expect, it } from "vitest";
import { revenueRoleForCode as sharedRole } from "../../shared/vat-classification";
import { REVENUE_ACCOUNT_CODES, type RevenueAccountRole } from "../../shared/vat-classification";
import { revenueRoleForCode as postingRole } from "../../server/services/invoice-posting.service";
import {
  bucketKey,
  spreadPosted,
  type DocLine,
  type PostedRevenue,
} from "../../server/reporting/sales-by-product";

describe("revenueRoleForCode (single definition)", () => {
  it("maps every reserved revenue code to its role and anything else to standard sales", () => {
    for (const role of Object.keys(REVENUE_ACCOUNT_CODES) as RevenueAccountRole[]) {
      expect(sharedRole(REVENUE_ACCOUNT_CODES[role], true)).toBe(role);
    }
    expect(sharedRole("4020", true)).toBe("standard_sales");
    expect(sharedRole("9999", true)).toBe("standard_sales");
    expect(sharedRole("", true)).toBe("standard_sales");
    expect(sharedRole("4035", false)).toBe("standard_sales");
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
    line: { revenueAccountId: null, costCenterId: extra.costCenterId ?? null },
    accountId: extra.accountId ?? "",
    namedAccountId: extra.accountId ?? "",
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
            [bucketKey("", "A"), 100],
            [bucketKey("", "B"), 300],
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
      docLine("standard_sales", 100, { costCenterId: "Z", accountId: "B" }),
    ];
    const net = [0, 0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("X", ""), 50],
            [bucketKey("Y", ""), 70],
            [bucketKey("Z", "B"), 90],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([50, 70, 90]);
  });

  it("a named line sharing its centre with an unnamed one is not claimed: the role total goes by net", () => {
    // Unnamed credit lines in Y also draw on the named line's leg, so no bucket is trusted.
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "Y" }),
      docLine("standard_sales", 100, { costCenterId: "Y", accountId: "B" }),
    ];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("Y", ""), 70],
            [bucketKey("Y", "B"), 90],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([80, 80]);
  });

  it("a named no-centre line and the same account in a centre spread the role total by net", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X", accountId: "B" }),
      docLine("standard_sales", 100, { accountId: "B" }),
    ];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("X", "B"), 54],
            [bucketKey("", "B"), 19],
          ],
        ],
      ]),
      net
    );
    expect(net[0] + net[1]).toBe(73);
    expect(Math.abs(net[0] - net[1])).toBe(1);
  });

  it("a named no-centre line beside an unnamed centre line and the account in that centre spreads by net", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X" }),
      docLine("standard_sales", 100, { accountId: "B" }),
      docLine("standard_sales", 100, { costCenterId: "X", accountId: "B" }),
    ];
    const net = [0, 0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("X", ""), 30],
            [bucketKey("X", "B"), 60],
            [bucketKey("", "B"), 30],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([40, 40, 40]);
  });

  it("named lines on the same account in the same scope stay claimed together; other accounts stay apart", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X", accountId: "B" }),
      docLine("standard_sales", 300, { costCenterId: "X", accountId: "B" }),
      docLine("standard_sales", 100, { accountId: "C" }),
    ];
    const net = [0, 0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("X", "B"), 400],
            [bucketKey("", "C"), 70],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([100, 300, 70]);
  });

  it("an unnamed line with no centre beside a centre line spreads the role total by net", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X" }),
      docLine("standard_sales", 100),
    ];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("X", ""), 54],
            [bucketKey("", ""), 19],
          ],
        ],
      ]),
      net
    );
    expect(net[0] + net[1]).toBe(73);
    expect(Math.abs(net[0] - net[1])).toBe(1);
  });

  it("a named line beside an unnamed one with no centre spreads the role total by net", () => {
    const lines = [
      docLine("standard_sales", 100),
      docLine("standard_sales", 100, { accountId: "B" }),
    ];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("", ""), 19],
            [bucketKey("", "B"), 54],
          ],
        ],
      ]),
      net
    );
    expect(net[0] + net[1]).toBe(73);
    expect(Math.abs(net[0] - net[1])).toBe(1);
  });

  it("a line naming an account that was not posted sends the role total over the lines by net", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X", accountId: "Z" }),
      docLine("standard_sales", 100, { costCenterId: "Y" }),
    ];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("X", ""), 60],
            [bucketKey("Y", ""), 40],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([50, 50]);
  });

  it("unnamed lines share their cost centre's posted total across accounts, by net", () => {
    // One centre, two posted accounts (goods and service legs), one line whose key is not posted.
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X" }),
      docLine("standard_sales", 300, { costCenterId: "X" }),
    ];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("X", ""), 150],
            [bucketKey("X", "SVC"), 250],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([100, 300]);
  });

  it("unnamed lines with no cost centre share the role total by net", () => {
    const lines = [docLine("standard_sales", 100), docLine("standard_sales", 300)];
    const net = [0, 0];
    spreadPosted(
      lines,
      posted([
        [
          "standard_sales",
          [
            [bucketKey("", ""), 150],
            [bucketKey("", "SVC"), 250],
          ],
        ],
      ]),
      net
    );
    expect(net).toEqual([100, 300]);
  });

  it("with an unplaceable line the role total goes over the lines by net", () => {
    const lines = [
      docLine("standard_sales", 100, { costCenterId: "X" }),
      docLine("standard_sales", 300, { costCenterId: "Q" }),
    ];
    const net = [0, 0];
    spreadPosted(lines, posted([["standard_sales", [[bucketKey("X", ""), 400]]]]), net);
    expect(net).toEqual([100, 300]);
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
    spreadPosted(lines, posted([["zero_rated_sales", [[bucketKey("", ""), 400]]]]), net);
    expect(net).toEqual([100, 300]);
  });
});
