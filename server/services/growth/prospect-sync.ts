// C1 sync adapter contract and generic runner. No live connector exists (no credentials): an
// adapter maps an external record to an ingest input, the runner owns idempotency (touches are
// unique per source + external id), the cursor/checkpoint, and the persisted failed-event queue
// (attempt count, capped backoff, one manual replay).

import { eq, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import { growthSyncCursors, growthSyncFailures } from "../../../shared/schema";
import { PROSPECT_SOURCES, type ProspectSource } from "../../../shared/validators/growth-prospects";
import { DomainError } from "../../errors";
import { createLogger } from "../../config/logger";
import { listJobs, registerJob } from "../../platform/job-registry";
import { ingestTouch, type IngestInput, type IngestOutcome } from "./prospects";
import { SYNC_MAX_ATTEMPTS, normalizeTrn } from "./prospect-match";

const log = createLogger("growth-prospect-sync");

export interface SyncRecord {
  source: ProspectSource;
  externalId: string;
  payload: Record<string, unknown>;
}

export interface SyncAdapter {
  /** Stable adapter name; keys the cursor and the failed-event queue. */
  name: string;
  /** Object mapping: external payload to an ingest input. Throw SyncMappingError on bad data. */
  map(record: SyncRecord): IngestInput;
  /** Polling adapters only (none yet: no credentials). Returns a page after `cursor`. */
  pull?(cursor: string | null): Promise<{ records: SyncRecord[]; nextCursor: string | null }>;
}

export class SyncMappingError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "SyncMappingError";
  }
}

const adapters = new Map<string, SyncAdapter>();
export function registerSyncAdapter(adapter: SyncAdapter): void {
  adapters.set(adapter.name, adapter);
}
export function getSyncAdapter(name: string): SyncAdapter | undefined {
  return adapters.get(name);
}

// ─── Object mapping shared by adapters ────────────────────────────────────────

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function truthy(v: unknown): boolean | null {
  const s = str(v)?.toLowerCase();
  if (!s) return null;
  if (["yes", "y", "true", "1", "opted_in", "opt-in"].includes(s)) return true;
  if (["no", "n", "false", "0"].includes(s)) return false;
  return null;
}

/** Map a snake_case payload (CSV row, webhook body) to an ingest input. Strict on bad values. */
export function mapProspectPayload(
  source: ProspectSource,
  externalId: string,
  p: Record<string, unknown>
): IngestInput {
  const legalName = str(p.legal_name ?? p.company_name ?? p.company);
  if (!legalName) throw new SyncMappingError("GROWTH_NAME_REQUIRED", "legal_name is required");
  const trnRaw = str(p.trn);
  if (trnRaw && normalizeTrn(trnRaw) === "invalid") {
    throw new SyncMappingError("GROWTH_TRN_INVALID", "trn must be 15 digits");
  }
  const email = str(p.contact_email ?? p.email);
  if (email && !EMAIL_RE.test(email)) {
    throw new SyncMappingError("GROWTH_EMAIL_INVALID", "contact_email is not a valid email");
  }
  const langRaw = str(p.language)?.toLowerCase();
  let language: "en" | "ar" | null = null;
  if (langRaw) {
    if (langRaw.startsWith("ar")) language = "ar";
    else if (langRaw.startsWith("en")) language = "en";
    else throw new SyncMappingError("GROWTH_LANGUAGE_INVALID", "language must be en or ar");
  }
  const receivedRaw = str(p.received_at);
  let receivedAt: Date | undefined;
  if (receivedRaw) {
    const d = new Date(receivedRaw);
    if (Number.isNaN(d.getTime())) {
      throw new SyncMappingError("GROWTH_DATE_INVALID", "received_at is not a valid date");
    }
    receivedAt = d;
  }
  const contactName = str(p.contact_name);
  const phone = str(p.contact_phone ?? p.phone);
  const consent = truthy(p.marketing_consent);
  return {
    source,
    externalId,
    receivedAt,
    legalName,
    jurisdiction: str(p.jurisdiction),
    licenceId: str(p.licence_id ?? p.trade_licence_id),
    trn: trnRaw,
    language,
    currentSoftware: str(p.current_software),
    sizeBand: str(p.size_band),
    partnerRef: str(p.partner_ref),
    partnerFirmId: str(p.partner_firm_id),
    contact:
      contactName || email || phone
        ? {
            fullName: contactName,
            email,
            phone,
            role: str(p.contact_role),
            language,
            marketingConsent: consent,
          }
        : null,
    payload: p,
  };
}

// ─── Runner ───────────────────────────────────────────────────────────────────

export interface SyncRowResult {
  source: string;
  externalId: string;
  status: "created" | "merged" | "replayed" | "failed";
  needsReview?: boolean;
  prospectId?: string;
  errorCode?: string;
}

export interface SyncStats {
  processed: number;
  created: number;
  merged: number;
  replayed: number;
  needsReview: number;
  failed: number;
}

export function emptyStats(): SyncStats {
  return { processed: 0, created: 0, merged: 0, replayed: 0, needsReview: 0, failed: 0 };
}

