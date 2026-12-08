/**
 * T-652: a gateway event whose run crashed after claiming it ('processing') is reclaimable once
 * its lease (received_at) has expired, and completes the payment exactly once.
 */
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const SECRET = "whsec_test_t652";

function enableStripe() {
  process.env.STRIPE_SECRET_KEY = "sk_test_t652";
  process.env.INVOICE_PAYMENTS_ENABLED = "true";
  process.env.STRIPE_INVOICE_WEBHOOK_SECRET = SECRET;
}

afterEach(async () => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.INVOICE_PAYMENTS_ENABLED;
  delete process.env.STRIPE_INVOICE_WEBHOOK_SECRET;
  const { setStripeFetch } = await import("../../server/services/payments");
  setStripeFetch(null);
});

const calls: Array<{ url: string; body?: string }> = [];
async function mockStripe(feeFils = 320) {
  const { setStripeFetch } = await import("../../server/services/payments");
  calls.length = 0;
  setStripeFetch(async (url, init) => {
    calls.push({ url, body: init.body });
    if (url.endsWith("/checkout/sessions")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `cs_test_${Math.random().toString(36).slice(2)}`,
          url: "https://checkout.stripe.com/c/pay/cs_test",
        }),
      };
    }
    if (url.includes("/payment_intents/")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          latest_charge: { balance_transaction: { fee: feeFils, currency: "aed" } },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: "not mocked" } }) };
  });
}

async function issuedInvoice(t: Tenant, date = dubaiToday()) {
  const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Card Payer LLC",
    email: "payer@card.example",
  });
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    contactId: c.body.id,
    date,
    lines: [{ description: "Subscription", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body as { id: string; number: string };
}

async function signedEvent(
  linkId: string,
  sessionId: string,
  eventId = "evt_test_1",
  amount = 105000
) {
  const { signStripePayload } = await import("../../server/services/payments");
  const payload = JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        payment_status: "paid",
        amount_total: amount,
        currency: "aed",
        payment_intent: "pi_test_123",
        client_reference_id: linkId,
        metadata: { payment_link_id: linkId },
      },
    },
  });
  return { payload, signature: signStripePayload(payload, SECRET) };
}

async function setup(feeFils = 0, invoiceDate?: string) {
  enableStripe();
  await mockStripe(feeFils);
  const t = await h.createTenant();
  const inv = await issuedInvoice(t, invoiceDate);
  const share = await t.as.post(`/api/invoices/${inv.id}/share`);
  const checkout = await h.anon.post(`/api/portal/public-invoices/${share.body.token}/pay`, {});
  expect(checkout.status, checkout.text).toBe(200);
  const [link] = await h.sql(
    `SELECT id, provider_session_id FROM payment_links WHERE invoice_id = $1`,
    [inv.id]
  );
  const eventId = `evt_t652_${Math.random().toString(36).slice(2)}`;
  const evt = await signedEvent(link.id, link.provider_session_id, eventId);
  const post = () =>
    h.anon.post("/api/webhooks/invoice-payments/stripe", undefined, {
      raw: evt.payload,
      headers: { "Content-Type": "application/json", "Stripe-Signature": evt.signature },
    });
  return { t, inv, link, post, eventId };
}
const paymentRows = (invId: string) =>
  h.sql(`SELECT id, reference FROM invoice_payments WHERE invoice_id = $1`, [invId]);
const crash = async (linkId: string, eventId: string, ageMinutes: number) => {
  await h.sql(
    `UPDATE payment_gateway_events SET outcome = 'processing',
       received_at = now() - ($1::int * interval '1 minute') WHERE event_id = $2`,
    [ageMinutes, eventId]
  );
  await h.sql(`UPDATE payment_links SET status = 'processing' WHERE id = $1`, [linkId]);
};

