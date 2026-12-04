import { describe, expect, it } from "vitest";
import { regexProblem } from "../../shared/validators/banking";
import { MAX_STATES } from "../../shared/validators/safe-regex";
import { compileRule } from "../../server/services/bank-rules/safe-regex";
import { ruleMatches } from "../../server/services/bank-reconciliation.service";

function must(p: string) {
  const c = compileRule(p);
  if (!c.ok) throw new Error(`${p}: ${c.reason}`);
  return c;
}

describe("T-399 reconciliation rule regex: rejected syntax", () => {
  it.each([
    "(a)\\1",
    "(?=a)b",
    "(?<n>a)",
    "\\p{L}",
    "*a",
    "a**",
    "a+*",
    "^*",
    "a{3,2}",
    "a{101}",
    "(a{101})",
    "[a-",
    "(ab",
    "ab)",
  ])("rejects %s", (p) => expect(regexProblem(p)).not.toBeNull());

  it("rejects long patterns and patterns that expand past the state cap", () => {
    expect(regexProblem("a".repeat(301))).not.toBeNull();
    const big = compileRule("(?:.{0,100}){0,100}x");
    expect(big).toEqual({ ok: false, reason: "Pattern is too complex" });
    expect(regexProblem("(?:.{0,100}){0,100}x")).toBe("Pattern is too complex");
  });

  it("accepts quantified groups (linear in the NFA)", () => {
    for (const p of [
      "(a|aa)+$",
      "(a+)+$",
      "(jan|feb)?",
      "(uber|careem)+",
      "(?:ab){2,3}c",
      "(a*)*b",
    ])
      expect(regexProblem(p), p).toBeNull();
  });
});

describe("T-399 deterministic cost bound", () => {
  const patterns = [
    "a*a*b",
    ".*.*x",
    "\\s*\\s*x",
    "a{0,100}a{0,100}b",
    ".*a.*a{50}b",
    "a*a*a*a*a*b",
    "a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "(a|aa)+$",
    "(a+)+$",
    "(a*)*b",
    "(?:.{0,100}){0,4}\\n",
    "(\\w+\\s?)+$",
    "TRF\\s+\\d+\\s+SALARY",
    "^POS\\s+\\d+\\s+.*UBER",
    "\\d+\\s+\\d+\\s+\\d+",
  ];
  const inputs = ["a".repeat(2000), " ".repeat(2000), "ab".repeat(1000), "a ".repeat(1000) + "!"];

  it.each(patterns)("%s: steps <= (length + 1) x states, states <= cap", (p) => {
    const c = must(p);
    expect(c.states).toBeLessThanOrEqual(MAX_STATES);
    for (const input of inputs) {
      c.test(input);
      expect(c.lastSteps()).toBeLessThanOrEqual((input.length + 1) * c.states);
    }
  });

  it("worst accepted pattern stays well inside a generous wall-clock smoke bound", () => {
    // T-416: the former 1921-state worst case (~83 ms per 1000 chars) is now rejected outright.
    expect(regexProblem("(?:.{0,100}){0,19}\\n")).toBe("Pattern is too complex");
    const c = must("(?:.{0,100}){0,4}\\n");
    const t0 = performance.now();
    c.test("a".repeat(2000));
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe("T-399 matching", () => {
  it("accepts realistic rules and matches the right strings", () => {
    expect(must("TRF\\s+\\d+\\s+SALARY").test("trf  123 salary jan")).toBe(true);
    expect(must("TRF\\s+\\d+\\s+SALARY").test("trf abc salary")).toBe(false);
    expect(must("^POS\\s+\\d+\\s+.*UBER").test("POS 4411 DXB UBER TRIP")).toBe(true);
    expect(must("^POS\\s+\\d+\\s+.*UBER").test("x POS 4411 UBER")).toBe(false);
    expect(must("\\d+\\s+\\d+\\s+\\d+").test("ref 1 22 333")).toBe(true);
    expect(must("\\d+\\s+\\d+\\s+\\d+").test("ref 1 22")).toBe(false);
    expect(must("(uber|careem)+ trip").test("CAREEMUBER trip")).toBe(true);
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
    ["a.c", "a\nc"],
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
    ["(a|aa)+$", "aaaaaa"],
    ["(a|aa)+$", "aaaaaa!"],
    ["^(?:ab)+$", "ababab"],
    ["^(?:ab)+$", "ababa"],
    ["^(?:ab){2,3}$", "ababababab"],
    ["^(?:ab){2,3}$", "abab"],
    ["(jan|feb)?\\d", "x7"],
    ["^(uber|careem)+$", "uberCareemuber"],
    ["(a*)*b", "aaaac"],
    ["(a*)*b", "aaaab"],
    ["^(|a)+b", "aab"],
    ["^(?:a?){3}$", "aa"],
    ["^(?:a?){3}$", "aaaa"],
    ["^(?:\\w+\\s?)+$", "salary payment march"],
  ];
  it.each(table)("agrees with V8 on /%s/ vs %j", (pattern, input) => {
    expect(must(pattern).test(input)).toBe(new RegExp(pattern, "i").test(input));
  });
});

describe("T-399 ruleMatches", () => {
  const base = { matchField: "description", matchType: "regex", direction: "any" } as const;
  it("does not run a rejected pattern", () => {
    expect(
      ruleMatches(
        { ...base, matchValue: "(?=a)a" },
        { description: "aaa", reference: null, amount: 1 }
      )
    ).toBe(false);
  });
  it("matches a saved quantified-group rule in linear time", () => {
    expect(
      ruleMatches(
        { ...base, matchValue: "(a|aa)+$" },
        { description: "a".repeat(60) + "!", reference: null, amount: 1 }
      )
    ).toBe(false);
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
