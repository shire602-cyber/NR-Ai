// T-245: /api/ask with no companyId must still be capped (per user), a named company the user
// cannot reach is a 404 before any metering, and a single-membership user is metered on it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1", email: "u@example.com", isAdmin: false, userType: "customer" };
    next();
  },
  requireCustomer: (_req: any, _res: any, next: any) => next(),
  requireCompanyAccess: () => (_req: any, _res: any, next: any) => next(),
}));

// getEnv() caches the parsed environment, so the user caps are overridden here per test.
const envOverride = vi.hoisted(() => ({}) as Record<string, number>);
vi.mock("../../server/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/env")>();
  return { ...actual, getEnv: () => ({ ...actual.getEnv(), ...envOverride }) };
});

const storage = vi.hoisted(() => ({
  hasCompanyAccess: vi.fn(
    async (_u: string, c: string) => c === "11111111-1111-4111-8111-111111111111"
  ),
  getCompaniesByUserId: vi.fn(async (_u: string) => [] as Array<{ id: string }>),
  getCompany: vi.fn(async () => ({ id: "x", name: "Acme" })),
  createAiConversation: vi.fn(async (c: any) => ({ id: "conv-1", ...c })),
  getAiConversationsByCompanyId: vi.fn(async () => []),
}));
vi.mock("../../server/storage", () => ({ storage }));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));

import { registerAIRoutes } from "../../server/routes/ai.routes";
import {
  clearPromptCache,
  setUsageStore,
  type UsageEvent,
  type UsageStore,
} from "../../server/services/ai/usage-meter";

function mockClient() {
  const create = vi.fn(async (_params: any) => ({
    choices: [{ message: { content: "Hello." } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }));
  return { create, client: { chat: { completions: { create } } } as any };
}

function meter(
  userTokens: number,
  companyLimits: Array<{
    monthlyTokenCap: number | null;
    monthlyCostCapUsd: number | null;
  } | null> = []
) {
  const events: UsageEvent[] = [];
  const companyReads: string[] = [];
  const userReads: string[] = [];
  const store: UsageStore = {
    insert: async (e) => {
      events.push(e);
    },
    monthToDate: async (companyId) => {
      companyReads.push(companyId);
      return { tokens: 0, costUsd: 0 };
    },
    monthToDateForUser: async (userId) => {
      userReads.push(userId);
      return { tokens: userTokens, costUsd: 0 };
    },
    listCompanyLimitsForUser: async () => companyLimits,
    getLimits: async () => ({ monthlyTokenCap: 1000, monthlyCostCapUsd: null }),
  };
  setUsageStore(store);
  return { events, companyReads, userReads };
}

async function ask(client: any, body: unknown) {
  const app = express();
  app.use(express.json());
  registerAIRoutes(app, { openaiClient: client });
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeEach(() => {
  clearPromptCache();
  storage.getCompaniesByUserId.mockResolvedValue([]);
});
afterEach(() => setUsageStore(null));

describe("T-245 /api/ask metering without a company", () => {
  it("returns 429 AI_QUOTA_EXCEEDED when the user's month total is over the cap", async () => {
    const m = meter(6_000_000);
    const { client, create } = mockClient();
    const res = await ask(client, { message: "hi" });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("AI_QUOTA_EXCEEDED");
    expect(m.userReads).toEqual(["user-1"]);
    expect(create).not.toHaveBeenCalled();
  });

  it("returns 200 under the cap and records the event with the user id and no company", async () => {
    const m = meter(10);
    const { client, create } = mockClient();
    const res = await ask(client, { message: "hi" });
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalled();
    expect(m.events).toHaveLength(1);
    expect(m.events[0]).toMatchObject({ userId: "user-1", companyId: null });
  });

  it("meters a single-membership user against their company", async () => {
    storage.getCompaniesByUserId.mockResolvedValue([{ id: COMPANY }]);
    const m = meter(5000);
    const { client } = mockClient();
    const res = await ask(client, { message: "hi" });
    expect(res.status).toBe(200);
    expect(m.companyReads).toEqual([COMPANY]);
    expect(m.userReads).toEqual([]);
    expect(m.events[0]).toMatchObject({ userId: "user-1", companyId: COMPANY });
  });

  it("answers 404 for another tenant's companyId and touches none of its usage", async () => {
    const m = meter(0);
    const { client, create } = mockClient();
    const res = await ask(client, { companyId: OTHER, message: "hi" });
    expect(res.status).toBe(404);
    expect(m.companyReads).toEqual([]);
    expect(m.userReads).toEqual([]);
    expect(m.events).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("T-253 dedicated per-user cap for company-less AI use", () => {
  afterEach(() => {
    for (const k of Object.keys(envOverride)) delete envOverride[k];
  });

  it("(a) uses the user env cap by default, not the larger company default", async () => {
    const { client } = mockClient();
    meter(400_000);
    expect((await ask(client, { message: "hi" })).status).toBe(200);
    meter(600_000);
    const res = await ask(client, { message: "hi" });
    expect(res.status).toBe(429);
    expect(res.body.usage).toMatchObject({ tokenCap: 500_000, costCapUsd: 10 });
  });

  it("(b) a company with a smaller row cap lowers the user bucket", async () => {
    const { client } = mockClient();
    meter(2_000, [{ monthlyTokenCap: 1_000, monthlyCostCapUsd: null }, null]);
    const res = await ask(client, { message: "hi" });
    expect(res.status).toBe(429);
    expect(res.body.usage).toMatchObject({ tokenCap: 1_000 });
  });

  it("(c) a company-less request over the user cap gets 429 AI_QUOTA_EXCEEDED", async () => {
    envOverride.AI_USER_MONTHLY_TOKEN_CAP = 100;
    const { client, create } = mockClient();
    meter(150);
    const res = await ask(client, { message: "hi" });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("AI_QUOTA_EXCEEDED");
    expect(create).not.toHaveBeenCalled();
  });

  it("is unlimited only when the user env pair is 0 and every company is unlimited", async () => {
    envOverride.AI_USER_MONTHLY_TOKEN_CAP = 0;
    envOverride.AI_USER_MONTHLY_COST_CAP_USD = 0;
    const { client } = mockClient();
    meter(9_000_000, [{ monthlyTokenCap: 0, monthlyCostCapUsd: 0 }]);
    expect((await ask(client, { message: "hi" })).status).toBe(200);
    meter(9_000_000, [{ monthlyTokenCap: 1_000, monthlyCostCapUsd: null }]);
    expect((await ask(client, { message: "hi" })).status).toBe(429);
  });
});
