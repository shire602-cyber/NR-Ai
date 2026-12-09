import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import {
  buildPrompt,
  DEFAULT_BASE,
  parseArgs,
  shortPrompt,
} from "../../scripts/agents/gemini-review.mjs";

describe("gemini-review parseArgs", () => {
  it("applies defaults and parses all flags", () => {
    expect(parseArgs(["--pr", "12", "--out", "a.json"])).toMatchObject({
      pr: 12,
      out: "a.json",
      base: DEFAULT_BASE,
      focus: "",
      minQuota: 0.15,
    });
    const o = parseArgs(
      "--pr 7 --out x.json --base origin/main --min-quota 0.3 --focus"
        .split(" ")
        .concat("is it safe?")
    );
    expect(o).toMatchObject({ pr: 7, base: "origin/main", minQuota: 0.3, focus: "is it safe?" });
  });

  it("parses --skip-quota", () => {
    expect(parseArgs(["--pr", "1", "--out", "a"]).skipQuota).toBe(false);
    expect(parseArgs(["--pr", "1", "--out", "a", "--skip-quota"]).skipQuota).toBe(true);
  });

  it("rejects bad or missing input", () => {
    expect(() => parseArgs(["--out", "a.json"])).toThrow(/--pr is required/);
    expect(() => parseArgs(["--pr", "3"])).toThrow(/--out is required/);
    expect(() => parseArgs(["--pr", "abc", "--out", "a"])).toThrow(/Invalid --pr/);
    expect(() => parseArgs(["--pr", "0", "--out", "a"])).toThrow(/Invalid --pr/);
    expect(() => parseArgs(["--pr", "1", "--out"])).toThrow(/Missing value/);
    expect(() => parseArgs(["--pr", "1", "--out", "a", "--min-quota", "2"])).toThrow(/0\.\.1/);
    expect(() => parseArgs(["--pr", "1", "--out", "a", "--bogus"])).toThrow(/Unexpected/);
  });

  it("allows --help without other flags", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
  });
});

describe("gemini-review prompt and schema", () => {
  it("includes the focus questions and diff path", () => {
    const p = buildPrompt({
      pr: 5,
      title: "T",
      body: "b",
      focus: "Q-FOCUS",
      diffFile: "/tmp/d.diff",
      base: "origin/x",
      head: "abc",
    });
    expect(p).toContain("Q-FOCUS");
    expect(p).toContain("/tmp/d.diff");
    expect(p).toContain("another tenant's row must be a 404");
  });

  it("schema requires verdict, findings and checked with the agreed enums", () => {
    const s = JSON.parse(readFileSync("scripts/agents/review-finding.schema.json", "utf8"));
    expect(s.required).toEqual(["verdict", "summary", "findings", "checked"]);
    expect(s.properties.verdict.enum).toEqual(["approve", "changes_needed", "reject"]);
    const f = s.properties.findings.items;
    expect(f.properties.severity.enum).toEqual(["blocking", "minor"]);
    expect(f.required).toEqual(
      expect.arrayContaining(["file", "line", "issue", "failure_scenario", "fix"])
    );
  });
});

describe("gemini-review retry prompt", () => {
  it("shortens the retry prompt and never asks for edits", () => {
    const full = buildPrompt({
      pr: 5,
      title: "T",
      body: "b",
      focus: "",
      diffFile: "/tmp/d.diff",
      base: "origin/x",
      head: "abc",
    });
    const short = shortPrompt(full, "/tmp/d.diff");
    expect(short.length).toBeLessThan(full.length);
    expect(short).toContain("/tmp/d.diff");
    expect(short).toContain("Do not edit files");
  });

  it("source never selects an editing mode", () => {
    // Source inspection: the mode is a spawn argument that a unit test cannot observe without agy.
    const src = readFileSync("scripts/agents/gemini-review.mjs", "utf8");
    expect(src).not.toMatch(/accept-edits|auto-edit|dangerously/);
  });
});
