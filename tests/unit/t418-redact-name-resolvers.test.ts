import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// T-418: the autonomous GL scan, the receipt autopilot classifier and receipt text extraction pass
// the company's name resolver (customers, contacts, vendors) like the T-402 getAI call sites do.
// The AI client is mocked; the name lookup runs the real loadCompanyRedactNames over a mocked db.
const COMPANY = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const CUSTOMER = "Ahmed Al Mansoori";
const VENDOR = "Gulf Stationery Trading";

const dbRows = vi.hoisted(() => ({
  customers: [] as Array<{ name: string; nameAr: string | null; contactPerson: string | null }>,
  vendors: [] as Array<{ name: string; nameAr: string | null }>,
  fail: false,
  lookups: [] as unknown[],
  queueInserts: [] as unknown[][],
}));

vi.mock("../../server/db", () => {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (/FROM bank_transactions bt/.test(sql)) {
      return {
        rows: [
          {
            id: "bt-1",
            company_id: COMPANY,
            transaction_date: "2026-11-01",
            description: `Payment to ${VENDOR} for ${CUSTOMER} order`,
            amount: -100,
            reference: null,
            queue_id: null,
          },
        ],
      };
    }
    if (/FROM accounts/.test(sql)) {
      return {
        rows: [
          {
            id: ACCOUNT,
            code: "5100",
            name_en: "Office Supplies",
            name_ar: null,
            type: "expense",
            sub_type: null,
          },
        ],
      };
    }
    if (/SELECT locale/.test(sql)) return { rows: [{ locale: "en" }] };
    if (/INSERT INTO ai_gl_queue/.test(sql)) dbRows.queueInserts.push(params);
    return { rows: [], rowCount: 1 };
  });
  // insertQueueRowOnce takes a dedicated client: BEGIN, advisory lock, recheck (no row yet),
  // insert (forwarded to the recorded pool.query), COMMIT.
  const connect = vi.fn(async () => ({
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) return { rows: [], rowCount: 0 };
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [], rowCount: 1 };
      if (/SELECT 1 FROM ai_gl_queue/.test(sql)) return { rows: [], rowCount: 0 };
      return query(sql, params);
    }),
    release: vi.fn(),
  }));
  return {
    pool: { query, connect },
    db: {
      select: (cols: Record<string, unknown>) => ({
        from: () => ({
          where: async (cond: unknown) => {
            dbRows.lookups.push(cond);
            if (dbRows.fail) throw new Error("db down");
            return "contactPerson" in cols ? dbRows.customers : dbRows.vendors;
          },
        }),
      }),
    },
  };
});

vi.mock("../../server/storage", () => ({ storage: {} }));

// T-434: capture warn calls (real logger otherwise) to prove what the classifier logs.
const warns = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("../../server/config/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/logger")>();
  return {
    ...actual,
    createLogger: (context: string) => {
      const real = actual.createLogger(context);
      const origWarn = real.warn.bind(real);
      real.warn = ((...args: unknown[]) => {
        warns.calls.push(args);
        return (origWarn as (...a: unknown[]) => void)(...args);
      }) as typeof real.warn;
      return real;
    },
  };
});

vi.mock("../../server/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/env")>();
  return { ...actual, getEnv: () => ({ ...actual.getEnv(), OPENAI_API_KEY: "sk-test-key" }) };
});

const provider = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../server/services/ai/openai-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/ai/openai-client")>()),
  createOpenAI: () => ({ chat: { completions: { create: provider.create } } }),
}));

vi.mock("../../server/services/period-lock.service", () => ({
  assertPeriodNotLocked: vi.fn(async () => undefined),
}));
vi.mock("../../server/services/training-data.service", async () => {
  const actual = await vi.importActual<any>("../../server/services/training-data.service");
  return {
    ...actual,
    getModel: vi.fn(async () => ({ rules: [], trainingExamples: [], builtAt: Date.now() })),
    getClassifierConfig: vi.fn(async () => ({ mode: "openai_only", accuracyThreshold: 0.8 })),
  };
});

