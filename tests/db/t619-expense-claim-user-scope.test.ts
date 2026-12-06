/**
 * T-619: expense claims are limited to the user who submitted them. An employee sees, edits,
 * submits and deletes only their own claims (another member's claim is a 404); a holder of
 * documents.approve sees and approves every claim.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const item = {
  expense_date: "2026-01-10",
  category: "Travel",
  description: "Taxi to client",
  amount: 100,
  vat_amount: 5,
  has_tax_invoice: true,
};

/** Make `member` (a user of another tenant) an `employee` of `owner`'s company. */
async function join(owner: Tenant, member: Tenant, role = "employee") {
  await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)", [
    owner.company.id,
    member.user.id,
    role,
  ]);
}

describe("T-619 expense claim user scope", () => {
  it("keeps one employee's claims from another, while the approver sees them", async () => {
    const owner = await h.createTenant({ name: "ClaimOwner" });
    const a = await h.createTenant({ name: "EmpA" });
    const b = await h.createTenant({ name: "EmpB" });
    await join(owner, a);
    await join(owner, b);
    const base = `/api/companies/${owner.company.id}/expense-claims`;

    const created = await a.as.post(base, { title: "A trip", items: [item] });
    expect(created.status, created.text).toBe(200);
    const id = created.body.id as string;

    // B: not in the list, not readable, not editable, not submittable, not deletable.
    const bList = await b.as.get(base);
    expect(bList.status).toBe(200);
    expect(bList.body.map((c: { id: string }) => c.id)).not.toContain(id);
    expect((await b.as.get(`/api/expense-claims/${id}`)).status).toBe(404);
    expect((await b.as.patch(`/api/expense-claims/${id}`, { title: "hijack" })).status).toBe(404);
    expect((await b.as.post(`/api/expense-claims/${id}/submit`, {})).status).toBe(404);
    expect((await b.as.delete(`/api/expense-claims/${id}`)).status).toBe(404);
    const still = await h.sql<{ title: string; status: string }>(
      "SELECT title, status FROM expense_claims WHERE id = $1",
      [id]
    );
    expect(still[0]).toMatchObject({ title: "A trip", status: "draft" });

    // A keeps full access to their own claim.
    const aList = await a.as.get(base);
    expect(aList.body.map((c: { id: string }) => c.id)).toContain(id);
    expect((await a.as.patch(`/api/expense-claims/${id}`, { title: "A trip 2" })).status).toBe(200);
    expect((await a.as.post(`/api/expense-claims/${id}/submit`, {})).status).toBe(200);

    // The approver (owner) sees it in the queue and approves it.
    const oList = await owner.as.get(base);
    expect(oList.body.map((c: { id: string }) => c.id)).toContain(id);
    expect((await owner.as.get(`/api/expense-claims/${id}`)).status).toBe(200);
    const approved = await owner.as.post(`/api/expense-claims/${id}/approve`, {});
    expect(approved.status, approved.text).toBe(200);

    // Summary is scoped too.
    const bSummary = await b.as.get(`${base}/summary`);
    expect(bSummary.body.all).toEqual({});
  });

  it("lets B delete their own draft but not A's", async () => {
    const owner = await h.createTenant({ name: "ClaimOwner2" });
    const a = await h.createTenant({ name: "EmpA2" });
    const b = await h.createTenant({ name: "EmpB2" });
    await join(owner, a);
    await join(owner, b);
    const base = `/api/companies/${owner.company.id}/expense-claims`;
    const ca = await a.as.post(base, { title: "A", items: [item] });
    const cb = await b.as.post(base, { title: "B", items: [item] });
    expect((await b.as.delete(`/api/expense-claims/${ca.body.id}`)).status).toBe(404);
    expect((await b.as.delete(`/api/expense-claims/${cb.body.id}`)).status).toBe(200);
  });
});