function describeError(err: unknown): { code: string; message: string } {
  if (err instanceof SyncMappingError) return { code: err.code, message: err.message };
  if (err instanceof DomainError) return { code: err.code, message: err.message };
  const message = err instanceof Error ? err.message : String(err);
  return { code: "SYNC_UNEXPECTED", message: message.slice(0, 500) };
}

type ProcessResult =
  | { ok: true; outcome: IngestOutcome }
  | { ok: false; code: string; message: string };

async function processRecord(adapter: SyncAdapter, record: SyncRecord): Promise<ProcessResult> {
  try {
    const input = adapter.map(record);
    return { ok: true, outcome: await ingestTouch(input) };
  } catch (err) {
    const { code, message } = describeError(err);
    return { ok: false, code, message };
  }
}

async function recordFailure(
  adapterName: string,
  record: SyncRecord,
  code: string,
  message: string
): Promise<void> {
  await db.execute(sql`
    INSERT INTO growth_sync_failures
      (adapter, source, external_id, payload, error_code, error_message, attempts, next_attempt_at, status)
    VALUES (${adapterName}, ${record.source}, ${record.externalId}, ${JSON.stringify(record.payload)}::jsonb,
            ${code}, ${message}, 1, now() + interval '60 seconds', 'pending')
    ON CONFLICT (adapter, source, external_id) DO UPDATE SET
      attempts = growth_sync_failures.attempts + 1,
      error_code = EXCLUDED.error_code,
      error_message = EXCLUDED.error_message,
      payload = EXCLUDED.payload,
      next_attempt_at = CASE WHEN growth_sync_failures.attempts + 1 >= ${SYNC_MAX_ATTEMPTS} THEN NULL
        ELSE now() + LEAST(60 * power(2, growth_sync_failures.attempts), 3600) * interval '1 second' END,
      status = CASE WHEN growth_sync_failures.attempts + 1 >= ${SYNC_MAX_ATTEMPTS} THEN 'dead' ELSE 'pending' END,
      updated_at = now()`);
}

async function resolveFailure(adapterName: string, record: SyncRecord): Promise<void> {
  await db.execute(sql`
    UPDATE growth_sync_failures SET status = 'resolved', next_attempt_at = NULL, updated_at = now()
    WHERE adapter = ${adapterName} AND source = ${record.source} AND external_id = ${record.externalId}
      AND status <> 'resolved'`);
}

function tally(stats: SyncStats, r: ProcessResult, record: SyncRecord): SyncRowResult {
  stats.processed++;
  if (!r.ok) {
    stats.failed++;
    return {
      source: record.source,
      externalId: record.externalId,
      status: "failed",
      errorCode: r.code,
    };
  }
  const o = r.outcome;
  const needsReview = "reviewIds" in o && o.reviewIds.length > 0;
  if (o.outcome === "created") stats.created++;
  else if (o.outcome === "merged") stats.merged++;
  else stats.replayed++;
  if (needsReview) stats.needsReview++;
  return {
    source: record.source,
    externalId: record.externalId,
    status: o.outcome,
    needsReview,
    prospectId: o.prospectId,
  };
}

export async function runSync(opts: {
  adapter: SyncAdapter;
  scope?: string;
  records?: SyncRecord[];
}): Promise<{ stats: SyncStats; results: SyncRowResult[]; cursor: string | null }> {
  const scope = opts.scope ?? "default";
  const [cursorRow] = await db
    .select()
    .from(growthSyncCursors)
    .where(
      sql`${growthSyncCursors.adapter} = ${opts.adapter.name} AND ${growthSyncCursors.scope} = ${scope}`
    )
    .limit(1);
  let nextCursor: string | null = cursorRow?.cursor ?? null;
  let records = opts.records;
  if (!records) {
    if (!opts.adapter.pull) {
      throw new DomainError("GROWTH_ADAPTER_NOT_PULLABLE", 400, undefined, "Adapter cannot pull");
    }
    const page = await opts.adapter.pull(nextCursor);
    records = page.records;
    nextCursor = page.nextCursor ?? nextCursor;
  }
  const stats = emptyStats();
  const results: SyncRowResult[] = [];
  for (const record of records) {
    const r = await processRecord(opts.adapter, record);
    if (r.ok) await resolveFailure(opts.adapter.name, record);
    else await recordFailure(opts.adapter.name, record, r.code, r.message);
    results.push(tally(stats, r, record));
  }
  await db
    .insert(growthSyncCursors)
    .values({
      adapter: opts.adapter.name,
      scope,
      cursor: nextCursor,
      checkpointAt: new Date(),
      lastRunStats: { ...stats },
    })
    .onConflictDoUpdate({
      target: [growthSyncCursors.adapter, growthSyncCursors.scope],
      set: { cursor: nextCursor, checkpointAt: new Date(), lastRunStats: { ...stats } },
    });
  log.info({ adapter: opts.adapter.name, scope, ...stats }, "growth sync run finished");
  return { stats, results, cursor: nextCursor };
}

/** Automatic retries of events whose backoff has elapsed (capped attempts, then dead). */
/** Most failed events one scheduled retry tick processes (across all adapters). */
export const PROSPECT_RETRY_BATCH = 50;

