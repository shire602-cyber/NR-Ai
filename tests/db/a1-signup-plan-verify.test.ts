/**
 * A1: a customer who chose Starter (yearly) at sign-up sees that choice again when they confirm
 * their email, and a pricing URL, a query parameter or a request body never raises what a
 * company can do.
 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import type { OutgoingEmail } from "../../server/outbox";
import { planPrice } from "../../shared/plans";

const h = useHarness();
const STRONG = "Verify9Strong!x";
const sent: OutgoingEmail[] = [];
const uniq = () => randomBytes(4).toString("hex");

beforeEach(async () => {
  sent.length = 0;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: async (m) => {
      sent.push(m);
      return { providerMessageId: `test-${sent.length}` };
    },
  });
});

afterEach(async () => {
  delete process.env.BILLING_ENFORCEMENT;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

/** The link is only redeemed inside a session of the account it was sent to. */
async function verifyAs(email: string, token: string) {
  const login = await h.anon.post("/api/auth/login", { email, password: STRONG });
  expect(login.status, login.text).toBe(200);
  return h.client(login.body.token as string).post("/api/auth/verify-email", { token });
}

function tokenFor(email: string): string {
  const mail = [...sent].reverse().find((m) => m.to === email || String(m.to).includes(email));
  const m = /verify-email\?token=([0-9a-f]{64})/.exec(mail?.html ?? "");
  if (!m) throw new Error(`no verification link for ${email}`);
  return m[1];
}

async function register(extra: Record<string, unknown>) {
  const email = `a1-${uniq()}@example.test`;
  const reg = await h.anon.post("/api/auth/register", {
    name: "A1 Person",
    email,
    password: STRONG,
    ...extra,
  });
  return { reg, email };
}

describe("A1 the sign-up plan choice survives email verification", () => {
  it("Starter yearly comes back from POST /api/auth/verify-email with its explicit annual total", async () => {
    const { reg, email } = await register({
      plan: "starter",
      billingCycle: "yearly",
      planSource: "pricing_link",
    });
    expect(reg.status, reg.text).toBe(200);
    const verified = await verifyAs(email, tokenFor(email));
    expect(verified.status, verified.text).toBe(200);
    expect(verified.body.verified).toBe(true);
    expect(verified.body.chosenPlan).toMatchObject({
      planId: "starter",
      billingCycle: "yearly",
      price: planPrice("starter", "yearly"),
      source: "pricing_link",
    });
  });

  it.each([
    ["starter", "monthly"],
    ["professional", "yearly"],
    ["enterprise", "yearly"],
  ] as const)("%s %s verifies with its price from the plan module", async (plan, cycle) => {
    const { email } = await register({ plan, billingCycle: cycle });
    const verified = await verifyAs(email, tokenFor(email));
    expect(verified.body.chosenPlan).toMatchObject({
      planId: plan,
      billingCycle: cycle,
      price: planPrice(plan, cycle),
    });
  });

  it("an account with no stored choice verifies with chosenPlan null (no invented default)", async () => {
    const t = await h.createTenant();
    // Fixtures create companies directly, without a sign-up plan.
    await h.sql(`UPDATE subscriptions SET chosen_plan_id = NULL WHERE company_id = $1`, [
      t.company.id,
    ]);
    const verified = await t.as.post("/api/auth/verify-email", { token: tokenFor(t.email) });
    expect(verified.status, verified.text).toBe(200);
    expect(verified.body.chosenPlan).toBeNull();
  });

  it("the choice is the user's own: another user's token never returns it", async () => {
    const a = await register({ plan: "enterprise", billingCycle: "yearly" });
    const b = await register({});
    const verifiedB = await verifyAs(b.email, tokenFor(b.email));
    expect(verifiedB.body.chosenPlan ?? null).not.toMatchObject({ planId: "enterprise" });
    expect(a.reg.status).toBe(200);
  });
});

