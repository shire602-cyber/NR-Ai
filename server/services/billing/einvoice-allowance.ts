/**
 * A1: the INTERNAL document safeguard of the E-invoicing package (shared/plans.ts EINVOICE_PLAN_ID).
 *
 * Customers are told the package has unlimited e-invoices. This module keeps a hidden cap so a
 * runaway integration cannot cost NR unbounded provider fees. Nothing here is shown to customers:
 * no public or tenant API returns the figure, the used count or the remaining count, and no
 * customer-facing message names a number. The cap, how to lift it and the refund procedure are
 * documented in docs/release/A1-ENTITLEMENTS-AUDIT.md (an internal document) only.
 *
 * COUNTING RULE: every e-invoice document the company SENDS or RECEIVES counts as one document: an
 * invoice, a credit note or a debit note, outbound or inbound. A document counts once however many
 * times it is retried, resubmitted after a rejection or delivered again, because the unit is the
 * document (the outbound invoice row, the inbound document row), not the request.
 *
 * CAP: INTERNAL_DOCUMENTS_PER_YEAR per subscription year (the year runs from the day the package
 * was first activated: the anchor), or a per-company override set by an NR admin. Unused documents
 * carry over to the next year. A year that went over (inbound is never refused) carries nothing.
 * There is no overage charge and no automatic purchase.
 *
 *   outbound at the cap -> HELD: 409 EINVOICE_ON_HOLD with a neutral message ("needs attention, our
 *                          team will contact you"), NR admins notified
 *   inbound at the cap  -> still received and stored (never dropped), marked over the cap
 *                          internally, NR admins notified once per document
 *   NR admin unblock    -> PUT /api/admin/companies/:companyId/einvoice-cap (raise or lift, audited)
 *
 * STORAGE (no migration): `usage_counters` rows, unique per (company, period, metric):
 *   period `einv-y<k>`,   metric `documents`      documents counted in subscription year k
 *   period `einv-doc`,    metric `out:<id>`       marker: outbound invoice <id> was counted
 *   period `einv-doc`,    metric `in:<id>`        marker: inbound document <id> was counted
 *   period `einv-doc`,    metric `over:<id>`      marker: inbound document <id> arrived over the cap
 *   period `einv-doc`,    metric `hold:<day>`     marker: admins were told about a hold that day
 *   period `einv-anchor`, metric `<YYYY-MM-DD>`   the day the subscription year starts
 *   period `einv-last`,   metric `einvoice`       marker: the company's last paid plan was the
 *                          package (set on activation, cleared when a tier plan is applied; a
 *                          cancelled package keeps it, so the gate knows the company lapsed)
 *   period `einv-cap`,    metric `from:<k>`       count = this company's per-year cap from year k on
 *
 * CONCURRENCY: every claim takes a per-company transaction advisory lock, so two documents
 * arriving together cannot both take the last slot; the marker, the counter and the decision are
 * written in the caller's transaction (a rollback undoes the count with the document).
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db, type AppDatabase } from "../../db";
import { DomainError } from "../../errors";
import { EINVOICE_PLAN_ID, type PlanId } from "../../../shared/plans";
import { billingEnforced, companyEntitlement } from "../../middleware/featureGate";
import { createLogger } from "../../config/logger";
import { notificationCopy } from "../../../shared/server-copy";

const log = createLogger("einvoice-allowance");

type Tx = Pick<AppDatabase, "execute">;

/** INTERNAL. Never put this figure in shared/plans.ts, an API response or customer copy. */
export const INTERNAL_DOCUMENTS_PER_YEAR = 2000;
/** The per-company cap stored when an NR admin lifts the cap entirely. */
export const LIFTED_CAP = 1_000_000_000;

/**
 * PUT /api/admin/companies/:companyId/einvoice-cap body: an NR admin raises (a number) or lifts
 * (`lift: true`) one company's internal limit; `perYear: null` restores the default. A reason is
 * mandatory and audited. Server-only on purpose: nothing client-reachable names the limit.
 */
