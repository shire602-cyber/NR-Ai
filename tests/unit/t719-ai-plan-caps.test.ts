/**
 * T-719: AI caps per plan. Credits 50/300/500/1500 (trial 100, E-invoicing and no plan 0 =
 * refused), a plan-aware monthly cost cap (row > plan > env > built-in default), firm staff bound by
 * the company cap, and the owner notice at 80% and 100% once per month.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// getEnv() caches the parsed environment, so the cost cap is overridden here per test.
const envOverride = vi.hoisted(() => ({}) as Record<string, number>);
vi.mock("../../server/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/env")>();
  return { ...actual, getEnv: () => ({ ...actual.getEnv(), ...envOverride }) };
});

const notifyMock = vi.hoisted(() => vi.fn(async (_input: unknown) => []));
vi.mock("../../server/services/notification-engine.service", () => ({ notify: notifyMock }));
const ownerMock = vi.hoisted(() => vi.fn(async (_companyId: string) => "owner-1" as string | null));
vi.mock("../../server/storage", () => ({ storage: { resolveCompanyActorUserId: ownerMock } }));

import {
  AiQuotaExceededError,
  assertAiQuota,
  resolveLimits,
  setUsageStore,
  type PlanAiAllowance,
  type UsageLimits,
  type UsageStore,
} from "../../server/services/ai/usage-meter";
import {
  allowanceEventKey,
  allowanceThreshold,
  notifyAiAllowance,
} from "../../server/services/ai/allowance-notice";
import { AI_CAP_DEFAULTS } from "../../server/config/env";
import {
  AI_ALLOWANCE,
  EINVOICE_LIMITS,
  MANAGED_PLAN_ID,
  NO_PLAN_LIMITS,
  PLAN_DEFINITIONS,
  PRACTICE_LIMITS,
  TRIAL_LIMITS,
  UNLIMITED,
  packageLimits,
  publicPlanCatalog,
} from "../../shared/plans";

const COMPANY = "11111111-1111-4111-8111-111111111111";

function store(opts: {
  costUsd?: number;
  row?: UsageLimits | null;
  plan?: PlanAiAllowance | null | "throw";
}): UsageStore {
  return {
    insert: async () => {},
    monthToDate: async () => ({ tokens: 0, costUsd: opts.costUsd ?? 0 }),
    getLimits: async () => opts.row ?? null,
    getPlanAllowance: async () => {
      if (opts.plan === "throw") throw new Error("plan unreadable");
      return opts.plan ?? null;
    },
  };
}

beforeEach(() => notifyMock.mockClear());
afterEach(() => {
  setUsageStore(null);
  for (const k of Object.keys(envOverride)) delete envOverride[k];
});

describe("T-719 plan constants", () => {
  it("credits are 50/300/500 and Managed/Practice 1500; trial 100; E-invoicing and no plan 0", () => {
    const by = Object.fromEntries(PLAN_DEFINITIONS.map((p) => [p.id, p.limits]));
    expect(by.starter.aiCreditsPerMonth).toBe(50);
    expect(by.professional.aiCreditsPerMonth).toBe(300);
    expect(by.enterprise.aiCreditsPerMonth).toBe(500);
    expect(PRACTICE_LIMITS.aiCreditsPerMonth).toBe(1500);
    expect(packageLimits(MANAGED_PLAN_ID).aiCreditsPerMonth).toBe(1500);
    expect(TRIAL_LIMITS.aiCreditsPerMonth).toBe(100);
    expect(EINVOICE_LIMITS.aiCreditsPerMonth).toBe(0);
    expect(NO_PLAN_LIMITS.aiCreditsPerMonth).toBe(0);
  });

  it("cost caps are 2/6/10 and 30 for Managed/Practice; the trial uses the Starter cap", () => {
    const by = Object.fromEntries(PLAN_DEFINITIONS.map((p) => [p.id, p.limits]));
    expect(by.starter.aiCostCapUsdPerMonth).toBe(2);
    expect(by.professional.aiCostCapUsdPerMonth).toBe(6);
    expect(by.enterprise.aiCostCapUsdPerMonth).toBe(10);
    expect(PRACTICE_LIMITS.aiCostCapUsdPerMonth).toBe(30);
    expect(packageLimits(MANAGED_PLAN_ID).aiCostCapUsdPerMonth).toBe(30);
    expect(TRIAL_LIMITS.aiCostCapUsdPerMonth).toBe(AI_ALLOWANCE.starter.costCapUsd);
  });

  it("no plan has unlimited AI credits or an unlimited cost cap", () => {
    for (const l of [
      ...PLAN_DEFINITIONS.map((p) => p.limits),
      PRACTICE_LIMITS,
      TRIAL_LIMITS,
      EINVOICE_LIMITS,
      NO_PLAN_LIMITS,
    ]) {
      expect(l.aiCreditsPerMonth).not.toBe(UNLIMITED);
      expect(l.aiCostCapUsdPerMonth).toBeGreaterThanOrEqual(0);
    }
  });

  it("the public plan catalog never shows the internal AI cost cap", () => {
    const text = JSON.stringify(publicPlanCatalog());
    expect(text).not.toContain("aiCostCapUsdPerMonth");
    expect(text).toContain('"aiCreditsPerMonth":300');
  });
});

describe("T-719 cost cap precedence: row > plan > env > default", () => {
  const plan: PlanAiAllowance = { aiCredits: 300, costCapUsd: 6 };

  it("the ai_usage_limits row wins over the plan", async () => {
    setUsageStore(store({ row: { monthlyTokenCap: null, monthlyCostCapUsd: 3 }, plan }));
    expect((await resolveLimits(COMPANY)).monthlyCostCapUsd).toBe(3);
  });

  it("the plan wins over the env value", async () => {
    envOverride.AI_MONTHLY_COST_CAP_USD = 10;
    setUsageStore(store({ plan }));
    expect((await resolveLimits(COMPANY)).monthlyCostCapUsd).toBe(6);
  });

  it("without a plan figure the env value applies, then the built-in default", async () => {
    envOverride.AI_MONTHLY_COST_CAP_USD = 10;
    setUsageStore(store({ plan: null }));
    expect((await resolveLimits(COMPANY)).monthlyCostCapUsd).toBe(10);
    delete envOverride.AI_MONTHLY_COST_CAP_USD;
    expect((await resolveLimits(COMPANY)).monthlyCostCapUsd).toBe(AI_CAP_DEFAULTS.companyCostUsd);
  });

  it("an unreadable plan falls back to the env value, never to unlimited", async () => {
    envOverride.AI_MONTHLY_COST_CAP_USD = 10;
    setUsageStore(store({ plan: "throw" }));
    expect((await resolveLimits(COMPANY)).monthlyCostCapUsd).toBe(10);
  });

  it("a plan cost cap of 0 is not read as unlimited", async () => {
    envOverride.AI_MONTHLY_COST_CAP_USD = 10;
    setUsageStore(store({ plan: { aiCredits: 50, costCapUsd: 0 } }));
    expect((await resolveLimits(COMPANY)).monthlyCostCapUsd).toBe(10);
  });

  it("the plan cap blocks at its figure: Professional at USD 6 is refused, USD 5.99 is not", async () => {
    envOverride.AI_MONTHLY_COST_CAP_USD = 100;
    setUsageStore(store({ plan, costUsd: 5.99 }));
    await expect(assertAiQuota(COMPANY, "u1")).resolves.toBeUndefined();
    setUsageStore(store({ plan, costUsd: 6 }));
    await expect(assertAiQuota(COMPANY, "u1")).rejects.toBeInstanceOf(AiQuotaExceededError);
  });
});

describe("T-719 zero credits are refused, never unlimited", () => {
  it("a plan with 0 AI credits refuses the call even when the env cap is 0 (unlimited)", async () => {
    envOverride.AI_MONTHLY_COST_CAP_USD = 0;
    envOverride.AI_MONTHLY_TOKEN_CAP = 0;
    setUsageStore(store({ plan: { aiCredits: 0, costCapUsd: 0 } }));
    await expect(assertAiQuota(COMPANY, "u1")).rejects.toMatchObject({
      code: "AI_QUOTA_EXCEEDED",
      status: 429,
    });
  });

  it("E-invoicing and no-plan limits feed a refusal", async () => {
    for (const l of [EINVOICE_LIMITS, NO_PLAN_LIMITS]) {
      setUsageStore(
        store({ plan: { aiCredits: l.aiCreditsPerMonth, costCapUsd: l.aiCostCapUsdPerMonth } })
      );
      await expect(assertAiQuota(COMPANY, "u1")).rejects.toBeInstanceOf(AiQuotaExceededError);
    }
  });

  it("a plan with credits does not refuse on credits alone", async () => {
    setUsageStore(store({ plan: { aiCredits: 50, costCapUsd: 2 } }));
    await expect(assertAiQuota(COMPANY, "u1")).resolves.toBeUndefined();
  });
});

describe("T-719 firm staff stay bound by the company cost cap", () => {
  it("any caller acting on a company (NR firm staff, admin) is refused once the company is over its cap", async () => {
    setUsageStore(store({ plan: { aiCredits: 50, costCapUsd: 2 }, costUsd: 2.5 }));
    // The meter has no user bypass: the user id only attributes the event.
    for (const user of ["firm-owner-user", "platform-admin-user", "member-user", null]) {
      await expect(assertAiQuota(COMPANY, user)).rejects.toBeInstanceOf(AiQuotaExceededError);
    }
  });
});

describe("T-719 owner notice at 80% and 100%", () => {
  it("thresholds: below 80% none, 80% to under 100% is 80, the limit is 100", () => {
    expect(allowanceThreshold(239, 300)).toBeNull();
    expect(allowanceThreshold(240, 300)).toBe(80);
    expect(allowanceThreshold(299, 300)).toBe(80);
    expect(allowanceThreshold(300, 300)).toBe(100);
    expect(allowanceThreshold(40, 50)).toBe(80);
    expect(allowanceThreshold(1, 1)).toBe(100);
    expect(allowanceThreshold(5, 0)).toBeNull();
    expect(allowanceThreshold(5, UNLIMITED)).toBeNull();
  });

  it("sends the owner one notice per threshold with a month-scoped event key", async () => {
    await notifyAiAllowance({ companyId: COMPANY, used: 240, limit: 300, period: "2026-12" });
    await notifyAiAllowance({ companyId: COMPANY, used: 300, limit: 300, period: "2026-12" });
    expect(notifyMock).toHaveBeenCalledTimes(2);
    const [first, second] = notifyMock.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(first).toMatchObject({
      type: "ai.allowance",
      userIds: ["owner-1"],
      eventKey: allowanceEventKey(COMPANY, "2026-12", 80),
    });
    expect(second.eventKey).toBe(allowanceEventKey(COMPANY, "2026-12", 100));
    expect(first.eventKey).not.toBe(second.eventKey);
    // Next month the keys change, so the notices can fire again.
    expect(allowanceEventKey(COMPANY, "2027-01", 80)).not.toBe(first.eventKey);
    expect(String(first.message)).toContain("240");
    expect(String(second.title)).toMatch(/used up/);
  });

  it("sends nothing below 80%, with no owner, or when the engine throws", async () => {
    await notifyAiAllowance({ companyId: COMPANY, used: 10, limit: 300, period: "2026-12" });
    expect(notifyMock).not.toHaveBeenCalled();
    ownerMock.mockResolvedValueOnce(null);
    await notifyAiAllowance({ companyId: COMPANY, used: 300, limit: 300, period: "2026-12" });
    expect(notifyMock).not.toHaveBeenCalled();
    notifyMock.mockRejectedValueOnce(new Error("db down"));
    await expect(
      notifyAiAllowance({ companyId: COMPANY, used: 300, limit: 300, period: "2026-12" })
    ).resolves.toBeNull();
  });

  it("the ai.allowance notification type has preference labels in en and ar", async () => {
    const en = (await import("../../client/src/locales/en/portal.json")).default as Record<
      string,
      string
    >;
    const ar = (await import("../../client/src/locales/ar/portal.json")).default as Record<
      string,
      string
    >;
    expect(en["portal.eventType.ai.allowance"]).toBeTruthy();
    expect(ar["portal.eventType.ai.allowance"]).toBeTruthy();
  });
});

describe("T-719 copy shows the real AI figures and never 'unlimited' AI credits", () => {
  it("the pricing locales carry no unlimited AI-credit wording and name 500 for Enterprise", async () => {
    const files = ["marketing", "pages"] as const;
    for (const locale of ["en", "ar"] as const) {
      for (const f of files) {
        const mod = (await import(`../../client/src/locales/${locale}/${f}.json`))
          .default as Record<string, string>;
        for (const [k, v] of Object.entries(mod)) {
          // "unlimited storage" is allowed next to the credits; unlimited credits are not.
          const text = v.replace(/unlimited storage/gi, "").replace(/وتخزين بلا حد/g, "");
          expect(text, k).not.toMatch(/unlimited (AI|credits)/i);
          expect(text, k).not.toMatch(/AI credits[^.]{0,30}unlimited/i);
          expect(text, k).not.toMatch(/(أرصدة|رصيد)[^.؛]{0,40}(غير محدود|بلا حد)/);
          expect(text, k).not.toMatch(/(غير محدود|بلا حد)[^.؛]{0,40}(أرصدة|رصيد)/);
        }
      }
    }
    const marketing = (await import("../../client/src/locales/en/marketing.json"))
      .default as Record<string, string>;
    expect(marketing["marketing.prEntB4u"]).toContain(String(AI_ALLOWANCE.enterprise.credits));
    const pages = (await import("../../client/src/locales/en/pages.json")).default as Record<
      string,
      string
    >;
    expect(pages["pages.subscription300AiCreditsMonth"]).toContain(
      String(AI_ALLOWANCE.professional.credits)
    );
    expect(pages["pages.subscription500AiCreditsMonth"]).toContain(
      String(AI_ALLOWANCE.enterprise.credits)
    );
  });
});
