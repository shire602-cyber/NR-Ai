/**
 * C2 growth ledger, trust gaps closed: company classification, first-action producers (cash sale,
 * bill, bank reconciliation), offline NR and practice-agreement payments, refund / loss /
 * reactivation / correction and the monthly roll-forward.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const G = "/api/internal/growth";

async function svc() {
  return import("../../server/services/growth/activation-ledger");
}
async function sources() {
  return import("../../server/services/growth/payment-sources");
}

const at = (iso: string) => new Date(iso);

const payment = (companyId: string, ref: string, when: Date, source = "stripe") => ({
  idempotencyKey: `payment_cleared:${source}:${ref}`,
  eventType: "payment_cleared" as const,
  companyId,
  source,
  sourceRef: ref,
  occurredAt: when,
});
const action = (companyId: string, when: Date) => ({
  idempotencyKey: `first_action:${companyId}`,
  eventType: "first_eligible_action" as const,
  companyId,
  source: "invoice_issued",
  sourceRef: "inv-1",
  occurredAt: when,
});

async function activationRow(companyId: string) {
  const rows = await h.sql(`SELECT * FROM growth_entity_activations WHERE company_id = $1`, [
    companyId,
  ]);
  return rows[0] as
    | { status: string; cohort: string; activated_at: string; status_reason: string | null }
    | undefined;
}
async function eventCount(companyId: string, type?: string) {
  const rows = await h.sql(
    `SELECT 1 FROM growth_entity_events WHERE company_id = $1 ${type ? "AND event_type = $2" : ""}`,
    type ? [companyId, type] : [companyId]
  );
  return rows.length;
}
async function month(m: string) {
  const { countMonthlyActivations, computeRollForward } = await svc();
  const counts = await countMonthlyActivations(m);
  if (counts.state !== "ok") throw new Error("expected ok");
  return { counts, rf: await computeRollForward(m) };
}
async function adminTenant(name = "GrowthAdmin") {
  return h.createTenant({ name, isAdmin: true });
}

describe("C2 company classification", () => {
  it("[C2] a staff demo company that pays and issues never activates; reclassifying to production does", async () => {
    const { recordGrowthEvent } = await svc();
    const admin = await adminTenant("DemoAdmin");
    const demo = await h.createTenant({ name: "DemoCo" });
    const before = await month("2027-01");
    const set = await admin.as.post(`${G}/companies/${demo.company.id}/classification`, {
      classification: "staff_demo",
      reason: "sales demo tenant",
    });
    expect(set.status, set.text).toBe(200);
    expect(set.body).toMatchObject({
      classification: "staff_demo",
      previousClassification: "production",
      setBy: admin.user.id,
    });
    await recordGrowthEvent(payment(demo.company.id, "in_demo", at("2027-01-05T08:00:00Z")));
    const r = await recordGrowthEvent(action(demo.company.id, at("2027-01-06T08:00:00Z")));
    expect(r.activated).toBe(false);
    expect(await activationRow(demo.company.id)).toBeUndefined();
    const after = await month("2027-01");
    expect(after.counts.total).toBe(before.counts.total);
    expect(after.rf.total).toEqual(before.rf.total);
    // The evidence was kept; flipping to production derives the activation from it.
    expect(await eventCount(demo.company.id)).toBe(2);
    const back = await admin.as.post(`${G}/companies/${demo.company.id}/classification`, {
      classification: "production",
    });
    expect(back.status, back.text).toBe(200);
    expect((await activationRow(demo.company.id))?.status).toBe("active");
    expect((await month("2027-01")).counts.total).toBe(before.counts.total + 1);
  });

  it("[C2] reclassifying after activation soft-excludes it everywhere and keeps the evidence", async () => {
    const { recordGrowthEvent, listMonthlyActivations } = await svc();
    const admin = await adminTenant("ReclassAdmin");
    const t = await h.createTenant({ name: "ReclassCo" });
    const before = await month("2027-01");
    await recordGrowthEvent(payment(t.company.id, "in_reclass", at("2027-01-10T08:00:00Z")));
    await recordGrowthEvent(action(t.company.id, at("2027-01-11T08:00:00Z")));
    expect((await activationRow(t.company.id))?.status).toBe("active");
    const counted = await month("2027-01");
    expect(counted.counts.total).toBe(before.counts.total + 1);
    expect(counted.rf.total.newActivations).toBe(before.rf.total.newActivations + 1);

    const res = await admin.as.post(`${G}/companies/${t.company.id}/classification`, {
      classification: "sandbox",
    });
    expect(res.status, res.text).toBe(200);
    const row = await activationRow(t.company.id);
    expect(row?.status).toBe("excluded");
    expect(row?.status_reason).toBe("classification:sandbox");
    expect(await eventCount(t.company.id)).toBe(2);
    const after = await month("2027-01");
    expect(after.counts.total).toBe(before.counts.total);
    expect(after.rf.total).toEqual(before.rf.total);
    const drill = await listMonthlyActivations("2027-01");
    expect(drill.find((d) => d.companyId === t.company.id)).toBeUndefined();

    const got = await admin.as.get(`${G}/companies/${t.company.id}/classification`);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({
      classification: "sandbox",
      previousClassification: "production",
      setBy: admin.user.id,
    });
    expect(got.body.setAt).toBeTruthy();
    // A company with no row reads as production.
    const none = await h.createTenant({ name: "NoClass" });
    const def = await admin.as.get(`${G}/companies/${none.company.id}/classification`);
    expect(def.body.classification).toBe("production");
    // Bad value and unknown company.
    expect(
      (
        await admin.as.post(`${G}/companies/${none.company.id}/classification`, {
          classification: "vip",
        })
      ).status
    ).toBe(400);
    expect(
      (
        await admin.as.post(`${G}/companies/${randomUUID()}/classification`, {
          classification: "sandbox",
        })
      ).status
    ).toBe(404);
  });
});

describe("C2 first-action producers", () => {
  const payFor = async (companyId: string, ref: string) => {
    const { recordGrowthEvent } = await svc();
    await recordGrowthEvent(payment(companyId, ref, new Date("2020-01-01T00:00:00Z")));
  };

  it("[C2] cash-sale issue activates a paid company exactly once", async () => {
    const t = await h.createTenant({ name: "CashSaleCo" });
    await payFor(t.company.id, "in_cash");
    const bank = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Emirates NBD",
      bankName: "Emirates NBD",
    });
    expect(bank.status, bank.text).toBe(201);
    const sale = () =>
      t.as.post(`${base(t)}/cash-sales`, {
        date: "2026-11-10",
        placeOfSupplyEmirate: "dubai",
        paymentAccountId: bank.body.glAccountId,
        lines: [{ description: "Counter sale", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
      });
    expect((await sale()).status).toBe(201);
    expect((await sale()).status).toBe(201);
    const ev = await h.sql(
      `SELECT source FROM growth_entity_events WHERE company_id = $1 AND event_type = 'first_eligible_action'`,
      [t.company.id]
    );
    expect(ev).toEqual([{ source: "cash_sale_issued" }]);
    expect((await activationRow(t.company.id))?.status).toBe("active");
  });

  it("[C2] bill posting seam: first posted bill activates once; an imported bill does not count", async () => {
    const { recordBillPostedFirstAction } = await svc();
    const t = await h.createTenant({ name: "BillSeamCo" });
    await payFor(t.company.id, "in_bill_seam");
    const imported = { id: randomUUID(), company_id: t.company.id, origin: "import" };
    await recordBillPostedFirstAction(imported, null);
    expect(await eventCount(t.company.id, "first_eligible_action")).toBe(0);
    expect(await activationRow(t.company.id)).toBeUndefined();
    const first = { id: randomUUID(), company_id: t.company.id, origin: "manual" };
    await recordBillPostedFirstAction(first, null);
    await recordBillPostedFirstAction({ ...first, id: randomUUID() }, null);
    const ev = await h.sql(
      `SELECT source, source_ref FROM growth_entity_events WHERE company_id = $1 AND event_type = 'first_eligible_action'`,
      [t.company.id]
    );
    expect(ev).toEqual([{ source: "bill_posted", source_ref: first.id }]);
    expect((await activationRow(t.company.id))?.status).toBe("active");
  });

  // The approve route needs a second pooled connection while its ledger transaction is open, which
  // the single-session PGlite fallback cannot give (the same reason purchases-bills approve fails
  // there), so the route wiring only runs against native Postgres.
  it.skipIf(process.env.HARNESS_MODE !== "postgres")(
    "[C2] approving bills through the route: imported bill skipped, first real bill activates once",
    async () => {
      const t = await h.createTenant({ name: "BillRouteCo" });
      await payFor(t.company.id, "in_bill_route");
      const mk = async () => {
        const b = await t.as.post(`${base(t)}/bills`, {
          vendor_name: "Acme Hosting LLC",
          bill_number: `B-${randomUUID().slice(0, 6)}`,
          bill_date: "2026-11-15",
          due_date: "2026-12-15",
          line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
        });
        expect(b.status, b.text).toBe(200);
        return b.body.id as string;
      };
      const imported = await mk();
      await h.sql(`UPDATE vendor_bills SET origin = 'import' WHERE id = $1`, [imported]);
      expect((await t.as.post(`/api/bills/${imported}/approve`, {})).status).toBe(200);
      expect(await eventCount(t.company.id, "first_eligible_action")).toBe(0);
      const first = await mk();
      expect((await t.as.post(`/api/bills/${first}/approve`, {})).status).toBe(200);
      const second = await mk();
      expect((await t.as.post(`/api/bills/${second}/approve`, {})).status).toBe(200);
      const ev = await h.sql(
        `SELECT source_ref FROM growth_entity_events WHERE company_id = $1 AND event_type = 'first_eligible_action'`,
        [t.company.id]
      );
      expect(ev).toEqual([{ source_ref: first }]);
    }
  );

  it("[C2] first reconciled bank item activates once", async () => {
    const t = await h.createTenant({ name: "BankFirstCo" });
    await payFor(t.company.id, "in_bank");
    const ba = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Main current",
      bankName: "Emirates NBD",
      currency: "AED",
    });
    expect(ba.status, ba.text).toBe(201);
    const csv = [
      "Date,Description,Debit,Credit",
      "2026-10-05,LANDLORD RENT,7000.00,",
      "2026-10-06,OFFICE,300.00,",
    ].join("\n");
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: ba.body.id,
      csvContent: csv,
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const list = await t.as.get(
      `${base(t)}/bank-statements/transactions?bankAccountId=${ba.body.id}`
    );
    const accounts = await h.sql<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND code = '5000'`,
      [t.company.id]
    );
    expect(await eventCount(t.company.id, "first_eligible_action")).toBe(0);
    for (const l of list.body as Array<{ id: string }>) {
      const r = await t.as.post(`${base(t)}/bank-statements/${l.id}/create-entry`, {
        accountId: accounts[0].id,
      });
      expect(r.status, r.text).toBe(201);
    }
    const ev = await h.sql(
      `SELECT source FROM growth_entity_events WHERE company_id = $1 AND event_type = 'first_eligible_action'`,
      [t.company.id]
    );
    expect(ev).toEqual([{ source: "bank_reconciled" }]);
    expect((await activationRow(t.company.id))?.status).toBe("active");
  });
});

describe("C2 offline NR and practice-agreement payments", () => {
  it("[C2] offline NR payment plus an invoice activates once; replay does not double count", async () => {
    const { recordGrowthEvent } = await svc();
    const admin = await adminTenant("OfflineAdmin");
    const t = await h.createTenant({ name: "OfflineCo" });
    const other = await h.createTenant({ name: "OfflineOther" });
    const before = await month("2027-01");
    const body = {
      companyId: t.company.id,
      amountFils: 49_000,
      reference: "WIRE-2027-001",
      receivedDate: "2027-01-12",
    };
    const first = await admin.as.post(`${G}/payments/offline`, body);
    expect(first.status, first.text).toBe(201);
    expect(first.body.inserted).toBe(true);
    await recordGrowthEvent(action(t.company.id, at("2027-01-13T08:00:00Z")));
    expect((await activationRow(t.company.id))?.status).toBe("active");
    const replay = await admin.as.post(`${G}/payments/offline`, body);
    expect(replay.status, replay.text).toBe(200);
    expect(replay.body.inserted).toBe(false);
    expect(await eventCount(t.company.id, "payment_cleared")).toBe(1);
    expect((await month("2027-01")).counts.total).toBe(before.counts.total + 1);
    const stored = await h.sql(
      `SELECT amount_fils::int AS a, source, source_ref FROM growth_entity_events WHERE company_id = $1 AND event_type = 'payment_cleared'`,
      [t.company.id]
    );
    expect(stored).toEqual([{ a: 49_000, source: "offline_nr", source_ref: "WIRE-2027-001" }]);
    // The same reference for another company is refused, not silently attached.
    const reuse = await admin.as.post(`${G}/payments/offline`, {
      ...body,
      companyId: other.company.id,
    });
    expect(reuse.status).toBe(409);
    expect(await eventCount(other.company.id)).toBe(0);
    // Strict body: non-integer fils, zero, unknown field, bad date, unknown company.
    for (const bad of [
      { ...body, reference: "X1", amountFils: 490.5 },
      { ...body, reference: "X2", amountFils: 0 },
      { ...body, reference: "X3", amount: 490 },
      { ...body, reference: "X4", receivedDate: "2027-02-30" },
    ]) {
      expect((await admin.as.post(`${G}/payments/offline`, bad)).status).toBeGreaterThanOrEqual(
        400
      );
    }
    expect(
      (
        await admin.as.post(`${G}/payments/offline`, {
          ...body,
          reference: "X5",
          companyId: randomUUID(),
        })
      ).status
    ).toBe(404);
  });

  it("[C2] practice agreement naming 3 companies, 2 with first actions -> 2 activations; the firm itself none", async () => {
    const { recordGrowthEvent } = await svc();
    const admin = await adminTenant("PracticeAdmin");
    const c1 = await h.createTenant({ name: "PracC1" });
    const c2 = await h.createTenant({ name: "PracC2" });
    const c3 = await h.createTenant({ name: "PracC3" });
    const outsider = await h.createTenant({ name: "PracOutsider" });
    const [firm] = await h.sql<{ id: string }>(
      `INSERT INTO firms (name, slug, status) VALUES ('Practice Firm', $1, 'active') RETURNING id`,
      [`practice-firm-${Date.now()}`]
    );
    for (const c of [c1, c2, c3]) {
      await h.sql(
        `INSERT INTO engagements (company_id, firm_id, start_date) VALUES ($1, $2, now())`,
        [c.company.id, firm.id]
      );
    }
    const before = await month("2027-01");
    await recordGrowthEvent(action(c1.company.id, at("2027-01-14T08:00:00Z")));
    await recordGrowthEvent(action(c2.company.id, at("2027-01-14T08:00:00Z")));
    const body = {
      agreementReference: "AGR-2027-007",
      firmId: firm.id,
      companyIds: [c1.company.id, c2.company.id, c3.company.id],
      receivedDate: "2027-01-15",
    };
    const res = await admin.as.post(`${G}/practice-agreements/payments`, body);
    expect(res.status, res.text).toBe(201);
    expect(res.body.results).toHaveLength(3);
    expect((await activationRow(c1.company.id))?.status).toBe("active");
    expect((await activationRow(c2.company.id))?.status).toBe("active");
    expect(await activationRow(c3.company.id)).toBeUndefined();
    expect((await month("2027-01")).counts.total).toBe(before.counts.total + 2);
    // One payment event per named company, nothing for anyone else (including the firm's own books).
    const pays = await h.sql<{ company_id: string }>(
      `SELECT company_id FROM growth_entity_events WHERE event_type = 'payment_cleared' AND source = 'practice_agreement' AND source_ref = 'AGR-2027-007'`
    );
    expect(pays.map((p) => p.company_id).sort()).toEqual(
      [c1.company.id, c2.company.id, c3.company.id].sort()
    );
    expect(await eventCount(outsider.company.id)).toBe(0);
    // Replay collapses.
    const replay = await admin.as.post(`${G}/practice-agreements/payments`, body);
    expect(replay.status).toBe(201);
    expect(replay.body.results.every((r: { inserted: boolean }) => !r.inserted)).toBe(true);
    expect((await month("2027-01")).counts.total).toBe(before.counts.total + 2);
    // A company that is not the firm's client is refused before anything is written.
    const refused = await admin.as.post(`${G}/practice-agreements/payments`, {
      ...body,
      agreementReference: "AGR-2027-008",
      companyIds: [c1.company.id, outsider.company.id],
    });
    expect(refused.status).toBe(422);
    expect(await eventCount(outsider.company.id)).toBe(0);
  });
});

describe("C2 refunds, losses, reactivation and corrections", () => {
  it("[C2] a full refund of the only payment reverses the activation as a correction in the refund month", async () => {
    const { recordGrowthEvent } = await svc();
    const { recordPaymentRefundedSafe } = await sources();
    const t = await h.createTenant({ name: "RefundCo" });
    const apr = await month("2027-04");
    const may = await month("2027-05");
    await recordGrowthEvent(payment(t.company.id, "in_ref1", at("2027-04-05T08:00:00Z")));
    await recordGrowthEvent(action(t.company.id, at("2027-04-06T08:00:00Z")));
    expect((await activationRow(t.company.id))?.status).toBe("active");
    await recordPaymentRefundedSafe({
      companyId: t.company.id,
      source: "stripe",
      paymentRef: "in_ref1",
      occurredAt: at("2027-05-02T08:00:00Z"),
    });
    expect((await activationRow(t.company.id))?.status).toBe("reversed");
    const apr2 = await month("2027-04");
    const may2 = await month("2027-05");
    // April still shows the activation (no silent rewrite) ...
    expect(apr2.counts.total).toBe(apr.counts.total + 1);
    expect(apr2.rf.total.newActivations).toBe(apr.rf.total.newActivations + 1);
    // ... and May carries the correction.
    expect(may2.rf.total.corrections).toBe(may.rf.total.corrections + 1);
    expect(may2.rf.total.opening).toBe(may.rf.total.opening + 1);
    expect(may2.rf.total.closing).toBe(may.rf.total.closing);
    expect(may2.rf.total.newActivations).toBe(may.rf.total.newActivations);
  });

  it("[C2] refunding one of two payments keeps the entity active; an unrelated refund changes nothing", async () => {
    const { recordGrowthEvent } = await svc();
    const { recordPaymentRefundedSafe } = await sources();
    const t = await h.createTenant({ name: "TwoPayCo" });
    await recordGrowthEvent(payment(t.company.id, "in_a", at("2027-04-05T08:00:00Z")));
    await recordGrowthEvent(payment(t.company.id, "in_b", at("2027-04-20T08:00:00Z")));
    await recordGrowthEvent(action(t.company.id, at("2027-04-06T08:00:00Z")));
    await recordPaymentRefundedSafe({
      companyId: t.company.id,
      source: "stripe",
      paymentRef: "in_a",
      occurredAt: at("2027-05-03T08:00:00Z"),
    });
    await recordPaymentRefundedSafe({
      companyId: t.company.id,
      source: "stripe",
      paymentRef: "in_never_paid",
      occurredAt: at("2027-05-04T08:00:00Z"),
    });
    expect((await activationRow(t.company.id))?.status).toBe("active");
    // Refunding the second one now leaves no live payment: reversed.
    await recordPaymentRefundedSafe({
      companyId: t.company.id,
      source: "stripe",
      paymentRef: "in_b",
      occurredAt: at("2027-05-05T08:00:00Z"),
    });
    expect((await activationRow(t.company.id))?.status).toBe("reversed");
  });

  it("[C2] lost then paid again is a reactivation; new stays 1 and replays collapse", async () => {
    const { recordGrowthEvent } = await svc();
    const { recordEntityLostSafe } = await sources();
    const t = await h.createTenant({ name: "LostCo" });
    const jun = await month("2027-06");
    const jul = await month("2027-07");
    await recordGrowthEvent(payment(t.company.id, "in_l1", at("2027-06-01T08:00:00Z")));
    await recordGrowthEvent(action(t.company.id, at("2027-06-02T08:00:00Z")));
    const lost = {
      companyId: t.company.id,
      source: "stripe",
      sourceRef: "sub_l1",
      occurredAt: at("2027-06-20T08:00:00Z"),
    };
    await recordEntityLostSafe(lost);
    await recordEntityLostSafe(lost);
    expect((await activationRow(t.company.id))?.status).toBe("lost");
    // Nothing more counts until a payment arrives after the loss.
    expect((await month("2027-06")).rf.total.lost).toBe(jun.rf.total.lost + 1);
    await recordGrowthEvent(payment(t.company.id, "in_l2", at("2027-07-03T08:00:00Z")));
    await recordGrowthEvent(payment(t.company.id, "in_l2", at("2027-07-03T08:00:00Z")));
    expect((await activationRow(t.company.id))?.status).toBe("active");
    const rows = await h.sql(`SELECT 1 FROM growth_entity_activations WHERE company_id = $1`, [
      t.company.id,
    ]);
    expect(rows).toHaveLength(1);
    expect(await eventCount(t.company.id, "entity_reactivated")).toBe(1);
    const jun2 = await month("2027-06");
    const jul2 = await month("2027-07");
    expect(jun2.counts.total).toBe(jun.counts.total + 1);
    expect(jul2.counts.total).toBe(jul.counts.total); // never a second "new"
    expect(jul2.rf.total.newActivations).toBe(jul.rf.total.newActivations);
    expect(jul2.rf.total.reactivated).toBe(jul.rf.total.reactivated + 1);
  });

  it("[C2] admin correction reverses an activation with a reason; non-admins cannot", async () => {
    const { recordGrowthEvent } = await svc();
    const admin = await adminTenant("CorrAdmin");
    const t = await h.createTenant({ name: "CorrCo" });
    await recordGrowthEvent(payment(t.company.id, "in_c1", at("2027-04-05T08:00:00Z")));
    await recordGrowthEvent(action(t.company.id, at("2027-04-06T08:00:00Z")));
    const url = `${G}/companies/${t.company.id}/corrections`;
    expect((await admin.as.post(url, { reference: "C-1" })).status).toBe(400); // reason required
    expect([403, 404]).toContain(
      (await t.as.post(url, { reference: "C-1", reason: "owner tries it" })).status
    );
    const ok = await admin.as.post(url, {
      reference: "C-1",
      reason: "Duplicate of tenant X, not a real activation",
      effectiveDate: "2027-05-10",
    });
    expect(ok.status, ok.text).toBe(201);
    expect((await activationRow(t.company.id))?.status).toBe("reversed");
    expect((await admin.as.post(url, { reference: "C-1", reason: "same again" })).status).toBe(200);
    const evs = await h.sql(
      `SELECT reason, source FROM growth_entity_events WHERE company_id = $1 AND event_type = 'correction'`,
      [t.company.id]
    );
    expect(evs).toEqual([
      { reason: "Duplicate of tenant X, not a real activation", source: "admin" },
    ]);
  });

  it("[C2] Stripe: invoice.paid, full charge.refunded reverses; subscription deleted marks the entity lost", async () => {
    const { recordGrowthEvent } = await svc();
    const { handleWebhookEvent } = await import("../../server/services/stripe.service");
    const refunded = await h.createTenant({ name: "StripeRefundCo" });
    const lost = await h.createTenant({ name: "StripeLostCo" });
    const sub = `sub_${randomUUID()}`;
    await h.sql(
      `UPDATE subscriptions SET stripe_customer_id = 'cus_refund' WHERE company_id = $1`,
      [refunded.company.id]
    );
    await h.sql(
      `UPDATE subscriptions SET stripe_customer_id = 'cus_lost', stripe_subscription_id = $2, status = 'active' WHERE company_id = $1`,
      [lost.company.id, sub]
    );
    const deliver = (type: string, object: object, created: number) =>
      handleWebhookEvent({ id: `evt_${randomUUID()}`, type, created, data: { object } } as never);
    const paidAt = Math.floor(at("2027-08-05T08:00:00Z").getTime() / 1000);
    const paid = (id: string, customer: string) => ({
      id,
      customer,
      total: 10_500,
      amount_paid: 10_500,
      currency: "aed",
      total_discount_amounts: [],
      status_transitions: { paid_at: paidAt },
    });
    await deliver("invoice.paid", paid("in_s1", "cus_refund"), paidAt);
    await deliver("invoice.paid", paid("in_s2", "cus_lost"), paidAt);
    await recordGrowthEvent(action(refunded.company.id, at("2027-08-06T08:00:00Z")));
    await recordGrowthEvent(action(lost.company.id, at("2027-08-06T08:00:00Z")));
    expect((await activationRow(refunded.company.id))?.status).toBe("active");
    expect((await activationRow(lost.company.id))?.status).toBe("active");
    const stored = await h.sql(
      `SELECT amount_fils::int AS a FROM growth_entity_events WHERE company_id = $1 AND event_type = 'payment_cleared'`,
      [refunded.company.id]
    );
    expect(stored).toEqual([{ a: 10_500 }]);

    // A partial refund (refunded=false) is ignored; the full one reverses.
    const refundAt = Math.floor(at("2027-09-02T08:00:00Z").getTime() / 1000);
    await deliver(
      "charge.refunded",
      { id: "ch_1", invoice: "in_s1", refunded: false, amount_refunded: 500 },
      refundAt
    );
    expect((await activationRow(refunded.company.id))?.status).toBe("active");
    await deliver(
      "charge.refunded",
      { id: "ch_1", invoice: "in_s1", refunded: true, amount_refunded: 10_500 },
      refundAt
    );
    expect((await activationRow(refunded.company.id))?.status).toBe("reversed");

    await deliver(
      "customer.subscription.deleted",
      {
        id: sub,
        customer: "cus_lost",
        status: "canceled",
        metadata: { companyId: lost.company.id },
        ended_at: Math.floor(at("2027-09-10T08:00:00Z").getTime() / 1000),
      },
      refundAt
    );
    expect((await activationRow(lost.company.id))?.status).toBe("lost");
    expect(await eventCount(lost.company.id, "entity_lost")).toBe(1);
  });
});

describe("C2 monthly roll-forward", () => {
  it("[C2] opening + new + reactivated - lost - corrections = closing across two months", async () => {
    const { recordGrowthEvent } = await svc();
    const { recordEntityLostSafe } = await sources();
    const a = await h.createTenant({ name: "RollA" });
    const b = await h.createTenant({ name: "RollB" });
    const c = await h.createTenant({ name: "RollC" });
    const m1 = "2027-10";
    const m2 = "2027-11";
    const b1 = (await month(m1)).rf.total;
    const b2 = (await month(m2)).rf.total;
    // October: A and B activate.
    for (const [t, ref] of [
      [a, "in_roll_a"],
      [b, "in_roll_b"],
    ] as const) {
      await recordGrowthEvent(payment(t.company.id, ref, at("2027-10-05T08:00:00Z")));
      await recordGrowthEvent(action(t.company.id, at("2027-10-06T08:00:00Z")));
    }
    // November: B lost, A lost then pays again, C activates.
    await recordEntityLostSafe({
      companyId: b.company.id,
      source: "stripe",
      sourceRef: "sub_rb",
      occurredAt: at("2027-11-03T08:00:00Z"),
    });
    await recordEntityLostSafe({
      companyId: a.company.id,
      source: "stripe",
      sourceRef: "sub_ra",
      occurredAt: at("2027-11-04T08:00:00Z"),
    });
    await recordGrowthEvent(payment(a.company.id, "in_roll_a2", at("2027-11-20T08:00:00Z")));
    await recordGrowthEvent(payment(c.company.id, "in_roll_c", at("2027-11-08T08:00:00Z")));
    await recordGrowthEvent(action(c.company.id, at("2027-11-09T08:00:00Z")));

    const r1 = (await month(m1)).rf;
    const r2 = (await month(m2)).rf;
    const line = (x: typeof r1.total) =>
      x.opening + x.newActivations + x.reactivated - x.lost - x.corrections;
    for (const cohortLine of [r1.new, r1.adoption, r1.total, r2.new, r2.adoption, r2.total]) {
      expect(cohortLine.closing).toBe(line(cohortLine));
    }
    expect(r1.total.newActivations - b1.newActivations).toBe(2);
    expect(r1.total.closing - b1.closing).toBe(2);
    expect(r2.total.opening).toBe(r1.total.closing); // the months chain
    expect(r2.total.opening - b2.opening).toBe(2);
    expect(r2.total.newActivations - b2.newActivations).toBe(1);
    expect(r2.total.reactivated - b2.reactivated).toBe(1);
    expect(r2.total.lost - b2.lost).toBe(2);
    expect(r2.total.closing - b2.closing).toBe(2);
    // Everyone in this test is a "new" cohort company.
    expect(r2.adoption).toEqual((await month(m2)).rf.adoption);

    // The same shape through the admin endpoint (backward compatible keys kept).
    const admin = await adminTenant("RollAdmin");
    const res = await admin.as.get(`${G}/activations?month=${m2}`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.counts.state).toBe("ok");
    expect(Array.isArray(res.body.activations)).toBe(true);
    expect(res.body.rollForward.month).toBe(m2);
    expect(res.body.rollForward.total.closing).toBe(r2.total.closing);
  });
});

describe("C2 admin gate on the new endpoints", () => {
  it("[C2] customers get 403/404 and anonymous gets 401 on every new endpoint", async () => {
    const owner = await h.createTenant({ name: "GateOwner" });
    const cid = owner.company.id;
    const calls: Array<[string, string, object?]> = [
      ["get", `${G}/companies/${cid}/classification`],
      ["post", `${G}/companies/${cid}/classification`, { classification: "sandbox" }],
      ["post", `${G}/companies/${cid}/corrections`, { reference: "R", reason: "because" }],
      [
        "post",
        `${G}/payments/offline`,
        { companyId: cid, amountFils: 100, reference: "G-1", receivedDate: "2027-01-01" },
      ],
      [
        "post",
        `${G}/practice-agreements/payments`,
        { agreementReference: "G-2", companyIds: [cid], receivedDate: "2027-01-01" },
      ],
    ];
    for (const [method, url, body] of calls) {
      const anon = await (h.anon as any)[method](url, body);
      // Anonymous reads are 401; anonymous POSTs may be stopped by the CSRF check (403) before auth.
      expect(method === "get" ? [401] : [401, 403], `anon ${method} ${url}`).toContain(anon.status);
      const own = await (owner.as as any)[method](url, body);
      expect([403, 404], `owner ${method} ${url}`).toContain(own.status);
    }
    expect(await eventCount(cid)).toBe(0);
    const row = await h.sql(`SELECT 1 FROM growth_company_classifications WHERE company_id = $1`, [
      cid,
    ]);
    expect(row).toHaveLength(0);
  });
});