export const adminEInvoiceCapBody = z
  .object({
    perYear: z.number().int().min(1).max(1_000_000).nullable().optional(),
    lift: z.boolean().optional(),
    reason: z.string().trim().min(5).max(500),
  })
  .strict()
  .refine((b) => b.lift === true || b.perYear !== undefined, {
    message: "Give a new value, lift it, or send perYear null to restore the default",
  });
export type AdminEInvoiceCapBody = z.infer<typeof adminEInvoiceCapBody>;

export type EInvoiceDirection = "outbound" | "inbound";

const COUNT_METRIC = "documents";
const MARKER_PERIOD = "einv-doc";
const ANCHOR_PERIOD = "einv-anchor";
const CAP_PERIOD = "einv-cap";
const LAST_PLAN_PERIOD = "einv-last";
const yearPeriod = (k: number) => `einv-y${k}`;
const markerMetric = (direction: EInvoiceDirection, id: string) =>
  `${direction === "outbound" ? "out" : "in"}:${id}`;

// ── Pure rules ───────────────────────────────────────────────────────────────────────────────

/** Whole subscription years elapsed between the anchor day (YYYY-MM-DD) and `now` (UTC dates). */
export function subscriptionYearIndex(anchorDay: string, now: Date): number {
  const [ay, am, ad] = anchorDay.split("-").map(Number);
  let years = now.getUTCFullYear() - ay;
  const beforeAnniversary =
    now.getUTCMonth() + 1 < am || (now.getUTCMonth() + 1 === am && now.getUTCDate() < ad);
  if (beforeAnniversary) years -= 1;
  return Math.max(0, years);
}

/** First day (UTC) of subscription year `k`, as YYYY-MM-DD. */
export function subscriptionYearStart(anchorDay: string, k: number): string {
  const [ay, am, ad] = anchorDay.split("-").map(Number);
  return `${String(ay + k).padStart(4, "0")}-${String(am).padStart(2, "0")}-${String(ad).padStart(2, "0")}`;
}

export interface Allowance {
  /** Documents the current year may use: the per-year cap plus what carried over. */
  allowance: number;
  /** Documents counted in the current year. */
  used: number;
  /** Allowance left (never negative). */
  remaining: number;
  /** Documents carried into the current year from earlier ones. */
  carriedOver: number;
}

/**
 * The allowance of year `yearIndex` given the documents counted in each earlier year
 * (`usedByYear[k]`, missing = 0): every year adds `perYear`, and whatever a year did not use
 * carries into the next one.
 */
export function computeAllowance(
  usedByYear: ReadonlyMap<number, number>,
  yearIndex: number,
  perYear: number | ((year: number) => number) = INTERNAL_DOCUMENTS_PER_YEAR
): Allowance {
  const perYearOf = typeof perYear === "function" ? perYear : () => perYear;
  let carry = 0;
  for (let k = 0; k < yearIndex; k += 1) {
    // A lifted year has no meaningful "unused" part: it carries nothing forward.
    carry =
      perYearOf(k) >= LIFTED_CAP ? 0 : Math.max(0, perYearOf(k) + carry - (usedByYear.get(k) ?? 0));
  }
  const allowance = perYearOf(yearIndex) + carry;
  const used = usedByYear.get(yearIndex) ?? 0;
  return { allowance, used, remaining: Math.max(0, allowance - used), carriedOver: carry };
}

// ── Storage ──────────────────────────────────────────────────────────────────────────────────

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

async function readAnchor(tx: Tx, companyId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ metric: string }>(sql`
    SELECT min(metric) AS metric FROM usage_counters
     WHERE company_id = ${companyId} AND period = ${ANCHOR_PERIOD}`);
  return rows[0]?.metric ?? null;
}

