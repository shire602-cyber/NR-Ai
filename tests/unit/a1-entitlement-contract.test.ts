/**
 * A1: one entitlement and price contract. Five packages (Free, Starter, Professional, Enterprise,
 * Practice) read from shared/plans.ts by every surface: the compare API, the marketing plan list
 * (homepage, pricing page, comparison), the signed-in plan list, the Stripe price map and the
 * sign-up links. No surface owns a figure of its own.
 */
import { describe, expect, it } from "vitest";
import {
  ALL_PLAN_DEFINITIONS,
  BILLING_CYCLES,
  FREE_INVOICES_PER_MONTH,
  PAID_PLAN_IDS,
  PLAN_IDS,
  PLAN_MONTHLY_PRICES,
  PLAN_YEARLY_PRICES,
  packagePrice,
  planFeatures,
  planPrice,
  publicPlanCatalog,
  resolveEntitlement,
  type BillingCycle,
} from "../../shared/plans";
import { chosenPlanBody, parseSignupPlanFromPath } from "../../shared/validators/plans";
import {
  COMPARE_GROUPS,
  PAID_PLANS,
  PLANS,
  displayPrice,
  planPrice as marketingPlanPrice,
} from "../../client/src/components/marketing/plans";
import { readSignupPlan, signupPlanUrl } from "../../client/src/components/auth/signup-plan";

const MONTHLY = { free: 0, starter: 49, professional: 129, enterprise: 299, practice: null };
const YEARLY = { free: 0, starter: 468, professional: 1188, enterprise: 2988, practice: null };

describe("A1 the five packages and their prices", () => {
  it("lists Free, Starter, Professional, Enterprise, Practice in that order", () => {
    expect([...PLAN_IDS]).toEqual(["free", "starter", "professional", "enterprise", "practice"]);
    expect(ALL_PLAN_DEFINITIONS.map((p) => p.id)).toEqual([...PLAN_IDS]);
    expect([...PAID_PLAN_IDS]).toEqual(["starter", "professional", "enterprise"]);
  });

  it("matches the owner's figures for every tier and cycle (annual is an explicit total)", () => {
    expect(PLAN_MONTHLY_PRICES).toEqual({ starter: 49, professional: 129, enterprise: 299 });
    expect(PLAN_YEARLY_PRICES).toEqual({ starter: 468, professional: 1188, enterprise: 2988 });
    for (const id of PLAN_IDS) {
      expect(packagePrice(id, "monthly")).toBe(MONTHLY[id]);
      expect(packagePrice(id, "yearly")).toBe(YEARLY[id]);
    }
  });

  it("Practice has no published price anywhere: it is a quote", () => {
    const practice = ALL_PLAN_DEFINITIONS.find((p) => p.id === "practice")!;
    expect(practice.quote).toBe(true);
    expect(practice.monthlyPrice).toBeNull();
    expect(practice.yearlyPrice).toBeNull();
    const api = publicPlanCatalog().plans.find((p) => p.id === "practice")!;
    expect(api.pricing).toBeNull();
    expect(api.checkout).toBe(false);
  });

  it("the compare API, the marketing plan list and the sign-up list agree for every tier and cycle", () => {
    const api = publicPlanCatalog();
    expect(api.plans.map((p) => p.id)).toEqual([...PLAN_IDS]);
    expect(api.freeInvoicesPerMonth).toBe(20);
    for (const plan of PLANS) {
      const row = api.plans.find((p) => p.id === plan.id)!;
      for (const cycle of BILLING_CYCLES) {
        const fromApi = row.pricing === null ? null : row.pricing[cycle];
        expect(displayPrice(plan, cycle), `${plan.id} ${cycle}`).toBe(fromApi);
        expect(fromApi).toBe(plan.id === "practice" ? null : packagePrice(plan.id, cycle));
      }
    }
    for (const plan of PAID_PLANS) {
      for (const cycle of BILLING_CYCLES as readonly BillingCycle[]) {
        expect(marketingPlanPrice(plan, cycle)).toBe(planPrice(plan.id, cycle));
      }
    }
  });

  it("only the three paid plans can be bought online or chosen at sign-up", () => {
    expect(PAID_PLANS.map((p) => p.id)).toEqual([...PAID_PLAN_IDS]);
    for (const id of ["free", "practice", "gold", "none"]) {
      expect(chosenPlanBody.safeParse({ planId: id, billingCycle: "monthly" }).success).toBe(false);
    }
  });
});

