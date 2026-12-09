/**
 * A1: one entitlement and price contract. There is no Free plan. Starter, Professional and
 * Enterprise (monthly and yearly), Practice and Managed (assisted sales), and the annual
 * E-invoicing package, all read from shared/plans.ts by every surface: the compare API, the
 * marketing plan list (homepage, pricing page, comparison), the signed-in plan list, the Stripe
 * price map and the sign-up links. No surface owns a figure of its own.
 *
 * The owner's figures are written out ONCE here, on purpose, so an unapproved change to
 * shared/plans.ts fails; every other test reads the module.
 */
import { describe, expect, it } from "vitest";
import {
  AI_ALLOWANCE,
  BILLING_CYCLES,
  CHECKOUT_PLAN_IDS,
  EINVOICE_PLAN_ID,
  einvoiceYearlyPrice,
  managedFromMonthlyPrice,
  PAID_PLAN_IDS,
  PLAN_IDS,
  PLAN_MONTHLY_PRICES,
  PLAN_YEARLY_PRICES,
  planFeatures,
  planPrice,
  publicPlanCatalog,
  resolveEntitlement,
  type BillingCycle,
} from "../../shared/plans";
import { chosenPlanBody, parseSignupPlanFromPath } from "../../shared/validators/plans";
import {
  PAID_PLANS,
  PLANS,
  displayPrice,
  planPrice as marketingPlanPrice,
} from "../../client/src/components/marketing/plans";
import { readSignupPlan, signupPlanUrl } from "../../client/src/components/auth/signup-plan";
import { featureForRequest } from "../../server/middleware/featureGate";

describe("A1 the packages and their prices (owner decisions)", () => {
  it("has no Free plan anywhere in the plan module or the compare API", () => {
    expect([...PLAN_IDS]).toEqual([
      "starter",
      "professional",
      "enterprise",
      "practice",
      "managed",
      "einvoice",
    ]);
    expect(JSON.stringify(publicPlanCatalog())).not.toMatch(/"free"/i);
    expect(PLANS.map((p) => p.id)).toEqual([
      "starter",
      "professional",
      "enterprise",
      "practice",
      "managed",
    ]);
  });

  it("starts from the owner's default figures (tests/setup.ts primes the defaults): AED excluding VAT, annual an explicit total", () => {
    expect(PLAN_MONTHLY_PRICES).toEqual({ starter: 55, professional: 95, enterprise: 165 });
    expect(PLAN_YEARLY_PRICES).toEqual({ starter: 660, professional: 950, enterprise: 1950 });
    expect(einvoiceYearlyPrice()).toBe(990);
    expect(managedFromMonthlyPrice()).toBe(499);
    // Professional and Enterprise are cheaper yearly. Starter (660 a year since the owner decision of 2026-12-09, equal to
    // 12 x 55 = 660) is NOT cheaper: the card states the annual total and claims no saving. Flagged to the
    // owner in the audit doc; pinned here so a change is deliberate.
    for (const id of ["professional", "enterprise"] as const) {
      expect(PLAN_YEARLY_PRICES[id]).toBeLessThan(PLAN_MONTHLY_PRICES[id] * 12);
    }
    expect(PLAN_YEARLY_PRICES.starter - PLAN_MONTHLY_PRICES.starter * 12).toBe(0);
    expect(publicPlanCatalog().vatIncluded).toBe(false);
  });

  it("the compare API lists every package with its price, cycles and checkout flag", () => {
    const rows = Object.fromEntries(publicPlanCatalog().plans.map((p) => [p.id, p]));
    expect(Object.keys(rows)).toEqual([...PLAN_IDS]);
    for (const id of PAID_PLAN_IDS) {
      expect(rows[id].pricing).toEqual({
        monthly: planPrice(id, "monthly"),
        yearly: planPrice(id, "yearly"),
        currency: "AED",
      });
      expect(rows[id].checkout).toBe(true);
      expect(rows[id].cycles).toEqual([...BILLING_CYCLES]);
    }
    // Practice: a quote with no figure.
    expect(rows.practice.pricing).toBeNull();
    expect(rows.practice.quote).toBe(true);
    expect(rows.practice.checkout).toBe(false);
    // Managed: contact us, "from" a monthly figure, no checkout.
    expect(rows.managed.pricing).toEqual({ monthly: 499, yearly: null, currency: "AED" });
    expect(rows.managed.priceFrom).toBe(true);
    expect(rows.managed.checkout).toBe(false);
    // E-invoicing: yearly only, bought online.
    expect(rows.einvoice.pricing).toEqual({ monthly: null, yearly: 990, currency: "AED" });
    expect(rows.einvoice.cycles).toEqual(["yearly"]);
    expect(rows.einvoice.checkout).toBe(true);
  });

  it("the compare API, the marketing plan list and the sign-up list agree for every tier and cycle", () => {
    const api = publicPlanCatalog();
    for (const plan of PLANS) {
      const row = api.plans.find((p) => p.id === plan.id)!;
      for (const cycle of BILLING_CYCLES) {
        const fromApi = row.pricing === null ? null : row.pricing[cycle];
        if (plan.id === "managed") {
          // Managed always shows its monthly "from" figure.
          expect(displayPrice(plan, cycle)).toBe(row.pricing!.monthly);
        } else {
          expect(displayPrice(plan, cycle), `${plan.id} ${cycle}`).toBe(fromApi);
        }
      }
    }
    for (const plan of PAID_PLANS) {
      for (const cycle of BILLING_CYCLES as readonly BillingCycle[]) {
        expect(marketingPlanPrice(plan, cycle)).toBe(planPrice(plan.id, cycle));
      }
    }
  });

  it("the customer-facing catalog carries no document figure for the E-invoicing package", () => {
    const text = JSON.stringify(publicPlanCatalog());
    expect(text).not.toMatch(/2,?000/);
    expect(text).not.toMatch(/document/i);
  });

  it("only the three paid plans can be chosen at sign-up; checkout adds the E-invoicing package", () => {
    expect(PAID_PLANS.map((p) => p.id)).toEqual([...PAID_PLAN_IDS]);
    expect([...CHECKOUT_PLAN_IDS]).toEqual([...PAID_PLAN_IDS, EINVOICE_PLAN_ID]);
    for (const id of ["free", "practice", "managed", "einvoice", "gold", "none"]) {
      expect(chosenPlanBody.safeParse({ planId: id, billingCycle: "monthly" }).success).toBe(false);
    }
  });
});

