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
import { resolveModel, type AiTask } from "./model-router";
import { createRedactor, isRedactionEnabled, redactMessages } from "./redact";

const log = createLogger("ai-usage");

export type AiProvider = "openai" | "anthropic" | "local";

export interface AiContext {
  companyId?: string | null;
  userId?: string | null;
  task: AiTask;
  /** Names to mask when AI_REDACT_PII is enabled. */
  redactNames?: string[];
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

export interface UsageTotals {
  tokens: number;
  costUsd: number;
}

export interface UsageStore {
  insert(event: UsageEvent): Promise<void>;
  monthToDate(companyId: string, since: Date): Promise<UsageTotals>;
  getLimits(companyId: string): Promise<UsageLimits | null>;
  /** Month-to-date usage of a user's events that carry no company (company_id IS NULL). */
  monthToDateForUser?(userId: string, since: Date): Promise<UsageTotals>;
  /**
   * T-253: the ai_usage_limits row (null when the company has none) of every company the user
   * belongs to, one entry per membership.
   */
  listCompanyLimitsForUser?(userId: string): Promise<Array<UsageLimits | null>>;
  /** T-265: ids of the companies the user belongs to (same rule as getCompaniesByUserId). */
  listCompanyIdsForUser?(userId: string): Promise<string[]>;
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

export class AiNotConfiguredError extends Error {
  status = 503;
  code = "AI_NOT_CONFIGURED";
  constructor(message = AI_NOT_CONFIGURED_MESSAGE) {
    super(message);
    this.name = "AiNotConfiguredError";
  }
}

/** Body fields for an AI error response: stable code for 503/429. */
export function aiErrorBody(error: unknown): { code?: string; usage?: unknown } {
  if (errorCode(error) === "AI_QUOTA_EXCEEDED") {
    return { code: "AI_QUOTA_EXCEEDED", usage: errorProperty(error, "detail") };
  }
  if (errorStatus(error) === 503) return { code: "AI_NOT_CONFIGURED" };
  return {};
}

/** Fixed customer-facing text for an upstream provider failure. */
export const AI_PROVIDER_UNAVAILABLE_MESSAGE =
  "The AI service is temporarily unavailable. Try again shortly.";

export interface PublicAiError {
  status: number;
  code: "AI_QUOTA_EXCEEDED" | "AI_NOT_CONFIGURED" | "AI_PROVIDER_UNAVAILABLE";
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

const DEFAULT_MONTHLY_TOKEN_CAP = 5_000_000;
const DEFAULT_MONTHLY_COST_CAP_USD = 100;
// T-253: a company-less request has no company to bill, so it gets a smaller dedicated cap.
const DEFAULT_USER_MONTHLY_TOKEN_CAP = 500_000;
const DEFAULT_USER_MONTHLY_COST_CAP_USD = 10;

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
    async listCompanyLimitsForUser(userId) {
      const ids = await this.listCompanyIdsForUser!(userId);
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

function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Effective caps: company row, else env, else built-in defaults. 0 means unlimited. */
export async function resolveLimits(companyId: string | null): Promise<UsageLimits> {
  let row: UsageLimits | null = null;
  try {
    row = companyId ? await getStore().getLimits(companyId) : null;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Could not read ai_usage_limits; using defaults");
  }
  const tokenCap =
    row?.monthlyTokenCap ?? envNumber("AI_MONTHLY_TOKEN_CAP") ?? DEFAULT_MONTHLY_TOKEN_CAP;
  const costCap =
    row?.monthlyCostCapUsd ?? envNumber("AI_MONTHLY_COST_CAP_USD") ?? DEFAULT_MONTHLY_COST_CAP_USD;
  return {
    monthlyTokenCap: tokenCap === 0 ? null : tokenCap,
    monthlyCostCapUsd: costCap === 0 ? null : costCap,
  };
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
export async function resolveUserLimits(userId: string): Promise<UsageLimits> {
  let rows: Array<UsageLimits | null> = [];
  try {
    const s = getStore();
    rows = s.listCompanyLimitsForUser ? await s.listCompanyLimitsForUser(userId) : [];
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Could not read company AI limits for user");
  }
  const envToken = envNumber("AI_USER_MONTHLY_TOKEN_CAP") ?? DEFAULT_USER_MONTHLY_TOKEN_CAP;
  const envCost = envNumber("AI_USER_MONTHLY_COST_CAP_USD") ?? DEFAULT_USER_MONTHLY_COST_CAP_USD;
  const coToken = envNumber("AI_MONTHLY_TOKEN_CAP") ?? DEFAULT_MONTHLY_TOKEN_CAP;
  const coCost = envNumber("AI_MONTHLY_COST_CAP_USD") ?? DEFAULT_MONTHLY_COST_CAP_USD;
  const norm = (n: number): number | null => (n === 0 ? null : n);
  return {
    monthlyTokenCap: minCap([
      norm(envToken),
      ...rows.map((r) => norm(r?.monthlyTokenCap ?? coToken)),
    ]),
    monthlyCostCapUsd: minCap([
      norm(envCost),
      ...rows.map((r) => norm(r?.monthlyCostCapUsd ?? coCost)),
    ]),
  };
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
  if (!companyId) {
    // T-265: company-less use is refused while any of the user's companies is over its cap,
    // so it cannot be used to get around a company budget.
    let ids: string[] = [];
    try {
      const s = getStore();
      ids = s.listCompanyIdsForUser ? await s.listCompanyIdsForUser(userId as string) : [];
    } catch (err) {
      log.warn({ err: (err as Error).message }, "Could not read user companies; skipping check");
    }
    for (const id of ids) await assertAiQuota(id);
  }
  const limits = companyId
    ? await resolveLimits(companyId)
    : await resolveUserLimits(userId as string);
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

export function clearPromptCache(): void {
  promptCache.clear();
}

function cacheKey(ctx: AiContext, params: Record<string, unknown>): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        c: ctx.companyId ?? null,
        m: params.model,
        msgs: params.messages,
        t: params.temperature ?? null,
        rf: params.response_format ?? null,
        mt: params.max_tokens ?? null,
      })
    )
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

export interface MeteredOpenAI {
  chat: {
    completions: {
      create(params: MeteredChatStreamParams): Promise<AsyncIterable<ChatCompletionChunk>>;
      create(params: MeteredChatParams): Promise<ChatCompletion>;
    };
  };
}

/**
 * Wrap an OpenAI client so every call is quota-checked, optionally PII-redacted,
 * cached (deterministic low-temperature calls only) and recorded in ai_usage_events.
 */
export function createMeteredOpenAI(client: OpenAI, baseCtx: AiContext): MeteredOpenAI {
  let ctx: AiContext = baseCtx;
  async function create(
    rawParams: MeteredChatParams | MeteredChatStreamParams
  ): Promise<ChatCompletion | AsyncIterable<ChatCompletionChunk>> {
    if (!ctx.companyId && baseCtx.resolveCompanyId) {
      // A throw here (404 for an inaccessible company) happens before any metering or call.
      ctx = { ...baseCtx, companyId: await baseCtx.resolveCompanyId() };
    }
    await assertAiQuota(ctx.companyId, ctx.userId);

    const model: string = rawParams.model || resolveModel(ctx.task);
    let params = { ...rawParams, model };
    const redactor = isRedactionEnabled() ? createRedactor({ names: ctx.redactNames }) : null;
    if (redactor && Array.isArray(params.messages)) {
      params = { ...params, messages: redactMessages(params.messages, redactor) };
    }

    const promptText = JSON.stringify(params.messages ?? "");

    if (params.stream) {
      const upstream = await client.chat.completions.create({
        ...params,
        stream: true,
        stream_options: { include_usage: true },
      });
      return meterStream(upstream, ctx, model, promptText, redactor);
    }

    const plainParams = params as ChatCompletionCreateParamsNonStreaming;
    const cacheable = typeof plainParams.temperature === "number" && plainParams.temperature <= 0.3;
    const key = cacheable ? cacheKey(ctx, { ...plainParams }) : null;
    if (key) {
      const hit = promptCache.get(key);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as ChatCompletion;
    }

    const response = await client.chat.completions.create(plainParams);
    const inputTokens = response?.usage?.prompt_tokens ?? estimateTokens(promptText);
    const content = response?.choices?.[0]?.message?.content ?? "";
    const outputTokens = response?.usage?.completion_tokens ?? estimateTokens(content);
    await recordAiUsage(ctx, "openai", model, { inputTokens, outputTokens });

    if (redactor && response?.choices) {
      for (const choice of response.choices) {
        if (typeof choice?.message?.content === "string") {
          choice.message.content = redactor.restore(choice.message.content);
        }
      }
    }
    if (key) {
      if (promptCache.size >= CACHE_MAX) {
        const oldest = promptCache.keys().next().value;
        if (oldest) promptCache.delete(oldest);
      }
      promptCache.set(key, { at: Date.now(), value: response });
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

async function* meterStream(
  upstream: AsyncIterable<ChatCompletionChunk>,
  ctx: AiContext,
  model: string,
  promptText: string,
  redactor: ReturnType<typeof createRedactor> | null
): AsyncGenerator<ChatCompletionChunk> {
  let outputChars = 0;
  let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
  try {
    for await (const chunk of upstream) {
      if (chunk?.usage) usage = chunk.usage;
      const delta = chunk?.choices?.[0]?.delta;
      if (delta && typeof delta.content === "string") {
        outputChars += delta.content.length;
        if (redactor) delta.content = redactor.restore(delta.content);
      }
      yield chunk;
    }
  } finally {
    await recordAiUsage(ctx, "openai", model, {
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
