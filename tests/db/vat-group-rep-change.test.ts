/**
 * T-092: a VAT group's representative is fixed by the app. `PUT /vat/group` always acts on the
 * calling company as representative (one group per representative, `vat_groups_representative_unique`)
 * and `upsertVatGroup` only updates name/TRN/members; there is no path that moves an existing
 * group to another representative. These tests pin that, and that the old representative's filed
 * group return keeps closing its period for the members and the representative (posting lock and
 * the bulk VAT queue) after the attempts to take the group over.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function firmClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  const id = r.body.id as string;
  await h.sql(`UPDATE companies SET emirate = 'dubai', base_currency = 'AED' WHERE id = $1`, [id]);
  return id;
}

async function groupFixture(label: string, opts: { legacy?: boolean } = {}) {
  const owner = await h.createTenant({ name: `${label} Firm`, firmRole: "firm_owner" });
  const oldRep = await firmClient(owner, `${label} Old Rep`);
  const member = await firmClient(owner, `${label} Member`);
  const newRep = await firmClient(owner, `${label} New Rep`);
  // Group management needs owner or administrator access to every company involved.
  for (const c of [oldRep, member, newRep]) {
    await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
      c,
      owner.user.id,
    ]);
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [
      c,
      owner.user.id,
    ]);
  }
  const [group] = await h.sql<{ id: string }>(
    `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
     VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
    [oldRep, owner.user.id]
  );
  for (const m of [oldRep, member]) {
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      group.id,
      m,
    ]);
  }
  const ids = [oldRep, member].map((m) => m.toLowerCase()).sort();
  await h.sql(
    `INSERT INTO audit_logs (company_id, user_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, 'vat.group.upsert', 'vat_group', $3, $4)`,
    [
      oldRep,
      owner.user.id,
      group.id,
      JSON.stringify({
        after: {
          name: "VAT Group",
          groupTrn: "100000000000029",
          members: ids,
          memberAuthority: "settings.company",
        },
      }),
    ]
  );
  const snapshot = {
    filingVatGroup: {
      groupId: group.id,
      name: "VAT Group",
      groupTrn: "100000000000029",
      memberIds: ids,
      provenance: "recorded",
      memberAuthority: "settings.company",
    },
  };
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, vat_group_id,
                              created_by, reconciliation_snapshot)
     VALUES ($1, '2026-04-01', '2026-06-30', '2026-07-28', 'filed', $2, $3, $4::jsonb)`,
    [oldRep, group.id, owner.user.id, opts.legacy ? null : JSON.stringify(snapshot)]
  );
  return { owner, oldRep, member, newRep, groupId: group.id };
}

async function expectPeriodClosed(owner: Tenant, companyId: string) {
  const draft = await owner.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "Customer",
    placeOfSupplyEmirate: "dubai",
    date: "2026-05-10",
    supplyDate: "2026-05-10",
    currency: "AED",
    lines: [{ description: "Item", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await owner.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(409);
  expect(issued.body.code).toBe("VAT_PERIOD_FILED");
}

async function expectQueueFiledByGroup(owner: Tenant, companyId: string, repId: string) {
  const q = await owner.as.post("/api/firm/bulk/vat-queue", {
    companyIds: [companyId],
    period: "Q2 2026",
  });
  expect(q.status, q.text).toBe(200);
  expect(q.body[0].filedByGroup).toMatchObject({ companyId: repId, status: "filed" });
}

describe("T-092 VAT group representative cannot change in place", () => {
  it("refuses every app path that would move the group to another representative", async () => {
    const f = await groupFixture("RepFixed");
    const attempts = [
      // A different company claims the group's member as its own member.
      f.owner.as.put(`/api/companies/${f.newRep}/vat/group`, {
        name: "Takeover",
        groupTrn: "100000000000029",
        memberCompanyIds: [f.member],
      }),
      // A member tries to become the representative of its own group.
      f.owner.as.put(`/api/companies/${f.member}/vat/group`, {
        name: "Takeover",
        groupTrn: "100000000000029",
        memberCompanyIds: [],
      }),
    ];
    for (const r of await Promise.all(attempts)) {
      expect(r.status, r.text).toBe(409);
      expect(r.body.code).toBe("ALREADY_IN_VAT_GROUP");
    }
    const groups = await h.sql<{ id: string; representative_company_id: string }>(
      "SELECT id, representative_company_id FROM vat_groups"
    );
    expect(groups).toEqual([{ id: f.groupId, representative_company_id: f.oldRep }]);

    // The old representative can still update its own group, and the id and representative stay.
    const same = await f.owner.as.put(`/api/companies/${f.oldRep}/vat/group`, {
      name: "Renamed",
      groupTrn: "100000000000029",
      memberCompanyIds: [f.member],
    });
    expect(same.status, same.text).toBe(200);
    expect(same.body.id).toBe(f.groupId);
    const [row] = await h.sql<{ representative_company_id: string }>(
      "SELECT representative_company_id FROM vat_groups WHERE id = $1",
      [f.groupId]
    );
    expect(row.representative_company_id).toBe(f.oldRep);

    // The filed group return still closes the period for the member and the representative.
    await expectPeriodClosed(f.owner, f.member);
    await expectPeriodClosed(f.owner, f.oldRep);
    await expectQueueFiledByGroup(f.owner, f.member, f.oldRep);
  });

  it("keeps the old representative's filed group return closing the period if the row is repointed directly", async () => {
    const f = await groupFixture("RepRepoint");
    await h.sql("UPDATE vat_groups SET representative_company_id = $2 WHERE id = $1", [
      f.groupId,
      f.newRep,
    ]);
    await expectPeriodClosed(f.owner, f.member);
    await expectPeriodClosed(f.owner, f.oldRep);
    await expectQueueFiledByGroup(f.owner, f.member, f.oldRep);
  });

  it("keeps the filed group return closing the period when the row is repointed to an existing member", async () => {
    const f = await groupFixture("RepToMember");
    await h.sql("UPDATE vat_groups SET representative_company_id = $2 WHERE id = $1", [
      f.groupId,
      f.member,
    ]);
    // The new representative (the former member) has no own return: the old filing still closes it.
    await expectPeriodClosed(f.owner, f.member);
    await expectPeriodClosed(f.owner, f.oldRep);
    await expectQueueFiledByGroup(f.owner, f.member, f.oldRep);
  });

  it("an ordinary representative with no repoint still sees only its own return as the closure", async () => {
    const f = await groupFixture("RepOrdinary");
    await expectPeriodClosed(f.owner, f.oldRep);
    await expectPeriodClosed(f.owner, f.member);
    const [closures] = await h.sql<{ n: string }>(
      "SELECT count(*)::text AS n FROM vat_returns WHERE vat_group_id = $1",
      [f.groupId]
    );
    expect(closures.n).toBe("1");
  });

  it("fails closed for a legacy group return with no snapshot after the row is repointed", async () => {
    const f = await groupFixture("RepLegacy", { legacy: true });
    await h.sql("UPDATE vat_groups SET representative_company_id = $2 WHERE id = $1", [
      f.groupId,
      f.newRep,
    ]);
    const draft = await f.owner.as.post(`/api/companies/${f.member}/invoices`, {
      customerName: "Customer",
      placeOfSupplyEmirate: "dubai",
      date: "2026-05-10",
      supplyDate: "2026-05-10",
      currency: "AED",
      lines: [{ description: "Item", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(draft.status, draft.text).toBe(200);
    const issued = await f.owner.as.patch(`/api/invoices/${draft.body.id}/status`, {
      status: "sent",
    });
    expect(issued.status, issued.text).toBe(409);
    expect(issued.body.code).toBe("VAT_GROUP_MEMBERSHIP_VERIFICATION_REQUIRED");
  });
});
