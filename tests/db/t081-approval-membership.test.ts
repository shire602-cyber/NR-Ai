/**
 * T-081: the approval rules service read membership with its own SQL (txCompanyRole), a second
 * copy of the RBAC choke point storage.getUserRole. getUserRole / getCompanyRole now take an
 * optional tx, so the approval check reads membership on the caller's transaction by the one rule.
 *
 * Pinned to a single-connection pool (set before the harness imports server/db.ts): a membership
 * read that leaves the transaction waits on the connection the caller holds and times out.
 */
process.env.DB_POOL_MAX = "1";

import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

async function addMember(owner: Tenant, member: Tenant, role: string) {
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    owner.company.id,
    member.user.id,
    role,
  ]);
}

async function createBill(t: Tenant, unitPrice = 1000) {
  const r = await t.as.post(`/api/companies/${t.company.id}/bills`, {
    vendor_name: "Acme Hosting LLC",
    vendor_trn: TRN,
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: "2026-01-15",
    due_date: "2026-02-14",
    line_items: [{ description: "Hosting", quantity: 1, unit_price: unitPrice, vat_rate: 5 }],
  });
  expect(r.status, r.text).toBe(200);
  return r.body as { id: string };
}

async function requireApproverRule(owner: Tenant) {
  const rule = await owner.as.post(`/api/companies/${owner.company.id}/approval-rules`, {
    name: "Bills need an approver",
    document_type: "bill",
    min_amount: "0",
    required_role: "approver",
  });
  expect(rule.status, rule.text).toBe(201);
}

describe("T-081 approval membership via getUserRole(tx)", () => {
  it("maker cannot approve their own bill (SAME_ACTOR_APPROVAL) in a two-member company", async () => {
    const owner = await h.createTenant();
    const second = await h.createTenant({ name: "Second" });
    await addMember(owner, second, "accountant");
    const bill = await createBill(owner);
    const self = await owner.as.post(`/api/bills/${bill.id}/approve`, {});
    expect(self.status).toBe(403);
    expect(self.body.code).toBe("SAME_ACTOR_APPROVAL");
  });

  it("a member whose role is too low is denied (APPROVAL_RULE_DENIED); a second approver succeeds", async () => {
    const owner = await h.createTenant();
    const accountant = await h.createTenant({ name: "Accountant" });
    const approver = await h.createTenant({ name: "Approver" });
    await addMember(owner, accountant, "accountant");
    await addMember(owner, approver, "approver");
    await requireApproverRule(owner);
    const bill = await createBill(owner);

    const low = await accountant.as.post(`/api/bills/${bill.id}/approve`, {});
    expect(low.status, low.text).toBe(403);
    expect(low.body.code).toBe("APPROVAL_RULE_DENIED");

    const ok = await approver.as.post(`/api/bills/${bill.id}/approve`, {});
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.status).toBe("approved");
  });

  it("evaluateApproval reads membership on the caller's tx (no hang) and keeps getUserRole semantics", async () => {
    const owner = await h.createTenant();
    const accountant = await h.createTenant({ name: "Accountant" });
    const approver = await h.createTenant({ name: "Approver" });
    const portal = await h.createTenant({ name: "Portal" });
    const outsider = await h.createTenant({ name: "Outsider" });
    await addMember(owner, accountant, "accountant");
    await addMember(owner, approver, "approver");
    await addMember(owner, portal, "approver");
    await h.sql(`UPDATE users SET user_type = 'client_portal' WHERE id = $1`, [portal.user.id]);
    await requireApproverRule(owner);

    const { withLedgerTx } = await import("../../server/ledger");
    const { evaluateApproval } = await import("../../server/services/approval-rules.service");
    const evaluate = (actorId: string, makerId: string) =>
      withLedgerTx((tx) =>
        evaluateApproval(tx, {
          companyId: owner.company.id,
          documentType: "bill",
          documentId: "00000000-0000-4000-8000-000000000081",
          amountFils: 100_000,
          makerId,
          actor: { id: actorId },
        })
      );

    // Maker is the owner; none of these actors is the maker.
    await expect(evaluate(accountant.user.id, owner.user.id)).rejects.toMatchObject({
      statusCode: 403,
      code: "APPROVAL_RULE_DENIED",
    });
    // A client_portal user is never a member, even with a stray company_users row.
    await expect(evaluate(portal.user.id, owner.user.id)).rejects.toMatchObject({
      statusCode: 403,
      code: "APPROVAL_RULE_DENIED",
    });
    // A user of another company has no membership here.
    await expect(evaluate(outsider.user.id, owner.user.id)).rejects.toMatchObject({
      statusCode: 403,
      code: "APPROVAL_RULE_DENIED",
    });
    const ok = await evaluate(approver.user.id, owner.user.id);
    expect(ok.final).toBe(true);
    // The maker is still refused inside the tx.
    await expect(evaluate(owner.user.id, owner.user.id)).rejects.toMatchObject({
      statusCode: 403,
      code: "SAME_ACTOR_APPROVAL",
    });
  });
});
