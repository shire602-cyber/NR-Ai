/**
 * T-775: the read-only receipt autopilot VAT audit skips a receipt whose supplier is a fellow VAT
 * group member even when the receipt belongs to a non-representative member, and a receipt dated
 * before the registration date of a company outside a group.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

it("T-775: a non-representative member's intra-group receipt is skipped as intraGroup", async () => {
  const rep = await h.createTenant();
  const member = await h.createTenant();
  await h.sql(`UPDATE companies SET trn_vat_number = $2 WHERE id = $1`, [
    rep.company.id,
    "100200000000003",
  ]);
  await h.sql(`UPDATE companies SET trn_vat_number = $2 WHERE id = $1`, [
    member.company.id,
    "100200000000004",
  ]);
  const [group] = await h.sql<{ id: string }>(
    `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
     VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
    [rep.company.id, rep.user.id]
  );
  for (const c of [rep, member]) {
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      group.id,
      c.company.id,
    ]);
  }
  const ids = [rep.company.id, member.company.id].map((x) => x.toLowerCase()).sort();
  await h.sql(
    `INSERT INTO audit_logs (company_id, user_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, 'vat.group.upsert', 'vat_group', $3, $4)`,
    [
      rep.company.id,
      rep.user.id,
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

  const { loadVatAuditScope } = await import("../../server/tax/vat-engine");
  const { skipReasonOn201 } = await import("../../scripts/ops/receipt-autopilot-vat-queries");
  const cand = (companyId: string, supplierTrn: string) => ({
    companyId,
    receiptId: "r1",
    entryId: "e1",
    date: "2026-03-10",
    merchant: "Fellow member",
    currency: "AED",
    ledgerBookedFils: 10000,
    vat201RecoverableFils: 0,
    entrySource: "receipt",
    raw: {
      vatAmount: 100,
      currency: "AED",
      exchangeRate: 1,
      lines: null,
      baseCurrency: "AED",
      supplierTrn,
      reverseCharge: false,
    },
    periodLocked: false,
    vatReturnIds: [],
  });

  const scope = await loadVatAuditScope(member.company.id);
  expect(scope.eliminateTrns.has("100200000000003")).toBe(true);
  expect(await skipReasonOn201(cand(member.company.id, "100200000000003"), scope)).toBe(
    "intraGroup"
  );
  expect(await skipReasonOn201(cand(member.company.id, "100555555555555"), scope)).toBeNull();

  // A company outside any group: receipts before its registration date are skipped.
  const solo = await h.createTenant();
  await h.sql(`UPDATE companies SET tax_registration_date = '2026-04-01' WHERE id = $1`, [
    solo.company.id,
  ]);
  const soloScope = await loadVatAuditScope(solo.company.id);
  expect(soloScope.eliminateTrns.size).toBe(0);
  expect(await skipReasonOn201(cand(solo.company.id, "100555555555555"), soloScope)).toBe(
    "beforeRegistration"
  );
});