/** The anchor day, creating it from the subscription's period start (else `now`) when missing. */
async function ensureAnchor(tx: Tx, companyId: string, now: Date): Promise<string> {
  const existing = await readAnchor(tx, companyId);
  if (existing) return existing;
  const { rows } = await tx.execute<{ start: Date | string | null }>(sql`
    SELECT current_period_start AS start FROM subscriptions
     WHERE company_id = ${companyId} ORDER BY created_at DESC LIMIT 1`);
  const raw = rows[0]?.start ? new Date(rows[0].start) : null;
  // A period start in the future (or unreadable) never anchors; today does.
  const day = utcDay(raw && !Number.isNaN(raw.getTime()) && raw <= now ? raw : now);
  await tx.execute(sql`
    INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
         VALUES (${companyId}, ${ANCHOR_PERIOD}, ${day}, 1, now())
    ON CONFLICT (company_id, period, metric) DO NOTHING`);
  return (await readAnchor(tx, companyId)) ?? day;
}

async function lockCompany(tx: Tx, companyId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`einvoice-allowance:${companyId}`}, 0))`
  );
}

/** Record the subscription start the day the package is activated (admin or checkout). */
export async function anchorEInvoiceSubscription(
  companyId: string,
  now: Date = new Date()
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockCompany(tx, companyId);
    await ensureAnchor(tx, companyId, now);
    await tx.execute(sql`
      INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
           VALUES (${companyId}, ${LAST_PLAN_PERIOD}, 'einvoice', 1, now())
      ON CONFLICT (company_id, period, metric) DO NOTHING`);
  });
}

/**
 * A tier plan (Starter, Pro ...) was applied: the company's last paid plan is no longer the
 * package, so cancelling that plan later leaves the ordinary read-only no-plan state.
 */
export async function clearEInvoiceLastPlan(companyId: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM usage_counters
     WHERE company_id = ${companyId} AND period = ${LAST_PLAN_PERIOD}`);
}

async function readUsedByYear(tx: Tx, companyId: string): Promise<Map<number, number>> {
  const { rows } = await tx.execute<{ period: string; count: number }>(sql`
    SELECT period, count FROM usage_counters
     WHERE company_id = ${companyId} AND metric = ${COUNT_METRIC} AND period LIKE 'einv-y%'`);
  const out = new Map<number, number>();
  for (const r of rows) out.set(Number(r.period.slice("einv-y".length)), Number(r.count));
  return out;
}

/**
 * The company's per-year cap as a schedule: rows `from:<year>` (count = the cap that applies from
 * that subscription year on). An NR admin's change only ever adds a row for the CURRENT year, so
 * past years (and the carry-over computed from them) are never rewritten. No row = the default.
 */
export async function readCapSchedule(
  tx: Tx,
  companyId: string
): Promise<(year: number) => number> {
  const { rows } = await tx.execute<{ metric: string; count: number }>(sql`
    SELECT metric, count FROM usage_counters
     WHERE company_id = ${companyId} AND period = ${CAP_PERIOD} AND metric LIKE 'from:%'`);
  const steps = rows
    .map((r) => ({ from: Number(r.metric.slice("from:".length)), perYear: Number(r.count) }))
    .filter((r) => Number.isInteger(r.from) && r.perYear > 0)
    .sort((x, y) => x.from - y.from);
  return (year) => {
    let value = INTERNAL_DOCUMENTS_PER_YEAR;
    for (const step of steps) if (step.from <= year) value = step.perYear;
    return value;
  };
}

export interface CapAudit {
  userId: string;
  reason: string;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * NR admin: set the company's per-year cap from the CURRENT subscription year on (null = back to
 * the default). The change and its audit row are written in one transaction. Returns old and new.
 */
export async function setPerYearCap(
  companyId: string,
  perYear: number | null,
  audit: CapAudit,
  now: Date = new Date()
): Promise<{ previous: number; current: number }> {
  return db.transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const anchor = await ensureAnchor(tx, companyId, now);
    const year = subscriptionYearIndex(anchor, now);
    const schedule = await readCapSchedule(tx, companyId);
    const previous = schedule(year);
    const next = perYear ?? INTERNAL_DOCUMENTS_PER_YEAR;
    await tx.execute(sql`
      INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
           VALUES (${companyId}, ${CAP_PERIOD}, ${`from:${year}`}, ${next}, now())
      ON CONFLICT (company_id, period, metric)
           DO UPDATE SET count = ${next}, updated_at = now()`);
    const details = JSON.stringify({
      companyId,
      before: { perYear: previous },
      after: { perYear: next, lifted: next >= LIFTED_CAP, fromYear: year, reason: audit.reason },
    });
    await tx.execute(sql`
      INSERT INTO audit_logs
        (user_id, company_id, action, resource_type, resource_id, details, ip_address, user_agent)
      VALUES (${audit.userId}, ${companyId}, 'billing.einvoice_cap_set', 'subscription',
              ${companyId}, ${details}, ${audit.ip ?? null}, ${audit.userAgent ?? null})`);
    return { previous, current: next };
  });
}

