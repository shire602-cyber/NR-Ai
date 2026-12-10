/**
 * T-1048: scripts/precompress-assets.mjs compresses asynchronously, but its output must stay
 * byte-identical to the old synchronous quality-11 brotli, with the same skip rules, and a
 * failure must still exit non-zero. The script locates dist/ from its own path, so the test runs a
 * copy placed in a temporary tree.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(__dirname, "../../scripts/precompress-assets.mjs");
const dirs: string[] = [];

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "precompress-"));
  dirs.push(root);
  fs.mkdirSync(path.join(root, "scripts"));
  fs.copyFileSync(SCRIPT, path.join(root, "scripts/precompress-assets.mjs"));
  for (const d of ["assets", "firm-assets"])
    fs.mkdirSync(path.join(root, "dist/public", d), { recursive: true });
  return root;
}
const run = (root: string) =>
  spawnSync(process.execPath, [path.join(root, "scripts/precompress-assets.mjs")], {
    encoding: "utf8",
  });

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("precompress-assets", () => {
  it("writes byte-identical .br files and skips small and non-js/css files", () => {
    const root = makeTree();
    const big = (n: number) => Buffer.from(`console.log("chunk ${n}");\n`.repeat(400 + n));
    const inputs: Record<string, Buffer> = {
      "assets/a.js": big(1),
      "assets/b.css": big(2),
      "firm-assets/c.js": big(3),
    };
    for (const [rel, data] of Object.entries(inputs))
      fs.writeFileSync(path.join(root, "dist/public", rel), data);
    fs.writeFileSync(path.join(root, "dist/public/assets/tiny.js"), "x");
    fs.writeFileSync(path.join(root, "dist/public/assets/logo.png"), big(4));

    const res = run(root);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("precompress-assets: 3 files");
    for (const [rel, data] of Object.entries(inputs)) {
      const expected = zlib.brotliCompressSync(data, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
        },
      });
      expect(fs.readFileSync(path.join(root, "dist/public", `${rel}.br`)).equals(expected)).toBe(
        true
      );
    }
    expect(fs.existsSync(path.join(root, "dist/public/assets/tiny.js.br"))).toBe(false);
    expect(fs.existsSync(path.join(root, "dist/public/assets/logo.png.br"))).toBe(false);
  });

  it("exits non-zero when a file cannot be compressed", () => {
    const root = makeTree();
    // A dangling symlink named like a chunk: listed, but stat/read fails.
    fs.symlinkSync(path.join(root, "missing.js"), path.join(root, "dist/public/assets/broken.js"));
    const res = run(root);
    expect(res.status).not.toBe(0);
  });
});