export async function retryDueFailures(
  adapterName: string,
  now: Date = new Date(),
  limit: number = PROSPECT_RETRY_BATCH
) {
  const adapter = getSyncAdapter(adapterName);
  if (!adapter) throw new DomainError("GROWTH_ADAPTER_UNKNOWN", 404, undefined, "Unknown adapter");
  const due = rowsFromResult<{ id: string }>(
    await db.execute(sql`
      SELECT id FROM growth_sync_failures
      WHERE adapter = ${adapterName} AND status = 'pending'
        AND next_attempt_at IS NOT NULL AND next_attempt_at <= ${now}
        AND attempts < ${SYNC_MAX_ATTEMPTS}
      ORDER BY next_attempt_at LIMIT ${limit}`)
  );
  const stats = emptyStats();
  for (const { id } of due) {
    const [row] = await db.select().from(growthSyncFailures).where(eq(growthSyncFailures.id, id));
    if (!row) continue;
    const record: SyncRecord = {
      source: row.source as ProspectSource,
      externalId: row.externalId,
      payload: row.payload,
    };
    const r = await processRecord(adapter, record);
    if (r.ok) await resolveFailure(adapterName, record);
    else await recordFailure(adapterName, record, r.code, r.message);
    tally(stats, r, record);
  }
  return stats;
}

/** One scheduled tick: retry due failures for every registered adapter, within one shared batch cap. */
export async function retryAllDueFailures(
  now: Date = new Date(),
  limit: number = PROSPECT_RETRY_BATCH
): Promise<{ processed: number }> {
  let remaining = limit;
  let processed = 0;
  for (const name of adapters.keys()) {
    if (remaining <= 0) break;
    const stats = await retryDueFailures(name, now, remaining);
    const n = stats.processed;
    processed += n;
    remaining -= n;
  }
  return { processed };
}

/** Register the prospect retry job once (the registry skips overlapping ticks). */
export function registerProspectRetryJob(): void {
  if (listJobs().some((j) => j.name === "growth.prospectSyncRetry")) return;
  registerJob({
    name: "growth.prospectSyncRetry",
    cron: "*/5 * * * *",
    description: "Retry failed growth prospect sync events whose backoff has elapsed",
    run: async () => {
      const { processed } = await retryAllDueFailures();
      if (processed > 0) log.info({ processed }, "growth prospect sync retry tick");
    },
  });
}

export async function listSyncFailures(status?: "pending" | "resolved" | "dead") {
  const rows = await db
    .select()
    .from(growthSyncFailures)
    .where(status ? eq(growthSyncFailures.status, status) : undefined)
    .orderBy(sql`${growthSyncFailures.createdAt} DESC`)
    .limit(500);
  return rows.map((r) => ({ ...r, canReplay: r.replayedAt === null && r.status !== "resolved" }));
}

/** Replay one failed event, once and only once. Success resolves it; a second failure kills it. */
export async function replayFailure(id: string, actor: string) {
  const [existing] = await db
    .select()
    .from(growthSyncFailures)
    .where(eq(growthSyncFailures.id, id));
  if (!existing) {
    throw new DomainError(
      "GROWTH_SYNC_FAILURE_NOT_FOUND",
      404,
      undefined,
      "Failed event not found"
    );
  }
  const adapter = getSyncAdapter(existing.adapter);
  if (!adapter) throw new DomainError("GROWTH_ADAPTER_UNKNOWN", 404, undefined, "Unknown adapter");
  const claimed = rowsFromResult<{ id: string }>(
    await db.execute(sql`
      UPDATE growth_sync_failures
      SET replayed_at = now(), replayed_by = ${actor}::uuid, updated_at = now()
      WHERE id = ${id}::uuid AND replayed_at IS NULL AND status <> 'resolved'
      RETURNING id`)
  );
  if (claimed.length === 0) {
    if (existing.status === "resolved") {
      throw new DomainError(
        "GROWTH_SYNC_ALREADY_RESOLVED",
        409,
        undefined,
        "Event already resolved"
      );
    }
    throw new DomainError(
      "GROWTH_SYNC_ALREADY_REPLAYED",
      409,
      undefined,
      "Event already replayed once"
    );
  }
  const record: SyncRecord = {
    source: existing.source as ProspectSource,
    externalId: existing.externalId,
    payload: existing.payload,
  };
  const r = await processRecord(adapter, record);
  if (r.ok) {
    await resolveFailure(existing.adapter, record);
    return {
      id,
      status: "resolved" as const,
      outcome: r.outcome.outcome,
      prospectId: r.outcome.prospectId,
    };
  }
  await db.execute(sql`
    UPDATE growth_sync_failures
    SET status = 'dead', attempts = attempts + 1, error_code = ${r.code}, error_message = ${r.message},
        next_attempt_at = NULL, updated_at = now()
    WHERE id = ${id}::uuid`);
  return { id, status: "dead" as const, errorCode: r.code };
}

export function isProspectSource(v: string): v is ProspectSource {
  return (PROSPECT_SOURCES as readonly string[]).includes(v);
}
