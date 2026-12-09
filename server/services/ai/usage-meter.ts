// AI usage metering, monthly caps and a small prompt cache (R05-26).
//
// Every model call made through `createMeteredOpenAI` (or `recordAiUsage` for direct
// provider calls) lands in ai_usage_events. Before a call, `assertAiQuota` compares the
// company's month-to-date tokens/cost with its ai_usage_limits row (or env defaults) and
// throws a 429 AI_QUOTA_EXCEEDED error. Storage failures never block a request: metering
// is best-effort and logged.

import { createHash } from "crypto";
import type OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions";
import type { Pool } from "pg";
import { errorCode, errorMessage, errorProperty, errorStatus } from "../../errors";
import { createLogger } from "../../config/logger";
import { AI_CAP_DEFAULTS, getEnv, type Env } from "../../config/env";
import { isAnthropicChatClient } from "./anthropic-chat-adapter";
import { providerForModel, resolveModel, type AiTask } from "./model-router";
import {
  createRedactor,
  isRedactionEnabled,
  namesPresentInMessages,
  placeholderTailLength,
  redactMessages,
  restoreDeep,
} from "./redact";

const log = createLogger("ai-usage");

export type AiProvider = "openai" | "anthropic" | "local";

export interface AiContext {
  companyId?: string | null;
  userId?: string | null;
  task: AiTask;
  /** Names to mask when AI_REDACT_PII is enabled. */
  redactNames?: string[];
  /**
   * Lazily loads more names to mask (customers, vendors, contacts of the company). Called at
   * most once per metered client and only when AI_REDACT_PII is enabled. A failure refuses the
   * call (AiRedactionUnavailableError): nothing is sent unmasked.
   */
  resolveRedactNames?: (companyId: string | null) => Promise<string[]>;
  /**
   * Resolves the company to meter against when `companyId` is not known up front (route
   * layer: client-supplied id verified for access, else the user's only membership). It may
   * throw (404 for a company the user cannot reach) before any quota read or model call.
   */
  resolveCompanyId?: () => Promise<string | null>;
}

