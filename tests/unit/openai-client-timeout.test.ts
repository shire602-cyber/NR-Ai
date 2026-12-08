/**
 * T-205: OpenAI text clients carry a timeout and a retry cap, and a stalled provider degrades
 * to the existing no-AI behaviour instead of blocking the request or the company scan.
 */
import { describe, expect, it, vi } from "vitest";
import OpenAI from "openai";

const queries = vi.hoisted(() => ({ inserts: [] as any[][], txns: [] as any[] }));
const stub = vi.hoisted(() => ({ calls: 0 }));

vi.mock("../../server/config/env", () => ({
  getEnv: () => ({ OPENAI_API_KEY: "sk-test", AI_REQUEST_TIMEOUT_MS: undefined }),
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/db", () => {
  const query = vi.fn(async (sql: string, params: any[]) => {
    if (/FROM bank_transactions/.test(sql)) return { rows: queries.txns };
    if (/INSERT INTO ai_gl_queue/.test(sql)) queries.inserts.push(params);
    if (/FROM companies/.test(sql)) return { rows: [{ locale: "en" }] };
    return { rows: [] };
  });
  // insertQueueRowOnce takes a dedicated client: BEGIN, advisory lock, recheck (no row yet),
  // insert, COMMIT. The client forwards the insert to the recorded pool.query above.
  const connect = vi.fn(async () => ({
    query: vi.fn(async (sql: string, params: any[] = []) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) return { rows: [], rowCount: 0 };
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [], rowCount: 1 };
      if (/SELECT 1 FROM ai_gl_queue/.test(sql)) return { rows: [], rowCount: 0 };
      return query(sql, params);
    }),
    release: vi.fn(),
  }));
  return { pool: { query, connect } };
});
// Hanging provider: every call ends in the SDK's timeout error (what a stalled socket becomes).
vi.mock("../../server/services/ai/openai-client", async () => {
  const actual = await vi.importActual<typeof import("../../server/services/ai/openai-client")>(
    "../../server/services/ai/openai-client"
  );
  return {
    ...actual,
    createOpenAI: () => ({
      chat: {
        completions: {
          create: async () => {
            stub.calls++;
            throw new OpenAI.APIConnectionTimeoutError();
          },
        },
      },
    }),
  };
});
vi.mock("../../server/services/ai/usage-meter", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/usage-meter");
  return { ...actual, createMeteredOpenAI: (client: unknown) => client };
});

import { createOpenAI as realFactory } from "../../server/services/ai/openai-client";
import { classifyReceipt } from "../../server/services/receipt-classifier.service";
import { scanAndClassifyTransactions } from "../../server/services/autonomous-gl.service";

const emptyModel = { rules: [], trainingExamples: [] } as any;

describe("T-205 OpenAI client factory", () => {
  it("sets a bounded timeout and at most one retry", async () => {
    const actual = await vi.importActual<typeof import("../../server/services/ai/openai-client")>(
      "../../server/services/ai/openai-client"
    );
    const client = actual.createOpenAI("sk-test");
    expect(client.timeout).toBeLessThanOrEqual(60_000);
    expect(client.timeout).toBe(30_000);
    expect(client.maxRetries).toBeLessThanOrEqual(1);
    expect(typeof realFactory).toBe("function");
  });
});

describe("T-205 stalled provider degrades", () => {
  it("classifyReceipt falls back instead of throwing (hybrid and openai_only)", async () => {
    const openai = (await import("../../server/services/ai/openai-client")).createOpenAI("k");
    for (const mode of ["hybrid", "openai_only"] as const) {
      const result = await classifyReceipt({
        merchant: "Unknown Vendor LLC",
        amount: 100,
        lineItems: [],
        model: emptyModel,
        options: { threshold: 0.8, mode },
        openai,
      } as any);
      expect(result.category).toBe("Other");
      expect(result.confidence).toBeLessThan(0.5);
    }
  });

  it("the scan skips a timed-out item and continues with the next transaction", async () => {
    queries.inserts.length = 0;
    stub.calls = 0;
    queries.txns = [
      { id: "t1", description: "Alpha", amount: 10, transaction_date: "2026-01-01" },
      { id: "t2", description: "Beta", amount: 20, transaction_date: "2026-01-02" },
    ];
    const res = await scanAndClassifyTransactions("co-1");
    expect(res.scanned).toBe(2);
    expect(stub.calls).toBe(2);
    expect(queries.inserts.map((p) => p[1])).toEqual(["t1", "t2"]);
    expect(queries.inserts.every((p) => p[5] === 0)).toBe(true);
  });
});