describe("A1 e-invoicing is in all five packages, with the Free allowance", () => {
  it("every package exposes e-invoicing and bookkeeping", () => {
    for (const id of PLAN_IDS) {
      const f = planFeatures(id);
      expect(f.einvoicing, id).toBe(true);
      expect(f.bookkeeping, id).toBe(true);
    }
  });

  it("the comparison has no row where e-invoicing differs by plan", () => {
    const gated = COMPARE_GROUPS.flatMap((g) => g.rows).filter((r) => r.gate === "einvoicing");
    for (const row of gated) expect(Object.values(row.cells).every((c) => c === true)).toBe(true);
  });

  it("Free caps invoices at 20 a month and cannot use paid-only modules", () => {
    const free = ALL_PLAN_DEFINITIONS.find((p) => p.id === "free")!;
    expect(FREE_INVOICES_PER_MONTH).toBe(20);
    expect(free.limits.maxInvoicesPerMonth).toBe(20);
    expect(planFeatures("free").payroll).toBe(false);
    expect(planFeatures("free").apiAccess).toBe(false);
  });
});

describe("A1 what a company is entitled to comes only from its stored plan", () => {
  const longAgo = "2020-01-01T00:00:00Z";
  it("a company past its trial with no paid plan is on Free (not locked)", () => {
    const e = resolveEntitlement({ planId: "free", status: "active", trialStartedAt: longAgo });
    expect(e.state).toBe("free");
    expect(e.planId).toBe("free");
    expect(e.limits.maxInvoicesPerMonth).toBe(20);
    expect(e.features.einvoicing).toBe(true);
  });

  it("a cancelled or unpaid paid plan falls to Free", () => {
    const e = resolveEntitlement({
      planId: "starter",
      status: "canceled",
      trialStartedAt: longAgo,
    });
    expect(e.state).toBe("free");
  });

  it("Practice is entitled only when an NR admin stored it, and carries no more than Enterprise", () => {
    const p = resolveEntitlement({ planId: "practice", status: "active" });
    const e = resolveEntitlement({ planId: "enterprise", status: "active" });
    expect(p.state).toBe("active");
    expect(p.features).toEqual(e.features);
    expect(p.limits).toEqual(e.limits);
  });

  it("a chosen plan never raises the entitlement (the resolver does not read it)", () => {
    const e = resolveEntitlement({
      planId: "free",
      status: "active",
      trialStartedAt: longAgo,
      ...({ chosenPlanId: "enterprise" } as object),
    });
    expect(e.planId).toBe("free");
  });
});

describe("A1 pricing links and query parameters cannot expand access", () => {
  it("the sign-up reader ignores free, practice and unknown plans (default applies, nothing granted)", () => {
    for (const plan of ["practice", "free", "none", "enterprise%27%20OR%201=1", "admin"]) {
      const s = readSignupPlan(`?plan=${plan}&cycle=yearly`);
      expect(s.explicit, plan).toBe(false);
      expect(s.planId).toBe("professional");
    }
    expect(readSignupPlan("?plan=starter&cycle=yearly")).toMatchObject({
      planId: "starter",
      cycle: "yearly",
      explicit: true,
    });
    expect(signupPlanUrl("starter", "yearly")).toBe("/register?plan=starter&cycle=yearly");
  });

  it("the post-OAuth path reader returns no choice for practice, free or repeated parameters", () => {
    expect(parseSignupPlanFromPath("/dashboard?signup_plan=practice")).toBeNull();
    expect(parseSignupPlanFromPath("/dashboard?signup_plan=free")).toBeNull();
    expect(
      parseSignupPlanFromPath("/dashboard?signup_plan=starter&signup_plan=enterprise")
    ).toBeNull();
    expect(
      parseSignupPlanFromPath("/dashboard?signup_plan=starter&signup_cycle=yearly&role=owner")
    ).toMatchObject({ planId: "starter", billingCycle: "yearly" });
  });
});
