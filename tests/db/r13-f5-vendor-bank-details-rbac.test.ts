/**
 * R13 F-5: a vendor's IBAN / bank name flows into payment-batch exports that approvers release, so
 * changing it needs settings.company (owner/admin). Ordinary vendor edits stay at documents.write.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const IBAN_A = "AE070331234567890123456";
const IBAN_B = "AE460090000000123456789";

async function setRole(t: Tenant, role: string) {
  await h.sql(`UPDATE company_users SET role = $1 WHERE company_id = $2 AND user_id = $3`, [
    role,
    t.company.id,
    t.user.id,
  ]);
}

async function vendorWithIban(t: Tenant) {
  const r = await t.as.post(`/api/companies/${t.company.id}/vendors`, {
    name: "Bank Vendor LLC",
    iban: IBAN_A,
    bank_name: "Emirates NBD",
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

describe("R13 F-5 vendor bank details RBAC", () => {
  it("documents.write users edit the name but get 403 changing IBAN or bank", async () => {
    const t = await h.createTenant();
    const id = await vendorWithIban(t);
    await setRole(t, "employee");
    const url = `/api/companies/${t.company.id}/vendors/${id}`;

    const name = await t.as.patch(url, { name: "Bank Vendor Renamed LLC" });
    expect(name.status, name.text).toBe(200);

    const iban = await t.as.patch(url, { iban: IBAN_B });
    expect(iban.status, iban.text).toBe(403);
    expect(iban.body.code ?? iban.body.error?.code).toBe("PERMISSION_DENIED");
    const bank = await t.as.patch(url, { bank_name: "Other Bank" });
    expect(bank.status, bank.text).toBe(403);

    // Re-sending the unchanged bank details alongside a name edit is not a change.
    const same = await t.as.patch(url, { name: "Bank Vendor Again LLC", iban: IBAN_A });
    expect(same.status, same.text).toBe(200);

    const [row] = await h.sql<{ iban: string; bank_name: string }>(
      `SELECT iban, bank_name FROM vendors WHERE id = $1`,
      [id]
    );
    expect(row).toEqual({ iban: IBAN_A, bank_name: "Emirates NBD" });
  });

  it("a documents.write user cannot create a vendor with bank details but can without", async () => {
    const t = await h.createTenant();
    await setRole(t, "bookkeeper");
    const base = `/api/companies/${t.company.id}/vendors`;
    const withBank = await t.as.post(base, { name: "Sneaky Supplies", iban: IBAN_B });
    expect(withBank.status, withBank.text).toBe(403);
    const plain = await t.as.post(base, { name: "Plain Supplies", iban: null, bank_name: null });
    expect(plain.status, plain.text).toBe(201);
  });

  it("owner and admin can change the IBAN, and the change is audited", async () => {
    for (const role of ["owner", "admin"]) {
      const t = await h.createTenant();
      const id = await vendorWithIban(t);
      await setRole(t, role);
      const r = await t.as.patch(`/api/companies/${t.company.id}/vendors/${id}`, {
        iban: IBAN_B,
      });
      expect(r.status, `${role}: ${r.text}`).toBe(200);
      expect(r.body.iban).toBe(IBAN_B);
      const audits = await h.sql<{ details: string }>(
        `SELECT details FROM audit_logs
          WHERE company_id = $1 AND action = 'vendor.bank_details_change' AND resource_id = $2`,
        [t.company.id, id]
      );
      expect(audits).toHaveLength(1);
      const d = JSON.parse(audits[0].details);
      expect(d.before.iban).toBe(IBAN_A);
      expect(d.after.iban).toBe(IBAN_B);
    }
  });
});
