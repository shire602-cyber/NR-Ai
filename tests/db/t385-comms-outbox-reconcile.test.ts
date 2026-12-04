/**
 * T-385: client_communications rows logged 'queued' are settled from the email outbox outcome
 * (sent / failed), another company's row is untouched, and concurrent sends of the same content
 * across a minute boundary produce one outbox row (advisory lock).
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function nrClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

const commOf = async (companyId: string, outboxId: string) =>
  (
    await h.sql<{ status: string; sent_at: Date }>(
      `SELECT status, sent_at FROM client_communications
        WHERE company_id = $1 AND metadata LIKE $2`,
      [companyId, `%"outboxId":"${outboxId}"%`]
    )
  )[0];

async function queuedEmail(owner: Tenant, companyId: string, tag: string) {
  const r = await owner.as.post("/api/firm/comms/send-email", {
    companyId,
    recipientEmail: `${tag}-${randomUUID().slice(0, 8)}@example.com`,
    subject: `T385 ${tag}`,
    body: `Body ${tag}`,
  });
  expect(r.status, r.text).toBe(200);
  const [ob] = await h.sql<{ id: string; status: string }>(
    `SELECT id, status FROM email_outbox WHERE company_id = $1 AND subject = $2`,
    [companyId, `T385 ${tag}`]
  );
  return ob;
}

afterEach(async () => {
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

describe("T-385 comms outbox reconcile", () => {
  it("queued becomes sent after the outbox delivers; another company's row is untouched", async () => {
    const owner = await h.createTenant({ name: "T385 owner", firmRole: "firm_owner" });
    const a = await nrClient(owner, "T385 A LLC");
    const b = await nrClient(owner, "T385 B LLC");
    // No provider yet: both messages are held by the outbox and logged queued.
    const mailA = await queuedEmail(owner, a, "a");
    const mailB = await queuedEmail(owner, b, "b");
    expect((await commOf(a, mailA.id)).status).toBe("queued");
    expect((await commOf(b, mailB.id)).status).toBe("queued");

    const { setEmailTransportOverride, deliverOutboxMessage } = await import("../../server/outbox");
    setEmailTransportOverride({
      name: "test",
      send: async () => ({ providerMessageId: "t385-ok" }),
    });
    await h.sql(`UPDATE email_outbox SET status = 'queued' WHERE id = $1`, [mailA.id]);
    await deliverOutboxMessage(mailA.id);

    const afterA = await commOf(a, mailA.id);
    expect(afterA.status).toBe("sent");
    expect(Date.now() - new Date(afterA.sent_at).getTime()).toBeLessThan(60_000);
    expect((await commOf(b, mailB.id)).status).toBe("queued");
  });

  it("queued becomes failed when the outbox gives up (permanent failure)", async () => {
    const owner = await h.createTenant({ name: "T385 fail owner", firmRole: "firm_owner" });
    const a = await nrClient(owner, "T385 Fail LLC");
    const mail = await queuedEmail(owner, a, "fail");
    const { setEmailTransportOverride, deliverOutboxMessage, EmailTransportError } =
      await import("../../server/outbox");
    setEmailTransportOverride({
      name: "test",
      send: async () => {
        throw new EmailTransportError("rejected recipient", true);
      },
    });
    await h.sql(`UPDATE email_outbox SET status = 'queued' WHERE id = $1`, [mail.id]);
    await deliverOutboxMessage(mail.id);
    const [ob] = await h.sql<{ status: string }>(`SELECT status FROM email_outbox WHERE id = $1`, [
      mail.id,
    ]);
    expect(ob.status).toBe("dead");
    expect((await commOf(a, mail.id)).status).toBe("failed");
  });

  it("concurrent identical sends across a minute boundary create one outbox row", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const owner = await h.createTenant({ name: "T385 race owner", firmRole: "firm_owner" });
    const a = await nrClient(owner, "T385 Race LLC");
    const payload = {
      companyId: a,
      recipientEmail: `race-${randomUUID().slice(0, 8)}@example.com`,
      subject: "T385 race",
      body: "Same body",
    };
    const realNow = Date.now;
    let calls = 0;
    // Alternate the clock between two minute buckets so the idempotency keys differ.
    Date.now = () => realNow() + (calls++ % 2 === 0 ? 0 : 61_000);
    try {
      const rs = await Promise.all([
        owner.as.post("/api/firm/comms/send-email", payload),
        owner.as.post("/api/firm/comms/send-email", payload),
        owner.as.post("/api/firm/comms/send-email", payload),
      ]);
      for (const r of rs) expect(r.status, r.text).toBe(200);
    } finally {
      Date.now = realNow;
    }
    const rows = await h.sql(`SELECT 1 FROM email_outbox WHERE company_id = $1 AND subject = $2`, [
      a,
      "T385 race",
    ]);
    expect(rows).toHaveLength(1);
    const comms = await h.sql(
      `SELECT 1 FROM client_communications WHERE company_id = $1 AND subject = $2`,
      [a, "T385 race"]
    );
    expect(comms).toHaveLength(1);
  });

  it("a cross-tenant row carrying another company's outboxId is never touched", async () => {
    const owner = await h.createTenant({ name: "T385 xt owner", firmRole: "firm_owner" });
    const a = await nrClient(owner, "T385 XT A LLC");
    const b = await nrClient(owner, "T385 XT B LLC");
    const mailA = await queuedEmail(owner, a, "xta");
    const [bRow] = await h.sql<{ id: string }>(
      `INSERT INTO client_communications (company_id, user_id, channel, direction, recipient_email, subject, body, status, template_type, metadata)
       VALUES ($1, $2, 'email', 'outbound', 'x@example.com', 's', 'b', 'queued', 'custom', $3) RETURNING id`,
      [b, owner.user.id, JSON.stringify({ outboxId: mailA.id })]
    );
    const { setEmailTransportOverride, deliverOutboxMessage } = await import("../../server/outbox");
    setEmailTransportOverride({ name: "test", send: async () => ({ providerMessageId: "xt-ok" }) });
    await h.sql(`UPDATE email_outbox SET status = 'queued' WHERE id = $1`, [mailA.id]);
    await deliverOutboxMessage(mailA.id);
    expect((await commOf(a, mailA.id)).status).toBe("sent");
    const [after] = await h.sql<{ status: string }>(
      `SELECT status FROM client_communications WHERE id = $1`,
      [bRow.id]
    );
    expect(after.status).toBe("queued");
  });

  it("a bulk VAT reminder row goes queued -> sent once the outbox delivers", async () => {
    const owner = await h.createTenant({ name: "T385 bulk owner", firmRole: "firm_owner" });
    const a = await nrClient(owner, "T385 Bulk LLC");
    const email = `bulk-${randomUUID().slice(0, 8)}@example.com`;
    await h.sql("UPDATE companies SET contact_email = $1 WHERE id = $2", [email, a]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-01-01', '2026-03-31', now() + interval '3 days', 'draft', $2)`,
      [a, owner.user.id]
    );
    const r = await owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    expect(r.status, r.text).toBe(200);
    const [ob] = await h.sql<{ id: string; company_id: string | null }>(
      `SELECT id, company_id FROM email_outbox WHERE to_address = $1`,
      [email]
    );
    expect(ob.company_id).toBe(a);
    expect((await commOf(a, ob.id)).status).toBe("queued");
    const { setEmailTransportOverride, deliverOutboxMessage } = await import("../../server/outbox");
    setEmailTransportOverride({
      name: "test",
      send: async () => ({ providerMessageId: "bulk-ok" }),
    });
    await h.sql(`UPDATE email_outbox SET status = 'queued' WHERE id = $1`, [ob.id]);
    await deliverOutboxMessage(ob.id);
    expect((await commOf(a, ob.id)).status).toBe("sent");
  });

  it("webhook events: delivered -> delivered, then bounced -> failed; a late sent changes nothing", async () => {
    const owner = await h.createTenant({ name: "T385 hook owner", firmRole: "firm_owner" });
    const a = await nrClient(owner, "T385 Hook LLC");
    const mail = await queuedEmail(owner, a, "hook");
    const { setEmailTransportOverride, deliverOutboxMessage, applyProviderEvent } =
      await import("../../server/outbox");
    const { reconcileClientCommunication } = await import("../../server/outbox/comms-reconcile");
    setEmailTransportOverride({
      name: "test",
      send: async () => ({ providerMessageId: `hk-${mail.id}` }),
    });
    await h.sql(`UPDATE email_outbox SET status = 'queued' WHERE id = $1`, [mail.id]);
    await deliverOutboxMessage(mail.id);
    expect((await commOf(a, mail.id)).status).toBe("sent");

    await applyProviderEvent({ provider: "resend", outboxId: mail.id, type: "delivered" });
    expect((await commOf(a, mail.id)).status).toBe("delivered");
    await reconcileClientCommunication(mail.id, "sent");
    expect((await commOf(a, mail.id)).status).toBe("delivered");

    await applyProviderEvent({ provider: "resend", outboxId: mail.id, type: "bounced" });
    expect((await commOf(a, mail.id)).status).toBe("failed");
    await reconcileClientCommunication(mail.id, "sent");
    await reconcileClientCommunication(mail.id, "delivered");
    expect((await commOf(a, mail.id)).status).toBe("failed");
  });

  it("an enqueue failure logs a failed row and answers 200, not 500", async () => {
    const owner = await h.createTenant({ name: "T385 enq owner", firmRole: "firm_owner" });
    const a = await nrClient(owner, "T385 Enq LLC");
    await h.sql(
      `CREATE OR REPLACE FUNCTION t385_block_outbox() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 't385 forced enqueue failure'; END $$ LANGUAGE plpgsql`
    );
    await h.sql(
      `CREATE TRIGGER t385_block BEFORE INSERT ON email_outbox
       FOR EACH ROW WHEN (NEW.subject = 'T385 enqfail') EXECUTE FUNCTION t385_block_outbox()`
    );
    try {
      const r = await owner.as.post("/api/firm/comms/send-email", {
        companyId: a,
        recipientEmail: `enq-${randomUUID().slice(0, 8)}@example.com`,
        subject: "T385 enqfail",
        body: "Body enq",
      });
      expect(r.status, r.text).toBe(200);
      expect(r.body.success).toBe(false);
      expect(r.body.deliveryStatus).toBe("failed");
      const rows = await h.sql<{ status: string }>(
        `SELECT status FROM client_communications WHERE company_id = $1 AND subject = 'T385 enqfail'`,
        [a]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("failed");
      const ob = await h.sql(`SELECT 1 FROM email_outbox WHERE subject = 'T385 enqfail'`);
      expect(ob).toHaveLength(0);
    } finally {
      await h.sql(`DROP TRIGGER IF EXISTS t385_block ON email_outbox`);
    }
  });
});