describe("A1 e-invoicing is in every plan and in its own package", () => {
  it("every plan and the E-invoicing package expose e-invoicing", () => {
    for (const id of PLAN_IDS) {
      expect(planFeatures(id).einvoicing, id).toBe(true);
      expect(planFeatures(id).einvoiceCore, id).toBe(true);
    }
  });

  it("the E-invoicing package has none of the accounting modules", () => {
    const f = planFeatures(EINVOICE_PLAN_ID);
    // Foreign-currency e-invoices are in scope, so multiCurrency is part of the package.
    const allowed = new Set(["einvoicing", "einvoiceCore", "multiCurrency"]);
    for (const [feature, on] of Object.entries(f)) {
      expect(on, feature).toBe(allowed.has(feature));
    }
  });

  it("Managed and Practice carry everything Enterprise does", () => {
    for (const id of ["practice", "managed"] as const) {
      expect(planFeatures(id)).toEqual(planFeatures("enterprise"));
    }
  });

  it("server gates: the package keeps e-invoicing, customers, suppliers and items but not accounting", () => {
    const need = (m: string, p: string) => featureForRequest(m, p);
    expect(need("POST", "/api/invoices/abc/generate-einvoice")).toBe("einvoicing");
    expect(need("POST", "/api/invoices/abc/einvoice/submit")).toBe("einvoicing");
    expect(need("PUT", "/api/companies/c1/einvoicing/settings")).toBe("einvoicing");
    expect(need("POST", "/api/companies/c1/invoices")).toBe("einvoiceCore");
    expect(need("POST", "/api/companies/c1/customer-contacts")).toBe("einvoiceCore");
    expect(need("POST", "/api/companies/c1/vendors")).toBe("einvoiceCore");
    expect(need("POST", "/api/companies/c1/products")).toBe("einvoiceCore");
    expect(need("POST", "/api/companies/c1/credit-notes")).toBe("einvoiceCore");
    // Accounting modules need the accounting features, which the package lacks.
    expect(need("POST", "/api/companies/c1/bills")).toBe("bookkeeping");
    expect(need("POST", "/api/companies/c1/journal")).toBe("bookkeeping");
    expect(need("POST", "/api/companies/c1/bank-accounts")).toBe("bookkeeping");
    expect(need("POST", "/api/companies/c1/payroll/runs")).toBe("payroll");
    expect(need("POST", "/api/companies/c1/inventory")).toBe("bookkeeping");
    for (const feature of ["bookkeeping", "payroll"] as const) {
      expect(planFeatures(EINVOICE_PLAN_ID)[feature]).toBe(false);
    }
  });
});

