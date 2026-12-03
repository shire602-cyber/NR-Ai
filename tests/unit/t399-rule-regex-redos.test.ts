import { describe, expect, it } from "vitest";
import { regexProblem } from "../../shared/validators/banking";
import { ruleMatches } from "../../server/services/bank-reconciliation.service";

describe("T-399 reconciliation rule regex allow-list", () => {
  it.each(["(a|aa)+$", "(a+)+$", "(a*)*", "(\\w+\\s?)+", "(a)\\1", "(?=a)b", "a**", "(?:a|b){2}"])(
    "rejects %s",
    (p) => expect(regexProblem(p)).not.toBeNull()
  );
  it.each([
    "^uber\\s+trip",
    "[a-z]+\\d",
    "careem|uber",
    "^salary (jan|feb)",
    "a{2,3}b",
    "(?:x|y)z",
  ])("accepts %s", (p) => expect(regexProblem(p)).toBeNull());
  it("rejects too many repeating quantifiers and long patterns", () => {
    expect(regexProblem("a*a*a*b")).not.toBeNull();
    expect(regexProblem("a".repeat(301))).not.toBeNull();
  });
  it("does not run a saved catastrophic rule", () => {
    const rule = {
      matchField: "description" as const,
      matchType: "regex" as const,
      matchValue: "(a|aa)+$",
      direction: "any" as const,
    };
    const t0 = performance.now();
    const hit = ruleMatches(rule, {
      description: "a".repeat(60) + "!",
      reference: null,
      amount: 1,
    });
    expect(hit).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });
  it("still matches a safe saved rule", () => {
    expect(
      ruleMatches(
        {
          matchField: "description",
          matchType: "regex",
          matchValue: "^uber\\s+trip",
          direction: "any",
        },
        { description: "UBER  TRIP 12", reference: null, amount: -5 }
      )
    ).toBe(true);
  });
});