export interface InternalAllowanceStatus extends Allowance {
  year: number;
  yearStart: string;
  yearEnd: string;
  perYear: number;
}

/** INTERNAL (NR admin route and tests only): the company's counters. Never sent to a tenant. */
export async function internalAllowanceStatus(
  companyId: string,
  now: Date = new Date(),
  tx: Tx = db
): Promise<InternalAllowanceStatus | null> {
  const ent = await companyEntitlement(companyId, now, tx);
  if (!ent || ent.storedPlanId !== EINVOICE_PLAN_ID) return null;
  const anchor = (await readAnchor(tx, companyId)) ?? utcDay(now);
  const year = subscriptionYearIndex(anchor, now);
  const schedule = await readCapSchedule(tx, companyId);
  return {
    ...computeAllowance(await readUsedByYear(tx, companyId), year, schedule),
    year,
    yearStart: subscriptionYearStart(anchor, year),
    yearEnd: subscriptionYearStart(anchor, year + 1),
    perYear: schedule(year),
  };
}

// ── The claim ────────────────────────────────────────────────────────────────────────────────

export interface DocumentClaim {
  /** False when the company is not on the E-invoicing package (nothing is counted). */
  metered: boolean;
  /** True when this call took a slot; false for a replay of a document already counted. */
  counted: boolean;
  /** Inbound only: this document arrived over the cap (it was still received). */
  over: boolean;
}

export interface ClaimArgs {
  direction: EInvoiceDirection;
  /** The outbound invoice id or the inbound document row id. */
  documentId: string;
  now?: Date;
  /**
   * When the document arrived. The subscription year it counts in follows this time (default
   * `now`): a document that arrived last year is not counted in this year by a late reconcile.
   */
  arrivedAt?: Date;
}

export const EINVOICE_ON_HOLD = "EINVOICE_ON_HOLD";

/**
 * Count one e-invoice document for `companyId` inside `tx` (the caller's transaction: a rollback
 * un-counts it). Idempotent per document. Outbound at the cap throws 409 EINVOICE_ON_HOLD (neutral
 * message, no figures); inbound is never refused and returns `over: true` instead.
 */