export interface UsageEvent {
  companyId: string | null;
  userId: string | null;
  task: AiTask;
  provider: AiProvider;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface UsageLimits {
  monthlyTokenCap: number | null;
  monthlyCostCapUsd: number | null;
}

/**
 * What the company's plan allows for AI (T-719): monthly credits (0 = AI refused, never
 * unlimited) and the monthly cost cap in USD. Null from a store means "no plan applies" (firm-billed
 * books, costs caps not enforced): the row, env and built-in defaults decide as before.
 */
export interface PlanAiAllowance {
  aiCredits: number;
  costCapUsd: number;
}

export interface UsageTotals {
  tokens: number;
  costUsd: number;
}

export interface UsageStore {
  insert(event: UsageEvent): Promise<void>;
  monthToDate(companyId: string, since: Date): Promise<UsageTotals>;
  getLimits(companyId: string): Promise<UsageLimits | null>;
  /** T-719: the company's plan AI allowance (null = none applies). */
  getPlanAllowance?(companyId: string): Promise<PlanAiAllowance | null>;
  /** Month-to-date usage of a user's events that carry no company (company_id IS NULL). */
  monthToDateForUser?(userId: string, since: Date): Promise<UsageTotals>;
  /**
   * T-253: the ai_usage_limits row (null when the company has none) of every company the user
   * belongs to, one entry per membership. With `ids` (from listCompanyIdsForUser) the entries
   * line up with that list and membership is not read again.
   */
  listCompanyLimitsForUser?(userId: string, ids?: string[]): Promise<Array<UsageLimits | null>>;
  /** T-265: ids of the companies the user belongs to (same rule as getCompaniesByUserId). */
  listCompanyIdsForUser?(userId: string): Promise<string[]>;
  /** T-283: month-to-date usage of many companies in one query (absent id = no usage). */
  monthToDateForCompanies?(companyIds: string[], since: Date): Promise<Map<string, UsageTotals>>;
  /** T-283: display name of a company, for the over-cap message; null when unknown. */
  getCompanyName?(companyId: string): Promise<string | null>;
}

// ---- errors -------------------------------------------------------------------

export class AiQuotaExceededError extends Error {
  status = 429;
  code = "AI_QUOTA_EXCEEDED";
  constructor(
    message: string,
    public readonly detail: {
      tokens: number;
      costUsd: number;
      tokenCap: number | null;
      costCapUsd: number | null;
    }
  ) {
    super(message);
    this.name = "AiQuotaExceededError";
  }
}

/** Provider-neutral text for an unconfigured AI feature: no env var or vendor names. */
export const AI_NOT_CONFIGURED_MESSAGE = "The AI service is not available on this system.";

export const AI_REDACTION_UNAVAILABLE_MESSAGE =
  "The AI service is temporarily unavailable because privacy masking could not be applied. Try again shortly.";

export class AiNotConfiguredError extends Error {
  status = 503;
  code = "AI_NOT_CONFIGURED";
  constructor(message = AI_NOT_CONFIGURED_MESSAGE) {
    super(message);
    this.name = "AiNotConfiguredError";
  }
}

/** Redaction is on but the names to mask could not be loaded: the prompt is not sent. */
export class AiRedactionUnavailableError extends Error {
  status = 503;
  code = "AI_REDACTION_UNAVAILABLE";
  constructor(message = AI_REDACTION_UNAVAILABLE_MESSAGE) {
    super(message);
    this.name = "AiRedactionUnavailableError";
  }
}

/** Body fields for an AI error response: stable code for 503/429. */
export function aiErrorBody(error: unknown): { code?: string; usage?: unknown } {
  if (errorCode(error) === "AI_QUOTA_EXCEEDED") {
    return { code: "AI_QUOTA_EXCEEDED", usage: errorProperty(error, "detail") };
  }
  if (errorCode(error) === "AI_REDACTION_UNAVAILABLE") return { code: "AI_REDACTION_UNAVAILABLE" };
  if (errorStatus(error) === 503) return { code: "AI_NOT_CONFIGURED" };
  return {};
}

/** Fixed customer-facing text for an upstream provider failure. */
export const AI_PROVIDER_UNAVAILABLE_MESSAGE =
  "The AI service is temporarily unavailable. Try again shortly.";

export interface PublicAiError {
  status: number;
  code:
    | "AI_QUOTA_EXCEEDED"
    | "AI_NOT_CONFIGURED"
    | "AI_REDACTION_UNAVAILABLE"
    | "COMPANY_REQUIRED"
    | "AI_PROVIDER_UNAVAILABLE";
  message: string;
  usage?: unknown;
}

/**
 * What a customer may see for a failed AI or OCR call. Our own quota and not-configured errors keep
 * their status and text; every other failure (provider 401 key text, billing or quota wording, raw
 * SDK messages) becomes a 502 with a fixed message. The upstream status is never reused: a provider
 * 401 as our 401 reads as session expiry to the client. Log the raw error separately.
 */
export function publicAiError(err: unknown, fallback?: string): PublicAiError {
  const code = errorCode(err);
  if (code === "AI_QUOTA_EXCEEDED") {
    return {
      status: 429,
      code,
      message: errorMessage(err) || "Your AI usage limit has been reached.",
      usage: errorProperty(err, "detail"),
    };
  }
  if (code === "AI_NOT_CONFIGURED") {
    return {
      status: 503,
      code,
      message: AI_NOT_CONFIGURED_MESSAGE,
    };
  }
  if (code === "AI_REDACTION_UNAVAILABLE") {
    return { status: 503, code, message: AI_REDACTION_UNAVAILABLE_MESSAGE };
  }
  // Redaction is on and no company could be resolved: the caller must name one (not an outage).
  if (code === "COMPANY_REQUIRED") {
    return { status: 400, code, message: "Company ID required" };
  }
  return {
    status: 502,
    code: "AI_PROVIDER_UNAVAILABLE",
    message: fallback ?? AI_PROVIDER_UNAVAILABLE_MESSAGE,
  };
}

// ---- pricing ------------------------------------------------------------------

/** USD per 1M tokens [input, output]. Unknown models fall back to the gpt-4o price. */
const PRICES: Array<[RegExp, [number, number]]> = [
  [/gpt-4o-mini/i, [0.15, 0.6]],
  [/gpt-4\.1-mini/i, [0.4, 1.6]],
  [/gpt-4o/i, [2.5, 10]],
  [/gpt-3\.5/i, [0.5, 1.5]],
  [/claude-haiku-5/i, [0.1, 0.5]],
  [/claude-sonnet-5/i, [2, 10]],
  [/claude-opus-5/i, [4, 20]],
  [/claude.*haiku/i, [0.8, 4]],
  [/claude.*opus/i, [15, 75]],
  [/claude/i, [3, 15]],
];

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = PRICES.find(([re]) => re.test(model))?.[1] ?? [2.5, 10];
  const cost = (inputTokens * price[0] + outputTokens * price[1]) / 1_000_000;
  return Math.round(cost * 1e6) / 1e6;
}

