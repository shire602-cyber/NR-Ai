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
  it("keeps one employee's claims from another, while approvers see and approve them", async () => {
    const owner = await h.createTenant({ name: "ClaimOwner" });
    const a = await h.createTenant({ name: "EmpA" });
    const b = await h.createTenant({ name: "EmpB" });
    const approver = await h.createTenant({ name: "Appr" });
    const accountant = await h.createTenant({ name: "Acct" });
    const bookkeeper = await h.createTenant({ name: "Book" });
    await join(owner, a);
    await join(owner, b);
    await join(owner, approver, "approver");
    await join(owner, accountant, "accountant");
    await join(owner, bookkeeper, "bookkeeper");
    const base = `/api/companies/${owner.company.id}/expense-claims`;

    const created = await a.as.post(base, { title: "A trip", items: [item] });
    expect(created.status, created.text).toBe(200);
    const id = created.body.id as string;
    const ids = (r: { body: Array<{ id: string }> }) => r.body.map((c) => c.id);

    // B: not in the list, not readable, not editable, not submittable, not deletable.
    const bList = await b.as.get(base);
    expect(bList.status).toBe(200);
    expect(bList.headers.get("x-expense-claims-scope")).toBe("own");
    expect(ids(bList)).not.toContain(id);
    expect((await b.as.get(`/api/expense-claims/${id}`)).status).toBe(404);
    expect((await b.as.patch(`/api/expense-claims/${id}`, { title: "hijack" })).status).toBe(404);
    expect((await b.as.post(`/api/expense-claims/${id}/submit`, {})).status).toBe(404);
    expect((await b.as.delete(`/api/expense-claims/${id}`)).status).toBe(404);

    // Receipt download: the claim lookup fails first (NOT_FOUND), not the missing receipt.
    const [row] = await h.sql<{ id: string }>(
      "SELECT id FROM expense_claim_items WHERE claim_id = $1 LIMIT 1",
      [id]
    );
    const receiptUrl = `/api/expense-claims/${id}/items/${row.id}/receipt`;
    const bReceipt = await b.as.get(receiptUrl);
    expect(bReceipt.status).toBe(404);
    expect(bReceipt.body.code).toBe("NOT_FOUND");
    expect((await a.as.get(receiptUrl)).body.code).toBe("RECEIPT_NOT_FOUND");

    // Maker-checker: an approver cannot edit, submit or delete A's draft either.
    // The approver role has no documents.write, so the central RBAC policy answers 403 before the
    // route runs; roles that can write (owner, accountant) reach the route and get 404.
    for (const who of [approver, owner, accountant]) {
      const allowed = who === approver ? [403, 404] : [404];
      for (const res of [
        await who.as.patch(`/api/expense-claims/${id}`, { title: "x" }),
        await who.as.post(`/api/expense-claims/${id}/submit`, {}),
        await who.as.delete(`/api/expense-claims/${id}`),
      ]) {
        expect(allowed).toContain(res.status);
      }
    }
    const still = await h.sql<{ title: string; status: string }>(
      "SELECT title, status FROM expense_claims WHERE id = $1",
      [id]
    );
    expect(still[0]).toMatchObject({ title: "A trip", status: "draft" });

    // A keeps full access to their own claim.
    expect(ids(await a.as.get(base))).toContain(id);
    expect((await a.as.patch(`/api/expense-claims/${id}`, { title: "A trip 2" })).status).toBe(200);
    expect((await a.as.post(`/api/expense-claims/${id}/submit`, {})).status).toBe(200);

    // Approvers (approver, accountant, owner) see all claims, full summary, scope "all".
    for (const who of [approver, accountant, owner]) {
      const list = await who.as.get(base);
      expect(ids(list)).toContain(id);
      expect(list.headers.get("x-expense-claims-scope")).toBe("all");
      expect((await who.as.get(`/api/expense-claims/${id}`)).status).toBe(200);
      const summary = await who.as.get(`${base}/summary`);
      expect(summary.body.scope).toBe("all");
      expect(summary.body.all.submitted.count).toBe(1);
    }

    // T-698: claims.read_all widens the list and summary only (scope "all"). Read-one, the
    // receipt and every mutation still need documents.approve or ownership.
    const viewer = await h.createTenant({ name: "Viewer" });
    await join(owner, viewer, "viewer");
    for (const who of [bookkeeper, viewer]) {
      const list = await who.as.get(base);
      expect(ids(list)).toContain(id);
      expect(list.headers.get("x-expense-claims-scope")).toBe("all");
      const summary = await who.as.get(`${base}/summary`);
      expect(summary.body.scope).toBe("all");
      expect(summary.body.all.submitted.count).toBe(1);
      expect((await who.as.get(`/api/expense-claims/${id}`)).status).toBe(404);
      const receipt = await who.as.get(receiptUrl);
      expect(receipt.status).toBe(404);
      expect(receipt.body.code).toBe("NOT_FOUND");
      // No documents.approve: the central RBAC policy answers 403 (not a route 404).
      expect((await who.as.post(`/api/expense-claims/${id}/approve`, {})).status).toBe(403);
    }
    // PATCH: the bookkeeper reaches the route (documents.write) and gets the strict 404; the
    // viewer has no documents.write, so the policy answers 403.
    expect((await bookkeeper.as.patch(`/api/expense-claims/${id}`, { title: "x" })).status).toBe(
      404
    );
    expect((await viewer.as.patch(`/api/expense-claims/${id}`, { title: "x" })).status).toBe(403);

    const approved = await approver.as.post(`/api/expense-claims/${id}/approve`, {});
    expect(approved.status, approved.text).toBe(200);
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
