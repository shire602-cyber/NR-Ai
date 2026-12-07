/**
 * T-729: when a bank match fails after posting a payment and the compensating reversal itself
 * fails with an unexpected error, the posted payment is orphaned. The apply must still rethrow the
 * original error, but also write a `bank.match_compensation_failed` audit row (company, line and
 * payment ids) and leave the line in `processing_review` (a person resolves it by unmatching).
 * The completion step is made to fail with a trigger on bank_transaction_matches; the reversal
 * failure is injected through the "invoices.reversePayment" service-registry seam.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { provide, resolve } from "../../server/platform/service-registry";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

describe("T-729 compensation failure", () => {
  it("audits the orphaned payment, flags the line, rethrows, and unmatch clears it", async () => {
    const t = await h.createTenant({ name: "T729" });
    const acct = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Main current",
      bankName: "Emirates NBD",
      currency: "AED",
    });
    expect(acct.status, acct.text).toBe(201);
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: acct.body.id,
      csvContent: ["Date,Description,Debit,Credit", "2026-10-18,ORPHAN LINE,,1050.00"].join("\n"),
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const [ln] = await h.sql<{ id: string }>(
      `SELECT id FROM bank_transactions WHERE company_id = $1`,
      [t.company.id]
    );
    const inv = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Orphan Customer LLC",
      date: "2026-10-01",
      dueDate: "2026-10-31",
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const st = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(st.status, st.text).toBe(200);

    const realReverse =
      resolve<(a: Record<string, unknown>) => Promise<unknown>>("invoices.reversePayment");
    provide(
      "invoices.reversePayment",
      async () => {
        throw new Error("simulated reversal outage");
      },
      { replace: true }
    );
    await h.sql(
      `CREATE OR REPLACE FUNCTION t729_fail() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'simulated completion failure'; END; $$ LANGUAGE plpgsql`
    );
    await h.sql(
      `CREATE TRIGGER t729_fail_trg BEFORE INSERT ON bank_transaction_matches
       FOR EACH ROW EXECUTE FUNCTION t729_fail()`
    );
    try {
      const r = await t.as.post(`${base(t)}/bank-statements/${ln.id}/match`, {
        matchedType: "invoice",
        matchedId: inv.body.id,
      });
      expect(r.status).toBeGreaterThanOrEqual(400); // the original error still propagates
    } finally {
      await h.sql(`DROP TRIGGER IF EXISTS t729_fail_trg ON bank_transaction_matches`);
      provide("invoices.reversePayment", realReverse, { replace: true });
    }

    const [posted] = await h.sql<{ id: string }>(
      `SELECT id FROM invoice_payments WHERE invoice_id = $1`,
      [inv.body.id]
    );
    expect(posted, "the orphaned payment is still there").toBeTruthy();

    const audits = await h.sql<{ details: string; resource_id: string }>(
      `SELECT details, resource_id FROM audit_logs
        WHERE company_id = $1 AND action = 'bank.match_compensation_failed'`,
      [t.company.id]
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].resource_id).toBe(ln.id);
    expect(audits[0].details).toContain(ln.id);
    expect(audits[0].details).toContain(posted.id);

    const [after] = await h.sql<{ matched_type: string | null; is_reconciled: boolean }>(
      `SELECT matched_type, is_reconciled FROM bank_transactions WHERE id = $1`,
      [ln.id]
    );
    expect(after.matched_type).toBe("processing_review");
    expect(after.is_reconciled).toBe(false);

    const retry = await t.as.post(`${base(t)}/bank-statements/${ln.id}/match`, {
      matchedType: "invoice",
      matchedId: inv.body.id,
    });
    expect(retry.status, retry.text).toBe(409);
    expect(retry.body.code).toBe("BANK_LINE_RECOVERY_REVIEW");

    // The existing unmatch path releases a processing_review line.
    const un = await t.as.delete(`${base(t)}/bank-statements/${ln.id}/match`, {});
    expect(un.status, un.text).toBe(200);
    const [cleared] = await h.sql<{ matched_type: string | null; match_status: string }>(
      `SELECT matched_type, match_status FROM bank_transactions WHERE id = $1`,
      [ln.id]
    );
    expect(cleared.matched_type).toBeNull();
    expect(cleared.match_status).toBe("unmatched");
  });
});