export function estimateTokens(text: string): number {
  return Math.ceil((text?.length ?? 0) / 4);
}

// ---- store --------------------------------------------------------------------

let store: UsageStore | null = null;

export function setUsageStore(next: UsageStore | null): void {
  store = next;
}

function pgStore(): UsageStore {
  const getPool = async (): Promise<Pool> => (await import("../../db")).pool;
  return {
    async insert(e) {
      const pool = await getPool();
      await pool.query(
        `INSERT INTO ai_usage_events
           (company_id, user_id, task, provider, model, input_tokens, output_tokens, cost_usd)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          e.companyId,
          e.userId,
          e.task,
          e.provider,
          e.model,
          e.inputTokens,
          e.outputTokens,
          e.costUsd,
        ]
      );
    },
    async monthToDate(companyId, since) {
      const pool = await getPool();
      const r = await pool.query(
        `SELECT COALESCE(SUM(input_tokens + output_tokens),0)::float8 AS tokens,
                COALESCE(SUM(cost_usd),0)::float8 AS cost
           FROM ai_usage_events WHERE company_id = $1 AND created_at >= $2`,
        [companyId, since]
      );
      return { tokens: Number(r.rows[0]?.tokens ?? 0), costUsd: Number(r.rows[0]?.cost ?? 0) };
    },
    async monthToDateForUser(userId, since) {
      const pool = await getPool();
      const r = await pool.query(
        `SELECT COALESCE(SUM(input_tokens + output_tokens),0)::float8 AS tokens,
                COALESCE(SUM(cost_usd),0)::float8 AS cost
           FROM ai_usage_events
          WHERE user_id = $1 AND company_id IS NULL AND created_at >= $2`,
        [userId, since]
      );
      return { tokens: Number(r.rows[0]?.tokens ?? 0), costUsd: Number(r.rows[0]?.cost ?? 0) };
    },
    // Membership is exactly getCompaniesByUserId (direct and in-force firm-grant memberships,
    // no portal users, no deleted companies), so the AI cap follows the same access rule.
    async listCompanyIdsForUser(userId) {
      const { storage } = await import("../../storage");
      return (await storage.getCompaniesByUserId(userId)).map((c) => c.id);
    },
    async monthToDateForCompanies(companyIds, since) {
      const out = new Map<string, UsageTotals>();
      if (companyIds.length === 0) return out;
      const pool = await getPool();
      const r = await pool.query(
        `SELECT company_id,
                COALESCE(SUM(input_tokens + output_tokens),0)::float8 AS tokens,
                COALESCE(SUM(cost_usd),0)::float8 AS cost
           FROM ai_usage_events
          WHERE company_id = ANY($1::uuid[]) AND created_at >= $2
          GROUP BY company_id`,
        [companyIds, since]
      );
      for (const row of r.rows) {
        out.set(String(row.company_id), { tokens: Number(row.tokens), costUsd: Number(row.cost) });
      }
      return out;
    },
    async getCompanyName(companyId) {
      const pool = await getPool();
      const r = await pool.query(`SELECT name FROM companies WHERE id = $1`, [companyId]);
      return r.rows[0]?.name ? String(r.rows[0].name) : null;
    },
    // T-719: the plan's allowance follows the cost-cap switch (on in production, off in dev/test
    // unless COST_CAPS_ENFORCEMENT says so). Firm-billed client books have no plan: null.
    async getPlanAllowance(companyId) {
      const { companyEntitlement, costCapsEnforced } = await import("../../middleware/featureGate");
      if (!costCapsEnforced()) return null;
      const ent = await companyEntitlement(companyId);
      if (!ent) return null;
      return {
        aiCredits: ent.limits.aiCreditsPerMonth,
        costCapUsd: ent.limits.aiCostCapUsdPerMonth,
      };
    },
    async listCompanyLimitsForUser(userId, knownIds) {
      const ids = knownIds ?? (await this.listCompanyIdsForUser!(userId));
      if (ids.length === 0) return [];
      const pool = await getPool();
      const r = await pool.query(
        `SELECT company_id, monthly_token_cap, monthly_cost_cap_usd
           FROM ai_usage_limits WHERE company_id = ANY($1::uuid[])`,
        [ids]
      );
      const byCompany = new Map<string, UsageLimits>();
      for (const row of r.rows) {
        if (row.monthly_token_cap === null && row.monthly_cost_cap_usd === null) continue;
        byCompany.set(String(row.company_id), {
          monthlyTokenCap: row.monthly_token_cap === null ? null : Number(row.monthly_token_cap),
          monthlyCostCapUsd:
            row.monthly_cost_cap_usd === null ? null : Number(row.monthly_cost_cap_usd),
        });
      }
      return ids.map((id) => byCompany.get(id) ?? null);
    },
    async getLimits(companyId) {
      const pool = await getPool();
      const r = await pool.query(
        `SELECT monthly_token_cap, monthly_cost_cap_usd FROM ai_usage_limits WHERE company_id = $1`,
        [companyId]
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        monthlyTokenCap: row.monthly_token_cap === null ? null : Number(row.monthly_token_cap),
        monthlyCostCapUsd:
          row.monthly_cost_cap_usd === null ? null : Number(row.monthly_cost_cap_usd),
      };
    },
  };
}

const noopStore: UsageStore = {
  async insert() {},
  async monthToDate() {
    return { tokens: 0, costUsd: 0 };
  },
  async getLimits() {
    return null;
  },
};

/** Exported so tests/db can exercise the real Postgres store. */
export { pgStore as createPgUsageStore };

function getStore(): UsageStore {
  // Unit tests run without the metering tables; they opt in with setUsageStore().
  if (!store) store = process.env.NODE_ENV === "test" ? noopStore : pgStore();
  return store;
}

function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** The validated env, or null when it cannot be read (callers then use AI_CAP_DEFAULTS, never unlimited). */
function safeEnv(): Env | null {
  try {
    return getEnv();
  } catch (err) {
    log.warn(
      { err: (err as Error).message },
      "Could not read AI cap env; using built-in cap defaults"
    );
    return null;
  }
}

/**
 * A company's effective caps. Cost cap precedence (T-719): the ai_usage_limits row, else the
 * plan's aiCostCapUsdPerMonth, else AI_MONTHLY_COST_CAP_USD, else the built-in default. Token cap:
 * row, else env, else default. A plan figure of 0 or less is "no plan cap" (never unlimited: the
 * env value or default then applies). Explicit 0 in a row or env means unlimited, as before.
 */
function effectiveCompanyLimits(
  row: UsageLimits | null,
  plan: PlanAiAllowance | null = null
): UsageLimits {
  const env = safeEnv();
  const tokenCap =
    row?.monthlyTokenCap ?? env?.AI_MONTHLY_TOKEN_CAP ?? AI_CAP_DEFAULTS.companyTokens;
  const planCost = plan && plan.costCapUsd > 0 ? plan.costCapUsd : null;
  const costCap =
    row?.monthlyCostCapUsd ??
    planCost ??
    env?.AI_MONTHLY_COST_CAP_USD ??
    AI_CAP_DEFAULTS.companyCostUsd;
  return {
    monthlyTokenCap: tokenCap === 0 ? null : tokenCap,
    monthlyCostCapUsd: costCap === 0 ? null : costCap,
  };
}

/**
 * Effective caps: company row, else the env value (which carries its own default), else the
 * built-in AI_CAP_DEFAULTS when the env cannot be read. 0 means unlimited.
 */
export async function resolveLimits(
  companyId: string | null,
  /** The plan allowance when the caller already read it (undefined = read it here). */
  knownPlan?: PlanAiAllowance | null
): Promise<UsageLimits> {
  let row: UsageLimits | null = null;
  try {
    row = companyId ? await getStore().getLimits(companyId) : null;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Could not read ai_usage_limits; using defaults");
  }
  const plan =
    knownPlan !== undefined ? knownPlan : companyId ? await readPlanAllowance(companyId) : null;
  return effectiveCompanyLimits(row, plan);
}

/** The plan allowance, or null when none applies or it cannot be read (env/defaults then apply). */
async function readPlanAllowance(companyId: string): Promise<PlanAiAllowance | null> {
  try {
    return (await getStore().getPlanAllowance?.(companyId)) ?? null;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Could not read the plan AI allowance; using env");
    return null;
  }
}

function minCap(caps: Array<number | null>): number | null {
  const set = caps.filter((c): c is number => c !== null);
  return set.length ? Math.min(...set) : null;
}

/**
 * T-253: caps for a user's company-less usage. The smaller of the user env cap and the smallest
 * effective cap among the user's companies (row, else env company default). Unlimited only when
 * the user env pair is 0 and every company is unlimited.
 */
export async function resolveUserLimits(
  userId: string,
  /** The user's company limit rows when the caller already read them (one per company). */
  knownRows?: Array<UsageLimits | null>
): Promise<UsageLimits> {
  let rows: Array<UsageLimits | null> = knownRows ?? [];
  if (!knownRows) {
    try {
      const s = getStore();
      rows = s.listCompanyLimitsForUser ? await s.listCompanyLimitsForUser(userId) : [];
    } catch (err) {
      log.warn({ err: (err as Error).message, userId }, "Could not read company AI limits");
    }
  }
  const env = safeEnv();
  const company = rows.map((r) => effectiveCompanyLimits(r));
  const norm = (n: number): number | null => (n === 0 ? null : n);
  return {
    monthlyTokenCap: minCap([
      norm(env?.AI_USER_MONTHLY_TOKEN_CAP ?? AI_CAP_DEFAULTS.userTokens),
      ...company.map((l) => l.monthlyTokenCap),
    ]),
    monthlyCostCapUsd: minCap([
      norm(env?.AI_USER_MONTHLY_COST_CAP_USD ?? AI_CAP_DEFAULTS.userCostUsd),
      ...company.map((l) => l.monthlyCostCapUsd),
    ]),
  };
}

/**
 * T-283: the first of the user's companies (in id order) that is over its cap, from one
 * usage query for all of them. A company with no cap (0 / unlimited) never blocks.
 */
async function firstCompanyOverCap(
  ids: string[],
  rows: Array<UsageLimits | null>
): Promise<{ id: string; totals: UsageTotals; limits: UsageLimits } | null> {
  const capped = ids
    .map((id, i) => ({ id, limits: effectiveCompanyLimits(rows[i] ?? null) }))
    .filter((c) => c.limits.monthlyTokenCap !== null || c.limits.monthlyCostCapUsd !== null)
    // Stable order so the company named in the 429 is the same across retries.
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (capped.length === 0) return null;
  const s = getStore();
  const since = monthStart();
  const usage = s.monthToDateForCompanies
    ? await s.monthToDateForCompanies(
        capped.map((c) => c.id),
        since
      )
    : new Map(
        await Promise.all(
          capped.map(async (c) => [c.id, await s.monthToDate(c.id, since)] as const)
        )
      );
  for (const c of capped) {
    const totals = usage.get(c.id) ?? { tokens: 0, costUsd: 0 };
    if (isOverCap(totals, c.limits)) return { id: c.id, totals, limits: c.limits };
  }
  return null;
}

function isOverCap(totals: UsageTotals, limits: UsageLimits): boolean {
  return (
    (limits.monthlyTokenCap !== null && totals.tokens >= limits.monthlyTokenCap) ||
    (limits.monthlyCostCapUsd !== null && totals.costUsd >= limits.monthlyCostCapUsd)
  );
}

/**
 * Throws AiQuotaExceededError (429) when the company has used up its monthly cap. With no
 * company but a user, the user cap (resolveUserLimits) applies to that user's company-less events. With neither,
 * nothing is enforced (system callers).
 */
export async function assertAiQuota(
  companyId: string | null | undefined,
  userId?: string | null
): Promise<void> {
  if (!companyId && !userId) return;
  let userRows: Array<UsageLimits | null> | undefined;
  if (!companyId) {
    // T-265: company-less use is refused while any of the user's companies is over its cap,
    // so it cannot be used to get around a company budget. T-283: the membership list is read
    // once and the limits and usage of all companies come from one query each.
    let ids: string[] = [];
    let rows: Array<UsageLimits | null> = [];
    let over: Awaited<ReturnType<typeof firstCompanyOverCap>> = null;
    try {
      const s = getStore();
      ids = s.listCompanyIdsForUser ? await s.listCompanyIdsForUser(userId as string) : [];
      rows = ids.map(() => null);
      if (ids.length > 0 && s.listCompanyLimitsForUser) {
        try {
          rows = await s.listCompanyLimitsForUser(userId as string, ids);
        } catch (err) {
          // Keep the company env defaults in force when only the limit rows cannot be read.
          log.warn(
            { err: (err as Error).message, userId },
            "Could not read company AI limits; using env defaults"
          );
        }
      }
      over = await firstCompanyOverCap(ids, rows);
    } catch (err) {
      // Fail open on the company caps; the user's own cap below still applies.
      log.warn(
        { err: (err as Error).message, userId },
        "Could not read user companies or usage; skipping company check"
      );
    }
    // A store without membership lookup has no rows to reuse; resolveUserLimits reads its own.
    if (getStore().listCompanyIdsForUser) userRows = rows;
    if (over) {
      let label = over.id;
      try {
        label = (await getStore().getCompanyName?.(over.id)) || over.id;
      } catch {
        // the id is enough to name the company
      }
      throw new AiQuotaExceededError(`Monthly AI usage limit reached for company ${label}`, {
        tokens: over.totals.tokens,
        costUsd: over.totals.costUsd,
        tokenCap: over.limits.monthlyTokenCap,
        costCapUsd: over.limits.monthlyCostCapUsd,
      });
    }
  }
  let plan: PlanAiAllowance | null = null;
  if (companyId) {
    // T-719: a plan with no AI credits (E-invoicing package, expired trial) refuses AI. 0 is never
    // read as unlimited. NR firm staff act through the same company check: no user bypass here.
    plan = await readPlanAllowance(companyId);
    if (plan && plan.aiCredits === 0) {
      const used = await getStore()
        .monthToDate(companyId, monthStart())
        .catch(() => ({ tokens: 0, costUsd: 0 }));
      throw new AiQuotaExceededError("AI is not included in this company's plan", {
        tokens: used.tokens,
        costUsd: used.costUsd,
        tokenCap: 0,
        costCapUsd: 0,
      });
    }
  }
  const limits = companyId
    ? await resolveLimits(companyId, plan)
    : await resolveUserLimits(userId as string, userRows);
  if (limits.monthlyTokenCap === null && limits.monthlyCostCapUsd === null) return;
  let totals: UsageTotals;
  try {
    const s = getStore();
    if (companyId) {
      totals = await s.monthToDate(companyId, monthStart());
    } else {
      if (!s.monthToDateForUser) return;
      totals = await s.monthToDateForUser(userId as string, monthStart());
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Could not read AI usage; skipping quota check");
    return;
  }
  const overTokens = limits.monthlyTokenCap !== null && totals.tokens >= limits.monthlyTokenCap;
  const overCost = limits.monthlyCostCapUsd !== null && totals.costUsd >= limits.monthlyCostCapUsd;
  if (overTokens || overCost) {
    throw new AiQuotaExceededError(
      companyId
        ? "Monthly AI usage limit reached for this company"
        : "Monthly AI usage limit reached for this user",
      {
        tokens: totals.tokens,
        costUsd: totals.costUsd,
        tokenCap: limits.monthlyTokenCap,
        costCapUsd: limits.monthlyCostCapUsd,
      }
    );
  }
}

export async function recordAiUsage(
  ctx: AiContext,
  provider: AiProvider,
  model: string,
  usage: { inputTokens?: number; outputTokens?: number }
): Promise<UsageEvent> {
  const inputTokens = Math.max(0, Math.round(usage.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(usage.outputTokens ?? 0));
  const event: UsageEvent = {
    companyId: ctx.companyId ?? null,
    userId: ctx.userId ?? null,
    task: ctx.task,
    provider,
    model,
    inputTokens,
    outputTokens,
    costUsd: estimateCostUsd(model, inputTokens, outputTokens),
  };
  try {
    await getStore().insert(event);
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Failed to record AI usage event");
  }
  return event;
}

// ---- prompt cache -------------------------------------------------------------

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const promptCache = new Map<string, { at: number; value: unknown }>();

/** Completions handed out from the prompt cache (no provider call was made for them). */
const cacheServed = new WeakSet<object>();

/** True for a completion the prompt cache served; callers must not treat it as live provider proof. */
export function wasServedFromCache(response: unknown): boolean {
  return typeof response === "object" && response !== null && cacheServed.has(response);
}

export function clearPromptCache(): void {
  promptCache.clear();
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
    }
    return v;
  });
}

/** Hash every request param except `stream`, so any param that changes the answer changes the key. */
function cacheKey(ctx: AiContext, params: Record<string, unknown>): string {
  const { stream: _stream, ...rest } = params;
  return createHash("sha256")
    .update(stableStringify({ c: ctx.companyId ?? null, p: rest }))
    .digest("hex");
}

// ---- metered OpenAI client ----------------------------------------------------

/** Chat params a metered caller passes; `model` defaults to the task's routed model. */
export type MeteredChatParams = Omit<ChatCompletionCreateParamsNonStreaming, "model"> & {
  model?: string;
};
export type MeteredChatStreamParams = Omit<ChatCompletionCreateParamsStreaming, "model"> & {
  model?: string;
};

/** Per-request options forwarded untouched to the upstream SDK call (e.g. an abort signal). */
export interface MeteredRequestOptions {
  signal?: AbortSignal;
}

export interface MeteredOpenAI {
  chat: {
    completions: {
      create(
        params: MeteredChatStreamParams,
        options?: MeteredRequestOptions
      ): Promise<AsyncIterable<ChatCompletionChunk>>;
      create(params: MeteredChatParams, options?: MeteredRequestOptions): Promise<ChatCompletion>;
    };
  };
}

/**
 * Wrap an OpenAI client so every call is quota-checked, optionally PII-redacted,
 * cached (deterministic low-temperature calls only) and recorded in ai_usage_events.
 */
export function createMeteredOpenAI(client: OpenAI, baseCtx: AiContext): MeteredOpenAI {
  let ctx: AiContext = baseCtx;
  let resolvedNames: Promise<string[]> | null = null;
  async function loadRedactNames(messages: unknown[]): Promise<string[]> {
    const fixed = ctx.redactNames ?? [];
    if (!baseCtx.resolveRedactNames) return namesPresentInMessages(fixed, messages);
    resolvedNames ??= baseCtx.resolveRedactNames(ctx.companyId ?? null);
    let loaded: string[];
    try {
      loaded = await resolvedNames;
    } catch (err) {
      resolvedNames = null; // retry on the next call
      // No company to look names up for: a client error (400), not a temporary outage.
      if (errorCode(err) === "COMPANY_REQUIRED") throw err;
      // Fail closed. Never log the names; the error text alone.
      log.warn({ err: (err as Error).message }, "AI redaction name lookup failed");
      throw new AiRedactionUnavailableError();
    }
    return namesPresentInMessages([...fixed, ...loaded], messages);
  }
  async function create(
    rawParams: MeteredChatParams | MeteredChatStreamParams,
    requestOptions?: MeteredRequestOptions
  ): Promise<ChatCompletion | AsyncIterable<ChatCompletionChunk>> {
    if (!ctx.companyId && baseCtx.resolveCompanyId) {
      // A throw here (404 for an inaccessible company) happens before any metering or call.
      ctx = { ...baseCtx, companyId: await baseCtx.resolveCompanyId() };
    }
    await assertAiQuota(ctx.companyId, ctx.userId);

    const model: string = rawParams.model || resolveModel(ctx.task);
    // A Claude-backed client applies this task's effort level; an OpenAI client is used as is.
    const upstreamClient: OpenAI = isAnthropicChatClient(client)
      ? client.forTask(ctx.task)
      : client;
    let params = { ...rawParams, model };
    let redactor: ReturnType<typeof createRedactor> | null = null;
    if (isRedactionEnabled()) {
      redactor = createRedactor({
        names: await loadRedactNames(Array.isArray(params.messages) ? params.messages : []),
      });
    }
    if (redactor && Array.isArray(params.messages)) {
      params = { ...params, messages: redactMessages(params.messages, redactor) };
    }

    const promptText = JSON.stringify(params.messages ?? "");

    if (params.stream) {
      const upstream = await upstreamClient.chat.completions.create(
        {
          ...params,
          stream: true,
          stream_options: { include_usage: true },
        },
        requestOptions
      );
      return meterStream(upstream, ctx, model, promptText, redactor);
    }

    const plainParams = params as ChatCompletionCreateParamsNonStreaming;
    const cacheable = typeof plainParams.temperature === "number" && plainParams.temperature <= 0.3;
    const key = cacheable ? cacheKey(ctx, { ...plainParams }) : null;
    if (key) {
      const hit = promptCache.get(key);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
        // The cache holds the placeholder (redacted) response; copy it and restore with THIS
        // call's redactor, since placeholder numbering differs per call.
        const copy = structuredClone(hit.value) as ChatCompletion;
        if (redactor && copy?.choices) restoreChoices(copy, redactor);
        cacheServed.add(copy);
        return copy;
      }
    }

    const response = await upstreamClient.chat.completions.create(plainParams, requestOptions);
    const inputTokens = response?.usage?.prompt_tokens ?? estimateTokens(promptText);
    const content = response?.choices?.[0]?.message?.content ?? "";
    const outputTokens = response?.usage?.completion_tokens ?? estimateTokens(content);
    await recordAiUsage(ctx, providerForModel(model), model, { inputTokens, outputTokens });

    // Deep copy before restore so the cache never holds restored PII from another prompt.
    let cached: ChatCompletion | null = null;
    if (key) {
      try {
        cached = structuredClone(response);
      } catch (err) {
        // Already metered; a non-cloneable response just skips caching.
        log.debug({ err: (err as Error).message }, "AI response not cacheable");
      }
    }
    // A JSON-mode answer the caller cannot parse must not be cached: a retry would be served the
    // same bad text and burn the caller's attempt count on one real model call.
    const unparseableJson =
      plainParams.response_format?.type === "json_object" && !isParseableJson(content);
    if (redactor && response?.choices) restoreChoices(response, redactor);
    if (key && cached && !unparseableJson) {
      if (promptCache.size >= CACHE_MAX) {
        const oldest = promptCache.keys().next().value;
        if (oldest) promptCache.delete(oldest);
      }
      promptCache.set(key, { at: Date.now(), value: cached });
    }
    return response;
  }

  return {
    chat: {
      completions: {
        // One implementation behind the stream / non-stream overloads.
        create: create as MeteredOpenAI["chat"]["completions"]["create"],
      },
    },
  };
}

/** True only for text that parses to a non-null, non-array JSON object (what json_object mode promises). */
function isParseableJson(text: string): boolean {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v);
  } catch {
    return false;
  }
}

/**
 * Restore one string field. A string that holds a JSON object/array (json_object answers, tool-call
 * arguments) is parsed first, restored deeply and re-serialised: restoring raw JSON text would
 * break it when a restored name contains a quote or backslash. Anything else is restored as text.
 */
function restoreJsonAware(text: string, redactor: ReturnType<typeof createRedactor>): string {
  const plain = redactor.restore(text);
  // No placeholder: return the model's text untouched (re-serialising would compact whitespace,
  // turn 1.50 into 1.5, lose big-integer digits and collapse duplicate keys).
  if (plain === text) return text;
  const t = text.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object") {
        return JSON.stringify(restoreKeysAndValues(parsed, redactor));
      }
    } catch {
      // Not JSON (a placeholder like "[NAME_1] paid" starts with "["): restore as plain text.
    }
  }
  return plain;
}

/** restoreDeep for values plus object keys (a placeholder can be a key, e.g. {"[NAME_1]": 500}). */
function restoreKeysAndValues(
  value: unknown,
  redactor: { restore(text: string): string }
): unknown {
  if (typeof value === "string") return redactor.restore(value);
  if (Array.isArray(value)) return value.map((v) => restoreKeysAndValues(v, redactor));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactor.restore(k)] = restoreKeysAndValues(v, redactor);
    }
    return out;
  }
  return value;
}

function restoreChoices(response: ChatCompletion, redactor: ReturnType<typeof createRedactor>) {
  const jsonAware = { restore: (s: string) => restoreJsonAware(s, redactor) };
  for (const choice of response.choices) {
    // content, tool_calls[].function.arguments, function_call.arguments and refusal.
    if (choice?.message) choice.message = restoreDeep(choice.message, jsonAware);
  }
}

async function* meterStream(
  upstream: AsyncIterable<ChatCompletionChunk>,
  ctx: AiContext,
  model: string,
  promptText: string,
  redactor: ReturnType<typeof createRedactor> | null
): AsyncGenerator<ChatCompletionChunk> {
  let outputChars = 0;
  let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
  // Raw (unrestored) text held back because it may be the start of a placeholder split across chunks.
  // If the upstream stream throws mid-stream, the held tail is dropped (the error propagates).
  let held = "";
  let lastContentChunk: ChatCompletionChunk | null = null;
  try {
    for await (const chunk of upstream) {
      if (chunk?.usage) usage = chunk.usage;
      const choice = chunk?.choices?.[0];
      const delta = choice?.delta;
      if (delta && typeof delta.content === "string") {
        outputChars += delta.content.length;
        if (redactor) {
          const text = held + delta.content;
          const keep = choice?.finish_reason ? 0 : placeholderTailLength(text);
          held = keep ? text.slice(text.length - keep) : "";
          delta.content = redactor.restore(text.slice(0, text.length - keep));
          lastContentChunk = chunk;
        }
      } else if (redactor && held && delta && choice?.finish_reason) {
        delta.content = redactor.restore(held);
        held = "";
      }
      yield chunk;
    }
    if (redactor && held && lastContentChunk) {
      // Stream ended with an unfinished "[..." tail: emit it as-is (restored if it completed).
      const tail = JSON.parse(JSON.stringify(lastContentChunk)) as ChatCompletionChunk;
      const tailChoice = tail.choices[0];
      tailChoice.delta.content = redactor.restore(held);
      tailChoice.finish_reason = null;
      delete tail.usage;
      held = "";
      yield tail;
    }
  } finally {
    await recordAiUsage(ctx, providerForModel(model), model, {
      inputTokens: usage?.prompt_tokens ?? estimateTokens(promptText),
      outputTokens: usage?.completion_tokens ?? Math.ceil(outputChars / 4),
    });
  }
}

/** Month-to-date usage summary for a company (admin/diagnostics). */
export async function getUsageSummary(companyId: string): Promise<{
  tokens: number;
  costUsd: number;
  limits: UsageLimits;
}> {
  const [totals, limits] = await Promise.all([
    getStore().monthToDate(companyId, monthStart()),
    resolveLimits(companyId),
  ]);
  return { ...totals, limits };
}
