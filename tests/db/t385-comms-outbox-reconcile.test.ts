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
});
