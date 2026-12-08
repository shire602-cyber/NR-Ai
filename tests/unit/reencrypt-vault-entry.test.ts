import { describe, expect, it } from "vitest";

import { isDirectExecution } from "../../scripts/ops/reencrypt-vault";

// T-716: the script runs as the tsx source in a checkout and as the esbuild bundle
// dist/reencrypt-vault.js in the deployed image; importing it (tests, other scripts) must not run it.
describe("reencrypt-vault direct-execution guard (T-716)", () => {
  it("runs for the tsx source and the shipped bundle, on POSIX and Windows paths", () => {
    expect(isDirectExecution("/app/dist/reencrypt-vault.js")).toBe(true);
    expect(isDirectExecution("/repo/scripts/ops/reencrypt-vault.ts")).toBe(true);
    expect(isDirectExecution("C:\\repo\\scripts\\ops\\reencrypt-vault.ts")).toBe(true);
    expect(isDirectExecution("reencrypt-vault.mjs")).toBe(true);
  });

  it("does not run for other entry points, look-alike names or no argv", () => {
    expect(isDirectExecution(undefined)).toBe(false);
    expect(isDirectExecution("")).toBe(false);
    expect(isDirectExecution("/app/dist/index.js")).toBe(false);
    expect(isDirectExecution("/repo/node_modules/vitest/vitest.mjs")).toBe(false);
    expect(isDirectExecution("/app/dist/not-reencrypt-vault.js")).toBe(false);
    expect(isDirectExecution("/app/dist/reencrypt-vault.js.map")).toBe(false);
  });
});