describe("T-652 payment gateway event lease", () => {
  it("a stale processing event is reclaimed and records the payment exactly once", async () => {
    const { inv, link, post, eventId } = await setup();
    await h.sql(
      `INSERT INTO payment_gateway_events (provider, event_id, type, outcome, received_at)
       VALUES ('stripe', $1, 'checkout.session.completed', 'processing',
               now() - interval '30 minutes')`,
      [eventId]
    );
    await h.sql(`UPDATE payment_links SET status = 'processing' WHERE id = $1`, [link.id]);
    const retry = await post();
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body.status).toBe("processed");
    expect((await paymentRows(inv.id)).length).toBe(1);
    const [row] = await h.sql(`SELECT status FROM payment_links WHERE id = $1`, [link.id]);
    expect(row.status).toBe("paid");
    const again = await post();
    expect(again.body.status).toBe("duplicate");
    expect((await paymentRows(inv.id)).length).toBe(1);
  });

  it("a payment recorded before the crash is linked, not recorded twice", async () => {
    const { inv, link, post, eventId } = await setup();
    expect((await post()).body.status).toBe("processed");
    const [before] = await paymentRows(inv.id);
    await crash(link.id, eventId, 30);
    await h.sql(
      `UPDATE payment_links SET invoice_payment_id = NULL, paid_at = NULL WHERE id = $1`,
      [link.id]
    );
    const retry = await post();
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body.status).toBe("processed");
    expect(retry.body.paymentId).toBe(before.id);
    const rows = await paymentRows(inv.id);
    expect(rows.length).toBe(1);
    const [row] = await h.sql(
      `SELECT status, invoice_payment_id FROM payment_links WHERE id = $1`,
      [link.id]
    );
    expect(row.status).toBe("paid");
    expect(row.invoice_payment_id).toBe(before.id);
  });

  it("a fresh processing event is not reclaimed: 503 with Retry-After, nothing posted", async () => {
    const { inv, link, post, eventId } = await setup();
    await h.sql(
      `INSERT INTO payment_gateway_events (provider, event_id, type, outcome)
       VALUES ('stripe', $1, 'checkout.session.completed', 'processing')`,
      [eventId]
    );
    const res = await post();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect((await paymentRows(inv.id)).length).toBe(0);
    const [ev] = await h.sql(`SELECT outcome FROM payment_gateway_events WHERE event_id = $1`, [
      eventId,
    ]);
    expect(ev.outcome).toBe("processing");
    const [l] = await h.sql(`SELECT status FROM payment_links WHERE id = $1`, [link.id]);
    expect(l.status).not.toBe("paid");
  });

  it("a reclaim after a crash that left the link paid but the event unfinished posts nothing more", async () => {
    const { inv, link, post, eventId } = await setup();
    expect((await post()).body.status).toBe("processed");
    await h.sql(
      `UPDATE payment_gateway_events SET outcome = 'processing',
         received_at = now() - interval '30 minutes' WHERE event_id = $1`,
      [eventId]
    );
    const retry = await post();
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body.status).toBe("processed");
    expect((await paymentRows(inv.id)).length).toBe(1);
    const [row] = await h.sql(`SELECT status FROM payment_links WHERE id = $1`, [link.id]);
    expect(row.status).toBe("paid");
  });

  it("a reclaim with a gateway fee books exactly one fee journal", async () => {
    const { t, inv, link, post, eventId } = await setup(320);
    expect((await post()).body.status).toBe("processed");
    await crash(link.id, eventId, 30);
    await h.sql(
      `UPDATE payment_links SET invoice_payment_id = NULL, paid_at = NULL WHERE id = $1`,
      [link.id]
    );
    const retry = await post();
    expect(retry.body.status).toBe("processed");
    expect((await paymentRows(inv.id)).length).toBe(1);
    const fees = await h.sql(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source = 'payment_gateway_fee'`,
      [t.company.id]
    );
    expect(fees.length).toBe(1);
  });

  it("a payment that was recorded and then reversed is not re-posted; the event is left for review", async () => {
    const { t, inv, link, post, eventId } = await setup();
    expect((await post()).body.status).toBe("processed");
    const [pay] = await paymentRows(inv.id);
    await h.sql(
      `INSERT INTO invoice_payments (invoice_id, company_id, amount, date, method, reference, created_by)
       VALUES ($1, $2, -1050, now(), 'payment_reversal', $3, $4)`,
      [inv.id, t.company.id, pay.id, t.user.id]
    );
    const receiptsBefore = await h.sql(
      `SELECT id FROM email_outbox WHERE category = 'payment_receipt' AND related_entity_id = $1`,
      [inv.id]
    );
    await crash(link.id, eventId, 30);
    const retry = await post();
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body.status).toBe("needs_review");
    expect((await paymentRows(inv.id)).length).toBe(2);
    const [row] = await h.sql(`SELECT status FROM payment_links WHERE id = $1`, [link.id]);
    expect(row.status).toBe("processing");
    const [ev] = await h.sql(`SELECT outcome FROM payment_gateway_events WHERE event_id = $1`, [
      eventId,
    ]);
    expect(ev.outcome).toBe("needs_review");
    const receiptsAfter = await h.sql(
      `SELECT id FROM email_outbox WHERE category = 'payment_receipt' AND related_entity_id = $1`,
      [inv.id]
    );
    expect(receiptsAfter.length).toBe(receiptsBefore.length);
    // T-725: the company's staff are told, once per link and gateway reference.
    const held = await h.sql(
      `SELECT user_id, priority, action_url, event_key FROM notifications
        WHERE company_id = $1 AND event_key LIKE $2`,
      [t.company.id, `payment.needs_review:${link.id}:%`]
    );
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((n: { priority: string }) => n.priority === "urgent")).toBe(true);
    expect(held[0].action_url).toBe(`/invoices?open=${inv.id}`);
    // A second delivery of the same event does not notify again.
    await crash(link.id, eventId, 30);
    expect((await post()).body.status).toBe("needs_review");
    const heldAgain = await h.sql(
      `SELECT id FROM notifications WHERE company_id = $1 AND event_key LIKE $2`,
      [t.company.id, `payment.needs_review:${link.id}:%`]
    );
    expect(heldAgain.length).toBe(held.length);
  });

  it("a stalled run that resumes after its event was reclaimed does not record a second payment", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { inv, post, eventId } = await setup();
    const { registerInvoicePaymentService } =
      await import("../../server/services/invoice-payment.service");
    registerInvoicePaymentService();
    const { resolve, provide } = await import("../../server/platform/service-registry");
    const real = resolve<(input: unknown) => Promise<unknown>>("invoices.recordPayment");
    let entered!: () => void;
    const stalled = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    provide(
      "invoices.recordPayment",
      (async (input: unknown) => {
        if (first) {
          first = false;
          entered();
          await gate;
        }
        return real(input);
      }) as never,
      { replace: true }
    );
    try {
      const runA = post();
      await stalled;
      // Run A holds the invoice lock and has not committed; its lease expires.
      await h.sql(
        `UPDATE payment_gateway_events SET received_at = now() - interval '30 minutes'
          WHERE event_id = $1`,
        [eventId]
      );
      const runB = post();
      await new Promise((r) => setTimeout(r, 500));
      release();
      const [a, b] = await Promise.all([runA, runB]);
      expect(a.status, a.text).toBe(200);
      expect(b.status, b.text).toBe(200);
      expect((await paymentRows(inv.id)).length).toBe(1);
      const journals = await h.sql(
        `SELECT je.id FROM journal_entries je JOIN invoice_payments ip ON ip.journal_entry_id = je.id
          WHERE ip.invoice_id = $1`,
        [inv.id]
      );
      expect(journals.length).toBe(1);
    } finally {
      provide("invoices.recordPayment", real as never, { replace: true });
    }
  });

  async function writeOff(t: Tenant, invId: string, amount?: number) {
    const r = await t.as.post(`/api/companies/${t.company.id}/invoices/${invId}/write-off`, {
      date: dubaiToday(),
      reason: "Insolvency",
      ...(amount ? { amount } : {}),
    });
    expect(r.status, r.text).toBe(201);
  }
  const glNet = async (t: Tenant, code: string) =>
    Number(
      (
        await h.sql<{ n: string }>(
          `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS n FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
            WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
          [t.company.id, code]
        )
      )[0].n
    );

  it("a fully written-off invoice paid online reinstates and records one payment; a replay posts nothing", async () => {
    const { t, inv, post } = await setup();
    await writeOff(t, inv.id);
    expect((await h.sql(`SELECT status FROM invoices WHERE id = $1`, [inv.id]))[0].status).toBe(
      "paid"
    );
    const res = await post();
    expect(res.status, res.text).toBe(200);
    expect(res.body.status).toBe("processed");
    const methods = await h.sql<{ method: string }>(
      `SELECT method FROM invoice_payments WHERE invoice_id = $1 ORDER BY method`,
      [inv.id]
    );
    expect(methods.filter((m) => m.method === "online").length).toBe(1);
    expect(methods.some((m) => m.method.includes("reinstat"))).toBe(true);
    expect((await h.sql(`SELECT status FROM invoices WHERE id = $1`, [inv.id]))[0].status).toBe(
      "paid"
    );
    const before = (await paymentRows(inv.id)).length;
    const journalsBefore = (
      await h.sql(`SELECT id FROM journal_entries WHERE company_id = $1`, [t.company.id])
    ).length;
    const replay = await post();
    expect(replay.status).toBe(200);
    expect(replay.body.status).toBe("duplicate");
    expect((await paymentRows(inv.id)).length).toBe(before);
    expect(
      (await h.sql(`SELECT id FROM journal_entries WHERE company_id = $1`, [t.company.id])).length
    ).toBe(journalsBefore);
  });

  it("a partly written-off invoice paid in full online reinstates the write-off and recovers the bad debt", async () => {
    const { t, inv, post } = await setup();
    await writeOff(t, inv.id, 400);
    const badDebtBefore = await glNet(t, "5120");
    const res = await post();
    expect(res.status, res.text).toBe(200);
    expect(res.body.status).toBe("processed");
    const rows = await h.sql<{ method: string }>(
      `SELECT method FROM invoice_payments WHERE invoice_id = $1`,
      [inv.id]
    );
    expect(rows.filter((m) => m.method === "online").length).toBe(1);
    expect(rows.some((m) => m.method.includes("reinstat"))).toBe(true);
    expect(await glNet(t, "1040")).toBe(0);
    // Reinstating reverses the bad-debt expense the write-off booked.
    expect(badDebtBefore).toBe(400);
    expect(await glNet(t, "5120")).toBe(0);
  });
});

