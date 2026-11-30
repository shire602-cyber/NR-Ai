/**
 * T-119: a client's mail must never be routed to the wrong company.
 *
 * client_email_sources is unique only on (firm_id, sender_email) and firm_id is the staff user's
 * id, so two staff members could map one sender address to two different companies and
 * matchSenderToCompany silently took the first row.
 *   - creating or reactivating a mapping is refused with 409 EMAIL_SOURCE_CONFLICT when any staff
 *     member of the firm already maps that sender (trimmed, case-insensitive) to another client;
 *   - repeating the same sender -> same company mapping is idempotent;
 *   - a mapping outside the firm's client set neither conflicts nor is revealed;
 *   - legacy rows that already conflict leave the mail unrouted instead of picking one.
 */
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

// The poll route reads the mailbox through getEmailIntakeSource(); serve a fixed message.
const mailbox = vi.hoisted(() => ({ messages: [] as any[] }));
vi.mock("../../server/services/email-intake-provider", async (orig) => ({
  ...(await orig<typeof import("../../server/services/email-intake-provider")>()),
  getEmailIntakeSource: () => ({
    name: "test",
    configured: true,
    fetchNewMessages: async () => mailbox.messages,
  }),
}));

const h = useHarness();
const TRN = "100000000000003";

async function createClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: TRN });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

async function sourcesFor(sender: string) {
  return h.sql<{ company_id: string; firm_id: string }>(
    "SELECT company_id, firm_id FROM client_email_sources WHERE lower(trim(sender_email)) = $1",
    [sender]
  );
}

