/**
 * T-265: the per-user AI cap reads the user's companies through the same rule as
 * storage.getCompaniesByUserId (direct memberships plus in-force firm-grant memberships), and
 * company-less AI use is refused while any of those companies is over its cap.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function setLimit(companyId: string, tokenCap: number) {
  await h.sql(
    `INSERT INTO ai_usage_limits (company_id, monthly_token_cap) VALUES ($1, $2)
     ON CONFLICT (company_id) DO UPDATE SET monthly_token_cap = EXCLUDED.monthly_token_cap`,
    [companyId, tokenCap]
  );
}

async function addMember(companyId: string, userId: string): Promise<string> {
  const rows = await h.sql(
    `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'accountant') RETURNING id`,
    [companyId, userId]
  );
  return (rows[0] as { id: string }).id;
}

describe("T-265 listCompanyLimitsForUser", () => {
  it("returns limits only for companies the user belongs to", async () => {
    const { createPgUsageStore } = await import("../../server/services/ai/usage-meter");
    const store = createPgUsageStore();
    const a = await h.createTenant({ name: "T265A" });
    const b = await h.createTenant({ name: "T265B" });
    await setLimit(a.company.id, 111);
    await setLimit(b.company.id, 222);

    expect(await store.listCompanyIdsForUser!(a.user.id)).toEqual([a.company.id]);
    expect(await store.listCompanyLimitsForUser!(a.user.id)).toEqual([
      { monthlyTokenCap: 111, monthlyCostCapUsd: null },
    ]);

    await addMember(b.company.id, a.user.id);
    const limits = await store.listCompanyLimitsForUser!(a.user.id);
    expect(limits).toHaveLength(2);
    expect(limits).toEqual(
      expect.arrayContaining([
        { monthlyTokenCap: 111, monthlyCostCapUsd: null },
        { monthlyTokenCap: 222, monthlyCostCapUsd: null },
      ])
    );
  });

  it("counts firm-grant memberships and NR staff assignments", async () => {
    const { createPgUsageStore } = await import("../../server/services/ai/usage-meter");
    const store = createPgUsageStore();
    const staff = await h.createTenant({ name: "T265Staff", firmRole: "firm_admin" });
    const owner = await h.createTenant({ name: "T265NrOwner", firmRole: "firm_owner" });
    const client = await owner.as.post("/api/firm/clients", { name: "T265 NR Client" });
    expect(client.status, client.text).toBe(201);
    const assigned = await owner.as.post(`/api/firm/clients/${client.body.id}/assign-staff`, {
      staffUserId: staff.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);
    const clientCompanyId = client.body.id as string;

    // An external practice's grant membership counts only while its link is in force.
    const other = await h.createTenant({ name: "T265Other" });
    await setLimit(other.company.id, 333);
    const firmId = randomUUID();
    await h.sql(
      `INSERT INTO firms (id, name, slug, is_nr, status) VALUES ($1, 'T265 Practice', $2, false, 'active')`,
      [firmId, `t265-${firmId}`]
    );
    const membershipId = await addMember(other.company.id, staff.user.id);
    await h.sql(
      `INSERT INTO firm_company_grants (firm_id, user_id, company_id, created_membership, membership_id)
       VALUES ($1, $2, $3, true, $4)`,
      [firmId, staff.user.id, other.company.id, membershipId]
    );

    const ids = async () => (await store.listCompanyIdsForUser!(staff.user.id)).sort();

    // NR staff assignment writes a company_users row, so the client counts for the staff member.
    expect(await ids()).toContain(clientCompanyId);
    {
      const { assertAiQuota, setUsageStore, AiQuotaExceededError } =
        await import("../../server/services/ai/usage-meter");
      setUsageStore(store);
      try {
        await setLimit(clientCompanyId, 100);
        await h.sql(
          `INSERT INTO ai_usage_events (company_id, user_id, task, provider, model, input_tokens, output_tokens, cost_usd)
           VALUES ($1, $2, 'chat', 'openai', 'gpt-4o-mini', 100, 50, 0)`,
          [clientCompanyId, owner.user.id]
        );
        const err = await assertAiQuota(null, staff.user.id).catch((e) => e);
        expect(err).toBeInstanceOf(AiQuotaExceededError);
        expect(err.code).toBe("AI_QUOTA_EXCEEDED");
        expect(err.message).toContain("T265 NR Client");
      } finally {
        setUsageStore(null);
      }
    }

    // No link in force: the grant membership grants nothing, in both lookups.
    expect(await ids()).not.toContain(other.company.id);
    expect(await store.listCompanyLimitsForUser!(staff.user.id)).not.toContainEqual({
      monthlyTokenCap: 333,
      monthlyCostCapUsd: null,
    });

    await h.sql(
      `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')`,
      [firmId, other.company.id]
    );
    expect(await ids()).toContain(other.company.id);
    expect(await store.listCompanyLimitsForUser!(staff.user.id)).toContainEqual({
      monthlyTokenCap: 333,
      monthlyCostCapUsd: null,
    });
  });

  it("company-less assertAiQuota is refused while a company of the user is over its cap", async () => {
    const { createPgUsageStore, assertAiQuota, setUsageStore, AiQuotaExceededError } =
      await import("../../server/services/ai/usage-meter");
    setUsageStore(createPgUsageStore());
    try {
      const a = await h.createTenant({ name: "T265Cap" });
      await setLimit(a.company.id, 100);
      await expect(assertAiQuota(null, a.user.id)).resolves.toBeUndefined();
      await h.sql(
        `INSERT INTO ai_usage_events (company_id, user_id, task, provider, model, input_tokens, output_tokens, cost_usd)
         VALUES ($1, $2, 'chat', 'openai', 'gpt-4o-mini', 100, 50, 0)`,
        [a.company.id, a.user.id]
      );
      const err = await assertAiQuota(null, a.user.id).catch((e) => e);
      expect(err).toBeInstanceOf(AiQuotaExceededError);
      // T-283: the message names the company to switch away from.
      expect(err.message).toContain("T265Cap");
    } finally {
      setUsageStore(null);
    }
  });
});
