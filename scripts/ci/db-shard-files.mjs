#!/usr/bin/env node
// Splits the DB harness test files into CI shards of about equal running time, using the per-file times in
// scripts/ci/db-test-timings.json (vitest's own --shard splits by file count, so one shard got 40% more work).
// A file with no recorded time counts as the median. Every file lands in exactly one shard.
//
//   node scripts/ci/db-shard-files.mjs <shard> <total>   print that shard's files, one per line
//   node scripts/ci/db-shard-files.mjs --summary <total> print each shard's file count and expected seconds
//   node scripts/ci/db-shard-files.mjs --update <log>... rewrite the times from DB shard job logs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const timingsPath = join(root, "scripts/ci/db-test-timings.json");

// Must match `include` in tests/db/vitest.config.ts (a unit test checks this).
export const EXTRA_FILES = ["tests/integration/credit-note-consolidation.test.ts"];

export function dbTestFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".test.ts"))
        out.push(relative(root, full).split("\\").join("/"));
    }
  };
  walk(join(root, "tests/db"));
  return [...out, ...EXTRA_FILES].sort();
}

export function assignShards(files, timings, total) {
  const known = files.map((f) => timings[f]).filter((v) => Number.isFinite(v));
  const sorted = [...known].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 1;
  const weight = (f) => (Number.isFinite(timings[f]) ? timings[f] : median);
  const shards = Array.from({ length: total }, () => ({ ms: 0, files: [] }));
  // Longest first, each to the least-loaded shard; ties broken by name and index, so every job agrees.
  for (const f of [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    let target = shards[0];
    for (const s of shards) if (s.ms < target.ms) target = s;
    target.ms += weight(f);
    target.files.push(f);
  }
  for (const s of shards) s.files.sort();
  return shards;
}

const readTimings = () => JSON.parse(readFileSync(timingsPath, "utf8"));

function main(argv) {
  if (argv[0] === "--update") {
    const pattern =
      /(tests\/(?:db|integration)\/\S+\.test\.ts) \(\d+ tests?[^)]*\)(?: \d+ \w+)? (\d+)ms/;
    const found = {};
    for (const log of argv.slice(1)) {
      for (const line of readFileSync(log, "utf8").split("\n")) {
        const m = pattern.exec(line);
        if (m) found[m[1]] = Number(m[2]);
      }
    }
    const files = dbTestFiles();
    const next = Object.fromEntries(files.filter((f) => f in found).map((f) => [f, found[f]]));
    writeFileSync(timingsPath, JSON.stringify(next, null, 2) + "\n");
    console.log(`db-shard-files: recorded ${Object.keys(next).length} of ${files.length} files`);
    return;
  }
  if (argv[0] === "--summary") {
    const shards = assignShards(dbTestFiles(), readTimings(), Number(argv[1]));
    shards.forEach((s, i) =>
      console.log(`shard ${i + 1}: ${s.files.length} files, about ${Math.round(s.ms / 1000)} s`)
    );
    return;
  }
  const shard = Number(argv[0]);
  const total = Number(argv[1]);
  if (!Number.isInteger(shard) || !Number.isInteger(total) || shard < 1 || shard > total) {
    console.error(
      "usage: db-shard-files.mjs <shard> <total> | --summary <total> | --update <log>..."
    );
    process.exit(2);
  }
  const files = assignShards(dbTestFiles(), readTimings(), total)[shard - 1].files;
  if (!files.length) {
    console.error(`db-shard-files: shard ${shard}/${total} has no files`);
    process.exit(1);
  }
  console.log(files.join("\n"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2));
