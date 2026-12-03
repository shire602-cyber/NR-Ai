/**
 * T-295: a reconciliation rule picks the GL account that /reconciliation-rules/auto-match posts
 * to, but the rule routes fell to the default documents.write (which employee holds). An
 * employee could plant a rule that a ledger.post user's auto-match later posts. Create, update and
 * delete now need ledger.post; reads are unchanged; another tenant's rule is a 404.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function ruleBody(t: Tenant, name = "T295 rule") {
  return {
    name,
    matchType: "contains",
    matchValue: "T295",
    accountId: (await accountByCode(t, "5010")).id,
    vatTreatment: "none",
  };
}

async function ruleRows(t: Tenant) {
  return h.sql<{ id: string; name: string }>(
    `SELECT id, name FROM reconciliation_rules WHERE company_id = $1 ORDER BY name`,
    [t.company.id]
  );
}

async function seedRule(t: Tenant, name: string): Promise<string> {
  const res = await t.as.post(`${base(t)}/reconciliation-rules`, await ruleBody(t, name));
  expect(res.status, res.text).toBe(201);
  return res.body.id as string;
}

describe("[T-295] reconciliation rules need ledger.post", () => {
  for (const role of ["employee", "viewer"] as const) {
    it(`${role} gets 403 on create, update and delete and no row changes`, async () => {
      const t = await h.createTenant({ name: `T295-${role}`, role });
      const before = await ruleRows(t);

      const create = await t.as.post(`${base(t)}/reconciliation-rules`, await ruleBody(t));
      expect(create.status, create.text).toBe(403);
      expect(await ruleRows(t)).toEqual(before);

      // A rule that already exists (seeded straight into the table) cannot be changed either.
      const account = await accountByCode(t, "5010");
      const seeded = await h.sql<{ id: string }>(
        `INSERT INTO reconciliation_rules (company_id, name, match_field, match_type, match_value, account_id, vat_treatment)
         VALUES ($1, 'seeded', 'description', 'contains', 'SEED', $2, 'none') RETURNING id`,
        [t.company.id, account.id]
      );
      const id = seeded[0].id;
      const snapshot = await ruleRows(t);

      const edit = await t.as.put(`/api/reconciliation-rules/${id}`, { name: "hijacked" });
      expect(edit.status, edit.text).toBe(403);
      const del = await t.as.delete(`/api/reconciliation-rules/${id}`);
      expect(del.status, del.text).toBe(403);
      expect(await ruleRows(t)).toEqual(snapshot);
    });
  }

  it("an employee can still read the rules", async () => {
    const t = await h.createTenant({ name: "T295-read", role: "employee" });
    const list = await t.as.get(`${base(t)}/reconciliation-rules`);
    expect(list.status, list.text).toBe(200);
  });

  it("an accountant can create, update and delete", async () => {
    const t = await h.createTenant({ name: "T295-acct", role: "accountant" });
    const id = await seedRule(t, "by accountant");
    const edit = await t.as.put(`/api/reconciliation-rules/${id}`, { name: "renamed" });
    expect(edit.status, edit.text).toBe(200);
    expect((await ruleRows(t)).map((r) => r.name)).toEqual(["renamed"]);
    const del = await t.as.delete(`/api/reconciliation-rules/${id}`);
    expect(del.status, del.text).toBe(200);
    expect(await ruleRows(t)).toEqual([]);
  });

  it("the owner can create a rule", async () => {
    const t = await h.createTenant({ name: "T295-owner" });
    await seedRule(t, "by owner");
    expect(await ruleRows(t)).toHaveLength(1);
  });

  it("another tenant's rule id is a 404 and stays unchanged", async () => {
    const a = await h.createTenant({ name: "T295-A", role: "accountant" });
    const b = await h.createTenant({ name: "T295-B" });
    const id = await seedRule(b, "tenant B");
    const before = await ruleRows(b);

    const edit = await a.as.put(`/api/reconciliation-rules/${id}`, { name: "stolen" });
    expect(edit.status, edit.text).toBe(404);
    const del = await a.as.delete(`/api/reconciliation-rules/${id}`);
    expect(del.status, del.text).toBe(404);
    expect(await ruleRows(b)).toEqual(before);
  });
});