describe("T-727 online payment of a written-off invoice with VAT relief claimed", () => {
  it("records one payment, reinstates the write-off and reverses the relief after the drain", async () => {
    const { t, inv, post } = await setup(0, "2026-01-10");
    const wo = await t.as.post(`/api/companies/${t.company.id}/invoices/${inv.id}/write-off`, {
      date: "2026-08-18",
      reason: "Insolvency",
    });
    expect(wo.status, wo.text).toBe(201);
    const claim = await t.as.post(`/api/companies/${t.company.id}/vat/bad-debt-relief`, {
      invoiceId: inv.id,
      claimDate: "2026-08-20",
      writtenOff: true,
      customerNotified: true,
      customerNotifiedAt: "2026-08-19",
    });
    expect(claim.status, claim.text).toBe(201);

    const res = await post();
    expect(res.status, res.text).toBe(200);
    expect(res.body.status).toBe("processed");
    const { drainDomainEvents } = await import("../../server/platform/domain-events");
    await drainDomainEvents();

    const rows = await h.sql<{ method: string; amount: string }>(
      `SELECT method, amount::text FROM invoice_payments WHERE invoice_id = $1 ORDER BY created_at, id`,
      [inv.id]
    );
    // The reinstatement and the online payment share one tx (equal created_at, random id), so
    // compare order-independently.
    expect(rows.map((r) => `${r.method}:${Number(r.amount)}`).sort()).toEqual(
      ["online:1050", "write_off:1050", "write_off_reinstatement:-1050"].sort()
    );
    const [claimRow] = await h.sql<{ status: string; reversal_entry_id: string | null }>(
      `SELECT status, reversal_entry_id FROM bad_debt_relief_claims WHERE id = $1`,
      [claim.body.id]
    );
    expect(claimRow.status).not.toBe("active");
    expect(claimRow.reversal_entry_id).toBeTruthy();
  });
});
