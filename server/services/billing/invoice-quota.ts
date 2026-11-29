/**
 * A1: the monthly accounting-invoice allowance, enforced at the company write boundary.
 *
 * Every code path that INSERTs a new sales invoice calls `claimInvoiceSlot` inside the same
 * transaction, before it allocates a number. The claim:
 *
 *   1. takes a per-company transaction advisory lock, so concurrent creates for one company run
 *      the count-and-insert one after the other (the lock is released on commit or rollback);
 *   2. replays an earlier create that carried the same Idempotency-Key (the retry gets the same
 *      invoice back, uses no second slot and is never refused as "the 21st");
 *   3. counts the month's invoices from the invoices table itself (no separate counter that can
 *      drift) and refuses with 402 INVOICE_LIMIT_REACHED when the plan's allowance is used up.
 *
 * WHAT COUNTS (the one rule, also stated in docs/release/A1-ENTITLEMENTS-AUDIT.md): a row in
 * `invoices` with invoice_type = 'invoice' (so credit notes and debit notes never count), whose
 * source is not 'import' (historical migration and spreadsheet imports are the customer's past
 * documents, not new accounting activity), created in the current Dubai calendar month (UTC+4, no
 * DST). Drafts, issued, paid and voided invoices all count (a number was consumed); deleting a draft
 * frees its slot. Cash sales, recurring invoices, quote conversions, API and connector-created
 * invoices count the same as invoices typed in the app.
 *
 * The allowance comes from the company's entitlement (shared/plans.ts): Starter 200, the rest
 * unlimited, the trial unlimited (there is no Free plan). A company past its trial with no plan is
 * read-only (402 PLAN_REQUIRED), the same refusal the route-level lock gives. Firm-billed client
 * books have no entitlement and are not metered. Enforcement follows billingEnforced() like every
 * other plan gate.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { AppDatabase } from "../../db";
import { DomainError } from "../../errors";
import { UNLIMITED } from "../../../shared/plans";
import { billingEnforced, companyEntitlement } from "../../middleware/featureGate";

type Tx = Pick<AppDatabase, "execute">;

const DUBAI_OFFSET_MS = 4 * 3600_000;

/** [start, end) of the Dubai calendar month containing `now`, as UTC instants, plus "YYYY-MM". */
export function dubaiMonthBounds(now: Date = new Date()): {
  period: string;
  start: Date;
  end: Date;
} {
  const dubai = new Date(now.getTime() + DUBAI_OFFSET_MS);
  const y = dubai.getUTCFullYear();
  const m = dubai.getUTCMonth();
  return {
    period: `${y}-${String(m + 1).padStart(2, "0")}`,
    start: new Date(Date.UTC(y, m, 1) - DUBAI_OFFSET_MS),
    end: new Date(Date.UTC(y, m + 1, 1) - DUBAI_OFFSET_MS),
  };
}

/** timestamp-without-time-zone literal (UTC wall clock, the way invoices.created_at is stored). */
const utcStamp = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

