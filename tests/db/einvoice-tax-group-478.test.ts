/**
 * #478 on the real app + Postgres: registered VAT tax-group evidence is settings-level, tenant
 * scoped, validated, audited and ended (never deleted); the reporting path reads it.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
// Imported lazily: the harness points DATABASE_URL at its database before the app modules load.
const loadResolver = async (companyId: string) =>
  (await import("../../server/services/einvoice/tax-group")).loadIntraGroupResolver(companyId);
const base = (t: Tenant) => `/api/companies/${t.company.id}/einvoicing/tax-group`;
const GROUP = "100999888700003";

async function contact(t: Tenant, name: string) {
  const res = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name,
    isCustomer: true,
  });
  expect(res.status, res.text).toBe(200);
  return res.body.id as string;
}

describe("#478 tax-group membership evidence", () => {
  it("records seller and buyer evidence, audits it, and feeds the resolver", async () => {
    const t = await h.createTenant();
    const buyer = await contact(t, "Group Sister Co");
    const seller = await t.as.post(base(t), {
      groupTrn: GROUP,
      effectiveFrom: "2027-01-01",
      evidenceRef: "FTA certificate 1",
    });
    expect(seller.status, seller.text).toBe(201);
    const member = await t.as.post(base(t), {
      contactId: buyer,
      groupTrn: GROUP,
      effectiveFrom: "2027-01-01",
      evidenceRef: "FTA certificate 1",
    });
    expect(member.status, member.text).toBe(201);

    const list = await t.as.get(base(t));
    expect(list.body).toMatchObject({ exclusionFrom: "2027-01-01", exclusionTo: "2028-12-31" });
    expect(list.body.memberships).toHaveLength(2);

    const audits = await h.sql(
      `SELECT action FROM audit_logs WHERE action = 'company.einvoicing_tax_group_add'
         AND details::text LIKE $1`,
      [`%${t.company.id}%`]
    );
    expect(audits).toHaveLength(2);

    const resolve = await loadResolver(t.company.id);
    const inv = { einvoiceBuyerContactId: null, contactId: buyer, date: "2027-05-01" };
    expect(resolve(inv)).toMatchObject({ sameGroup: true, verified: true, groupTrn: GROUP });
    expect(resolve({ ...inv, date: "2029-01-01" })).toBeNull();
    // Issue date rules: supply 2028-12-28 invoiced 2029-01-05 is mandatory; supply 2026-12-29 invoiced 2027-01-03 is excluded.
    expect(resolve({ ...inv, date: "2029-01-05", supplyDate: "2028-12-28" } as never)).toBeNull();
    expect(
      resolve({ ...inv, date: "2027-01-03", supplyDate: "2026-12-29" } as never)
    ).not.toBeNull();

    // Ending keeps the row and stops covering later days.
    const ended = await t.as.post(`${base(t)}/${member.body.id}/end`, {
      effectiveTo: "2027-06-30",
    });
    expect(ended.status, ended.text).toBe(200);
    const after = await loadResolver(t.company.id);
    expect(after({ ...inv, date: "2027-06-30" })).not.toBeNull();
    expect(after({ ...inv, date: "2027-07-01" })).toBeNull();
    const [row] = await h.sql(`SELECT ended_by FROM einvoice_tax_group_memberships WHERE id = $1`, [
      member.body.id,
    ]);
    expect(row.ended_by).toBe(t.user.id);
    const again = await t.as.post(`${base(t)}/${member.body.id}/end`, {
      effectiveTo: "2027-07-30",
    });
    expect(again.status).toBe(404);
  });

  it("refuses bad input, another company's contact, and non-settings roles", async () => {
    const t = await h.createTenant();
    const other = await h.createSecondTenant();
    const foreign = await contact(other, "Foreign");
    const good = { groupTrn: GROUP, effectiveFrom: "2027-01-01", evidenceRef: "cert" };
    expect((await t.as.post(base(t), { ...good, groupTrn: "123" })).status).toBe(400);
    expect((await t.as.post(base(t), { ...good, evidenceRef: "" })).status).toBe(400);
    expect((await t.as.post(base(t), { ...good, effectiveTo: "2026-01-01" })).status).toBe(400);
    expect((await t.as.post(base(t), { ...good, contactId: foreign })).status).toBe(404);

    await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      t.company.id,
      other.user.id,
    ]);
    expect((await other.as.post(base(t), good)).status).toBe(403);
    expect((await other.as.get(base(t))).status).toBe(403);
  });
});
