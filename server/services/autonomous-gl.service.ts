import type OpenAI from "openai";
import { createChatClient } from "./ai/chat-client";
import { journalMemo } from "@shared/journal-memo";
import { pool } from "../db";
import { storage } from "../storage";
import { getEnv } from "../config/env";
import { resolveModel } from "./ai/model-router";
import { createMeteredOpenAI, wasServedFromCache } from "./ai/usage-meter";
import { loadCompanyRedactNames } from "./ai/redact-names";
import { DATA_BLOCK_INSTRUCTION, wrapUserData } from "./ai/data-blocks";
import { createLogger } from "../config/logger";
import { assertPeriodNotLocked } from "./period-lock.service";
import { recordAudit } from "./audit.service";
import { notificationCopy } from "../../shared/server-copy";
import { sql } from "drizzle-orm";
import { deleteDraft, postDraft, postJournal, type LedgerTx } from "../ledger";
import { controlAccountsAmong } from "../ledger/control-accounts";
import { AI_QUEUE_STILL_OPEN_SQL } from "./ai-gl-queue-sql";
import { categorisationReasonCopy, safeCategorisationReason } from "../../shared/server-copy";
import { DomainError, errorCode, errorMessage, errorStatus } from "../errors";
import {
  applyMatch,
  confirmPendingEntry,
  getMatches,
  unmatchTransaction,
} from "./bank-reconciliation.service";

const log = createLogger("autonomous-gl");

/**
 * T-220/T-221: a failed queue row is classified again on later scans, at most this many model
 * calls in all. The count lives in `few_shot_examples_used` while the row has no suggestion (that
 * column is only a statistic on classified rows and is read nowhere else); a successful
 * classification overwrites it with the real few-shot count.
 */
export const MAX_CLASSIFY_ATTEMPTS = 3;
/** At most this many failed rows are retried per scan, so one outage cannot fan out a whole backlog. */
export const MAX_RESCANS_PER_SCAN = 25;
/** A scan stops after this many provider failures in a row that are not the transaction's fault. */
export const MAX_CONSECUTIVE_PROVIDER_FAILURES = 3;
/**
 * T-294: at most this many model calls per scan (new lines and rescans together), so one company
 * with a large import cannot run thousands of sequential calls in one request or scheduler tick.
 * Rule matches make no model call and are not capped. A line left over has no queue row, so the
 * next scan picks it up; the scan result reports how many were left as `remaining`.
 */
export const MAX_NEW_CLASSIFICATIONS_PER_SCAN = 100;

// =============================================
// Types
// =============================================

interface AIGLQueueItem {
  /** Set by claimQueueItem: the exact claimed_at text of this worker's claim (the claim token). */
  claim_token?: string;
  id: string;
  company_id: string;
  bank_transaction_id: string | null;
  description: string;
  amount: string;
  transaction_date: string;
  suggested_account_id: string | null;
  suggested_category: string | null;
  ai_confidence: string;
  ai_reason: string | null;
  few_shot_examples_used: number;
  status: string;
  journal_entry_id: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  user_selected_account_id: string | null;
  created_at: string;
}