/** Invoices that count against the allowance in the Dubai month containing `now`. */
export async function countMonthInvoices(
  tx: Tx,
  companyId: string,
  now: Date = new Date()
): Promise<number> {
  const { start, end } = dubaiMonthBounds(now);
  const { rows } = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
      FROM invoices
     WHERE company_id = ${companyId}
       AND invoice_type = 'invoice'
       AND source <> 'import'
       AND created_at >= ${utcStamp(start)}::timestamp
       AND created_at <  ${utcStamp(end)}::timestamp`);
  return Number(rows[0]?.n ?? 0);
}

// ── Idempotency (no schema: claims live in usage_counters under a reserved period) ───────────────

const IDEM_PERIOD = "idem";
const IDEM_PREFIX = "idem:inv:";
const IDEM_TTL_HOURS = 72;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

const keyDigest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);

/** The Idempotency-Key header, or undefined when absent or not a plausible key. */
export function idempotencyKeyOf(header: unknown): string | undefined {
  const v = Array.isArray(header) ? header[0] : header;
  return typeof v === "string" && IDEMPOTENCY_KEY_RE.test(v.trim()) ? v.trim() : undefined;
}

async function findClaim(tx: Tx, companyId: string, key: string): Promise<string | null> {
  // Only claims whose invoice still exists (a deleted draft leaves a stale claim that must not
  // replay), newest first so the answer is deterministic.
  const { rows } = await tx.execute<{ metric: string }>(sql`
    SELECT u.metric FROM usage_counters u
      JOIN invoices i ON i.company_id = u.company_id
       AND i.id::text = substring(u.metric FROM '[^:]+$')
     WHERE u.company_id = ${companyId} AND u.period = ${IDEM_PERIOD}
       AND u.metric LIKE ${`${IDEM_PREFIX}${keyDigest(key)}:%`}
     ORDER BY u.updated_at DESC, u.metric
     LIMIT 1`);
  const metric = rows[0]?.metric;
  return metric ? metric.slice(metric.lastIndexOf(":") + 1) : null;
}

/** Remember that `key` produced `invoiceId` (call in the same transaction as the insert). */
export async function recordInvoiceIdempotency(
  tx: Tx,
  companyId: string,
  key: string | undefined,
  invoiceId: string
): Promise<void> {
  if (!key) return;
  await tx.execute(sql`
    INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
         VALUES (${companyId}, ${IDEM_PERIOD}, ${`${IDEM_PREFIX}${keyDigest(key)}:${invoiceId}`}, 1, now())
    ON CONFLICT (company_id, period, metric) DO NOTHING`);
}

export type InvoiceSlot = { replayOf: null } | { replayOf: string };

export interface ClaimOptions {
  now?: Date;
  idempotencyKey?: string;
}

/**
 * Claim one invoice slot for `companyId` inside `tx`. Returns `{ replayOf: invoiceId }` when the
 * idempotency key already created an invoice (the caller returns that invoice and inserts
 * nothing); `{ replayOf: null }` when the caller may insert. Throws 402 INVOICE_LIMIT_REACHED when
 * the month's allowance is used up.
 */
export async function claimInvoiceSlot(
  tx: Tx,
  companyId: string,
  opts: ClaimOptions = {}
): Promise<InvoiceSlot> {
  const now = opts.now ?? new Date();
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`invoice-quota:${companyId}`}, 0))`
  );

  if (opts.idempotencyKey) {
    const prior = await findClaim(tx, companyId, opts.idempotencyKey);
    if (prior) {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM invoices WHERE id = ${prior} AND company_id = ${companyId}`
      );
      if (rows[0]) return { replayOf: prior };
    }
    // Expired claims are pruned here, under the lock, so the table cannot grow without bound.
    await tx.execute(sql`
      DELETE FROM usage_counters
       WHERE company_id = ${companyId} AND period = ${IDEM_PERIOD}
         AND updated_at < now() - make_interval(hours => ${IDEM_TTL_HOURS})`);
  }

  if (!billingEnforced()) return { replayOf: null };
  const ent = await companyEntitlement(companyId, now, tx);
  if (ent === null) return { replayOf: null }; // firm-billed client books are not plan-metered
  if (ent.state === "expired") {
    // Background paths (recurring generation, API and connector drafts) reach here without the
    // route-level lock: the read-only rule applies to them as well.
    throw new DomainError(
      "PLAN_REQUIRED",
      402,
      { companyId },
      "Your free trial has ended. Choose and activate a paid plan to make changes. Your data is saved."
    );
  }
  const limit = ent.limits.maxInvoicesPerMonth;
  if (limit === UNLIMITED) return { replayOf: null };

  const used = await countMonthInvoices(tx, companyId, now);
  if (used >= limit) {
    const { period } = dubaiMonthBounds(now);
    throw new DomainError(
      "INVOICE_LIMIT_REACHED",
      402,
      {
        resource: "invoices",
        used,
        limit,
        period,
        currentTier: ent.planId,
        planState: ent.state,
        upgrade: { url: "/subscription" },
      },
      `You have used all ${limit} invoices on your plan for ${period}. Upgrade your plan or wait for next month to create more.`
    );
  }
  return { replayOf: null };
}
