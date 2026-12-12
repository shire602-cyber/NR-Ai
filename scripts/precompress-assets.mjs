#!/usr/bin/env node
// Brotli-compress the built client assets once, at the slowest setting (quality 11), next to the
// originals (`name.js` -> `name.js.br`). server/vite.ts serves the `.br` file to browsers that
// accept it, which is about 15% smaller than the quality-4 stream the compression middleware
// produces on the fly. Gzip and unsupported clients keep using the originals.
//
// Usage: node scripts/precompress-assets.mjs   (run after `vite build`; idempotent)

import { existsSync, readdirSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";

const brotli = promisify(brotliCompress);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const assetsDirs = ["assets", "firm-assets"].map((d) => join(root, "dist/public", d));
const MIN_BYTES = 1024;
// Brotli runs on libuv's threadpool (4 threads by default), so a few files in flight use the cores.
const CONCURRENCY = Math.max(1, Math.min(availableParallelism(), 8));

const paths = assetsDirs
  .flatMap((dir) => (existsSync(dir) ? readdirSync(dir).map((name) => ({ dir, name })) : []))
  .filter(({ name }) => /\.(js|css)$/.test(name))
  .map(({ dir, name }) => join(dir, name));

// Returns [original bytes, packed bytes] for a file it wrote, or null when it skipped the file.
async function compressOne(path) {
  if ((await stat(path)).size < MIN_BYTES) return null;
  const source = await readFile(path);
  const packed = await brotli(source, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
    },
  });
  // Only keep it when it is actually smaller (it always is for text, but never serve a loss).
  if (packed.length >= source.length) return null;
  await writeFile(`${path}.br`, packed);
  return [source.length, packed.length];
}

// Bounded worker pool. Any rejection (read, compress or write failure) rejects the whole run, so
// the script exits non-zero and the build fails exactly as the synchronous version did.
let next = 0;
const results = [];
async function worker() {
  while (next < paths.length) {
    const path = paths[next++];
    const result = await compressOne(path);
    if (result) results.push(result);
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, paths.length) }, worker));

const files = results.length;
const before = results.reduce((sum, [orig]) => sum + orig, 0);
const after = results.reduce((sum, [, packed]) => sum + packed, 0);
console.log(
  `precompress-assets: ${files} files, ${(before / 1024).toFixed(0)} KB -> ${(after / 1024).toFixed(0)} KB brotli`
);
