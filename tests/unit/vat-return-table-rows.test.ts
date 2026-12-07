import { describe, expect, it } from "vitest";
import { effectiveNetVatDeclared, vatReturnTableRows } from "../../shared/vat-effective-returns";

const base = { companyId: "c1", periodStart: "2026-01-01", periodEnd: "2026-03-31" };

describe("vatReturnTableRows (T-643)", () => {
  const returns = [
    { ...base, id: "filed", status: "filed", createdAt: "2026-04-01", box14PayableTax: 100 },
    { ...base, id: "draft", status: "draft", createdAt: "2026-05-01", box14PayableTax: 999 },
    {
      ...base,
      periodStart: "2026-04-01",
      periodEnd: "2026-06-30",
      id: "ready",
      status: "ready",
      createdAt: "2026-07-01",
      box14PayableTax: 50,
    },
  ];

  it("lists draft and ready versions alongside effective ones", () => {
    const rows = vatReturnTableRows(returns);
    expect(rows.map((r) => r.vatReturn.id).sort()).toEqual(["draft", "filed", "ready"]);
    expect(rows[0].vatReturn.id).toBe("ready");
  });

  it("flags only the effective version", () => {
    const flags = Object.fromEntries(
      vatReturnTableRows(returns).map((r) => [r.vatReturn.id, r.isEffective])
    );
    expect(flags).toEqual({ filed: true, draft: false, ready: false });
  });

  it("leaves effective totals unchanged by the draft row", () => {
    expect(effectiveNetVatDeclared(returns)).toBe(100);
    expect(effectiveNetVatDeclared(returns.filter((r) => r.id !== "draft"))).toBe(100);
  });
});
