import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { EXTRA_FILES, assignShards, dbTestFiles } from "../../scripts/ci/db-shard-files.mjs";

const root = path.resolve(__dirname, "../..");
const timings = JSON.parse(
  fs.readFileSync(path.join(root, "scripts/ci/db-test-timings.json"), "utf8")
) as Record<string, number>;

describe("CI DB shards split by recorded time", () => {
  const files: string[] = dbTestFiles();

  it("finds the same files as the DB vitest config", () => {
    const config = fs.readFileSync(path.join(root, "tests/db/vitest.config.ts"), "utf8");
    expect(config).toContain(
      'include: ["tests/db/**/*.test.ts", ' + JSON.stringify(EXTRA_FILES[0]) + "]"
    );
    expect(files.length).toBeGreaterThan(600);
    for (const f of EXTRA_FILES) expect(fs.existsSync(path.join(root, f))).toBe(true);
  });

  it("puts every file in exactly one shard, the same way every time", () => {
    const shards = assignShards(files, timings, 6);
    const all = shards.flatMap((s: { files: string[] }) => s.files);
    expect([...all].sort()).toEqual(files);
    expect(new Set(all).size).toBe(files.length);
    expect(assignShards(files, timings, 6)).toEqual(shards);
  });

  it("passes no path that vitest would also match inside another file's path", () => {
    // vitest treats each argument as a substring filter on the file path.
    const clashes: string[] = [];
    for (const a of files)
      for (const b of files) if (a !== b && b.includes(a)) clashes.push(`${a} in ${b}`);
    expect(clashes).toEqual([]);
  });

  it("keeps the shards within 10% of each other, and handles a new file", () => {
    const sums = assignShards(files, timings, 6).map((s: { ms: number }) => s.ms);
    expect(Math.max(...sums) / Math.min(...sums)).toBeLessThan(1.1);
    const extra = assignShards([...files, "tests/db/zz-new.test.ts"], timings, 6);
    expect(extra.flatMap((s: { files: string[] }) => s.files)).toContain("tests/db/zz-new.test.ts");
  });

  it("records a time for most files (refresh with --update when this fails)", () => {
    const missing = files.filter((f) => !(f in timings));
    expect(missing.length).toBeLessThan(files.length * 0.15);
  });
});