describe("[T-119] email intake sender mappings cannot conflict", () => {
  it("a second staff member mapping the same sender to another client gets 409", async () => {
    const a = await h.createTenant({ name: "T119A", firmRole: "firm_owner" });
    const b = await h.createTenant({ name: "T119B", firmRole: "firm_owner" });
    const c1 = await createClient(a, "T119 Client One LLC");
    const c2 = await createClient(a, "T119 Client Two LLC");
    const sender = "x-conflict@client.com";

    const first = await a.as.post("/api/firm/email-intake/sources", {
      companyId: c1.id,
      senderEmail: sender,
    });
    expect(first.status, first.text).toBe(201);

    const clash = await b.as.post("/api/firm/email-intake/sources", {
      companyId: c2.id,
      senderEmail: "X-Conflict@Client.com",
    });
    expect(clash.status, clash.text).toBe(409);
    expect(clash.body.code).toBe("EMAIL_SOURCE_CONFLICT");
    // The refusal does not say which client the sender is already linked to.
    expect(clash.text).not.toContain(c1.id);
    expect((await sourcesFor(sender)).map((r) => r.company_id)).toEqual([c1.id]);

    // The same user mapping it to the other client is refused too.
    const own = await a.as.post("/api/firm/email-intake/sources", {
      companyId: c2.id,
      senderEmail: sender,
    });
    expect(own.status, own.text).toBe(409);
    expect(own.body.code).toBe("EMAIL_SOURCE_CONFLICT");
  });

  it("repeating the same sender -> same client mapping is idempotent", async () => {
    const a = await h.createTenant({ name: "T119IdemA", firmRole: "firm_owner" });
    const b = await h.createTenant({ name: "T119IdemB", firmRole: "firm_owner" });
    const c1 = await createClient(a, "T119 Idem Client LLC");
    const sender = "idem@client.com";
    const body = { companyId: c1.id, senderEmail: sender };

    const first = await a.as.post("/api/firm/email-intake/sources", body);
    expect(first.status, first.text).toBe(201);
    const again = await a.as.post("/api/firm/email-intake/sources", {
      ...body,
      senderEmail: "Idem@Client.com",
    });
    expect(again.status, again.text).toBeLessThan(300);
    expect(again.body.id).toBe(first.body.id);
    // A colleague's mapping is never handed back to another staff member.
    const other = await b.as.post("/api/firm/email-intake/sources", body);
    expect(other.status, other.text).toBe(409);
    expect(other.body.code).toBe("EMAIL_SOURCE_EXISTS_OTHER_STAFF");
    expect(other.text).not.toContain(first.body.id);
    expect([...new Set((await sourcesFor(sender)).map((r) => r.company_id))]).toEqual([c1.id]);
  });

  it("reactivating a paused mapping that would now conflict is refused", async () => {
    const a = await h.createTenant({ name: "T119ReactA", firmRole: "firm_owner" });
    const b = await h.createTenant({ name: "T119ReactB", firmRole: "firm_owner" });
    const c1 = await createClient(a, "T119 React One LLC");
    const c2 = await createClient(a, "T119 React Two LLC");
    const sender = "react@client.com";

    const first = await a.as.post("/api/firm/email-intake/sources", {
      companyId: c1.id,
      senderEmail: sender,
    });
    expect(first.status, first.text).toBe(201);
    const paused = await a.as.patch(`/api/firm/email-intake/sources/${first.body.id}`, {
      status: "paused",
    });
    expect(paused.status, paused.text).toBe(200);
    // The paused mapping still blocks a different client.
    const clash = await b.as.post("/api/firm/email-intake/sources", {
      companyId: c2.id,
      senderEmail: sender,
    });
    expect(clash.status, clash.text).toBe(409);
    // A legacy active row for c2 appears; reactivating c1's row would make it ambiguous.
    await h.sql(
      `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
       VALUES ($1, $2, $3, 'active', $2)`,
      [c2.id, b.user.id, sender]
    );
    const react = await a.as.patch(`/api/firm/email-intake/sources/${first.body.id}`, {
      status: "active",
    });
    expect(react.status, react.text).toBe(409);
    expect(react.body.code).toBe("EMAIL_SOURCE_CONFLICT");
    const relabel = await a.as.patch(`/api/firm/email-intake/sources/${first.body.id}`, {
      label: "Main",
    });
    expect(relabel.status, relabel.text).toBe(200);
  });

  it("a mapping outside the firm's clients neither conflicts nor is revealed", async () => {
    const a = await h.createTenant({ name: "T119FirmA", firmRole: "firm_owner" });
    const outsider = await h.createTenant({ name: "T119Outsider" });
    const c1 = await createClient(a, "T119 Firm Client LLC");
    const sender = "shared-name@client.com";
    await h.sql(
      `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
       VALUES ($1, $2, $3, 'active', $2)`,
      [outsider.company.id, outsider.user.id, sender]
    );

    const created = await a.as.post("/api/firm/email-intake/sources", {
      companyId: c1.id,
      senderEmail: sender,
    });
    expect(created.status, created.text).toBe(201);
    expect(created.text).not.toContain(outsider.company.id);
    const mine = await a.as.get("/api/firm/email-intake/sources");
    expect(mine.body.sources.map((s: { companyId: string }) => s.companyId)).toEqual([c1.id]);
  });

  it("legacy conflicting rows leave the mail unrouted instead of picking one", async () => {
    const a = await h.createTenant({ name: "T119LegA", firmRole: "firm_owner" });
    const b = await h.createTenant({ name: "T119LegB", firmRole: "firm_owner" });
    const c1 = await createClient(a, "T119 Legacy One LLC");
    const c2 = await createClient(a, "T119 Legacy Two LLC");
    const sender = "legacy@client.com";
    for (const [company, user] of [
      [c1.id, a.user.id],
      [c2.id, b.user.id],
    ]) {
      await h.sql(
        `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
         VALUES ($1, $2, $3, 'active', $2)`,
        [company, user, sender]
      );
    }

    const { ingestRawMessages } = await import("../../server/services/email-intake-poller.service");
    const { listFirmActiveSourceRefs } =
      await import("../../server/services/email-intake-mapping.service");
    const { NR_FIRM_ID } = await import("../../server/services/firm/scope");
    const refs = (await listFirmActiveSourceRefs({ firmId: NR_FIRM_ID, isNr: true })).filter(
      (r) => r.companyId === c1.id || r.companyId === c2.id
    );
    expect(refs).toHaveLength(2);
    const summary = await ingestRawMessages({
      raw: [
        {
          providerMessageId: `t119-${Date.now()}`,
          fromHeader: `Client <${sender}>`,
          subject: "Invoices",
          receivedAt: new Date(),
          dkimPass: true,
          attachments: [],
        },
      ],
      refs,
    });
    expect(summary.messagesIngested).toBe(0);
    expect(summary.messagesIgnored).toBe(1);
    const stored = await h.sql(
      "SELECT id FROM email_intake_messages WHERE company_id = ANY($1::uuid[])",
      [[c1.id, c2.id]]
    );
    expect(stored).toHaveLength(0);
  });

  it("repeating a mapping whose own row is paused is refused, not returned as active", async () => {
    const a = await h.createTenant({ name: "T119PauseA", firmRole: "firm_owner" });
    const c1 = await createClient(a, "T119 Pause Client LLC");
    const body = { companyId: c1.id, senderEmail: "pause@client.com" };
    const first = await a.as.post("/api/firm/email-intake/sources", body);
    expect(first.status, first.text).toBe(201);
    await a.as.patch(`/api/firm/email-intake/sources/${first.body.id}`, { status: "paused" });
    const again = await a.as.post("/api/firm/email-intake/sources", body);
    expect(again.status, again.text).toBe(409);
    expect(again.body.code).toBe("EMAIL_SOURCE_PAUSED");
  });

  it("a company the user belongs to but the firm does not serve cannot be mapped", async () => {
    const a = await h.createTenant({ name: "T119OwnA", firmRole: "firm_owner" });
    const res = await a.as.post("/api/firm/email-intake/sources", {
      companyId: a.company.id,
      senderEmail: "own-company@client.com",
    });
    expect([403, 404]).toContain(res.status);
    expect((await sourcesFor("own-company@client.com")).length).toBe(0);
  });

  it("a restricted staff member polling over a legacy conflict ingests nothing", async () => {
    process.env.EMAIL_INTAKE_ENABLED = "true";
    const owner = await h.createTenant({ name: "T119PollOwner", firmRole: "firm_owner" });
    const staff = await h.createTenant({ name: "T119PollStaff" });
    await h.sql("UPDATE users SET firm_role = 'preparer' WHERE id = $1", [staff.user.id]);
    const c1 = await createClient(owner, "T119 Poll One LLC");
    const c2 = await createClient(owner, "T119 Poll Two LLC");
    const assigned = await owner.as.post(`/api/firm/clients/${c1.id}/assign-staff`, {
      staffUserId: staff.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);
    const sender = "poll-legacy@client.com";
    for (const [company, user] of [
      [c1.id, owner.user.id],
      [c2.id, staff.user.id],
    ]) {
      await h.sql(
        `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
         VALUES ($1, $2, $3, 'active', $2)`,
        [company, user, sender]
      );
    }
    mailbox.messages = [
      {
        providerMessageId: `t119-poll-${Date.now()}`,
        fromHeader: sender,
        subject: "Invoices",
        receivedAt: new Date(),
        dkimPass: true,
        attachments: [],
      },
    ];
    const polled = await staff.as.post("/api/firm/email-intake/poll", {});
    expect(polled.status, polled.text).toBe(200);
    expect(polled.body.messagesFetched).toBe(1);
    expect(polled.body.messagesIngested).toBe(0);
    const stored = await h.sql(
      "SELECT id FROM email_intake_messages WHERE company_id = ANY($1::uuid[])",
      [[c1.id, c2.id]]
    );
    expect(stored).toHaveLength(0);
  });
});
