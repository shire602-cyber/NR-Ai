/**
 * T-621: editing a pending bill in place (PATCH /api/bills/:id -> updateBillInPlace) must drop
 * earlier partial approval-step decisions, so a changed amount is re-approved from step 1.
 */
process.env.DB_POOL_MAX = "1";

import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function addMember(owner: Tenant, member: Tenant, role: string) {
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    owner.company.id,
    member.user.id,
    role,
  ]);
}

describe("T-621 bill edit clears approval decisions", () => {
  it("a partial approval is cleared when the pending bill's amount is edited", async () => {
    const owner = await h.createTenant();
    const a1 = await h.createTenant({ name: "Approver One" });
    const a2 = await h.createTenant({ name: "Approver Two" });
    await addMember(owner, a1, "approver");
    await addMember(owner, a2, "approver");
    for (const step of [1, 2]) {
      const rule = await owner.as.post(`/api/companies/${owner.company.id}/approval-rules`, {
        name: `Step ${step}`,
        document_type: "bill",
        min_amount: "0",
        required_role: "approver",
        step_order: step,
      });
      expect(rule.status, rule.text).toBe(201);
    }
    const created = await owner.as.post(`/api/companies/${owner.company.id}/bills`, {
      vendor_name: "Acme Hosting LLC",
      vendor_trn: "100000000000003",
      bill_number: "T621-1",
      bill_date: "2026-01-15",
      due_date: "2026-02-14",
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    const billId = created.body.id as string;

    const first = await a1.as.post(`/api/bills/${billId}/approve`, {});
    expect(first.status, first.text).toBe(200);
    expect(first.body.status).toBe("pending");
    const count = async () =>
      Number(
        (
          await h.sql(`SELECT count(*)::int AS n FROM approval_decisions WHERE document_id = $1`, [
            billId,
          ])
        )[0].n
      );
    expect(await count()).toBe(1);

    const edit = await owner.as.patch(`/api/bills/${billId}`, {
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 5000, vat_rate: 5 }],
    });
    expect(edit.status, edit.text).toBe(200);
    expect(await count()).toBe(0);
  });
});
