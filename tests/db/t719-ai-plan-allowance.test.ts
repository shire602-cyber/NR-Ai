/**
 * T-719: the plan's AI allowance on the real app. The Postgres usage store reads it from the
 * company's entitlement (trial 100 credits / USD 2, Professional 300 / 6, E-invoicing 0 = refused),
 * and the owner gets one notice at 80% and one at 100% of the month's credits, once per month.
 */
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

function enforce(on: boolean) {
  process.env.BILLING_ENFORCEMENT = on ? "true" : "false";
  process.env.COST_CAPS_ENFORCEMENT = on ? "true" : "false";
}
afterEach(() => {
  delete process.env.BILLING_ENFORCEMENT;
  delete process.env.COST_CAPS_ENFORCEMENT;
});

async function setPlan(t: Tenant, planId: string) {
  await h.sql(`UPDATE subscriptions SET plan_id = $2, status = 'active' WHERE company_id = $1`, [
    t.company.id,
    planId,
  ]);
}

async function setCredits(t: Tenant, n: number) {
  await h.sql(
    `INSERT INTO usage_counters (company_id, period, metric, count)
     SELECT $1, to_char(now() + interval '4 hours', 'YYYY-MM'), 'ai_calls', $2
     ON CONFLICT (company_id, period, metric) DO UPDATE SET count = $2`,
    [t.company.id, n]
  );
}

async function useOneCredit(t: Tenant) {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO transaction_classifications (company_id, description, amount)
     VALUES ($1, 'T-719', 10) RETURNING id`,
    [t.company.id]
  );
  // The gates find the company from the query string (the body is strict).
  const r = await t.as.post(`/api/ai/classification-feedback?companyId=${t.company.id}`, {
    classificationId: row.id,
    wasAccepted: true,
  });
  expect(r.status, r.text).toBe(200);
}

async function notices(t: Tenant): Promise<string[]> {
  // The notice is sent after the response finishes: wait for the queue to settle.
  await new Promise((r) => setTimeout(r, 600));
  const rows = await h.sql<{ event_key: string }>(
    `SELECT event_key FROM notifications WHERE company_id = $1 AND event_key LIKE 'ai.allowance:%'
      ORDER BY event_key`,
    [t.company.id]
  );
  return rows.map((r) => r.event_key.split(":").slice(-1)[0]);
}

describe("T-719 plan AI allowance", () => {
  it("[T-719-store] the Postgres store reads credits and cost cap from the entitlement", async () => {
    const { createPgUsageStore } = await import("../../server/services/ai/usage-meter").then(
      (m) => ({ createPgUsageStore: m.createPgUsageStore })
    );
    const s = createPgUsageStore();
    const t = await h.createTenant({ name: "T719Store" });

    enforce(false);
    expect(await s.getPlanAllowance!(t.company.id)).toBeNull();

    enforce(true);
    expect(await s.getPlanAllowance!(t.company.id)).toEqual({ aiCredits: 100, costCapUsd: 2 });
    await setPlan(t, "professional");
    expect(await s.getPlanAllowance!(t.company.id)).toEqual({ aiCredits: 300, costCapUsd: 6 });
    await setPlan(t, "enterprise");
    expect(await s.getPlanAllowance!(t.company.id)).toEqual({ aiCredits: 500, costCapUsd: 10 });
    await setPlan(t, "managed");
    expect(await s.getPlanAllowance!(t.company.id)).toEqual({ aiCredits: 1500, costCapUsd: 30 });
    await setPlan(t, "einvoice");
    expect(await s.getPlanAllowance!(t.company.id)).toEqual({ aiCredits: 0, costCapUsd: 0 });
  });

  it("[T-719-notice] the owner is told once at 80% and once at 100% of the month's credits", async () => {
    enforce(true);
    const t = await h.createTenant({ name: "T719Notice" });
    await setPlan(t, "professional");

    await setCredits(t, 238);
    await useOneCredit(t); // 239: below 80%
    expect(await notices(t)).toEqual([]);

    await useOneCredit(t); // 240 = 80% of 300
    expect(await notices(t)).toEqual(["80"]);

    await useOneCredit(t); // 241: the 80% notice is not sent again
    expect(await notices(t)).toEqual(["80"]);

    await setCredits(t, 299);
    await useOneCredit(t); // 300 = 100%
    expect(await notices(t)).toEqual(["100", "80"]);

    const [row] = await h.sql<{ title: string; message: string }>(
      `SELECT title, message FROM notifications
        WHERE company_id = $1 AND event_key LIKE '%:100'`,
      [t.company.id]
    );
    expect(row.title).toMatch(/AI credits/);
    expect(row.message).toContain("300");

    const prefs = await t.as.get("/api/notification-preferences");
    expect(prefs.status, prefs.text).toBe(200);
    expect(prefs.body.eventTypes).toContain("ai.allowance");
  });
});
