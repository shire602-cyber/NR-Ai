import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script helper without type declarations
import { npmInvocation } from "../../scripts/qa/npm-command.mjs";

describe("npmInvocation", () => {
  const args = ["audit", "--omit=dev", "--json"];

  it("runs npm through cmd.exe on win32", () => {
    expect(npmInvocation(args, "win32")).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", "npm", ...args],
      shell: false,
    });
  });

  it("keeps plain npm without a shell on linux and darwin", () => {
    for (const p of ["linux", "darwin"]) {
      expect(npmInvocation(args, p)).toEqual({ command: "npm", args, shell: false });
    }
  });
});
