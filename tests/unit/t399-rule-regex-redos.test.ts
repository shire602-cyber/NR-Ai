import { describe, expect, it } from "vitest";
import { regexProblem } from "../../shared/validators/banking";
import { compileRule } from "../../server/services/bank-rules/safe-regex";
import { ruleMatches } from "../../server/services/bank-reconciliation.service";

function must(p: string) {
  const c = compileRule(p);
  if (!c.ok) throw new Error(`${p}: ${c.reason}`);
  return c;
}

describe("T-399 reconciliation rule regex: rejected syntax", () => {
  it.each([
    "(a|aa)+$",
    "(a+)+$",
    "(a*)*",
    "(\\w+\\s?)+",
    "(a)\\1",
    "(?=a)b",
    "a**",
    "(?:a|b){2}",
    "(?<n>a)",
    "\\p{L}",
    "*a",
    "a+*",
    "^*",
    "a{3,2}",
    "a{1001}",
  ])("rejects %s", (p) => expect(regexProblem(p)).not.toBeNull());
  it("rejects long patterns", () => {
    expect(regexProblem("a".repeat(301))).not.toBeNull();
  });
});

describe("T-399 linear-time matching", () => {
  const adversarial = [
    "a*a*b",
    ".*.*x",
    "\\s*\\s*x",
    "a{0,1000}a{0,1000}b",
    ".*a.*a{300}b",
    "a*a*a*a*a*b",
    "a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "(a|aa)b",
  ];
  const inputs = ["a".repeat(2000), " ".repeat(2000), "ab".repeat(1000), "a ".repeat(1000)];
  it.each(adversarial)("%s finishes quickly on 2000 chars", (p) => {
    const t0 = performance.now();
    const c = must(p);
    for (const input of inputs) c.test(input);
    expect(performance.now() - t0).toBeLessThan(200 * inputs.length);
    const t1 = performance.now();
    must(p).test("a".repeat(2000));
    expect(performance.now() - t1).toBeLessThan(200);
  });

  it("accepts realistic rules and matches the right strings", () => {
    expect(regexProblem("TRF\\s+\\d+\\s+SALARY")).toBeNull();
    expect(regexProblem("^POS\\s+\\d+\\s+.*UBER")).toBeNull();
    expect(regexProblem("\\d+\\s+\\d+\\s+\\d+")).toBeNull();
    expect(must("TRF\\s+\\d+\\s+SALARY").test("trf  123 salary jan")).toBe(true);
    expect(must("TRF\\s+\\d+\\s+SALARY").test("trf abc salary")).toBe(false);
    expect(must("^POS\\s+\\d+\\s+.*UBER").test("POS 4411 DXB UBER TRIP")).toBe(true);
    expect(must("^POS\\s+\\d+\\s+.*UBER").test("x POS 4411 UBER")).toBe(false);
    expect(must("\\d+\\s+\\d+\\s+\\d+").test("ref 1 22 333")).toBe(true);
    expect(must("\\d+\\s+\\d+\\s+\\d+").test("ref 1 22")).toBe(false);
  });

  // [pattern, input] pairs: the matcher must agree with V8 (flag i).
  const table: Array<[string, string]> = [
    ["abc", "xxABCxx"],
    ["abc", "ab"],
    ["^abc", "abcd"],
    ["^abc", "xabc"],
    ["abc$", "xabc"],
    ["abc$", "abcx"],
    ["^$", ""],
    ["^$", "a"],
    ["a|b", "c"],
    ["a|b", "xb"],
    ["^(?:uber|careem)\\s+trip$", "Careem  Trip"],
    ["^(?:uber|careem)\\s+trip$", "Careem  Trips"],
    ["(jan|feb)\\d{2}", "salary FEB24"],
    ["(jan|feb)\\d{2}", "salary FEB2"],
    ["a{2,3}b", "aab"],
    ["a{2,3}b", "ab"],
    ["^a{2,3}b", "aaaab"],
    ["^a{2,3}b$", "aaab"],
    ["a{2,}b", "aaaaab"],
    ["a{3}", "aa"],
    ["a{3}", "caaa"],
    ["x?y", "y"],
    ["^x?y$", "xxy"],
    ["colou?r", "COLOR"],
    ["[a-c]+\\d", "zzbca1"],
    ["[^a-c]+", "abc"],
    ["[^a-c]+", "abcd"],
    ["[\\d\\s]+x", "1 2 x"],
    ["[\\]a]", "]"],
    ["[a\\-z]", "-"],
    ["[A-Z]{3}", "abc"],
    ["\\w+@\\w+\\.com", "Mail: Bob@Example.COM"],
    ["\\bpos\\b", "a POS b"],
    ["\\bpos\\b", "xposx"],
    ["\\Bos", "pos"],
    ["a.c", "a\\nc"],
    ["a.c", "aXc"],
    ["\\x41\\u0042", "ab"],
    ["\\.\\*\\+", "a.*+"],
    ["a{,2}", "a{,2}"],
    ["x{", "x{"],
    ["a]", "a]"],
    ["(a)(b)", "AB"],
    ["^(a|ab)(c|bcd)$", "abcd"],
    ["^(?:)$", ""],
    ["a|", "zzz"],
    ["é", "É"],
    ["ß+", "SS"],
    ["salary.*(jan|feb).*2024", "SALARY for FEB payroll 2024"],
    [".*", ""],
    ["a+?b", "aaab"],
  ];
  it.each(table)("agrees with V8 on /%s/ vs %j", (pattern, input) => {
    const c = must(pattern);
    expect(c.test(input)).toBe(new RegExp(pattern, "i").test(input));
  });
});

describe("T-399 ruleMatches", () => {
  const base = { matchField: "description", matchType: "regex", direction: "any" } as const;
  it("does not run a rejected catastrophic rule", () => {
    const t0 = performance.now();
    const hit = ruleMatches(
      { ...base, matchValue: "(a|aa)+$" },
      { description: "a".repeat(60) + "!", reference: null, amount: 1 }
    );
    expect(hit).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });
  it("still matches a safe saved rule", () => {
    expect(
      ruleMatches(
        { ...base, matchValue: "^uber\\s+trip" },
        { description: "UBER  TRIP 12", reference: null, amount: -5 }
      )
    ).toBe(true);
  });
});