interface AICompanyRule {
  id: string;
  company_id: string;
  merchant_pattern: string | null;
  description_pattern: string | null;
  account_id: string;
  times_applied: number;
  times_accepted: number;
  times_rejected: number;
  confidence: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface ChartOfAccountRow {
  id: string;
  code: string;
  name_en: string;
  name_ar: string | null;
  type: string;
  sub_type: string | null;
}

interface BankTransactionRow {
  id: string;
  company_id: string;
  bank_account_id: string | null;
  transaction_date: string;
  description: string;
  amount: number;
  reference: string | null;
  category: string | null;
  is_reconciled: boolean;
  /** Set when the scan picked up a failed / no-key queue row to classify in place (T-220). */
  queue_id?: string | null;
  /** Model calls already used by that queue row (T-237). */
  attempts?: number | null;
}

interface FewShotExample {
  description: string;
  amount: number;
  account_name: string;
  account_code: string;
  category: string | null;
}

interface AICategorizationResult {
  accountId: string | null;
  accountName: string;
  category: string;
  confidence: number;
  reason: string;
}

// =============================================
// OpenAI client
// =============================================

function createOpenAIClient(companyId: string): OpenAI | null {
  const chat = createChatClient(getEnv());
  if (!chat) {
    log.warn("No usable AI key — autonomous GL AI features disabled");
    return null;
  }
  // Quota-checked and recorded in ai_usage_events (R05-26).
  return createMeteredOpenAI(chat.client, {
    companyId,
    task: "categorize",
    resolveRedactNames: loadCompanyRedactNames,
  }) as unknown as OpenAI;
}

// =============================================
// Core Engine Functions
// =============================================

/**
 * Scan unreconciled bank transactions and classify them using AI company rules
 * or OpenAI, then store results in the ai_gl_queue.
 */
export async function scanAndClassifyTransactions(
  companyId: string,
  options: { maxModelCalls?: number } = {}
): Promise<{
  scanned: number;
  classified: number;
  ruleMatched: number;
  aiClassified: number;
  /** True when the provider-failure circuit breaker stopped the model calls (T-237). */
  stoppedEarly: boolean;
  /** Lines the model-call cap or the failed-row rescan cap left for the next scan (T-294). */
  remaining: number;
}> {
  const maxModelCalls = options.maxModelCalls ?? MAX_NEW_CLASSIFICATIONS_PER_SCAN;
  const openai = createOpenAIClient(companyId);

  // 1. Find unreconciled bank transactions that are NOT already in ai_gl_queue
  const _unreconciledResult = await pool.query(
    `SELECT bt.id, bt.company_id, bt.transaction_date, bt.description, bt.amount, bt.reference,
            q.id AS queue_id, q.few_shot_examples_used AS attempts
     FROM bank_transactions bt
     LEFT JOIN ai_gl_queue q ON q.bank_transaction_id = bt.id AND q.company_id = bt.company_id
     WHERE bt.company_id = $1
       AND bt.is_reconciled = false
       AND (
         q.id IS NULL
         OR (q.status = 'pending_review'
             AND q.suggested_account_id IS NULL
             AND q.ai_confidence = 0
             AND q.journal_entry_id IS NULL
             AND q.claimed_at IS NULL
             AND COALESCE(q.few_shot_examples_used, 0) < $2)
       )
     ORDER BY (q.id IS NOT NULL), q.reviewed_at NULLS FIRST, COALESCE(q.few_shot_examples_used, 0),
              bt.transaction_date DESC, bt.id`,
    [companyId, MAX_CLASSIFY_ATTEMPTS]
  );
  const unreconciledTxns: BankTransactionRow[] = _unreconciledResult.rows;

  if (unreconciledTxns.length === 0) {
    return {
      scanned: 0,
      classified: 0,
      ruleMatched: 0,
      aiClassified: 0,
      remaining: 0,
      stoppedEarly: false,
    };
  }

  // 2. Load company rules and chart of accounts
  const _rulesResult = await pool.query(
    `SELECT * FROM ai_company_rules
     WHERE company_id = $1 AND is_active = true`,
    [companyId]
  );
  const rules: AICompanyRule[] = _rulesResult.rows;

  const _accountsResult = await pool.query(
    `SELECT id, code, name_en, name_ar, type, sub_type
     FROM accounts
     WHERE company_id = $1 AND is_active = true AND is_archived = false
     ORDER BY code`,
    [companyId]
  );
  // T-467: the posting kernel refuses control accounts (A/R, A/P, VAT, stock, payroll) for source
  // ai_gl, so they never go into the prompt and a rule or answer naming one is not used.
  const controlIds = new Set(
    (
      await controlAccountsAmong(
        companyId,
        _accountsResult.rows.map((a: ChartOfAccountRow) => a.id)
      )
    ).map((h) => h.accountId)
  );
  const fullChart: ChartOfAccountRow[] = _accountsResult.rows;
  const accounts: ChartOfAccountRow[] = _accountsResult.rows.filter(
    (a: ChartOfAccountRow) => !controlIds.has(a.id)
  );

  // 3. Load few-shot examples (previously accepted classifications)
  const _fewShotResult = await pool.query(
    `SELECT tc.description, tc.amount, a.id as account_id, a.name_en as account_name, a.code as account_code, tc.suggested_category as category
     FROM transaction_classifications tc
     JOIN accounts a ON a.id = tc.user_selected_account_id AND a.company_id = tc.company_id
     WHERE tc.company_id = $1 AND tc.was_accepted = true
     ORDER BY tc.created_at DESC
     LIMIT 30`,
    [companyId]
  );
  // A control account is never offered as an accepted example (the model would copy it).
  const fewShotExamples: FewShotExample[] = _fewShotResult.rows
    .filter((r: { account_id: string }) => !controlIds.has(r.account_id))
    .slice(0, 10);

  // The model writes its reason in the company language, so Arabic companies read Arabic.
  const companyLocale: string =
    (await pool.query(`SELECT locale FROM companies WHERE id = $1`, [companyId])).rows[0]?.locale ??
    "en";

  let ruleMatched = 0;
  let aiClassified = 0;
  let rescanned = 0;
  let modelCalls = 0;
  let remaining = 0;
  let providerFailures = 0;
  let breakerOpen = false;
  let modelAnswerSeen = false;
  // 400/422 rejections are held back until the streak is understood: a model answer afterwards
  // (or a scan end with the breaker closed) makes them item-specific and they count; if the
  // breaker trips they were systemic (wrong model id, bad request shape) and count for nobody.
  const heldCounted: Array<{ txn: BankTransactionRow; err: unknown }> = [];
  const flushHeld = async (count: boolean) => {
    for (const h of heldCounted.splice(0)) await recordFailure(companyId, h.txn, h.err, count);
  };
  // Once open, only the model call is skipped; rule matches below still run for later rows.
  const tripBreaker = async () => {
    if (breakerOpen || providerFailures < MAX_CONSECUTIVE_PROVIDER_FAILURES) return;
    breakerOpen = true;
    await flushHeld(false);
    log.warn({ companyId, providerFailures }, "AI provider failing repeatedly; scan stopped early");
  };

  let loopThrew = false;
  let loopError: unknown;
  try {
    for (const txn of unreconciledTxns) {
      const descLower = txn.description.toLowerCase();

      // 3a. Check ai_company_rules for matching merchant/description pattern
      let matchedRule: AICompanyRule | null = null;
      for (const rule of rules) {
        // A rule pointing at a control account is skipped so a later valid rule can still match.
        if (controlIds.has(rule.account_id)) continue;
        if (rule.merchant_pattern) {
          const pattern = rule.merchant_pattern.toLowerCase();
          if (descLower.includes(pattern)) {
            matchedRule = rule;
            break;
          }
        }
        if (rule.description_pattern) {
          const pattern = rule.description_pattern.toLowerCase();
          if (descLower.includes(pattern)) {
            matchedRule = rule;
            break;
          }
        }
      }

      // 3b. If rule found with confidence > 0.85, use it directly
      if (matchedRule && parseFloat(matchedRule.confidence) > 0.85) {
        const matchedAccount = accounts.find((a) => a.id === matchedRule!.account_id);
        const stored = await saveSuggestion(companyId, txn, {
          accountId: matchedRule.account_id,
          category: matchedAccount?.type || "expense",
          confidence: matchedRule.confidence,
          reason: categorisationReasonCopy("categorise.matchedRule", {
            pattern: matchedRule.merchant_pattern || matchedRule.description_pattern || "",
            applied: matchedRule.times_applied,
            accepted: matchedRule.times_accepted,
          }).text,
          fewShotUsed: 0,
        });
        if (!stored) continue;

        // Increment times_applied for the rule
        await pool.query(
          `UPDATE ai_company_rules SET times_applied = times_applied + 1, updated_at = now() WHERE id = $1`,
          [matchedRule.id]
        );

        ruleMatched++;
        continue;
      }

      // 3c. If no high-confidence rule, call OpenAI
      if (!openai) {
        // An existing no-key row already says so; leave it for the scan after a key is set.
        if (txn.queue_id) continue;
        // No OpenAI available — store with zero confidence
        await insertQueueRowOnce(
          `INSERT INTO ai_gl_queue
         (company_id, bank_transaction_id, description, amount, transaction_date,
          ai_confidence, ai_reason, few_shot_examples_used, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            companyId,
            txn.id,
            txn.description,
            Math.abs(txn.amount),
            txn.transaction_date,
            0,
            categorisationReasonCopy("categorise.operator.notConfigured").text,
            0,
            "pending_review",
          ]
        );
        continue;
      }

      if (breakerOpen) {
        remaining++;
        continue;
      }

      // Retry a bounded number of failed rows per scan (the rest wait for the next one).
      if (txn.queue_id && rescanned++ >= MAX_RESCANS_PER_SCAN) {
        remaining++;
        continue;
      }

      // T-294: past the cap the line gets no queue row (or keeps its failed one) and waits for the
      // next scan; rule matches above keep running, so they are never starved.
      if (modelCalls >= maxModelCalls) {
        remaining++;
        continue;
      }
      modelCalls++;

      // Held rejections are flushed after the try/catch, never inside it: a flush that throws after
      // saveSuggestion's INSERT would otherwise land in the catch and insert this row a second time.
      let answeredThisRow = false;
      const probe = { answered: false, cached: false };
      try {
        const result = await classifyWithOpenAI(
          openai,
          txn,
          accounts,
          fewShotExamples,
          companyLocale,
          fullChart,
          controlIds,
          probe
        );
        // A live model answer: the provider works, so held 400/422 rejections were about their
        // rows. An answer served from the prompt cache made no provider call and proves nothing.
        if (probe.answered) {
          providerFailures = 0;
          modelAnswerSeen = true;
          answeredThisRow = true;
        }

        const stored = await saveSuggestion(companyId, txn, {
          accountId: result.accountId,
          category: result.category,
          confidence: result.confidence,
          reason: result.reason,
          fewShotUsed: fewShotExamples.length,
        });
        if (stored) aiClassified++;
      } catch (err: unknown) {
        // Over the monthly AI cap: stop the scan and surface 429 instead of queueing every row blank.
        if (errorCode(err) === "AI_QUOTA_EXCEEDED") throw err;
        // T-418: privacy masking is down, so no model call can be made for any line: stop the scan
        // (every row keeps its state and is tried again next scan) instead of burning attempts.
        if (errorCode(err) === "AI_REDACTION_UNAVAILABLE") throw err;
        log.error({ err, txnId: txn.id }, "Failed to classify transaction with OpenAI");

        // Only a real model outcome (unparseable or malformed output) uses up an attempt. Provider
        // auth/5xx/network/timeout errors and a missing key say nothing about the transaction, so
        // they leave the count alone and the row is tried again on a later scan. The stored reason
        // is always a fixed code, never the provider's text (that went to the logger above).
        const counted = isCountedFailure(err);
        // Circuit breaker: consecutive provider failures (not the row's fault) end the scan, so an
        // outage or a revoked key cannot cost one model call per backlog row.
        // Only a real model answer (parseable-or-not output) resets the streak: a 400/422 says the
        // provider is refusing our requests, like a 404 from a wrong model id, so it adds to it.
        // A parse/shape error only counts as an answer when a live completion arrived first: a
        // TypeError from our own code before the call says nothing about the provider.
        const modelAnswered =
          probe.answered && (err instanceof SyntaxError || err instanceof TypeError);
        // A cache-served completion made no provider call: it neither resets nor adds to the streak.
        if (modelAnswered) providerFailures = 0;
        else if (!probe.cached) providerFailures++;
        if (counted && !modelAnswered) {
          // A 400/422 may be systemic: hold it until a model answer or the scan end shows it was
          // about this row, so a tripped breaker never burns an attempt for every queued item.
          heldCounted.push({ txn, err });
        } else {
          await recordFailure(companyId, txn, err, counted);
          if (modelAnswered) {
            modelAnswerSeen = true;
            answeredThisRow = true;
          }
        }
        await tripBreaker();
      }
      if (answeredThisRow) await flushHeld(true);
    }
  } catch (err) {
    loopThrew = true;
    loopError = err;
  }
  // Every exit (including a thrown quota error) settles the held rejections: they count only
  // when a model answer was seen this run and the breaker stayed closed, because a run where
  // every call is rejected is a config or key problem, not a row problem (T-493).
  try {
    await flushHeld(!breakerOpen && modelAnswerSeen);
  } catch (flushErr) {
    // Another error is already in flight: log this one and let that one surface. On a normal
    // exit the flush error is the only one, so it must not be swallowed (T-498).
    if (!loopThrew) throw flushErr;
    log.error({ err: flushErr, companyId }, "Failed to settle held AI rejections");
  }
  if (loopThrew) throw loopError;

  return {
    scanned: unreconciledTxns.length,
    classified: ruleMatched + aiClassified,
    ruleMatched,
    aiClassified,
    stoppedEarly: breakerOpen,
    remaining,
  };
}

/**
 * T-498: mark an unreviewed failed row as tried now, using the existing reviewed_at column (set
 * by a human review, so null here). On a failed, unsuggested row reviewed_at means "last tried";
 * any reader must also require reviewed_by IS NOT NULL to treat it as a human review. The scan orders failed rows by it (oldest try first),
 * which rotates a row that keeps getting 400 behind its peers. Same guards as the count update.
 */
async function stampTried(companyId: string, queueId: string): Promise<void> {
  await pool.query(
    `UPDATE ai_gl_queue SET reviewed_at = now()
      WHERE id = $1 AND company_id = $2
        AND status = 'pending_review'
        AND suggested_account_id IS NULL
        AND journal_entry_id IS NULL
        AND claimed_at IS NULL
        AND reviewed_by IS NULL`,
    [queueId, companyId]
  );
}

/**
 * Store one failed classification. A queue row gets its count and reason in one statement (CASE on
 * the new count), so concurrent scans can never leave the last count with a "will be retried"
 * reason; a line with no row gets a zero-confidence row. `counted` false leaves attempts alone.
 * The reason is a fixed code, never the provider's text (that went to the logger).
 */
async function recordFailure(
  companyId: string,
  txn: BankTransactionRow,
  err: unknown,
  counted: boolean
): Promise<void> {
  if (txn.queue_id) {
    if (!counted) {
      // Nothing to count, but stamp the try (reviewed_at is null on every unreviewed row) so the
      // scan order rotates this row behind its peers instead of re-trying it first forever.
      await stampTried(companyId, txn.queue_id);
      return;
    }
    await pool.query(
      `UPDATE ai_gl_queue
          SET few_shot_examples_used = COALESCE(few_shot_examples_used, 0) + 1,
              reviewed_at = now(),
              ai_reason = CASE WHEN COALESCE(few_shot_examples_used, 0) + 1 >= $4
                               THEN $5 ELSE $1 END
        WHERE id = $2 AND company_id = $3
          AND status = 'pending_review'
          AND suggested_account_id IS NULL
          AND journal_entry_id IS NULL
          AND claimed_at IS NULL
          AND reviewed_by IS NULL`,
      [
        categorisationReasonCopy("categorise.operator.error").text,
        txn.queue_id,
        companyId,
        MAX_CLASSIFY_ATTEMPTS,
        categorisationReasonCopy("categorise.operator.maxAttemptsReached").text,
      ]
    );
    return;
  }
  await insertQueueRowOnce(
    `INSERT INTO ai_gl_queue
     (company_id, bank_transaction_id, description, amount, transaction_date,
      ai_confidence, ai_reason, few_shot_examples_used, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      companyId,
      txn.id,
      txn.description,
      Math.abs(txn.amount),
      txn.transaction_date,
      0,
      failureReason(counted ? 1 : 0, err),
      counted ? 1 : 0,
      "pending_review",
    ]
  );
}

/**
 * T-649: insert a new ai_gl_queue row for a bank line unless the company already has one.
 * The route scan and the scheduler can scan the same company at once; both see "no queue row"
 * and both would insert. The insert runs in its own short transaction under a per-company
 * advisory lock, and re-checks for a row for that bank line inside the lock, so exactly one
 * wins. The lock covers only this insert (never the model call), and the transaction holds a
 * single dedicated client with no nested pool query. Writes ai_gl_queue only; no ledger
 * posting. `insertSql` takes ($1 company_id, $2 bank_transaction_id, ...). Returns whether a
 * row was inserted.
 */
async function insertQueueRowOnce(insertSql: string, params: unknown[]): Promise<boolean> {
  const companyId = params[0];
  const bankTransactionId = params[1];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `ai-gl-scan:${String(companyId)}`,
    ]);
    const existing = await client.query(
      `SELECT 1 FROM ai_gl_queue WHERE company_id = $1 AND bank_transaction_id = $2 LIMIT 1`,
      [companyId, bankTransactionId]
    );
    if ((existing.rowCount ?? 0) > 0) {
      await client.query("COMMIT");
      return false;
    }
    await client.query(insertSql, params);
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Store a classification for a scanned transaction. A transaction with no queue row gets an INSERT;
 * a failed / no-key row (txn.queue_id) is UPDATEd in place, only while it is still an unclaimed,
 * unsuggested pending_review row of this company, so a row a user or the poster took meanwhile is
 * never overwritten and no second row is created. Writes ai_gl_queue only, never the journal.
 * Returns false when the guarded UPDATE matched nothing.
 */
async function saveSuggestion(
  companyId: string,
  txn: BankTransactionRow,
  s: {
    accountId: string | null;
    category: string;
    confidence: number | string;
    reason: string;
    fewShotUsed: number;
  }
): Promise<boolean> {
  // A suggestion with no usable account must not keep the failed shape (no account, confidence 0),
  // or the scan would call the model for it again forever.
  const confidence = s.accountId ? s.confidence : Math.max(Number(s.confidence) || 0, 0.01);
  if (txn.queue_id) {
    const res = await pool.query(
      `UPDATE ai_gl_queue
          SET suggested_account_id = $1, suggested_category = $2, ai_confidence = $3,
              ai_reason = $4, few_shot_examples_used = $5, reviewed_at = NULL
        WHERE id = $6 AND company_id = $7
          AND status = 'pending_review'
          AND suggested_account_id IS NULL
          AND journal_entry_id IS NULL
          AND claimed_at IS NULL`,
      [s.accountId, s.category, confidence, s.reason, s.fewShotUsed, txn.queue_id, companyId]
    );
    return (res.rowCount ?? 0) > 0;
  }
  const inserted = await insertQueueRowOnce(
    `INSERT INTO ai_gl_queue
     (company_id, bank_transaction_id, description, amount, transaction_date,
      suggested_account_id, suggested_category, ai_confidence, ai_reason,
      few_shot_examples_used, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      companyId,
      txn.id,
      txn.description,
      Math.abs(txn.amount),
      txn.transaction_date,
      s.accountId,
      s.category,
      confidence,
      s.reason,
      s.fewShotUsed,
      "pending_review",
    ]
  );
  return inserted;
}

/**
 * True when the failure is the model's outcome for this transaction and so uses an attempt:
 * output that is not JSON or not the shape we need, or a client-side 4xx the provider rejected the
 * request with (400/422, e.g. context overflow). Auth (401/403), 404 (wrong model id), timeout/
 * rate-limit (408/429), 5xx and network errors are the provider's state, not the row's, and are
 * not counted.
 */
function isCountedFailure(err: unknown): boolean {
  if (err instanceof SyntaxError || err instanceof TypeError) return true;
  const status = errorStatus(err);
  return status === 400 || status === 422;
}

/** Fixed operator reason for a failed classification; never contains the provider's text. */
function failureReason(attempts: number, err: unknown): string {
  if (attempts >= MAX_CLASSIFY_ATTEMPTS) {
    return categorisationReasonCopy("categorise.operator.maxAttemptsReached").text;
  }
  if (errorCode(err) === "AI_NOT_CONFIGURED") {
    return categorisationReasonCopy("categorise.operator.notConfigured").text;
  }
  return categorisationReasonCopy("categorise.operator.error").text;
}

/** Language the model is asked to write the customer-facing reason in. */
export function reasonLanguage(locale: string | null | undefined): string {
  return locale === "ar" ? "written in Arabic" : "written in English";
}

/**
 * Classify a bank transaction using OpenAI with the company's chart of accounts
 * and few-shot examples.
 */
async function classifyWithOpenAI(
  openai: OpenAI,
  txn: BankTransactionRow,
  accounts: ChartOfAccountRow[],
  fewShotExamples: FewShotExample[],
  locale = "en",
  fullChart: ChartOfAccountRow[] = accounts,
  controlIds: ReadonlySet<string> = new Set(),
  probe: { answered: boolean; cached: boolean } = { answered: false, cached: false }
): Promise<AICategorizationResult> {
  const AI_MODEL = resolveModel("categorize");

  // Build chart of accounts context
  const accountList = accounts
    .map(
      (a) =>
        `- ${a.code} | ${a.name_en}${a.name_ar ? ` (${a.name_ar})` : ""} | Type: ${a.type}${a.sub_type ? ` / ${a.sub_type}` : ""}`
    )
    .join("\n");

  // Build few-shot examples
  let fewShotBlock = "";
  if (fewShotExamples.length > 0) {
    const examples = fewShotExamples
      .map(
        (ex, i) =>
          `Example ${i + 1}: "${ex.description}" (AED ${ex.amount}) -> Account: ${ex.account_code} ${ex.account_name}`
      )
      .join("\n");
    fewShotBlock = `\n\nHere are previously accepted categorizations for this company:\n${examples}`;
  }

  const systemPrompt = `You are an expert UAE accountant working with the Ticked platform. Categorize this bank transaction into the most appropriate account from the company's Chart of Accounts.

CHART OF ACCOUNTS:
${accountList}
${fewShotBlock}

${DATA_BLOCK_INSTRUCTION}

RULES:
- For payments/debits: typically debit an expense/asset account and credit the bank account.
- For deposits/credits: typically debit the bank account and credit an income/liability account.
- Consider UAE-specific patterns: DEWA (utilities), du/Etisalat (telecom), Careem/Uber (transport), Salik (tolls), ADNOC/ENOC (fuel), etc.
- Look at the description carefully for merchant names, payment references, and transaction types.
- If uncertain, prefer more general accounts and set confidence lower.

Return a JSON object with exactly these fields:
{
  "accountId": "<uuid of the best matching account from the chart>",
  "accountName": "<English name of the chosen account>",
  "category": "<account type: expense, income, asset, liability, equity>",
  "confidence": <number between 0.0 and 1.0>,
  "reason": "<brief 1-2 sentence explanation of why this account was chosen, ${reasonLanguage(locale)}>"
}`;

  const userPrompt = `Categorize this bank transaction:
${wrapUserData("description", txn.description, 500)}
Amount: AED ${Math.abs(txn.amount).toFixed(2)} (${txn.amount > 0 ? "credit/deposit" : "debit/payment"})
Date: ${txn.transaction_date}${txn.reference ? `\n${wrapUserData("reference", txn.reference, 200)}` : ""}`;

  const completion = await openai.chat.completions.create({
    model: AI_MODEL,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    response_format: { type: "json_object" },
    temperature: 0.2,
  });

  probe.cached = wasServedFromCache(completion);
  probe.answered = !probe.cached;
  const responseText = completion.choices[0].message.content || "{}";
  const parsed = JSON.parse(responseText);

  // Validate the accountId exists in the chart of accounts
  const matchedAccount = accounts.find((a) => a.id === parsed.accountId);
  if (!matchedAccount) {
    // T-467: an answer naming a control account (by id, code or exact name) is not remapped by the
    // fuzzy fallback below; it is stored with no account and low confidence.
    const wantExact = String(parsed.accountName || "")
      .toLowerCase()
      .trim();
    const namedControl = fullChart.find(
      (a) =>
        controlIds.has(a.id) &&
        (a.id === parsed.accountId ||
          (parsed.accountCode != null && String(a.code) === String(parsed.accountCode)) ||
          (wantExact !== "" && a.name_en.toLowerCase() === wantExact))
    );
    // The fuzzy fallback below only sees the filtered chart; also run it over the full chart so a
    // partial control-account name ("Inventory Contr") is dropped, not remapped to a neighbour.
    const fuzzyWant = String(parsed.accountName || "")
      .toLowerCase()
      .trim();
    const fuzzyControl =
      fuzzyWant !== "" && !accounts.some((a) => a.name_en.toLowerCase() === fuzzyWant)
        ? fullChart.find(
            (a) =>
              controlIds.has(a.id) &&
              (a.name_en.toLowerCase().includes(fuzzyWant) ||
                fuzzyWant.includes(a.name_en.toLowerCase()))
          )
        : undefined;
    const controlHitAccount = namedControl ?? fuzzyControl;
    if (controlHitAccount) {
      log.warn({ txnId: txn.id }, "AI named a control account; suggestion dropped");
      return {
        accountId: null,
        accountName: parsed.accountName || controlHitAccount.name_en,
        category: parsed.category || "expense",
        confidence: Math.max(0, Math.min(0.3, Number(parsed.confidence) || 0)),
        reason: parsed.reason || "AI categorization",
      };
    }
    // Try matching by name or code as fallback
    const wantName = (parsed.accountName || "").toLowerCase().trim();
    const byName =
      accounts.find((a) => a.name_en.toLowerCase() === wantName) ||
      (wantName
        ? accounts.find(
            (a) =>
              a.name_en.toLowerCase().includes(wantName) ||
              wantName.includes(a.name_en.toLowerCase())
          )
        : undefined) ||
      (parsed.accountCode
        ? accounts.find((a) => String(a.code) === String(parsed.accountCode))
        : undefined);
    if (byName) {
      parsed.accountId = byName.id;
      parsed.accountName = byName.name_en;
    } else {
      // AI returned an invalid account — reduce confidence
      log.warn(
        { txnId: txn.id, aiAccountId: parsed.accountId },
        "AI returned unrecognized account ID"
      );
      parsed.confidence = Math.min(parsed.confidence || 0, 0.3);
      parsed.reason = (parsed.reason || "") + " (Warning: AI suggested an unrecognized account)";
      // Never store an id that is not in this company's chart (or not even a UUID).
      parsed.accountId = null;
    }
  }

  return {
    accountId: accounts.some((a) => a.id === parsed.accountId) ? parsed.accountId : null,
    accountName: parsed.accountName || "Unknown",
    category: parsed.category || "expense",
    confidence: Math.max(0, Math.min(1, parsed.confidence || 0)),
    reason: parsed.reason || "AI categorization",
  };
}

// Stored as the English sentence; the route maps it to categorise.controlAccount for the client.
const DEMOTED_REASON = categorisationReasonCopy("categorise.controlAccount").text;

/**
 * Create draft journal entries for high-confidence items from the queue.
 * Creates DRAFT journal entries for items where ai_confidence >= 0.85 and status = 'pending_review'.
 * A human must review and approve each draft before it is posted to the GL.
 * Notifies the company owner that drafts are awaiting review.
 */
export async function autoPostHighConfidence(companyId: string): Promise<{
  posted: number;
  errors: string[];
}> {
  const _highConfResult = await pool.query(
    `SELECT q.*, bt.bank_account_id,
            COALESCE(ba.gl_account_id, bt.bank_account_id) AS line_bank_gl_account_id
     FROM ai_gl_queue q
     LEFT JOIN bank_transactions bt ON bt.id = q.bank_transaction_id AND bt.company_id = q.company_id
     LEFT JOIN bank_accounts ba ON ba.id = bt.bank_statement_account_id AND ba.company_id = q.company_id
     WHERE q.company_id = $1
       AND q.ai_confidence >= 0.85
       AND q.status = 'pending_review'
       AND ${AI_QUEUE_STILL_OPEN_SQL}
       AND q.suggested_account_id IS NOT NULL
     ORDER BY q.transaction_date`,
    [companyId]
  );
  const candidates: (AIGLQueueItem & { line_bank_gl_account_id?: string | null })[] =
    _highConfResult.rows;

  // T-467: the kernel refuses control accounts and the line's own bank account for ai_gl. Demote
  // such rows (this also cleans rows queued before the fix) instead of claiming them to fail.
  const controlHit = new Set(
    (
      await controlAccountsAmong(
        companyId,
        candidates.map((c) => c.suggested_account_id as string)
      )
    ).map((h) => h.accountId)
  );
  const highConfItems: AIGLQueueItem[] = [];
  for (const c of candidates) {
    if (
      controlHit.has(c.suggested_account_id as string) ||
      (c.line_bank_gl_account_id && c.line_bank_gl_account_id === c.suggested_account_id)
    ) {
      await pool.query(
        `UPDATE ai_gl_queue SET suggested_account_id = NULL, ai_confidence = 0.3, ai_reason = $3
          WHERE id = $1 AND company_id = $2 AND status = 'pending_review'`,
        [c.id, companyId, DEMOTED_REASON]
      );
      continue;
    }
    highConfItems.push(c);
  }

  let posted = 0;
  const errors: string[] = [];
  const draftedEntryIds: string[] = [];

  for (const item of highConfItems) {
    // Claim the row atomically; a concurrent accept/correct/reject (or a second autopilot run)
    // that got there first leaves nothing for us to post.
    const claimed = await claimQueueItem(item.id, companyId, ["pending_review"]);
    if (!claimed) continue;
    try {
      // An earlier run may have committed the entry and then failed to record it: adopt it.
      const journalEntryId =
        (await findLiveQueueEntry(companyId, item))?.id ??
        (await createJournalEntryForQueueItem(companyId, item));

      // Mark queue item as auto-actioned. The JE itself is a DRAFT — see
      // createJournalEntryForQueueItem. Bank transactions are NOT marked
      // reconciled here; that happens only when a human approves the draft
      // and it moves to 'posted'.
      await settleClaimed(
        `UPDATE ai_gl_queue
         SET journal_entry_id = $1, status = 'auto_posted', claimed_at = NULL
         WHERE id = $2 AND company_id = $3 AND status = 'processing' AND claimed_at = $4::timestamp`,
        [journalEntryId, item.id, companyId, claimed.claim_token ?? null]
      );

      draftedEntryIds.push(journalEntryId);
      posted++;

      await recordAudit({
        companyId,
        action: "ai_gl_draft_created",
        entityType: "journal_entry",
        entityId: journalEntryId,
        extra: {
          queueItemId: item.id,
          confidence: Number(item.ai_confidence),
          reason: safeCategorisationReason(item.ai_reason),
          description: item.description,
          amount: Number(item.amount),
        },
      });
    } catch (err: unknown) {
      await releaseQueueItem(item.id, companyId, claimed.claim_token);
      log.error({ err, queueItemId: item.id }, "Failed to draft queue item");
      errors.push(`Failed to draft item ${item.id}: ${errorMessage(err)}`);
    }
  }

  if (draftedEntryIds.length > 0) {
    await notifyOwnerOfDrafts(companyId, draftedEntryIds.length).catch((err) => {
      log.error({ err, companyId }, "Failed to send draft notification");
    });
  }

  return { posted, errors };
}

/**
 * Atomically take a queue item for processing: the only way to start posting or discarding for
 * it. Exactly one concurrent caller gets the row back (status 'processing'); everyone else gets
 * null and must post nothing. Scoped to the company.
 */
export async function claimQueueItem(
  id: string,
  companyId: string,
  fromStatuses: string[]
): Promise<AIGLQueueItem | null> {
  const { rows } = await pool.query(
    `UPDATE ai_gl_queue SET status = 'processing', claimed_at = now()
     WHERE id = $1 AND company_id = $2 AND status = ANY($3::text[])
     RETURNING *, claimed_at::text AS claim_token`,
    [id, companyId, fromStatuses]
  );
  return (rows[0] as AIGLQueueItem | undefined) ?? null;
}

/**
 * Give a claimed item back (the work failed or was refused) so it can be processed again: to
 * 'auto_posted' when an entry is linked, else 'pending_review'. Never throws, so a failed release
 * cannot abort the caller's loop or hide the original error.
 */
export async function releaseQueueItem(
  id: string,
  companyId: string,
  claimToken: string | undefined
): Promise<void> {
  try {
    await pool.query(
      `UPDATE ai_gl_queue
       SET status = CASE WHEN journal_entry_id IS NOT NULL THEN 'auto_posted' ELSE 'pending_review' END,
           claimed_at = NULL
       WHERE id = $1 AND company_id = $2 AND status = 'processing' AND claimed_at = $3::timestamp`,
      [id, companyId, claimToken ?? null]
    );
  } catch (err) {
    log.error({ err, queueItemId: id }, "Failed to release AI GL queue claim");
  }
}

/**
 * Run the final UPDATE of a claimed item (exported for the T-067 tests). Every such statement ends with
 * "AND claimed_at = $n::timestamp" bound to the worker's claim token, so a worker whose claim was
 * released by the stale sweeper (and possibly re-claimed by another worker) settles nothing. A lost
 * claim throws a 409 DomainError (QUEUE_ITEM_CLAIM_LOST): the caller's catch releases (also token-guarded, so a no-op) and reports the error.
 */
export async function settleClaimed(text: string, params: unknown[]): Promise<void> {
  const res = await pool.query(text, params);
  if (res.rowCount === 0) {
    throw new DomainError(
      "QUEUE_ITEM_CLAIM_LOST",
      409,
      undefined,
      "This item was picked up again by another process; refresh and retry"
    );
  }
}

/** How long a claim may sit in 'processing' before the sweeper treats its worker as dead. */
export const AI_GL_CLAIM_TIMEOUT_MINUTES = 15;

/**
 * Give back claims whose worker died (T-067). A row stays 'processing' for ever if the process
 * stops between claimQueueItem and its final UPDATE; this resets it by the same rule as
 * releaseQueueItem ('auto_posted' when an entry is linked, else 'pending_review') so the normal
 * paths (autopilot, accept, correct, reject) pick it up again. It only touches ai_gl_queue: it never
 * creates, posts or discards a journal entry. A draft the dead worker already committed is adopted
 * by the normal path (findLiveQueueEntry), not here.
 *
 * Rows claimed before the claimed_at column existed have NULL there and no updated_at to judge them
 * by (the table has only created_at), so they are first stamped with now() and become stale one
 * timeout later. Concurrency: the candidate rows are locked with SKIP LOCKED and the update repeats
 * the status and claimed_at check, so two sweeps release a row once and a row re-claimed meanwhile is
 * left alone.
 */
export async function releaseStaleQueueClaims(
  timeoutMinutes: number = AI_GL_CLAIM_TIMEOUT_MINUTES
): Promise<{ adopted: number; released: number }> {
  const adopted = await pool.query(
    `UPDATE ai_gl_queue SET claimed_at = now() WHERE status = 'processing' AND claimed_at IS NULL`
  );
  const { rows } = await pool.query(
    `WITH stale AS (
       SELECT id, claimed_at FROM ai_gl_queue
        WHERE status = 'processing' AND claimed_at < now() - make_interval(mins => $1::int)
        FOR UPDATE SKIP LOCKED
     )
     UPDATE ai_gl_queue q
        SET status = CASE WHEN q.journal_entry_id IS NOT NULL THEN 'auto_posted' ELSE 'pending_review' END,
            claimed_at = NULL
       FROM stale
      WHERE q.id = stale.id AND q.status = 'processing' AND q.claimed_at = stale.claimed_at
      RETURNING q.id, q.company_id, q.status, stale.claimed_at AS stale_claimed_at`,
    [timeoutMinutes]
  );
  for (const row of rows) {
    log.warn(
      { queueItemId: row.id, companyId: row.company_id, restoredStatus: row.status },
      "Released stale AI GL queue claim"
    );
    await recordAudit({
      companyId: row.company_id,
      action: "ai_gl_claim_released",
      entityType: "ai_gl_queue",
      entityId: row.id,
      extra: {
        restoredStatus: row.status,
        claimedAt: row.stale_claimed_at,
        timeoutMinutes,
      },
    }).catch((err) => log.error({ err, queueItemId: row.id }, "Failed to audit claim release"));
  }
  return { adopted: adopted.rowCount ?? 0, released: rows.length };
}

/** A draft or a posted entry that has not been reversed (alias `e` = journal_entries). */
const LIVE_ENTRY_SQL = `e.status IN ('draft', 'posted') AND e.reversed_by_entry_id IS NULL AND e.entry_kind <> 'reversal'`;

/**
 * The newest entry an earlier attempt created for this item that is no longer live (reversed,
 * voided or unmatched), by the same identity rules as findLiveQueueEntry. Its idempotency key is
 * spent, so a new entry for the item is keyed `:replaces:<id>` from it. Reversal entries are not
 * candidates (they are the undo, not the entry).
 */
async function findDeadQueueEntryId(
  companyId: string,
  item: { id: string; bank_transaction_id?: string | null }
): Promise<string | null> {
  const { rows } = item.bank_transaction_id
    ? await pool.query(
        // LEFT JOIN: unmatching a draft deletes it and the match FK sets journal_entry_id to NULL,
        // so the spent key is only visible on the match row itself (keyed on m.id then).
        `SELECT COALESCE(e.id, m.id) AS id FROM bank_transaction_matches m
           LEFT JOIN journal_entries e ON e.id = m.journal_entry_id AND e.company_id = m.company_id
          WHERE m.company_id = $1 AND m.bank_transaction_id = $2
            AND (m.idempotency_key = $3 OR m.idempotency_key LIKE $4)
            AND (e.id IS NULL OR e.entry_kind <> 'reversal')
            AND (m.status = 'reversed' OR e.id IS NULL OR NOT (${LIVE_ENTRY_SQL}))
          ORDER BY m.created_at DESC LIMIT 1`,
        [companyId, item.bank_transaction_id, `ai-gl:${item.id}`, `ai-gl:${item.id}:replaces:%`]
      )
    : await pool.query(
        `SELECT e.id FROM journal_entries e
          WHERE e.company_id = $1 AND e.source = 'ai_gl' AND e.source_id = $2
            AND e.entry_kind <> 'reversal' AND NOT (${LIVE_ENTRY_SQL})
          ORDER BY e.created_at DESC LIMIT 1`,
        [companyId, item.id]
      );
  return (rows[0]?.id as string | undefined) ?? null;
}

async function isLiveEntry(companyId: string, entryId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM journal_entries e WHERE e.company_id = $1 AND e.id = $2 AND ${LIVE_ENTRY_SQL}`,
    [companyId, entryId]
  );
  return rows.length > 0;
}

/**
 * The live entry an earlier attempt created for this item, found by identity rather than by
 * idempotency key (the key differs for a corrected replacement, and the queue row may still point
 * at a draft that no longer exists). Non-bank items: the ai_gl entry whose source_id is the item.
 * Bank-linked items: the non-reversed bank match of the item's line whose key starts with
 * `ai-gl:<itemId>` (applyMatch keys the entry itself `bankmatch:<groupId>`). "Live" is a draft or a
 * posted entry that has not been reversed. Always scoped to the company.
 */
async function findLiveQueueEntry(
  companyId: string,
  item: { id: string; bank_transaction_id?: string | null }
): Promise<{ id: string; status: string } | null> {
  const liveSql = LIVE_ENTRY_SQL;
  const { rows } = item.bank_transaction_id
    ? await pool.query(
        `SELECT e.id, e.status FROM bank_transaction_matches m
           JOIN journal_entries e ON e.id = m.journal_entry_id AND e.company_id = m.company_id
          WHERE m.company_id = $1 AND m.bank_transaction_id = $2 AND m.status <> 'reversed'
            AND (m.idempotency_key = $3 OR m.idempotency_key LIKE $4) AND ${liveSql}
          ORDER BY m.created_at DESC LIMIT 1`,
        [companyId, item.bank_transaction_id, `ai-gl:${item.id}`, `ai-gl:${item.id}:replaces:%`]
      )
    : await pool.query(
        `SELECT e.id, e.status FROM journal_entries e
          WHERE e.company_id = $1 AND e.source = 'ai_gl' AND e.source_id = $2 AND ${liveSql}
          ORDER BY e.created_at DESC LIMIT 1`,
        [companyId, item.id]
      );
  return rows[0] ? { id: rows[0].id as string, status: rows[0].status as string } : null;
}

/**
 * Whether the entry's ITEM side is on `accountId`. A plain item posts debit item account / credit
 * cash, so the item side is a debit line. A bank-linked item's direction follows the bank line, so
 * the item side is any line that is not the bank's GL line (the bank GL account is never the answer).
 */
async function entryHasAccount(
  companyId: string,
  entryId: string,
  accountId: string,
  bankTransactionId?: string | null
): Promise<boolean> {
  const { rows } = bankTransactionId
    ? await pool.query(
        `SELECT 1 FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
          WHERE e.company_id = $1 AND l.entry_id = $2 AND l.account_id = $3
            AND l.account_id IS DISTINCT FROM (
              SELECT COALESCE(ba.gl_account_id, t.bank_account_id)
                FROM bank_transactions t
                LEFT JOIN bank_accounts ba ON ba.id = t.bank_statement_account_id AND ba.company_id = t.company_id
               WHERE t.id = $4 AND t.company_id = $1)
          LIMIT 1`,
        [companyId, entryId, accountId, bankTransactionId]
      )
    : await pool.query(
        `SELECT 1 FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
          WHERE e.company_id = $1 AND l.entry_id = $2 AND l.account_id = $3 AND l.debit > 0 LIMIT 1`,
        [companyId, entryId, accountId]
      );
  return rows.length > 0;
}

async function notifyOwnerOfDrafts(companyId: string, draftCount: number): Promise<void> {
  const ownerUserId = await storage.resolveCompanyActorUserId(companyId);
  if (!ownerUserId) return;

  await pool.query(
    `INSERT INTO notifications
       (user_id, company_id, type, title, message, priority, related_entity_type, action_url)
     VALUES ($1, $2, 'system', $3, $4, 'high', 'journal_entry', '/journal?status=draft')`,
    // Sweep: the link was /journal-entries?status=draft (no such page: 404) and the copy was
    // English-only; it is now catalog copy the client localises.
    [
      ownerUserId,
      companyId,
      ...Object.values(
        notificationCopy(
          "notification.aiDraftsReview.title",
          "notification.aiDraftsReview.message",
          {
            count: draftCount,
          }
        )
      ),
    ]
  );
}

/**
 * Create the journal entry for a queue item through the ledger kernel.
 *
 * Bank-linked items go through the bank match service (applyMatch, target "entry"): the entry,
 * its allocation row in bank_transaction_matches and the line's reconciled state are written in
 * one transaction, so "Unmatch" on the Banking page reverses exactly what the AI created. An
 * unattended draft becomes a PENDING match (the line is not reconciled until a human posts it).
 * Items without a bank line post a plain kernel entry against the first cash/bank account.
 */
async function createJournalEntryForQueueItem(
  companyId: string,
  item: AIGLQueueItem & { bank_account_id?: string | null },
  postImmediately = false,
  actorUserId?: string,
  replacedEntryId?: string | null
): Promise<string> {
  const entryId = await createQueueEntry(
    companyId,
    item,
    postImmediately,
    actorUserId,
    replacedEntryId
  );
  // Never adopt a reversed or voided entry as the item's posting.
  if (!(await isLiveEntry(companyId, entryId))) {
    throw new DomainError(
      "AI_GL_ENTRY_NOT_LIVE",
      409,
      undefined,
      "The journal entry for this item was reversed or voided; it was not adopted"
    );
  }
  return entryId;
}

async function createQueueEntry(
  companyId: string,
  item: AIGLQueueItem & { bank_account_id?: string | null },
  // Human-reviewed actions (accept/correct) POST immediately — the review IS
  // the approval. Only the unattended autopilot path drafts for later review.
  postImmediately = false,
  actorUserId?: string,
  // The autopilot draft this call replaces (correct). Its idempotency key was spent when the
  // draft was unmatched, so the replacement gets its own, still one key per item and draft.
  replacedEntryId?: string | null
): Promise<string> {
  // One key per item, whatever the mode or account, so accept and autopilot can never both post.
  // The key of a dead entry (reversed, voided, unmatched) is spent: replaying it would hand back
  // that dead entry (or fail with IDEMPOTENCY_KEY_REUSED on every retry), so a new entry is keyed
  // from the newest dead one. A deleted draft leaves no row to find; the caller names it.
  const replaces = (await findDeadQueueEntryId(companyId, item)) ?? replacedEntryId;
  const idempotencyKey = replaces ? `ai-gl:${item.id}:replaces:${replaces}` : `ai-gl:${item.id}`;
  const txnDate = new Date(item.transaction_date);

  // Block AI auto-posting into a locked period.
  await assertPeriodNotLocked(companyId, txnDate);

  if (!item.suggested_account_id) {
    throw new Error("Cannot post: queue item has no suggested account");
  }

  // Resolve a valid actor user (owner / member / firm owner) for created_by.
  const actorId = actorUserId ?? (await storage.resolveCompanyActorUserId(companyId));
  if (!actorId) {
    throw new Error(
      `No actor user found for company ${companyId} — cannot create auto-posted journal entry`
    );
  }
  const memoFields = journalMemo(postImmediately ? "aiReviewed" : "aiDraft", {
    party: item.description,
  });

  if (item.bank_transaction_id) {
    const result = await applyMatch({
      companyId,
      transactionId: item.bank_transaction_id,
      actorId,
      target: {
        kind: "entry",
        accountId: item.suggested_account_id,
        memo: memoFields.memo,
        memoKey: memoFields.memoKey,
        memoParams: memoFields.memoParams,
        postingMode: postImmediately ? "posted" : "draft",
      },
      idempotencyKey,
    });
    const entryId = result.journalEntryIds[0];
    if (!entryId) throw new Error("Bank match created no journal entry");
    return entryId;
  }

  // No bank line: post against the first cash/bank account of the company.
  let bankAccountId = item.bank_account_id ?? null;
  if (!bankAccountId) {
    const { rows: bankAccounts } = await pool.query(
      `SELECT id FROM accounts
       WHERE company_id = $1 AND type = 'asset' AND sub_type IN ('current_asset', 'cash', 'bank')
         AND (lower(name_en) LIKE '%bank%' OR lower(name_en) LIKE '%cash%')
         AND is_active = true
       ORDER BY code LIMIT 1`,
      [companyId]
    );
    bankAccountId = bankAccounts[0]?.id || null;
  }
  if (!bankAccountId) {
    throw new Error("No bank account found for journal entry");
  }

  // Without a bank line the direction is unknown; like before, treat it as money paid out
  // (debit the suggested account, credit cash/bank).
  const amountFils = Math.round(Math.abs(parseFloat(item.amount)) * 100);
  const lines = [
    { accountId: item.suggested_account_id, debitFils: amountFils, description: item.description },
    { accountId: bankAccountId, creditFils: amountFils, description: item.description },
  ];
  const { entry } = await postJournal(
    {
      companyId,
      date: txnDate,
      ...memoFields,
      source: "ai_gl",
      sourceId: item.id,
      idempotencyKey,
      status: postImmediately ? "posted" : "draft",
      lines,
    },
    { actorId, audit: true }
  );
  return entry.id;
}

/**
 * Post the draft an autopilot run created for a queue item (human approval). A bank-linked draft
 * is a pending match: confirming it posts the entry and reconciles the line in one transaction.
 */
async function postQueueDraft(
  companyId: string,
  item: AIGLQueueItem,
  journalEntryId: string,
  userId: string
): Promise<void> {
  const [je] = (
    await pool.query(`SELECT status FROM journal_entries WHERE id = $1 AND company_id = $2`, [
      journalEntryId,
      companyId,
    ])
  ).rows as Array<{ status: string }>;
  if (!je)
    throw new DomainError("JOURNAL_ENTRY_NOT_FOUND", 404, undefined, "Draft entry not found");
  if (je.status !== "draft") return;
  if (item.bank_transaction_id) {
    const pending = await getMatches(companyId, item.bank_transaction_id, ["pending"]);
    if (pending.some((m) => m.journalEntryId === journalEntryId)) {
      await confirmPendingEntry({
        companyId,
        transactionId: item.bank_transaction_id,
        actorId: userId,
      });
      return;
    }
  }
  // T-570/T-764: no approvalThresholdFils on purpose. This posts a system-generated entry, and
  // journal.routes never makes a non-manual draft pending approval, so it cannot meet the
  // maker-checker path (which would also need actorMayApprove).
  await postDraft(journalEntryId, { actorId: userId, companyId });
}

/**
 * Remove the draft an autopilot run created for a queue item (reject / correct). A bank-linked
 * draft is undone through the bank match service so the line returns to unmatched.
 */
async function discardQueueDraft(
  companyId: string,
  item: AIGLQueueItem,
  userId: string
): Promise<void> {
  if (!item.journal_entry_id) return;
  const [je] = (
    await pool.query(`SELECT status FROM journal_entries WHERE id = $1 AND company_id = $2`, [
      item.journal_entry_id,
      companyId,
    ])
  ).rows as Array<{ status: string }>;
  if (je?.status !== "draft") return;
  if (item.bank_transaction_id) {
    const pending = await getMatches(companyId, item.bank_transaction_id, ["pending"]);
    if (pending.some((m) => m.journalEntryId === item.journal_entry_id)) {
      await unmatchTransaction({
        companyId,
        transactionId: item.bank_transaction_id,
        actorId: userId,
        reason: "AI GL suggestion rejected or corrected",
      });
      return;
    }
  }
  await deleteDraft(item.journal_entry_id, { actorId: userId, companyId });
}

/**
 * T-084: a draft deleted from the Journal page releases any auto_posted queue item that pointed at
 * it, so the item does not keep a dangling journal_entry_id (same end state as a reject, without
 * rule learning). Runs inside the caller's ledger transaction (read and write through `tx`).
 * 'processing' rows are left alone: a concurrent accept/correct that claimed the item settles it.
 */
export async function releaseQueueItemsForDeletedDraft(
  tx: LedgerTx,
  companyId: string,
  entryId: string,
  userId: string
): Promise<void> {
  await tx.execute(sql`UPDATE ai_gl_queue
        SET status = 'rejected', journal_entry_id = NULL, reviewed_by = ${userId}, reviewed_at = now()
      WHERE company_id = ${companyId} AND journal_entry_id = ${entryId} AND status = 'auto_posted'`);
}

/**
 * Process user feedback on a queue item: accept, reject, or correct.
 */
export async function processUserFeedback(
  queueId: string,
  action: "accept" | "reject" | "correct",
  userId: string,
  userAccountId: string | undefined,
  companyId: string
): Promise<{ success: boolean; message: string; code?: string }> {
  // Get the queue item. Scoped to the caller's company: loading by id alone let a user of
  // company B accept/reject/correct company A's queue items (W1A-02).
  const _itemResult = await pool.query(
    `SELECT * FROM ai_gl_queue WHERE id = $1 AND company_id = $2`,
    [queueId, companyId]
  );
  const [item]: AIGLQueueItem[] = _itemResult.rows;

  if (!item) {
    return { success: false, code: "QUEUE_ITEM_NOT_FOUND", message: "Queue item not found" };
  }

  if (item.status !== "pending_review" && item.status !== "auto_posted") {
    return {
      success: false,
      code: "QUEUE_ITEM_NOT_PENDING",
      message: `Cannot process feedback for item with status: ${item.status}`,
    };
  }

  // Claim the row before touching the ledger: accept, correct, reject and autopilot all race for
  // it and exactly one wins; the losers get the same "already processed" outcome as above.
  const claimed = await claimQueueItem(queueId, companyId, ["pending_review", "auto_posted"]);
  if (!claimed) {
    return {
      success: false,
      code: "QUEUE_ITEM_NOT_PENDING",
      message: "Queue item was already processed",
    };
  }
  try {
    const result = await applyClaimedFeedback(claimed, action, userId, userAccountId, companyId);
    if (!result.success) await releaseQueueItem(queueId, companyId, claimed.claim_token);
    return result;
  } catch (err) {
    await releaseQueueItem(queueId, companyId, claimed.claim_token);
    throw err;
  }
}

const ALREADY_POSTED = {
  success: false,
  code: "QUEUE_ITEM_NOT_PENDING",
  message: "Its journal entry is already posted; reverse that entry instead",
} as const;

async function applyClaimedFeedback(
  item: AIGLQueueItem,
  action: "accept" | "reject" | "correct",
  userId: string,
  userAccountId: string | undefined,
  companyId: string
): Promise<{ success: boolean; message: string; code?: string }> {
  const queueId = item.id;
  // Resolve the item's live entry by identity. The queue link may be missing (the final UPDATE of
  // an earlier attempt failed) or stale (it names a draft that was since replaced or deleted).
  const originalLink = item.journal_entry_id;
  const live = await findLiveQueueEntry(companyId, item);
  item = { ...item, journal_entry_id: live?.id ?? null };
  if (live && live.id !== originalLink) {
    await settleClaimed(
      `UPDATE ai_gl_queue SET journal_entry_id = $1
        WHERE id = $2 AND company_id = $3 AND status = 'processing' AND claimed_at = $4::timestamp`,
      [live.id, queueId, companyId, item.claim_token ?? null]
    );
  }
  // A posted entry is final: only the account it was posted to may be recorded as the choice.
  const postedOn = async (accountId: string | null | undefined): Promise<boolean> =>
    live?.status === "posted" &&
    !!accountId &&
    (await entryHasAccount(companyId, live.id, accountId, item.bank_transaction_id));
  if (action === "accept") {
    // If not yet posted, create journal entry
    let journalEntryId = item.journal_entry_id;
    if (!journalEntryId) {
      if (!item.suggested_account_id) {
        return {
          success: false,
          code: "QUEUE_ITEM_NO_SUGGESTED_ACCOUNT",
          message: "Cannot accept — no suggested account",
        };
      }
      // human accepted -> post to GL now (bank-linked: through the bank match service, which
      // writes the allocation row and reconciles the line in the same transaction)
      journalEntryId = await createJournalEntryForQueueItem(
        item.company_id,
        item,
        true,
        userId,
        originalLink
      );
    } else {
      if (live?.status === "posted" && !(await postedOn(item.suggested_account_id))) {
        return ALREADY_POSTED;
      }
      // A draft already exists (auto-drafted by autopilot) — accepting it is the human
      // approval: post it through the ledger kernel (and confirm the pending bank match).
      await postQueueDraft(item.company_id, item, journalEntryId, userId);
    }

    await settleClaimed(
      `UPDATE ai_gl_queue
       SET status = 'accepted', claimed_at = NULL, journal_entry_id = $1, reviewed_by = $2, reviewed_at = now()
       WHERE id = $3 AND company_id = $4 AND status = 'processing' AND claimed_at = $5::timestamp`,
      [journalEntryId, userId, queueId, companyId, item.claim_token ?? null]
    );

    // Update ai_company_rules: increment times_accepted
    await updateRuleFromFeedback(item, "accepted");

    // Also store in transaction_classifications for future few-shot learning
    await pool.query(
      `INSERT INTO transaction_classifications
       (company_id, description, amount, suggested_account_id, suggested_category,
        ai_confidence, ai_reason, was_accepted, user_selected_account_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, $4)`,
      [
        item.company_id,
        item.description,
        parseFloat(item.amount),
        item.suggested_account_id,
        item.suggested_category,
        parseFloat(item.ai_confidence),
        safeCategorisationReason(item.ai_reason),
      ]
    );

    await recordAudit({
      userId,
      companyId: item.company_id,
      action: "ai_gl_suggestion_accepted",
      entityType: "journal_entry",
      entityId: journalEntryId,
      extra: {
        queueItemId: item.id,
        confidence: Number(item.ai_confidence),
        description: item.description,
        amount: Number(item.amount),
      },
    });

    return { success: true, message: "Transaction accepted and posted to GL" };
  }

  if (action === "reject") {
    if (live?.status === "posted") return ALREADY_POSTED;
    // An autopilot draft for a rejected suggestion must not stay postable.
    await discardQueueDraft(item.company_id, item, userId);
    await settleClaimed(
      `UPDATE ai_gl_queue
       SET status = 'rejected', claimed_at = NULL, journal_entry_id = NULL, reviewed_by = $1, reviewed_at = now()
       WHERE id = $2 AND company_id = $3 AND status = 'processing' AND claimed_at = $4::timestamp`,
      [userId, queueId, companyId, item.claim_token ?? null]
    );

    // Update ai_company_rules: increment times_rejected
    await updateRuleFromFeedback(item, "rejected");

    return { success: true, message: "Transaction rejected" };
  }

  if (action === "correct") {
    if (!userAccountId) {
      return {
        success: false,
        code: "ACCOUNT_ID_REQUIRED",
        message: "userAccountId is required for correction",
      };
    }
    // The chosen account must belong to the same company as the queue item (W1A-02).
    const { rows: ownedAccount } = await pool.query(
      `SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`,
      [userAccountId, companyId]
    );
    if (ownedAccount.length === 0) {
      return {
        success: false,
        code: "ACCOUNT_NOT_IN_COMPANY",
        message: "Account not found for this company",
      };
    }

    let journalEntryId: string;
    if (live?.status === "posted") {
      // An earlier correct already posted this item: adopt it if it is the account asked for.
      if (!(await postedOn(userAccountId))) return ALREADY_POSTED;
      journalEntryId = live.id;
    } else {
      // Replace any autopilot draft, then post with the user's chosen account.
      await discardQueueDraft(item.company_id, item, userId);
      const correctedItem = {
        ...item,
        journal_entry_id: null,
        suggested_account_id: userAccountId,
      };
      journalEntryId = await createJournalEntryForQueueItem(
        item.company_id,
        correctedItem,
        true, // human corrected + approved -> post to GL now
        userId,
        live?.id ?? originalLink
      );
    }

    await settleClaimed(
      `UPDATE ai_gl_queue
       SET status = 'corrected', claimed_at = NULL, user_selected_account_id = $1,
           journal_entry_id = $2, reviewed_by = $3, reviewed_at = now()
       WHERE id = $4 AND company_id = $5 AND status = 'processing' AND claimed_at = $6::timestamp`,
      [userAccountId, journalEntryId, userId, queueId, companyId, item.claim_token ?? null]
    );

    // Create or update rule for this merchant/description pattern
    await createOrUpdateRuleFromCorrection(item, userAccountId);

    // Store in transaction_classifications for future few-shot learning
    await pool.query(
      `INSERT INTO transaction_classifications
       (company_id, description, amount, suggested_account_id, suggested_category,
        ai_confidence, ai_reason, was_accepted, user_selected_account_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8)`,
      [
        item.company_id,
        item.description,
        parseFloat(item.amount),
        item.suggested_account_id,
        item.suggested_category,
        parseFloat(item.ai_confidence),
        safeCategorisationReason(item.ai_reason),
        userAccountId,
      ]
    );

    return { success: true, message: "Transaction corrected and posted to GL" };
  }

  return { success: false, code: "INVALID_ACTION", message: "Invalid action" };
}

/**
 * Update ai_company_rules based on feedback.
 */
async function updateRuleFromFeedback(
  item: AIGLQueueItem,
  feedbackType: "accepted" | "rejected"
): Promise<void> {
  if (!item.suggested_account_id) return;

  const descLower = item.description.toLowerCase();

  // Find any matching rule
  const _matchingRulesResult = await pool.query(
    `SELECT * FROM ai_company_rules
     WHERE company_id = $1
       AND account_id = $2
       AND is_active = true
       AND (
         ($3 ILIKE '%' || merchant_pattern || '%' AND merchant_pattern IS NOT NULL)
         OR ($3 ILIKE '%' || description_pattern || '%' AND description_pattern IS NOT NULL)
       )
     LIMIT 1`,
    [item.company_id, item.suggested_account_id, descLower]
  );
  const matchingRules: AICompanyRule[] = _matchingRulesResult.rows;

  if (matchingRules.length > 0) {
    const rule = matchingRules[0];
    if (feedbackType === "accepted") {
      // Increment accepted count and boost confidence
      const newAccepted = rule.times_accepted + 1;
      const total = newAccepted + rule.times_rejected;
      const newConfidence = Math.min(0.99, newAccepted / total);
      await pool.query(
        `UPDATE ai_company_rules
         SET times_accepted = $1, confidence = $2, updated_at = now()
         WHERE id = $3`,
        [newAccepted, newConfidence, rule.id]
      );
    } else {
      // Increment rejected count and reduce confidence
      const newRejected = rule.times_rejected + 1;
      const total = rule.times_accepted + newRejected;
      const newConfidence = Math.max(0.1, rule.times_accepted / total);
      await pool.query(
        `UPDATE ai_company_rules
         SET times_rejected = $1, confidence = $2, updated_at = now()
         WHERE id = $3`,
        [newRejected, newConfidence, rule.id]
      );

      // Deactivate rule if confidence drops too low
      if (newConfidence < 0.2) {
        await pool.query(
          `UPDATE ai_company_rules SET is_active = false, updated_at = now() WHERE id = $1`,
          [rule.id]
        );
      }
    }
  }
}

/**
 * Create or update a rule when the user corrects a classification.
 */
async function createOrUpdateRuleFromCorrection(
  item: AIGLQueueItem,
  correctAccountId: string
): Promise<void> {
  // Extract a simple merchant/pattern from the description
  // Take the first 2-3 meaningful words as the pattern
  const words = item.description
    .replace(/[^a-zA-Z0-9\s]/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 3);
  const pattern = words.join(" ").toLowerCase();

  if (!pattern) return;

  // Check if a rule already exists for this pattern and account
  const { rows: existing } = await pool.query(
    `SELECT * FROM ai_company_rules
     WHERE company_id = $1
       AND description_pattern = $2
       AND account_id = $3
     LIMIT 1`,
    [item.company_id, pattern, correctAccountId]
  );

  if (existing.length > 0) {
    // Update existing rule
    await pool.query(
      `UPDATE ai_company_rules
       SET times_accepted = times_accepted + 1,
           confidence = LEAST(0.99, (times_accepted + 1.0) / GREATEST(1, times_accepted + times_rejected + 1)),
           updated_at = now()
       WHERE id = $1`,
      [existing[0].id]
    );
  } else {
    // Create new rule
    await pool.query(
      `INSERT INTO ai_company_rules
       (company_id, description_pattern, account_id, times_applied, times_accepted, confidence)
       VALUES ($1, $2, $3, 1, 1, 0.6)`,
      [item.company_id, pattern, correctAccountId]
    );
  }
}

/**
 * Get statistics for the AI GL engine for a company.
 */
export async function getAIGLStats(companyId: string): Promise<{
  totalProcessed: number;
  autoPosted: number;
  autoPostedPercent: number;
  accuracy: number;
  pendingReview: number;
  rulesCount: number;
}> {
  const {
    rows: [stats],
  } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status != 'pending_review') as total_processed,
       COUNT(*) FILTER (WHERE status = 'auto_posted') as auto_posted,
       COUNT(*) FILTER (WHERE status = 'accepted' OR status = 'auto_posted') as accepted,
       COUNT(*) FILTER (WHERE status = 'rejected') as rejected,
       COUNT(*) FILTER (WHERE status = 'pending_review' AND ${AI_QUEUE_STILL_OPEN_SQL}) as pending_review,
       COUNT(*) as total
     FROM ai_gl_queue q
     WHERE company_id = $1`,
    [companyId]
  );

  const {
    rows: [ruleStats],
  } = await pool.query(
    `SELECT COUNT(*) as rules_count
     FROM ai_company_rules
     WHERE company_id = $1 AND is_active = true`,
    [companyId]
  );

  const totalProcessed = parseInt(stats.total_processed, 10) || 0;
  const autoPosted = parseInt(stats.auto_posted, 10) || 0;
  const accepted = parseInt(stats.accepted, 10) || 0;
  const rejected = parseInt(stats.rejected, 10) || 0;
  const pendingReview = parseInt(stats.pending_review, 10) || 0;
  const total = parseInt(stats.total, 10) || 0;

  const autoPostedPercent = total > 0 ? (autoPosted / total) * 100 : 0;
  const accuracy = accepted + rejected > 0 ? (accepted / (accepted + rejected)) * 100 : 0;

  return {
    totalProcessed,
    autoPosted,
    autoPostedPercent: Math.round(autoPostedPercent * 10) / 10,
    accuracy: Math.round(accuracy * 10) / 10,
    pendingReview,
    rulesCount: parseInt(ruleStats.rules_count, 10) || 0,
  };
}

/**
 * Scan and classify transactions for all companies in the system.
 * Called by the scheduler on a recurring basis.
 */
export async function scanAndClassifyAllCompanies(): Promise<void> {
  const { rows: companies } = await pool.query(
    `SELECT DISTINCT bt.company_id
       FROM bank_transactions bt
       JOIN companies c ON c.id = bt.company_id
      WHERE bt.is_reconciled = false AND c.deleted_at IS NULL`
  );
  const companyIds: string[] = companies.map((r) => r.company_id);
  const { runForCompany } = await import("../platform/company-automations");
  for (const companyId of companyIds) {
    try {
      // WQ7: skipped for companies that switched "Categorise bank lines" off in Automations.
      await runForCompany(
        "categorise",
        companyId,
        () => scanAndClassifyTransactions(companyId),
        (scan) => {
          const s = scan as unknown as Record<string, unknown> | undefined;
          return s && typeof s === "object"
            ? { classified: Number(s.classified ?? 0), scanned: Number(s.scanned ?? 0) }
            : null;
        }
      );
    } catch (err) {
      // Log per-company failures but continue with others
      const log = (await import("../config/logger")).createLogger("autonomous-gl");
      log.error({ err, companyId }, "Error scanning company");
    }
  }
}