describe("A1 no URL, query parameter or practice purchase expands access", () => {
  it("registering with plan=practice, managed, einvoice or free grants nothing and is refused", async () => {
    for (const plan of ["practice", "managed", "einvoice", "free", "none"]) {
      const { reg } = await register({ plan, billingCycle: "yearly" });
      expect(reg.status, `${plan} ${reg.text}`).toBe(400);
    }
  });

  it("choosing Enterprise (or sending a role or company in the body) never changes the entitlement", async () => {
    process.env.BILLING_ENFORCEMENT = "true";
    const t = await h.createTenant();
    await h.sql(
      `UPDATE subscriptions SET created_at = now() - interval '90 days',
              trial_ends_at = now() - interval '76 days' WHERE company_id = $1`,
      [t.company.id]
    );
    const base = `/api/companies/${t.company.id}`;
    const chosen = await t.as.put(`${base}/billing/chosen-plan`, {
      planId: "enterprise",
      billingCycle: "yearly",
    });
    expect(chosen.status, chosen.text).toBe(200);
    const sub = await t.as.get(`${base}/billing/subscription`);
    // No Free plan: past the trial and unpaid the company stays read-only whatever it chose.
    expect(sub.body.entitlement).toMatchObject({ state: "expired", planId: null });
    expect(sub.body.entitlement.features.payroll).toBe(false);
    expect(sub.body.entitlement.features.apiAccess).toBe(false);

    // Strict bodies: an attempt to smuggle plan, role or company fields is a 400, never applied.
    for (const body of [
      { planId: "starter", billingCycle: "monthly", role: "owner" },
      { planId: "practice", billingCycle: "monthly" },
      { planId: "starter", billingCycle: "monthly", companyId: t.company.id },
    ]) {
      const r = await t.as.put(`${base}/billing/chosen-plan`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    const [row] = await h.sql(`SELECT plan_id FROM subscriptions WHERE company_id = $1`, [
      t.company.id,
    ]);
    expect(row.plan_id).toBe("free");
  });

  it("checkout refuses Practice, Managed and Free; only the three plans and the yearly E-invoicing package reach Stripe", async () => {
    const t = await h.createTenant();
    for (const planId of ["practice", "managed", "free"]) {
      const r = await t.as.post(`/api/companies/${t.company.id}/billing/checkout`, {
        planId,
        billingCycle: "yearly",
      });
      // 503 when Stripe is not configured (CI), 400 when it is; never a checkout URL.
      expect([400, 503], r.text).toContain(r.status);
      expect(r.body.url).toBeUndefined();
    }
  });

  it("the E-invoicing package is never sold monthly", async () => {
    const t = await h.createTenant();
    const r = await t.as.post(`/api/companies/${t.company.id}/billing/checkout`, {
      planId: "einvoice",
      billingCycle: "monthly",
    });
    expect([400, 503], r.text).toContain(r.status);
    expect(r.body.url).toBeUndefined();
  });

  it.each(["practice", "managed"] as const)(
    "only an NR admin can assign %s, and it adds no role, company or firm access",
    async (planId) => {
      const owner = await h.createTenant();
      const stranger = await h.createTenant();
      const refused = await owner.as.put(`/api/admin/companies/${owner.company.id}/plan`, {
        planId,
      });
      expect([401, 403], refused.text).toContain(refused.status);

      const admin = await h.createTenant({ isAdmin: true });
      const before = await h.sql<{ n: string }>(`SELECT count(*) AS n FROM company_users`);
      const ok = await admin.as.put(`/api/admin/companies/${owner.company.id}/plan`, {
        planId,
      });
      expect(ok.status, ok.text).toBe(200);
      expect(ok.body).toMatchObject({ state: "active", planId });
      const after = await h.sql<{ n: string }>(`SELECT count(*) AS n FROM company_users`);
      expect(after[0].n).toBe(before[0].n);
      // The purchaser's company is entitled; nobody else gained a thing.
      const cross = await stranger.as.get(`/api/companies/${owner.company.id}/invoices`);
      expect([403, 404]).toContain(cross.status);
      const roles = await h.sql(`SELECT role FROM company_users WHERE user_id = $1`, [
        stranger.user.id,
      ]);
      expect(roles.every((r: { role: string }) => r.role === "owner")).toBe(true);
    }
  );
});
