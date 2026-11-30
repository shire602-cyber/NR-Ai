/**
 * T-135a: routing is decided on the firm-wide mappings, then the caller's access is applied.
 * A sender mapped only to C2 (not ambiguous) is ingested for the firm owner (all clients) and
 * skipped, not ingested, for a preparer who can reach C1 only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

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
const previousEnabled = process.env.EMAIL_INTAKE_ENABLED;

afterEach(() => {
  if (previousEnabled === undefined) delete process.env.EMAIL_INTAKE_ENABLED;
  else process.env.EMAIL_INTAKE_ENABLED = previousEnabled;
});

describe("[T-135a] allowedCompanyIds skips mail routed to an inaccessible client", () => {
  it("a preparer with access to C1 only ingests 0; the owner ingests 1", async () => {
    process.env.EMAIL_INTAKE_ENABLED = "true";
    const owner = await h.createTenant({ name: "T135Owner", firmRole: "firm_owner" });
    const staff = await h.createTenant({ name: "T135Staff" });
    await h.sql("UPDATE users SET firm_role = 'preparer' WHERE id = $1", [staff.user.id]);
    const mk = async (name: string) => {
      const r = await owner.as.post("/api/firm/clients", {
        name,
        trnVatNumber: "100000000000003",
      });
      expect(r.status, r.text).toBe(201);
      return r.body as { id: string };
    };
    const c1 = await mk("T135 One LLC");
    const c2 = await mk("T135 Two LLC");
    const assigned = await owner.as.post(`/api/firm/clients/${c1.id}/assign-staff`, {
      staffUserId: staff.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);

    const sender = "c2-only@client.com";
    await h.sql(
      `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
       VALUES ($1, $2, $3, 'active', $2)`,
      [c2.id, owner.user.id, sender]
    );
    const message = (id: string) => ({
      providerMessageId: id,
      fromHeader: sender,
      subject: "Invoices",
      receivedAt: new Date(),
      dkimPass: true,
      attachments: [],
    });

    mailbox.messages = [message(`t135-staff-${Date.now()}`)];
    const restricted = await staff.as.post("/api/firm/email-intake/poll", {});
    expect(restricted.status, restricted.text).toBe(200);
    expect(restricted.body.messagesFetched).toBe(1);
    expect(restricted.body.messagesIngested).toBe(0);
    expect(restricted.body.messagesIgnored).toBe(1);
    expect(
      await h.sql("SELECT id FROM email_intake_messages WHERE company_id = $1", [c2.id])
    ).toHaveLength(0);

    mailbox.messages = [message(`t135-owner-${Date.now()}`)];
    const full = await owner.as.post("/api/firm/email-intake/poll", {});
    expect(full.status, full.text).toBe(200);
    expect(full.body.messagesIngested).toBe(1);
    expect(
      await h.sql("SELECT id FROM email_intake_messages WHERE company_id = $1", [c2.id])
    ).toHaveLength(1);
  });
});