export async function claimEInvoiceDocument(
  tx: Tx,
  companyId: string,
  args: ClaimArgs
): Promise<DocumentClaim> {
  const now = args.now ?? new Date();
  const ent = await companyEntitlement(companyId, now, tx);
  const notMetered: DocumentClaim = { metered: false, counted: false, over: false };
  if (!ent || ent.state !== "active" || ent.storedPlanId !== (EINVOICE_PLAN_ID as PlanId)) {
    return notMetered;
  }

  await lockCompany(tx, companyId);
  if (args.direction === "inbound") {
    // A later successful claim supersedes an earlier "unmetered" mark of the same document.
    await tx.execute(sql`
      DELETE FROM usage_counters
       WHERE company_id = ${companyId} AND period = ${MARKER_PERIOD}
         AND metric = ${`unmetered:${args.documentId}`}`);
  }
  const marker = markerMetric(args.direction, args.documentId);
  const { rows: seen } = await tx.execute<{ n: number }>(sql`
    SELECT 1 AS n FROM usage_counters
     WHERE company_id = ${companyId} AND period = ${MARKER_PERIOD} AND metric = ${marker}`);

  const anchor = await ensureAnchor(tx, companyId, now);
  const year = subscriptionYearIndex(anchor, args.arrivedAt ?? now);
  const schedule = await readCapSchedule(tx, companyId);
  const before = computeAllowance(await readUsedByYear(tx, companyId), year, schedule);

  if (seen.length > 0) {
    // A retry, a resubmission or a duplicate delivery of a document that already counted.
    const { rows: flagged } = await tx.execute<{ n: number }>(sql`
      SELECT 1 AS n FROM usage_counters
       WHERE company_id = ${companyId} AND period = ${MARKER_PERIOD}
         AND metric = ${`over:${args.documentId}`}`);
    return {
      metered: true,
      counted: false,
      over: args.direction === "inbound" && flagged.length > 0,
    };
  }

  const atCap = before.used >= before.allowance;
  if (args.direction === "outbound" && atCap && billingEnforced()) {
    throw new DomainError(
      EINVOICE_ON_HOLD,
      409,
      { currentTier: EINVOICE_PLAN_ID },
      "Your e-invoicing needs attention. Our team will contact you."
    );
  }

  await tx.execute(sql`
    INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
         VALUES (${companyId}, ${MARKER_PERIOD}, ${marker}, 1, now())
    ON CONFLICT (company_id, period, metric) DO NOTHING`);
  await tx.execute(sql`
    INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
         VALUES (${companyId}, ${yearPeriod(year)}, ${COUNT_METRIC}, 1, now())
    ON CONFLICT (company_id, period, metric)
         DO UPDATE SET count = usage_counters.count + 1, updated_at = now()`);

  const over = args.direction === "inbound" && atCap;
  if (over) {
    await tx.execute(sql`
      INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
           VALUES (${companyId}, ${MARKER_PERIOD}, ${`over:${args.documentId}`}, 1, now())
      ON CONFLICT (company_id, period, metric) DO NOTHING`);
  }
  return { metered: true, counted: true, over };
}

/**
 * Inbound metering that can never lose a document: the claim runs in a savepoint; if metering
 * fails for any reason the failure is logged, the document is marked "unmetered" (for a later
 * reconciliation) and the receipt carries on, so the inbound document is always stored.
 */
export async function claimInboundSafely(
  tx: Pick<AppDatabase, "execute" | "transaction">,
  companyId: string,
  args: Omit<ClaimArgs, "direction">
): Promise<DocumentClaim> {
  try {
    return await tx.transaction((savepoint) =>
      claimEInvoiceDocument(savepoint, companyId, { ...args, direction: "inbound" })
    );
  } catch (err) {
    log.error(
      { err: (err as Error)?.message, companyId, documentId: args.documentId },
      "inbound e-invoice metering failed; storing the document unmetered"
    );
    try {
      await tx.transaction((savepoint) =>
        savepoint.execute(sql`
          INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
               VALUES (${companyId}, ${MARKER_PERIOD}, ${`unmetered:${args.documentId}`}, 1, now())
          ON CONFLICT (company_id, period, metric) DO NOTHING`)
      );
    } catch (markErr) {
      log.error(
        { err: (markErr as Error)?.message },
        "could not mark the inbound document unmetered"
      );
    }
    return { metered: false, counted: false, over: false };
  }
}

/**
 * NR admin: claim every inbound document that was stored unmetered (metering failed when it
 * arrived) and clear its mark. Idempotent: a claim of an already counted document counts nothing.
 */
