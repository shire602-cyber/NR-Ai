import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLogger } from "./config/logger";
import { getLatestAppliedMigrationMillis } from "./db";

/**
 * T-451: readiness check that the database has every migration the shipped code expects.
 *
 * With AUTO_MIGRATE_ON_BOOT=false the release phase (`node dist/migrate.js`) is the only thing that
 * migrates. If it is skipped or fails, new code would otherwise pass the healthcheck against an old
 * schema.
 *
 * Comparison: Drizzle's migrator records one ledger row per applied migration (`created_at` = the
 * journal entry's `when`) and itself decides what to run by comparing each journal `when` with the
 * newest `created_at`. We use the same rule: the database is current when the largest journal
 * `when` is <= the largest ledger `created_at`. Counts are not used: the journal legitimately has
 * gaps (neutralised 0054, retired numbers, reserved 0089-0109 placeholders) and the legacy baseline
 * inserts ledger rows for a cut-off set, so row counts are not comparable.
 *
 * Fails open (reports "unknown", logs one warning) when the ledger table or the journal cannot be
 * read, so a misconfiguration cannot take production down on its own.
 */
export type MigrationReadiness = "ok" | "pending" | "unknown" | "skipped";

const log = createLogger("migration-readiness");
const CACHE_TTL_MS = 60_000;

const here = path.dirname(fileURLToPath(import.meta.url));
// server/ in dev and dist/ when bundled: both sit directly under the project root, which ships
// migrations/ (Dockerfile copies it next to dist/).
const DEFAULT_JOURNAL_PATH = path.resolve(here, "..", "migrations", "meta", "_journal.json");

export interface MigrationReadinessDeps {
  /** Largest `when` in the journal, or null when the journal cannot be read. */
  readJournalLatest: () => number | null;
  getApplied: () => Promise<{ ledger: boolean; latest: number | null }>;
  now: () => number;
}

function readJournalLatestFromDisk(): number | null {
  const parsed = JSON.parse(readFileSync(DEFAULT_JOURNAL_PATH, "utf8")) as {
    entries?: Array<{ when?: unknown }>;
  };
  const whens = (parsed.entries ?? [])
    .map((e) => e.when)
    .filter((w): w is number => typeof w === "number" && Number.isFinite(w));
  return whens.length > 0 ? Math.max(...whens) : null;
}

const defaultDeps: MigrationReadinessDeps = {
  readJournalLatest: readJournalLatestFromDisk,
  getApplied: () => getLatestAppliedMigrationMillis(),
  now: () => Date.now(),
};

let cache: { at: number; value: MigrationReadiness } | null = null;
let inFlight: Promise<MigrationReadiness> | null = null;
let warned = false;

function warnOnce(reason: string): void {
  if (warned) return;
  warned = true;
  log.warn({ reason }, "Migration readiness check skipped (failing open)");
}

function skipRequested(): boolean {
  const v = (process.env.READY_SKIP_MIGRATION_CHECK ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

async function compute(deps: MigrationReadinessDeps): Promise<MigrationReadiness> {
  try {
    const journalLatest = deps.readJournalLatest();
    if (journalLatest === null) {
      warnOnce("journal unreadable or empty");
      return "unknown";
    }
    const applied = await deps.getApplied();
    if (!applied.ledger) {
      warnOnce("migration ledger table missing");
      return "unknown";
    }
    return applied.latest !== null && applied.latest >= journalLatest ? "ok" : "pending";
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const name = err instanceof Error ? err.name : "check failed";
    warnOnce(typeof code === "string" || typeof code === "number" ? `${name} ${code}` : name);
    return "unknown";
  }
}

/** Cached for 60 s; concurrent callers share one in-flight check. Never throws. */
export async function checkMigrationsApplied(
  deps: MigrationReadinessDeps = defaultDeps
): Promise<MigrationReadiness> {
  if (skipRequested()) return "skipped";
  if (cache && deps.now() - cache.at < CACHE_TTL_MS) return cache.value;
  if (inFlight) return inFlight;
  inFlight = compute(deps)
    .then((value) => {
      cache = { at: deps.now(), value };
      return value;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Test hook: forget the cached result and the one-time warning. */
export function resetMigrationReadinessForTests(): void {
  cache = null;
  inFlight = null;
  warned = false;
}
