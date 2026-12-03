/**
 * T-300: reconciliation-rule mutations are guarded in the route itself.
 *
 * The central RBAC policy is skipped when RBAC_ENFORCE is report or off, so create / update /
 * delete carry their own ledger.post check (a rule posts journals unattended). An employee and an
 * approver (no ledger.post) answer 403 in every mode, a bookkeeper is allowed, and another
 * tenant's rule is still a 404 (never a 403).
 */
import { afterEach, describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const prevMode = process.env.RBAC_ENFORCE;
afterEach(() => {
  if (prevMode === undefined) delete process.env.RBAC_ENFORCE;
  else process.env.RBAC_ENFORCE = prevMode;
});

const base = (t: Tenant) => `/api/companies/${t.company.id}`;

/** A tenant whose owner creates one rule, then drops to `role` in the same company. */
async function tenantWithRule(role: string) {
  const t = await h.createTenant({ name: "T300" });
  const expense = await accountByCode(t, "5000");
  const created = await t.as.post(`${base(t)}/reconciliation-rules`, {
    name: "Seed rule",
    matchType: "contains",
    matchValue: "carrefour",
    accountId: expense.id,
    vatTreatment: "standard",
  });
  expect(created.status, created.text).toBe(201);
  await h.sql(`UPDATE company_users SET role = $1 WHERE company_id = $2 AND user_id = $3`, [
    role,
    t.company.id,
    t.user.id,
  ]);
  return { t, expense, ruleId: created.body.id as string };
}

const newRuleBody = (accountId: string) => ({
  name: "New rule",
  matchType: "contains",
  matchValue: "dewa",
  accountId,
  vatTreatment: "none",
});

describe.each(["enforce", "report", "off"])("T-300 RBAC_ENFORCE=%s", (mode) => {
  it.each(["employee", "approver"])("%s cannot create, update or delete a rule", async (role) => {
    process.env.RBAC_ENFORCE = mode;
    const { t, expense, ruleId } = await tenantWithRule(role);

    const create = await t.as.post(`${base(t)}/reconciliation-rules`, newRuleBody(expense.id));
    expect(create.status, create.text).toBe(403);
    const update = await t.as.put(`/api/reconciliation-rules/${ruleId}`, { name: "Renamed" });
    expect(update.status, update.text).toBe(403);
    const del = await t.as.delete(`/api/reconciliation-rules/${ruleId}`);
    expect(del.status, del.text).toBe(403);

    const rows = await h.sql<{ name: string }>(
      `SELECT name FROM reconciliation_rules WHERE company_id = $1 ORDER BY created_at`,
      [t.company.id]
    );
    expect(rows.map((r) => r.name)).toEqual(["Seed rule"]);
  });

  it("a bookkeeper can create, update and delete a rule", async () => {
    process.env.RBAC_ENFORCE = mode;
    const { t, expense, ruleId } = await tenantWithRule("bookkeeper");

    const create = await t.as.post(`${base(t)}/reconciliation-rules`, newRuleBody(expense.id));
    expect(create.status, create.text).toBe(201);
    const update = await t.as.put(`/api/reconciliation-rules/${ruleId}`, { name: "Renamed" });
    expect(update.status, update.text).toBe(200);
    expect(update.body.name).toBe("Renamed");
    const del = await t.as.delete(`/api/reconciliation-rules/${ruleId}`);
    expect(del.status, del.text).toBe(200);
  });
});

describe("T-300 tenancy", () => {
  it("another tenant's rule is a 404 on update and delete, never a 403", async () => {
    process.env.RBAC_ENFORCE = "report";
    const { ruleId } = await tenantWithRule("owner");
    const stranger = await h.createSecondTenant({ name: "T300 Stranger", role: "employee" });
    const update = await stranger.as.put(`/api/reconciliation-rules/${ruleId}`, { name: "x" });
    expect(update.status, update.text).toBe(404);
    const del = await stranger.as.delete(`/api/reconciliation-rules/${ruleId}`);
    expect(del.status, del.text).toBe(404);
  });
});