export async function reconcileUnmetered(
  companyId: string,
  now: Date = new Date(),
  /** When given, the audit row is written in the same transaction as the reconciliation. */
  audit?: Omit<CapAudit, "reason">
): Promise<{ reconciled: number; remaining: number }> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ metric: string }>(sql`
      SELECT metric FROM usage_counters
       WHERE company_id = ${companyId} AND period = ${MARKER_PERIOD} AND metric LIKE 'unmetered:%'
       ORDER BY updated_at`);
    let reconciled = 0;
    for (const row of rows) {
      const documentId = row.metric.slice("unmetered:".length);
      const { rows: doc } = await tx.execute<{ received_at: Date | string | null }>(sql`
        SELECT received_at FROM einvoice_inbound_documents
         WHERE company_id = ${companyId} AND id::text = ${documentId}`);
      const received = doc[0]?.received_at ? new Date(doc[0].received_at) : null;
      const claim = await claimEInvoiceDocument(tx, companyId, {
        direction: "inbound",
        documentId,
        now,
        arrivedAt: received && !Number.isNaN(received.getTime()) ? received : undefined,
      });
      if (claim.metered) reconciled += 1;
    }
    const { rows: left } = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM usage_counters
       WHERE company_id = ${companyId} AND period = ${MARKER_PERIOD} AND metric LIKE 'unmetered:%'`);
    const result = { reconciled, remaining: Number(left[0]?.n ?? 0) };
    if (audit) {
      const details = JSON.stringify({ companyId, before: null, after: result });
      await tx.execute(sql`
        INSERT INTO audit_logs
          (user_id, company_id, action, resource_type, resource_id, details, ip_address, user_agent)
        VALUES (${audit.userId}, ${companyId}, 'billing.einvoice_reconcile', 'subscription',
                ${companyId}, ${details}, ${audit.ip ?? null}, ${audit.userAgent ?? null})`);
    }
    return result;
  });
}

/** INTERNAL: which of these inbound documents arrived over the cap (admin and tests only). */
export async function overCapInboundIds(
  companyId: string,
  ids: readonly string[]
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await db.execute<{ metric: string }>(sql`
    SELECT metric FROM usage_counters
     WHERE company_id = ${companyId} AND period = ${MARKER_PERIOD}
       AND metric IN (${sql.join(
         ids.map((id) => sql`${`over:${id}`}`),
         sql`, `
       )})`);
  return new Set(rows.map((r) => r.metric.slice("over:".length)));
}

/** NR admins (platform admins), the people who unblock a company. */
async function notifyNrAdmins(
  companyId: string,
  titleKey: string,
  messageKey: string,
  params: Record<string, string>
): Promise<void> {
  const { rows } = await db.execute<{ id: string }>(
    sql`SELECT id FROM users WHERE is_admin = true`
  );
  const { rows: names } = await db.execute<{ name: string }>(
    sql`SELECT name FROM companies WHERE id = ${companyId}`
  );
  const withCompany = { ...params, company: names[0]?.name ?? "" };
  const { createAndEmitNotification } = await import("../socket.service");
  for (const r of rows) {
    await createAndEmitNotification({
      userId: r.id,
      companyId,
      type: "system",
      ...notificationCopy(titleKey, messageKey, withCompany),
      priority: "high",
      actionUrl: `/admin/companies/${companyId}`,
    } as Parameters<typeof createAndEmitNotification>[0]);
  }
}

/** An inbound document arrived over the cap: tell the NR admins. Best effort, never throws. */
export async function notifyInboundOverCap(args: {
  companyId: string;
  documentNumber: string;
  supplierName: string;
}): Promise<void> {
  try {
    await notifyNrAdmins(
      args.companyId,
      "notification.einvoiceReviewInbound.title",
      "notification.einvoiceReviewInbound.message",
      { number: args.documentNumber, supplier: args.supplierName }
    );
  } catch (err) {
    log.warn({ err: (err as Error)?.message }, "inbound over-cap notification failed");
  }
}

/** An outbound document was held: tell the NR admins, at most once per company per day. */
export async function notifyOutboundHeld(args: {
  companyId: string;
  documentNumber: string;
  now?: Date;
}): Promise<void> {
  try {
    const day = utcDay(args.now ?? new Date());
    const { rows } = await db.execute<{ metric: string }>(sql`
      INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
           VALUES (${args.companyId}, ${MARKER_PERIOD}, ${`hold:${day}`}, 1, now())
      ON CONFLICT (company_id, period, metric) DO NOTHING
        RETURNING metric`);
    if (rows.length === 0) return;
    await notifyNrAdmins(
      args.companyId,
      "notification.einvoiceReviewOutbound.title",
      "notification.einvoiceReviewOutbound.message",
      { number: args.documentNumber }
    );
  } catch (err) {
    log.warn({ err: (err as Error)?.message }, "outbound hold notification failed");
  }
}