import { scanAndClassifyTransactions } from "../../server/services/autonomous-gl.service";
import {
  classifyOcrReceipt,
  __setOpenAIForTests,
} from "../../server/services/receipt-autopilot.service";
import { extractReceipt } from "../../server/services/ai/receipt-extraction";
import { loadCompanyRedactNames } from "../../server/services/ai/redact-names";
import {
  clearPromptCache,
  createMeteredOpenAI,
  setUsageStore,
} from "../../server/services/ai/usage-meter";
import {
  __clearRedactNameCacheForTests,
  __redactNameCacheSizeForTests,
} from "../../server/services/receipt-autopilot.service";

/** Echoes the first placeholder (or the plain name when unmasked) inside a JSON answer. */
function firstName(prompt: string): string {
  return /\[NAME_\d+\]/.exec(prompt)?.[0] ?? VENDOR;
}
function glAnswer(params: any) {
  const who = firstName(JSON.stringify(params.messages));
  return {
    choices: [
      {
        message: {
          content: JSON.stringify({
            accountId: ACCOUNT,
            accountName: "Office Supplies",
            category: "expense",
            confidence: 0.9,
            reason: `Supplies bought from ${who}`,
          }),
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}
function receiptAnswer(params: any) {
  const who = firstName(JSON.stringify(params.messages));
  return {
    choices: [
      {
        message: {
          content: JSON.stringify({
            category: "Office Supplies",
            confidence: 0.9,
            reason: `Stationery from ${who}`,
          }),
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

beforeEach(() => {
  clearPromptCache();
  setUsageStore(null);
  provider.create.mockReset();
  __clearRedactNameCacheForTests();
  warns.calls = [];
  dbRows.fail = false;
  dbRows.lookups = [];
  dbRows.queueInserts = [];
  dbRows.customers = [{ name: CUSTOMER, nameAr: null, contactPerson: null }];
  dbRows.vendors = [{ name: VENDOR, nameAr: null }];
});
afterEach(() => {
  __setOpenAIForTests(null);
  vi.unstubAllEnvs();
});

describe("T-418 autonomous GL scan", () => {
  it("masks vendor and customer names going out and restores them in the stored reason", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    provider.create.mockImplementation(async (p: any) => glAnswer(p));
    const out = await scanAndClassifyTransactions(COMPANY);
    expect(out.aiClassified).toBe(1);
    const sent = JSON.stringify(provider.create.mock.calls[0][0].messages);
    expect(sent).not.toContain(VENDOR);
    expect(sent).not.toContain(CUSTOMER);
    expect(sent).toContain("[NAME_");
    const reason = dbRows.queueInserts[0].find(
      (v) => typeof v === "string" && v.startsWith("Supplies bought from")
    );
    expect(reason).toBe(`Supplies bought from ${VENDOR}`);
  });

  it("a lookup failure refuses the scan with AI_REDACTION_UNAVAILABLE and calls no provider", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    dbRows.fail = true;
    await expect(scanAndClassifyTransactions(COMPANY)).rejects.toMatchObject({
      code: "AI_REDACTION_UNAVAILABLE",
      status: 503,
    });
    expect(provider.create).not.toHaveBeenCalled();
    expect(dbRows.queueInserts).toHaveLength(0);
  });

  it("flag off: the prompt is unchanged and no name lookup runs", async () => {
    vi.stubEnv("AI_REDACT_PII", "false");
    provider.create.mockImplementation(async (p: any) => glAnswer(p));
    await scanAndClassifyTransactions(COMPANY);
    const sent = JSON.stringify(provider.create.mock.calls[0][0].messages);
    expect(sent).toContain(VENDOR);
    expect(sent).toContain(CUSTOMER);
    expect(sent).not.toContain("[NAME_");
    expect(dbRows.lookups).toHaveLength(0);
  });
});

describe("T-418 receipt autopilot classifier", () => {
  const classify = () =>
    classifyOcrReceipt(
      COMPANY,
      {
        merchant: VENDOR,
        amount: 100,
        lineItems: [{ description: `Pens for ${CUSTOMER}` }] as any,
      },
      { config: { accuracyThreshold: 0.8, mode: "openai_only" }, accounts: [] }
    );

  it("masks names going out and restores them in the reason", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    __setOpenAIForTests({ chat: { completions: { create: provider.create } } } as any);
    provider.create.mockImplementation(async (p: any) => receiptAnswer(p));
    const res = await classify();
    const sent = JSON.stringify(provider.create.mock.calls[0][0].messages);
    expect(sent).not.toContain(VENDOR);
    expect(sent).not.toContain(CUSTOMER);
    expect(sent).toContain("[NAME_");
    expect(res.reason).toBe(`Stationery from ${VENDOR}`);
  });

  it("a lookup failure sends nothing to the provider", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    dbRows.fail = true;
    __setOpenAIForTests({ chat: { completions: { create: provider.create } } } as any);
    const res = await classify();
    expect(provider.create).not.toHaveBeenCalled();
    // The classifier degrades to its fixed "Other" answer; the real names are never sent.
    expect(res.category).toBe("Other");
  });

  it("T-434 looks the names up once per company across receipts, not once per receipt", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    __setOpenAIForTests({ chat: { completions: { create: provider.create } } } as any);
    provider.create.mockImplementation(async (p: any) => receiptAnswer(p));
    await classify();
    const afterFirst = dbRows.lookups.length;
    expect(afterFirst).toBeGreaterThan(0);
    await classify();
    await classify();
    expect(dbRows.lookups).toHaveLength(afterFirst);
    // A different company is a separate cache entry.
    await classifyOcrReceipt(
      "33333333-3333-4333-8333-333333333333",
      { merchant: VENDOR, amount: 1, lineItems: [] as any },
      { config: { accuracyThreshold: 0.8, mode: "openai_only" }, accounts: [] }
    );
    expect(dbRows.lookups).toHaveLength(afterFirst * 2);
  });

  it("T-434 name cache drops expired entries and is capped (oldest evicted)", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    __setOpenAIForTests({ chat: { completions: { create: provider.create } } } as any);
    provider.create.mockImplementation(async (p: any) => receiptAnswer(p));
    const now = vi.spyOn(Date, "now");
    const base = 1_800_000_000_000;
    now.mockReturnValue(base);
    await classify();
    const lookupsAfterFirst = dbRows.lookups.length;
    expect(__redactNameCacheSizeForTests()).toBe(1);
    // Past the TTL the entry is replaced by a fresh lookup, not served stale.
    now.mockReturnValue(base + 61_000);
    await classify();
    expect(dbRows.lookups.length).toBe(lookupsAfterFirst * 2);
    expect(__redactNameCacheSizeForTests()).toBe(1);
    // 600 distinct companies never hold more than 500 entries.
    for (let i = 0; i < 600; i++) {
      await classifyOcrReceipt(
        `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        { merchant: VENDOR, amount: 1, lineItems: [] as any },
        { config: { accuracyThreshold: 0.8, mode: "openai_only" }, accounts: [] }
      );
    }
    expect(__redactNameCacheSizeForTests()).toBe(500);
    now.mockRestore();
  });

  it("T-434 a failed lookup is not cached: the next receipt retries", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    __setOpenAIForTests({ chat: { completions: { create: provider.create } } } as any);
    provider.create.mockImplementation(async (p: any) => receiptAnswer(p));
    dbRows.fail = true;
    await classify();
    expect(provider.create).not.toHaveBeenCalled();
    dbRows.fail = false;
    await classify();
    expect(provider.create).toHaveBeenCalledTimes(1);
  });

  it("T-434 the warn log carries the refusal reason and never the merchant", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    dbRows.fail = true;
    __setOpenAIForTests({ chat: { completions: { create: provider.create } } } as any);
    await classify();
    const logged = JSON.stringify(warns.calls);
    expect(logged).toContain("OpenAI-only classification failed");
    expect(logged).toMatch(/redaction/i); // the AiRedactionUnavailableError message
    expect(logged).not.toContain(VENDOR);
  });

  it("flag off: the prompt is unchanged", async () => {
    vi.stubEnv("AI_REDACT_PII", "false");
    __setOpenAIForTests({ chat: { completions: { create: provider.create } } } as any);
    provider.create.mockImplementation(async (p: any) => receiptAnswer(p));
    await classify();
    const sent = JSON.stringify(provider.create.mock.calls[0][0].messages);
    expect(sent).toContain(VENDOR);
    expect(sent).not.toContain("[NAME_");
    expect(dbRows.lookups).toHaveLength(0);
  });
});

describe("T-434 redact-names fails closed without a company", () => {
  it("refuses a null company id instead of returning an empty (unmasked) list", async () => {
    await expect(loadCompanyRedactNames(null)).rejects.toThrow(/company id/i);
    expect(dbRows.lookups).toHaveLength(0);
  });

  it("a null company id sends nothing to the provider through the metered client", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    const ai = createMeteredOpenAI({ chat: { completions: { create: provider.create } } } as any, {
      companyId: null,
      task: "nl",
      resolveRedactNames: loadCompanyRedactNames,
    });
    await expect(
      ai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: `Pay ${VENDOR}` }],
      })
    ).rejects.toMatchObject({ code: "COMPANY_REQUIRED", statusCode: 400 });
    expect(provider.create).not.toHaveBeenCalled();
  });
});

describe("T-418 receipt text extraction", () => {
  function anthropic() {
    const create = vi.fn(async (params: any) => {
      const who = firstName(JSON.stringify(params.messages));
      return {
        content: [
          {
            type: "tool_use",
            name: "extract",
            input: {
              merchant: who,
              subtotal: 100,
              vatAmount: 5,
              total: 105,
              currency: "AED",
              lineItems: [],
            },
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      };
    });
    return { create, client: { messages: { create } } as any };
  }
  const run = (client: any, env: Record<string, string>) =>
    extractReceipt({
      clients: { anthropic: client, openai: null },
      input: {
        kind: "text",
        text: `Tax invoice\n${VENDOR}\nBill to ${CUSTOMER}\nTotal 105.00 AED`,
      },
      ctx: { companyId: COMPANY, task: "ocr", resolveRedactNames: loadCompanyRedactNames },
      env,
    });

  it("masks names going out and restores them in the extracted data", async () => {
    const { create, client } = anthropic();
    const out = await run(client, { AI_REDACT_PII: "true" });
    const sent = JSON.stringify(create.mock.calls[0][0].messages);
    expect(sent).not.toContain(VENDOR);
    expect(sent).not.toContain(CUSTOMER);
    expect(sent).toContain("[NAME_");
    expect(out.data.merchant).toBe(VENDOR);
  });

  it("a lookup failure throws AI_REDACTION_UNAVAILABLE and calls no provider", async () => {
    dbRows.fail = true;
    const { create, client } = anthropic();
    await expect(run(client, { AI_REDACT_PII: "true" })).rejects.toMatchObject({
      code: "AI_REDACTION_UNAVAILABLE",
      status: 503,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("flag off: the prompt is unchanged and no name lookup runs", async () => {
    const { create, client } = anthropic();
    await run(client, { AI_REDACT_PII: "false" });
    const sent = JSON.stringify(create.mock.calls[0][0].messages);
    expect(sent).toContain(VENDOR);
    expect(sent).toContain(CUSTOMER);
    expect(dbRows.lookups).toHaveLength(0);
  });
});
