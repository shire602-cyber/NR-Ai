/** T-563: amount match rules need a numeric matchValue; a non-numeric legacy value never matches. */
import { describe, expect, it } from "vitest";
import {
  reconciliationRuleCreateBody,
  reconciliationRuleUpdateBody,
} from "../../shared/validators/banking";
import { ruleMatches } from "../../server/services/bank-reconciliation.service";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const create = (over: Record<string, unknown>) =>
  reconciliationRuleCreateBody.safeParse({
    name: "r",
    matchType: "exact",
    matchValue: "100.00",
    accountId: ACCOUNT,
    vatTreatment: "none",
    ...over,
  });

describe("T-563 amount rule validation", () => {
  it("accepts a numeric amount and rejects text", () => {
    expect(create({ matchField: "amount" }).success).toBe(true);
    const bad = create({ matchField: "amount", matchValue: "abc" });
    expect(bad.success).toBe(false);
    expect(create({ matchField: "description", matchValue: "abc" }).success).toBe(true);
  });

  it("rejects negative amounts and more than 2 decimals", () => {
    expect(create({ matchField: "amount", matchValue: "-100" }).success).toBe(false);
    expect(create({ matchField: "amount", matchValue: "100.505" }).success).toBe(false);
    expect(create({ matchField: "amount", matchValue: "100.5" }).success).toBe(true);
  });

  it("update validates against the effective matchField", () => {
    const r = reconciliationRuleUpdateBody.safeParse({
      matchField: "amount",
      matchType: "exact",
      matchValue: "carrefour",
    });
    expect(r.success).toBe(false);
    expect(
      reconciliationRuleUpdateBody.safeParse({ matchField: "amount", matchValue: "12.5" }).success
    ).toBe(true);
  });

  it("ruleMatches treats a non-numeric amount value as no match", () => {
    const rule = {
      matchField: "amount",
      matchType: "exact",
      matchValue: "abc",
      direction: "any",
    } as unknown as Parameters<typeof ruleMatches>[0];
    const txn = { description: "x", reference: null, amount: -100 };
    expect(ruleMatches(rule, txn)).toBe(false);
    expect(ruleMatches({ ...rule, matchValue: "100.00" } as typeof rule, txn)).toBe(true);
  });
});
