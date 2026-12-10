/**
 * Approver voids a bill payment: POST /api/bills/:id/payments/:paymentId/void needs
 * payments.release (the handler asks for it). The central policy must ask for the same
 * permission, otherwise the approver (who can release a payment) is refused by the default
 * documents.write rule. Every actor below tries the real route on real Postgres; only the
 * approver changes compared with the old default rule.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function addMember(owner: Tenant, member: Tenant, role: string) {
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    owner.company.id,
    member.user.id,
    role,
  ]);
}

async function paidBill(owner: Tenant) {
  const bank = await accountByCode(owner, "1020");
  const b = await owner.as.post(`/api/companies/${owner.company.id}/bills`, {
    vendor_name: "Void Vendor LLC",
    bill_number: `B-${randomUUID().slice(0, 6)}`,
    bill_date: "2026-10-01",
    due_date: "2026-10-31",
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 100, vat_rate: 0 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await owner.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  const p = await owner.as.post(`/api/bills/${b.body.id}/payments`, {
    payment_date: "2026-10-05",
    amount: 100,
    payment_account_id: bank.id,
  });
  expect(p.status, p.text).toBeLessThan(300);
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal'`,
    [b.body.id]
  );
  return { billId: b.body.id as string, paymentId: row.id };
}

type Actor = { name: string; make: (owner: Tenant) => Promise<Tenant> };

const memberActor = (role: string): Actor => ({
  name: role,
  make: async (owner) => {
    const m = await h.createTenant({ name: `FPV-${role}` });
    await addMember(owner, m, role);
    return m;
  },
});

const ACTORS: Actor[] = [
  { name: "owner", make: async (o) => o },
  memberActor("admin"),
  memberActor("accountant"),
  memberActor("bookkeeper"),
  memberActor("approver"),
  memberActor("employee"),
  memberActor("viewer"),
  {
    name: "firm staff with assignment",
    make: async (owner) => {
      const s = await h.createTenant({ name: "FPV-firmstaff" });
      await h.sql("UPDATE users SET firm_role = 'preparer' WHERE id = $1", [s.user.id]);
      await h.sql(`INSERT INTO firm_staff_assignments (user_id, company_id) VALUES ($1, $2)`, [
        s.user.id,
        owner.company.id,
      ]);
      return s;
    },
  },
  {
    name: "portal user",
    make: async () => h.createTenant({ name: "FPV-portal", userType: "client_portal" }),
  },
  {
    name: "other company owner",
    make: async () => h.createTenant({ name: "FPV-stranger" }),
  },
];

describe("void a bill payment, by role", () => {
  it("only roles holding payments.release can void; the approver now can", async () => {
    const owner = await h.createTenant({ name: "FPV-owner" });
    const table: Record<string, number> = {};
    // Bills are made and paid while the owner is the only member (self-approval is allowed
    // then); the other members join afterwards.
    const paid = [];
    for (const _actor of ACTORS) paid.push(await paidBill(owner));
    for (const [i, actor] of ACTORS.entries()) {
      const { billId, paymentId } = paid[i];
      const who = await actor.make(owner);
      const res = await who.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {});
      table[actor.name] = res.status;
    }
    expect(table).toEqual({
      owner: 200,
      admin: 200,
      accountant: 403,
      bookkeeper: 403,
      approver: 200,
      employee: 403,
      viewer: 403,
      "firm staff with assignment": 404,
      "portal user": 403,
      "other company owner": 404,
    });
  });
});