describe("A1 what a company is entitled to comes only from its stored plan", () => {
  const longAgo = "2020-01-01T00:00:00Z";
  it("a company past its trial with no paid plan is read-only (expired), as decided 2026-11-18", () => {
    const e = resolveEntitlement({ planId: "free", status: "active", trialStartedAt: longAgo });
    expect(e.state).toBe("expired");
    expect(e.planId).toBeNull();
    expect(Object.values(e.features).some(Boolean)).toBe(false);
    expect(e.limits.maxInvoicesPerMonth).toBe(0);
  });

  it("a cancelled paid plan after the trial is read-only too", () => {
    const e = resolveEntitlement({
      planId: "starter",
      status: "canceled",
      trialStartedAt: longAgo,
    });
    expect(e.state).toBe("expired");
  });

  it("Practice and Managed are entitled only when an NR admin stored them, and carry Enterprise's limits", () => {
    const e = resolveEntitlement({ planId: "enterprise", status: "active" });
    for (const id of ["practice", "managed"]) {
      const p = resolveEntitlement({ planId: id, status: "active" });
      expect(p.state).toBe("active");
      expect(p.features).toEqual(e.features);
      // T-719: only the AI allowance differs (Managed and Practice get 1,500 credits and a $30 cap).
      expect(p.limits).toEqual({
        ...e.limits,
        aiCreditsPerMonth: AI_ALLOWANCE.managed.credits,
        aiCostCapUsdPerMonth: AI_ALLOWANCE.managed.costCapUsd,
      });
    }
  });

  it("the E-invoicing package is entitled when stored and active, and not otherwise", () => {
    const on = resolveEntitlement({ planId: EINVOICE_PLAN_ID, status: "active" });
    expect(on.state).toBe("active");
    expect(on.features.einvoicing).toBe(true);
    expect(on.features.bookkeeping).toBe(false);
    const off = resolveEntitlement({
      planId: EINVOICE_PLAN_ID,
      status: "canceled",
      trialStartedAt: longAgo,
    });
    expect(off.state).toBe("expired");
  });

  it("a chosen plan never raises the entitlement (the resolver does not read it)", () => {
    const e = resolveEntitlement({
      planId: "free",
      status: "active",
      trialStartedAt: longAgo,
      ...({ chosenPlanId: "enterprise" } as object),
    });
    expect(e.state).toBe("expired");
  });
});

describe("A1 pricing links and query parameters cannot expand access", () => {
  it("the sign-up reader ignores free, practice, managed, einvoice and unknown plans", () => {
    for (const plan of [
      "practice",
      "managed",
      "einvoice",
      "free",
      "none",
      "enterprise%27%20OR%201=1",
      "admin",
    ]) {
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

  it("the post-OAuth path reader returns no choice for assisted or unknown plans or repeated parameters", () => {
    for (const p of ["practice", "managed", "einvoice", "free"]) {
      expect(parseSignupPlanFromPath(`/dashboard?signup_plan=${p}`)).toBeNull();
    }
    expect(
      parseSignupPlanFromPath("/dashboard?signup_plan=starter&signup_plan=enterprise")
    ).toBeNull();
    expect(
      parseSignupPlanFromPath("/dashboard?signup_plan=starter&signup_cycle=yearly&role=owner")
    ).toMatchObject({ planId: "starter", billingCycle: "yearly" });
  });
});
