// Bounded worker pool for the e-invoice send job. It only decides WHICH queued document runs next
// and for how long a run waits for it; it never touches a document row. Every send still goes
// through the one claim in workflow.ts (claimQueuedSubmission), which is the double-send guard.
import { createLogger } from "../../config/logger";

const log = createLogger("einvoice-send-batch");

export const MAX_SEND_CONCURRENCY = 5;
// One at a time per company, oldest first: a credit note must not overtake its invoice.
export const MAX_PER_COMPANY_IN_FLIGHT = 1;
export const RUN_BUDGET_MS = 45_000;
export const DOCUMENT_TIMEOUT_MS = 90_000;
export const MAX_ABANDONED = 5;

export interface PoolOptions {
  concurrency: number;
  perKeyLimit: number;
  /** No new document is started once the run has used this long. */
  budgetMs: number;
  /** A document still running after this only frees its slot; its own work carries on. */
  itemTimeoutMs: number;
  /** Kept for callers; overrun sends count against `concurrency` like running ones. */
  maxAbandoned: number;
}

export interface PoolResult {
  started: number;
  abandoned: number;
  budgetExhausted: boolean;
  blockedByAbandoned: boolean;
}

/** A worker may ask the pool to stop starting more documents of the same key (company) this run. */
export type WorkerOutcome = { stopKey?: boolean; stopAll?: boolean } | void;

// Process wide, across every run: sends whose own work has not settled (running plus overrun).
// Each holds a pooled DB connection, so this total never exceeds the concurrency.
let activeWork = 0;
// Of those, the ones that overran their time limit and no longer hold a run's slot.
let abandonedStillRunning = 0;
// Same idea per company: an overrun send keeps its company's slot until it really ends.
const inFlightByKey = new Map<string, number>();
export function abandonedSendCount(): number {
  return abandonedStillRunning;
}

/** 1-5 from EINVOICE_SEND_CONCURRENCY (default 5), never above a third of the DB pool. */
export function sendConcurrency(
  env: NodeJS.ProcessEnv = process.env,
  poolMax: number | null = null
): number {
  const raw = parseInt(env.EINVOICE_SEND_CONCURRENCY ?? "", 10);
  const wanted = Number.isFinite(raw) ? raw : MAX_SEND_CONCURRENCY;
  const clamped = Math.min(MAX_SEND_CONCURRENCY, Math.max(1, wanted));
  // A send holds one pooled connection for the whole provider call.
  const poolShare = poolMax && poolMax > 0 ? Math.max(1, Math.floor(poolMax / 3)) : clamped;
  return Math.min(clamped, poolShare);
}

export function defaultPoolOptions(poolMax: number | null): PoolOptions {
  return {
    concurrency: sendConcurrency(process.env, poolMax),
    perKeyLimit: MAX_PER_COMPANY_IN_FLIGHT,
    budgetMs: RUN_BUDGET_MS,
    itemTimeoutMs: DOCUMENT_TIMEOUT_MS,
    maxAbandoned: MAX_ABANDONED,
  };
}

export async function runBoundedPool<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  work: (item: T) => Promise<WorkerOutcome>,
  opts: PoolOptions
): Promise<PoolResult> {
  const startedAt = Date.now();
  const queue = [...items];
  const stopped = new Set<string>();
  let stopAll = false;
  const slots = new Set<Promise<void>>();
  const result: PoolResult = {
    started: 0,
    abandoned: 0,
    budgetExhausted: false,
    blockedByAbandoned: false,
  };

  const release = (key: string) => inFlightByKey.set(key, (inFlightByKey.get(key) ?? 1) - 1);

  const start = (item: T) => {
    const key = keyOf(item);
    inFlightByKey.set(key, (inFlightByKey.get(key) ?? 0) + 1);
    activeWork++;
    result.started++;
    let overran = false;
    let settled = false;
    const slot = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (settled) return;
        overran = true;
        result.abandoned++;
        abandonedStillRunning++;
        log.warn({ key }, "E-invoice send overran its time limit; slot freed, work left to finish");
        resolve();
      }, opts.itemTimeoutMs);
      // The work's own late result stands; its rejection is caught here so it cannot go unhandled.
      work(item)
        .then((outcome) => {
          if (outcome && outcome.stopKey) stopped.add(key);
          if (outcome && outcome.stopAll) stopAll = true;
        })
        .catch((err) => log.warn({ err, key }, "E-invoice send failed"))
        .finally(() => {
          settled = true;
          activeWork = Math.max(0, activeWork - 1);
          clearTimeout(timer);
          if (overran) abandonedStillRunning = Math.max(0, abandonedStillRunning - 1);
          release(key);
          resolve();
        });
    });
    slots.add(slot);
    void slot.then(() => slots.delete(slot));
  };

  while (queue.length > 0 && !stopAll) {
    if (Date.now() - startedAt >= opts.budgetMs) {
      result.budgetExhausted = true;
      break;
    }
    // Drop documents of a company that was told to stand down.
    for (let i = queue.length - 1; i >= 0; i--)
      if (stopped.has(keyOf(queue[i]))) queue.splice(i, 1);
    const idx =
      activeWork < opts.concurrency
        ? queue.findIndex((q) => (inFlightByKey.get(keyOf(q)) ?? 0) < opts.perKeyLimit)
        : -1;
    if (idx >= 0) {
      start(queue.splice(idx, 1)[0]);
      continue;
    }
    if (slots.size === 0) {
      // Nothing of this run is running: either the queue is blocked by per-company limits (cannot
      // happen with no work in flight) or earlier overrun sends hold every slot.
      if (activeWork >= opts.concurrency) result.blockedByAbandoned = true;
      break;
    }
    // Wait for a slot, but wake for the run budget too.
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      ...slots,
      new Promise<void>((r) => {
        budgetTimer = setTimeout(r, Math.max(1, opts.budgetMs - (Date.now() - startedAt)));
      }),
    ]);
    clearTimeout(budgetTimer);
  }
  // Documents already started finish (or time out individually); the run always returns.
  await Promise.all([...slots]);
  return result;
}
