// T-178: scripts/check-import-cycles.mjs fails on a new static import cycle under server/, even
// when the cycle passes tsx and vitest (T-171: auth.ts <-> companyRolePolicy.ts deadlocked the
// esbuild bundle). It runs on a temporary fixture tree, with and without a cycle.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const script = join(process.cwd(), "scripts", "check-import-cycles.mjs");
const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "cycles-"));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

function run(root: string, baseline?: string[][]) {
  const baselineFile = join(root, "baseline.json");
  writeFileSync(baselineFile, JSON.stringify({ cycles: baseline ?? [] }));
  const res = spawnSync(process.execPath, [script, "--root", root, "--baseline", baselineFile], {
    encoding: "utf8",
  });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("import cycle guard", () => {
  it("passes on an acyclic tree", () => {
    const root = fixture({
      "server/a.ts": `import { b } from "./b";\nexport const a = b;\n`,
      "server/b.ts": `export const b = 1;\n`,
    });
    expect(run(root).code).toBe(0);
  });

  it("fails on a new cycle and names its members", () => {
    const root = fixture({
      "server/middleware/auth.ts": `import { p } from "./policy";\nexport const a = p;\n`,
      "server/middleware/policy.ts": `import { a } from "./auth";\nexport const p = a;\n`,
    });
    const res = run(root);
    expect(res.code).toBe(1);
    expect(res.err).toContain("new import cycle");
    expect(res.err).toContain("server/middleware/auth.ts");
    expect(res.err).toContain("server/middleware/policy.ts");
  });

  it("ignores type-only and dynamic imports", () => {
    const root = fixture({
      "server/a.ts": `import type { B } from "./b";\nexport type A = B;\n`,
      "server/b.ts": `import { type A } from "./a";\nexport type B = A;\nexport const lazy = () => import("./a");\n`,
    });
    expect(run(root).code).toBe(0);
  });

  it("sees cycles through index files, re-exports and the @shared alias", () => {
    const root = fixture({
      "server/x/index.ts": `export * from "./y";\n`,
      "server/x/y.ts": `import { z } from "@shared/z";\nexport const y = z;\n`,
      "shared/z.ts": `import { y } from "../server/x";\nexport const z = y;\n`,
    });
    expect(run(root).code).toBe(1);
  });

  it("passes a baselined cycle, fails when it grows, hints when it shrinks", () => {
    const baseline = [["server/a.ts", "server/b.ts"]];
    const cyc = { "server/a.ts": `import "./b";\n`, "server/b.ts": `import "./a";\n` };
    expect(run(fixture(cyc), baseline).code).toBe(0);

    const grown = run(
      fixture({
        "server/a.ts": `import "./b";\n`,
        "server/b.ts": `import "./a";\nimport "./c";\n`,
        "server/c.ts": `import "./b";\n`,
      }),
      baseline
    );
    expect(grown.code).toBe(1);
    expect(grown.err).toContain("grew");

    const shrunk = run(
      fixture({ "server/a.ts": `export const a = 1;\n`, "server/b.ts": `import "./a";\n` }),
      baseline
    );
    expect(shrunk.code).toBe(0);
    expect(shrunk.out).toContain("--update");
  });
});
